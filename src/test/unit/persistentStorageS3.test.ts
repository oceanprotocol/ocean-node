/* eslint-disable require-await -- in-memory test doubles implement async interfaces synchronously */
import { expect } from 'chai'
import { Readable } from 'stream'
import { Wallet, getAddress } from 'ethers'

import type { OceanNode } from '../../OceanNode.js'
import type { AccessList } from '../../@types/AccessList.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'
import { PersistentStorageS3 } from '../../components/persistentStorage/PersistentStorageS3.js'
import type { RgwAdminClient } from '../../components/persistentStorage/rgwAdminClient.js'
import {
  BucketIdConflictError,
  PersistentStorageAccessDeniedError,
  PersistentStorageQuotaExceededError
} from '../../components/persistentStorage/PersistentStorageFactory.js'
import { PersistentStorageConfigSchema } from '../../utils/config/schemas.js'
import { isValidRealBucketPrefix } from '../../components/persistentStorage/realBucketNaming.js'
import {
  hasUnresolvedPersistentStorageSecret,
  redactPersistentStorageSecrets,
  restorePersistentStorageSecrets
} from '../../utils/config/builder.js'

// In-memory BucketRegistry so the backend's registry layer runs for real without a DB.
class MemoryBucketRegistry implements BucketRegistry {
  private rows = new Map<string, BucketRow>()
  async upsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes?: number | null,
    projectId?: number | null,
    realBucketName?: string | null,
    sizeGB?: number | null
  ): Promise<void> {
    const existing = this.rows.get(bucketId)
    if (existing) {
      existing.accessListJson = accessListJson
      return
    }
    this.rows.set(bucketId, {
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson: writeAccessListJson ?? null,
      createdAt,
      label,
      maxSizeBytes: maxSizeBytes ?? null,
      projectId: projectId ?? null,
      realBucketName: realBucketName ?? null,
      sizeGB: sizeGB ?? null,
      expiresAt: null,
      paymentJson: null
    })
  }

  async getBucket(bucketId: string): Promise<BucketRow | null> {
    return this.rows.get(bucketId) ?? null
  }

  async listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.owner === owner)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  async listAllBuckets(): Promise<BucketRow[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  async getMaxProjectId(): Promise<number> {
    let max = 0
    for (const r of this.rows.values()) {
      if (typeof r.projectId === 'number' && r.projectId > max) max = r.projectId
    }
    return max
  }

  async deleteBucket(bucketId: string): Promise<boolean> {
    return this.rows.delete(bucketId)
  }

  async updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return false
    row.label = label
    return true
  }

  updateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return Promise.resolve(false)
    row.accessListJson = accessListJson
    row.writeAccessListJson = writeAccessListJson
    return Promise.resolve(true)
  }

  async updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || (owner !== null && row.owner !== owner)) return false
    row.maxSizeBytes = maxSizeBytes
    row.projectId = projectId
    return true
  }

  async updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return false
    row.expiresAt = expiresAt
    row.paymentJson = paymentJson
    return true
  }

  async listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    return [...this.rows.values()].filter(
      (r) => r.expiresAt !== null && r.expiresAt !== undefined && r.expiresAt < cutoffMs
    )
  }

  async listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    return [...this.rows.values()].filter(
      (r) =>
        (r.expiresAt === null || r.expiresAt === undefined) &&
        r.sizeGB !== null &&
        r.sizeGB !== undefined &&
        r.sizeGB > minSizeGB &&
        r.createdAt < createdBeforeSeconds
    )
  }
}

// Records the last command the backend sent, and returns canned responses by command name.
type SentCommand = { name: string; input: any }
class MockS3Client {
  // Minimal shape @aws-sdk/lib-storage's Upload reads off the client for a single-part PUT.
  public config = {
    requestHandler: { metadata: { handlerProtocol: 'http/1.1' } },
    endpointProvider: () => ({ url: new URL('https://s3.example.com/bucket/key') })
  }

  public sent: SentCommand[] = []
  public object: { body: string; lastModified: Date } = {
    body: 'hello-persistent-s3',
    lastModified: new Date('2024-01-02T03:04:05.000Z')
  }

  public listContents: Array<{ Key: string; Size: number; LastModified: Date }> = []
  // When set, HeadObject rejects with this (AWS-style) error — used to test not-found mapping.
  public headError: { name?: string; status?: number } | null = null
  // Buckets returned by ListBuckets (realBucket connectivity probe).
  public buckets: string[] = []
  // Bucket names for which HeadBucket should 404 (NotFound) even if present — legacy override.
  public missingBuckets = new Set<string>()
  // Real buckets that already exist: HeadBucket returns 200 for these (and CreateBucket adds to the
  // set, DeleteBucket removes). Models Ceph RGW's idempotent PUT Bucket, where a pre-existing owned
  // bucket is detected via HeadBucket, NOT via a CreateBucket error.
  public existingBuckets = new Set<string>()
  // When set, HeadBucket rejects with this (AWS-style) error for ANY bucket — used to test the
  // 403 (owned-by-another) and transient-error branches of the create-time existence probe.
  public headBucketError: { name?: string; status?: number } | null = null
  // When true, HeadBucket reports EVERY bucket as already existing (200) — used to simulate the
  // create-time probe finding the (randomly-named) real bucket already present, without having to
  // predict the random name.
  public forceHeadExists = false
  // When set, ListObjectsV2 rejects with this (AWS-style) error — used to test delete idempotency.
  public listError: { name?: string; status?: number } | null = null
  // When set, CreateBucket rejects with this (AWS-style) error — used to test TooManyBuckets mapping.
  public createBucketError: { name?: string; status?: number } | null = null
  // When set, DeleteObjects returns these per-object failures (Quiet mode) — used to test #6.
  public deleteObjectsErrors: Array<{ Key?: string }> | null = null
  // Multi-page ListObjectsV2 responses, consumed in order; falls back to a single listContents page.
  public listPages: Array<{
    Contents: Array<{ Key: string; Size: number; LastModified: Date }>
    IsTruncated?: boolean
    NextContinuationToken?: string
  }> | null = null

  async send(command: any): Promise<any> {
    const { name } = command.constructor
    this.sent.push({ name, input: command.input })
    switch (name) {
      case 'HeadBucketCommand': {
        if (this.headBucketError) {
          const err: any = new Error(this.headBucketError.name ?? 'error')
          err.name = this.headBucketError.name
          err.$metadata = { httpStatusCode: this.headBucketError.status }
          throw err
        }
        // Exists if forced, or explicitly present and not force-missing; otherwise 404 (NotFound).
        if (
          (this.forceHeadExists || this.existingBuckets.has(command.input.Bucket)) &&
          !this.missingBuckets.has(command.input.Bucket)
        ) {
          return {}
        }
        const err: any = new Error('NotFound')
        err.name = 'NotFound'
        err.$metadata = { httpStatusCode: 404 }
        throw err
      }
      case 'HeadObjectCommand': {
        if (this.headError) {
          const err: any = new Error(this.headError.name ?? 'error')
          err.name = this.headError.name
          err.$metadata = { httpStatusCode: this.headError.status }
          throw err
        }
        return {
          ContentLength: Buffer.byteLength(this.object.body),
          LastModified: this.object.lastModified
        }
      }
      case 'GetObjectCommand': {
        const range: string | undefined = command.input.Range
        let { body } = this.object
        if (range) {
          const start = parseInt(range.replace('bytes=', '').split('-')[0], 10)
          if (start >= Buffer.byteLength(this.object.body)) {
            // Mirror S3: a first-byte-pos at/past EOF is InvalidRange (HTTP 416).
            const err: any = new Error('InvalidRange')
            err.name = 'InvalidRange'
            err.$metadata = { httpStatusCode: 416 }
            throw err
          }
          body = body.slice(start)
        }
        return {
          Body: Readable.from(Buffer.from(body)),
          $metadata: { httpStatusCode: range ? 206 : 200 }
        }
      }
      case 'ListObjectsV2Command': {
        if (this.listError) {
          const err: any = new Error(this.listError.name ?? 'error')
          err.name = this.listError.name
          err.$metadata = { httpStatusCode: this.listError.status }
          throw err
        }
        if (this.listPages && this.listPages.length) {
          return this.listPages.shift()
        }
        return { Contents: this.listContents, IsTruncated: false }
      }
      case 'PutObjectCommand':
      case 'CreateMultipartUploadCommand':
      case 'UploadPartCommand':
      case 'CompleteMultipartUploadCommand':
        // lib-storage Upload path; a small body resolves to a single PutObject.
        return { ETag: '"mock-etag"', UploadId: 'mock-upload-id' }
      case 'DeleteObjectCommand':
        return {}
      case 'CreateBucketCommand': {
        if (this.createBucketError) {
          const err: any = new Error(this.createBucketError.name ?? 'error')
          err.name = this.createBucketError.name
          err.$metadata = { httpStatusCode: this.createBucketError.status }
          throw err
        }
        // Mirror RGW: PUT Bucket succeeds whether or not the bucket already existed (idempotent).
        this.existingBuckets.add(command.input.Bucket)
        return {}
      }
      case 'DeleteBucketCommand':
        this.existingBuckets.delete(command.input.Bucket)
        return {}
      case 'PutBucketLifecycleConfigurationCommand':
        return {}
      case 'DeleteObjectsCommand':
        return { Deleted: [], Errors: this.deleteObjectsErrors ?? [] }
      case 'ListBucketsCommand':
        return { Buckets: this.buckets.map((Name) => ({ Name })) }
      default:
        throw new Error(`Unexpected command in mock: ${name}`)
    }
  }

  lastOfType(name: string): SentCommand | undefined {
    return [...this.sent].reverse().find((c) => c.name === name)
  }
}

function makeFakeNode(opts?: {
  allowBucketSharing?: boolean
  objectKey?: string
  endpoint?: string
  allowedPrivateUrlRanges?: string[]
  vfsCacheMaxSize?: string
}): OceanNode {
  return {
    getConfig: () => ({
      allowedPrivateUrlRanges: opts?.allowedPrivateUrlRanges ?? ([] as string[]),
      persistentStorage: {
        enabled: true,
        type: 's3',
        accessLists: [] as AccessList[],
        allowBucketSharing: opts?.allowBucketSharing ?? false,
        options: {
          endpoint: opts?.endpoint ?? 'https://s3.example.com',
          bucket: 'ocean-node-ps',
          objectKey: opts?.objectKey,
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          forcePathStyle: true,
          vfsCacheMaxSize: opts?.vfsCacheMaxSize
        }
      }
    })
  } as unknown as OceanNode
}

function makeBackend(opts?: {
  allowBucketSharing?: boolean
  objectKey?: string
  vfsCacheMaxSize?: string
}): {
  backend: PersistentStorageS3
  registry: MemoryBucketRegistry
  client: MockS3Client
} {
  const registry = new MemoryBucketRegistry()
  const backend = new PersistentStorageS3(makeFakeNode(opts), registry)
  const client = new MockS3Client()
  // Bypass the real init()/HeadBucket network call and inject the mock client.
  ;(backend as any).client = client
  // Stand-in for the on-chain access-list check: any address is on any non-empty ACL.
  backend.isAllowed = (_consumer, accessLists) => Promise.resolve(accessLists.length > 0)
  return { backend, registry, client }
}

const OWNER = getAddress(Wallet.createRandom().address)
const FILE = 'data.bin'

async function seedBucket(
  registry: MemoryBucketRegistry,
  owner = OWNER,
  accessList: AccessList[] = [],
  realBucketName: string | null = null
): Promise<string> {
  const bucketId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  await registry.upsertBucket(
    bucketId,
    owner,
    JSON.stringify(accessList),
    JSON.stringify([]),
    Math.floor(Date.now() / 1000),
    'label',
    null,
    null,
    realBucketName
  )
  return bucketId
}

describe('PersistentStorageS3 (unit, mocked S3 client)', () => {
  describe('config schema', () => {
    it('requires bucket for s3 (not objectKey)', () => {
      const res = PersistentStorageConfigSchema.safeParse({
        enabled: true,
        type: 's3',
        options: {
          endpoint: 'https://s3.example.com',
          accessKeyId: 'ak',
          secretAccessKey: 'sk'
        }
      })
      expect(res.success).to.equal(false)
      if (!res.success) {
        const msgs = res.error.issues.map((i) => i.message).join(' | ')
        expect(msgs).to.contain('bucket')
      }
    })

    it('accepts s3 with bucket and omitted objectKey', () => {
      const res = PersistentStorageConfigSchema.safeParse({
        enabled: true,
        type: 's3',
        options: {
          endpoint: 'https://s3.example.com',
          bucket: 'ocean-node-ps',
          accessKeyId: 'ak',
          secretAccessKey: 'sk'
        }
      })
      expect(res.success).to.equal(true)
    })
  })

  describe('isValidRealBucketPrefix (DNS-safe real bucket names)', () => {
    it('accepts the default, empty, and valid trailing dot/dash prefixes', () => {
      for (const p of ['on-ps-', '', 'a', 'team.ps-', 'a-', 'a.']) {
        expect(isValidRealBucketPrefix(p), p).to.equal(true)
      }
    })

    it('rejects a hyphen adjacent to a label boundary (would yield a label starting/ending with -)', () => {
      // `a.-` + <uuid> → label `-<uuid>` (starts with '-'); `a-.` + <uuid> → label `a-` (ends with '-').
      for (const p of ['a.-', 'a-.', 'x.-y', 'x-.y']) {
        expect(isValidRealBucketPrefix(p), p).to.equal(false)
      }
    })

    it('rejects a leading non-alphanumeric, empty label, or over-long prefix', () => {
      expect(isValidRealBucketPrefix('-a')).to.equal(false)
      expect(isValidRealBucketPrefix('.a')).to.equal(false)
      expect(isValidRealBucketPrefix('a..b')).to.equal(false)
      expect(isValidRealBucketPrefix('a'.repeat(28))).to.equal(false) // + 36-char UUID > 63
    })
  })

  describe('key mapping', () => {
    it('maps bucketId + fileName to <prefix>/buckets/<bucketId>/<fileName>', async () => {
      const { backend, registry, client } = makeBackend({ objectKey: '/data/' })
      const bucketId = await seedBucket(registry)
      await backend.getFileInfo(bucketId, FILE, OWNER)
      const head = client.lastOfType('HeadObjectCommand')
      expect(head?.input.Key).to.equal(`data/buckets/${bucketId}/${FILE}`)
      expect(head?.input.Bucket).to.equal('ocean-node-ps')
    })

    it('omits the prefix segment when objectKey is unset', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      await backend.getFileInfo(bucketId, FILE, OWNER)
      const head = client.lastOfType('HeadObjectCommand')
      expect(head?.input.Key).to.equal(`buckets/${bucketId}/${FILE}`)
    })
  })

  describe('validation', () => {
    it('rejects a fileName containing a slash', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      try {
        await backend.getFileInfo(bucketId, 'nested/evil', OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('Invalid fileName')
      }
    })

    it('rejects a non-UUID bucketId', async () => {
      const { backend } = makeBackend()
      try {
        await backend.getFileInfo('not-a-uuid', FILE, OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('Invalid bucketId')
      }
    })

    it('throws "Bucket not found" for an unknown (but valid) bucketId', async () => {
      const { backend } = makeBackend()
      try {
        await backend.getFileInfo('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', FILE, OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('Bucket not found')
      }
    })
  })

  describe('ACL', () => {
    it('denies a non-owner when sharing is off', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: false })
      const bucketId = await seedBucket(registry, OWNER, [
        { '8996': [Wallet.createRandom().address] }
      ])
      const other = getAddress(Wallet.createRandom().address)
      try {
        await backend.listFiles(bucketId, other)
        expect.fail('should have thrown')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
    })

    it('allows a non-owner on the ACL when sharing is on', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = await seedBucket(registry, OWNER, [
        { '8996': [Wallet.createRandom().address] }
      ])
      const other = getAddress(Wallet.createRandom().address)
      const files = await backend.listFiles(bucketId, other)
      expect(files).to.be.an('array')
    })
  })

  describe('listFiles', () => {
    it('strips the prefix and skips nested keys / the dir marker', async () => {
      const { backend, registry, client } = makeBackend({ objectKey: 'root' })
      const bucketId = await seedBucket(registry)
      const prefix = `root/buckets/${bucketId}/`
      client.listContents = [
        { Key: prefix, Size: 0, LastModified: new Date() }, // marker, skipped
        { Key: `${prefix}a.txt`, Size: 3, LastModified: new Date(1000) },
        { Key: `${prefix}b.bin`, Size: 7, LastModified: new Date(2000) },
        { Key: `${prefix}sub/c.txt`, Size: 9, LastModified: new Date(3000) } // nested, skipped
      ]
      const files = await backend.listFiles(bucketId, OWNER)
      expect(files.map((f) => f.name).sort()).to.deep.equal(['a.txt', 'b.bin'])
      const a = files.find((f) => f.name === 'a.txt')
      expect(a?.size).to.equal(3)
    })
  })

  describe('getReadableStream offset handling', () => {
    it('sends no Range for a full read (offset 0)', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      await backend.getReadableStream(bucketId, FILE, OWNER, 0)
      const get = client.lastOfType('GetObjectCommand')
      expect(get?.input.Range).to.equal(undefined)
    })

    it('sends Range bytes=<offset>- for a partial read', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      await backend.getReadableStream(bucketId, FILE, OWNER, 5)
      const get = client.lastOfType('GetObjectCommand')
      expect(get?.input.Range).to.equal('bytes=5-')
    })

    it('rejects an offset at or past EOF', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      const size = Buffer.byteLength(client.object.body)
      try {
        await backend.getReadableStream(bucketId, FILE, OWNER, size)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('not satisfiable')
      }
    })

    it('requires a consumerAddress', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      try {
        await backend.getReadableStream(bucketId, FILE, undefined, 0)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('consumerAddress is required')
      }
    })
  })

  describe('getFileChecksum', () => {
    it('returns the sha256 of the object body', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      const { createHash } = await import('crypto')
      const expected = createHash('sha256').update(client.object.body).digest('hex')
      const checksum = await backend.getFileChecksum(bucketId, FILE, OWNER)
      expect(checksum).to.equal(expected)
    })
  })

  describe('createNewBucket', () => {
    it('writes a registry row and returns a uuid bucketId', async () => {
      const { backend, registry } = makeBackend()
      const res = await backend.createNewBucket([], OWNER, 'my-label')
      expect(res.bucketId).to.match(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      )
      expect(res.label).to.equal('my-label')
      const row = await registry.getBucket(res.bucketId)
      expect(row?.owner).to.equal(OWNER)
    })
  })

  describe('updateBucketAccessLists (owner-only sharing update)', () => {
    const READ = [{ '8996': ['0x1111111111111111111111111111111111111111'] }]
    const WRITE = [{ '8996': ['0x2222222222222222222222222222222222222222'] }]

    it('owner replaces read + write lists; round-trips via getBucket', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = await seedBucket(registry)
      const out = await backend.updateBucketAccessLists(bucketId, READ, WRITE, OWNER)
      expect(out.accessLists).to.deep.equal(READ)
      expect(out.writeAccessLists).to.deep.equal(WRITE)
      const row = await registry.getBucket(bucketId)
      expect(JSON.parse(row!.accessListJson)).to.deep.equal(READ)
      expect(JSON.parse(row!.writeAccessListJson!)).to.deep.equal(WRITE)
    })

    it('PATCH semantics: omitting a list leaves it unchanged', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = await seedBucket(registry)
      await backend.updateBucketAccessLists(bucketId, READ, WRITE, OWNER)
      // update only the write list (to empty); the read list must survive
      await backend.updateBucketAccessLists(bucketId, undefined, [], OWNER)
      const row = await registry.getBucket(bucketId)
      expect(JSON.parse(row!.accessListJson)).to.deep.equal(READ)
      expect(JSON.parse(row!.writeAccessListJson!)).to.deep.equal([])
    })

    it('denies a non-owner (AccessDenied)', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = await seedBucket(registry)
      const other = getAddress(Wallet.createRandom().address)
      try {
        await backend.updateBucketAccessLists(bucketId, READ, undefined, other)
        expect.fail('should have denied a non-owner')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
    })

    it('rejects a non-empty list when sharing is disabled', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: false })
      const bucketId = await seedBucket(registry)
      try {
        await backend.updateBucketAccessLists(bucketId, READ, undefined, OWNER)
        expect.fail('should have rejected a non-empty list with sharing off')
      } catch (e: any) {
        expect(e.message.toLowerCase()).to.contain('sharing is disabled')
      }
    })

    it('allows clearing lists to empty even when sharing is disabled', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: false })
      const bucketId = await seedBucket(registry)
      const out = await backend.updateBucketAccessLists(bucketId, [], [], OWNER)
      expect(out.accessLists).to.deep.equal([])
      expect(out.writeAccessLists).to.deep.equal([])
    })
  })

  describe('compute mount methods (Phase 3, rclone volume plugin)', () => {
    it('getDockerMountObject returns a read-only rclone volume mount for the bucket prefix', async () => {
      const { backend, registry } = makeBackend({ objectKey: 'root' })
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerMountObject(bucketId, FILE, OWNER)
      expect(mount.Type).to.equal('volume')
      expect(mount.ReadOnly).to.equal(true)
      expect(mount.Target).to.equal(`/data/persistentStorage/${bucketId}`)
      const driver = mount.VolumeOptions?.DriverConfig
      expect(driver?.Name).to.equal('rclone')
      expect(driver?.Options?.remote).to.equal(
        `:s3:ocean-node-ps/root/buckets/${bucketId}`
      )
      expect(driver?.Options?.['s3-endpoint']).to.equal('https://s3.example.com')
      // forcePathStyle true (makeFakeNode) → rclone provider 'Other' (path-style w/ endpoint)
      expect(driver?.Options?.['s3-provider']).to.equal('Other')
      expect(driver?.Options?.['vfs-cache-mode']).to.equal('minimal')
      expect(driver?.Options?.['s3-secret-access-key']).to.equal('sk')
      // read-only input: no fallback cap is set here (nothing to buffer), the engine leaves it alone
      expect(driver?.Options?.['vfs-cache-max-size']).to.equal(undefined)
    })

    it('getDockerOutputMountObject returns a writable rclone volume mount at /data/outputs', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerOutputMountObject(bucketId, OWNER)
      expect(mount.Type).to.equal('volume')
      expect(mount.ReadOnly).to.equal(false)
      expect(mount.Target).to.equal('/data/outputs')
      const driver = mount.VolumeOptions?.DriverConfig
      // minimal streams write-only output straight to S3 (live quota, no host-disk fill); only a
      // read+write file falls back to the on-disk cache, which the engine caps per job.
      expect(driver?.Options?.['vfs-cache-mode']).to.equal('minimal')
      expect(driver?.Options?.['vfs-write-back']).to.equal('0s')
      expect(driver?.Options?.['vfs-cache-max-age']).to.equal('1h')
      // no operator vfsCacheMaxSize configured and no per-job quota at build time → unset here
      expect(driver?.Options?.['vfs-cache-max-size']).to.equal(undefined)
      // Source is left empty for the engine to assign a unique per-job/service volume name
      expect(mount.Source).to.equal('')
    })

    it('getDockerOutputMountObject applies the operator vfsCacheMaxSize fallback on the writable mount', async () => {
      const { backend, registry } = makeBackend({ vfsCacheMaxSize: '2G' })
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerOutputMountObject(bucketId, OWNER)
      expect(mount.VolumeOptions?.DriverConfig?.Options?.['vfs-cache-max-size']).to.equal(
        '2G'
      )
    })

    it('does not apply vfsCacheMaxSize to a read-only input mount', async () => {
      const { backend, registry } = makeBackend({ vfsCacheMaxSize: '2G' })
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerMountObject(bucketId, FILE, OWNER)
      expect(mount.VolumeOptions?.DriverConfig?.Options?.['vfs-cache-max-size']).to.equal(
        undefined
      )
    })

    it('getDockerMountObject rejects a file missing in S3 (HEAD 404)', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      client.headError = { name: 'NotFound', status: 404 }
      try {
        await backend.getDockerMountObject(bucketId, FILE, OWNER)
        expect.fail('should have thrown for a missing input file')
      } catch (e: any) {
        expect(e.message.toLowerCase()).to.contain('not found')
      }
    })

    it('getDockerBucketMountObject returns a read-only rclone volume at the bucket target', async () => {
      const { backend, registry } = makeBackend({ objectKey: 'root' })
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerBucketMountObject(bucketId, OWNER, 'ro')
      expect(mount.Type).to.equal('volume')
      expect(mount.ReadOnly).to.equal(true)
      expect(mount.Target).to.equal(`/data/persistentStorage/${bucketId}`)
      const driver = mount.VolumeOptions?.DriverConfig
      expect(driver?.Name).to.equal('rclone')
      expect(driver?.Options?.remote).to.equal(
        `:s3:ocean-node-ps/root/buckets/${bucketId}`
      )
      // engine assigns the per-job volume name
      expect(mount.Source).to.equal('')
    })

    it('getDockerBucketMountObject returns a writable volume for mode rw (owner)', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      const mount = await backend.getDockerBucketMountObject(bucketId, OWNER, 'rw')
      expect(mount.Type).to.equal('volume')
      expect(mount.ReadOnly).to.equal(false)
      expect(mount.Target).to.equal(`/data/persistentStorage/${bucketId}`)
      // writable mount flushes on close so the engine's teardown never drops un-uploaded bytes
      expect(mount.VolumeOptions?.DriverConfig?.Options?.['vfs-write-back']).to.equal(
        '0s'
      )
    })

    it('getDockerBucketMountObject denies rw to a read-only member (403)', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      // member on the READ list only; empty WRITE list
      await registry.upsertBucket(
        bucketId,
        OWNER,
        JSON.stringify([{ '8996': [Wallet.createRandom().address] }]),
        JSON.stringify([]),
        Math.floor(Date.now() / 1000),
        'label'
      )
      const reader = getAddress(Wallet.createRandom().address)
      // ro is allowed...
      const ro = await backend.getDockerBucketMountObject(bucketId, reader, 'ro')
      expect(ro.ReadOnly).to.equal(true)
      // ...but rw is denied (not on the write list)
      try {
        await backend.getDockerBucketMountObject(bucketId, reader, 'rw')
        expect.fail('should have denied rw to a read-only member')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
    })

    it('getDockerBucketMountObject allows rw for a write-list member', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      const bucketId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      await registry.upsertBucket(
        bucketId,
        OWNER,
        JSON.stringify([]),
        JSON.stringify([{ '8996': [Wallet.createRandom().address] }]),
        Math.floor(Date.now() / 1000),
        'label'
      )
      const writer = getAddress(Wallet.createRandom().address)
      const mount = await backend.getDockerBucketMountObject(bucketId, writer, 'rw')
      expect(mount.ReadOnly).to.equal(false)
      expect(mount.Target).to.equal(`/data/persistentStorage/${bucketId}`)
    })

    it('canBoundRwMounts() is true for S3 (rclone streaming + VFS-cache cap, no kernel quota)', () => {
      const { backend } = makeBackend()
      expect(backend.canBoundRwMounts()).to.equal(true)
    })
  })

  describe('uploadFile', () => {
    it('uploads to the mapped key and returns size from a follow-up HEAD', async () => {
      const { backend, registry, client } = makeBackend({ objectKey: 'root' })
      const bucketId = await seedBucket(registry)
      const info = await backend.uploadFile(
        bucketId,
        FILE,
        Readable.from(Buffer.from('abc')),
        OWNER
      )
      expect(info.name).to.equal(FILE)
      expect(info.size).to.equal(Buffer.byteLength(client.object.body))
      const put =
        client.lastOfType('PutObjectCommand') ??
        client.lastOfType('CreateMultipartUploadCommand')
      expect(put?.input.Key).to.equal(`root/buckets/${bucketId}/${FILE}`)
    })

    it('returns the streamed byte count when the post-upload HEAD fails (upload committed)', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      // The multipart upload succeeds, then the follow-up HeadObject fails (e.g. a transient 503):
      // the write is already committed, so uploadFile must NOT report it as a failure.
      client.headError = { name: 'ServiceUnavailable', status: 503 }
      const body = Buffer.from('abcde')
      const info = await backend.uploadFile(bucketId, FILE, Readable.from(body), OWNER)
      expect(info.name).to.equal(FILE)
      expect(info.size).to.equal(body.length)
      expect(info.lastModified).to.be.a('number').and.greaterThan(0)
    })

    it('rejects an invalid fileName before any S3 call', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      try {
        await backend.uploadFile(bucketId, 'a/b', Readable.from(Buffer.from('x')), OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('Invalid fileName')
      }
      expect(client.sent.length).to.equal(0)
    })

    it('denies a non-owner before any S3 call (sharing off)', async () => {
      const { backend, registry, client } = makeBackend({ allowBucketSharing: false })
      const bucketId = await seedBucket(registry, OWNER, [
        { '8996': [Wallet.createRandom().address] }
      ])
      const other = getAddress(Wallet.createRandom().address)
      try {
        await backend.uploadFile(bucketId, FILE, Readable.from(Buffer.from('x')), other)
        expect.fail('should have thrown')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
      expect(client.sent.length).to.equal(0)
    })
  })

  describe('deleteFile', () => {
    it('HEADs then DELETEs the mapped key', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      await backend.deleteFile(bucketId, FILE, OWNER)
      const order = client.sent.map((c) => c.name)
      expect(order.indexOf('HeadObjectCommand')).to.be.lessThan(
        order.indexOf('DeleteObjectCommand')
      )
      expect(client.lastOfType('DeleteObjectCommand')?.input.Key).to.equal(
        `buckets/${bucketId}/${FILE}`
      )
    })

    it('throws "File not found" and does NOT send DELETE for a missing file', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      client.headError = { name: 'NotFound', status: 404 }
      try {
        await backend.deleteFile(bucketId, FILE, OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.contain('File not found')
      }
      expect(client.lastOfType('DeleteObjectCommand')).to.equal(undefined)
    })
  })

  // Write ops (upload/delete/output mount) must require WRITE access, not just read: with sharing on,
  // a read-list-only member must not be able to write; an owner or write-list member must.
  describe('write-access enforcement (rw sites)', () => {
    const BID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    async function seedReadOnly(registry: MemoryBucketRegistry): Promise<void> {
      await registry.upsertBucket(
        BID,
        OWNER,
        JSON.stringify([{ '8996': [Wallet.createRandom().address] }]), // read list
        JSON.stringify([]), // empty write list
        Math.floor(Date.now() / 1000),
        'label'
      )
    }
    async function seedWrite(registry: MemoryBucketRegistry): Promise<void> {
      await registry.upsertBucket(
        BID,
        OWNER,
        JSON.stringify([]),
        JSON.stringify([{ '8996': [Wallet.createRandom().address] }]), // write list
        Math.floor(Date.now() / 1000),
        'label'
      )
    }

    it('uploadFile denies a read-only member (sharing on) before any S3 call', async () => {
      const { backend, registry, client } = makeBackend({ allowBucketSharing: true })
      await seedReadOnly(registry)
      const reader = getAddress(Wallet.createRandom().address)
      try {
        await backend.uploadFile(BID, FILE, Readable.from(Buffer.from('x')), reader)
        expect.fail('should have denied a read-only member')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
      expect(client.sent.length).to.equal(0)
    })

    it('uploadFile allows a write-list member', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      await seedWrite(registry)
      const writer = getAddress(Wallet.createRandom().address)
      const info = await backend.uploadFile(
        BID,
        FILE,
        Readable.from(Buffer.from('x')),
        writer
      )
      expect(info.name).to.equal(FILE)
    })

    it('deleteFile denies a read-only member (sharing on) before any S3 call', async () => {
      const { backend, registry, client } = makeBackend({ allowBucketSharing: true })
      await seedReadOnly(registry)
      const reader = getAddress(Wallet.createRandom().address)
      try {
        await backend.deleteFile(BID, FILE, reader)
        expect.fail('should have denied a read-only member')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
      expect(client.lastOfType('DeleteObjectCommand')).to.equal(undefined)
    })

    it('getDockerOutputMountObject denies a read-only member (sharing on)', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      await seedReadOnly(registry)
      const reader = getAddress(Wallet.createRandom().address)
      try {
        await backend.getDockerOutputMountObject(BID, reader)
        expect.fail('should have denied a read-only member')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageAccessDeniedError)
      }
    })

    it('getDockerOutputMountObject allows a write-list member', async () => {
      const { backend, registry } = makeBackend({ allowBucketSharing: true })
      await seedWrite(registry)
      const writer = getAddress(Wallet.createRandom().address)
      const mount = await backend.getDockerOutputMountObject(BID, writer)
      expect(mount.ReadOnly).to.equal(false)
    })
  })

  describe('headObject error mapping', () => {
    for (const shape of [
      { name: 'NotFound', status: 404 },
      { name: 'NoSuchKey', status: undefined },
      { name: 'SomethingElse', status: 404 }
    ]) {
      it(`maps ${shape.name}/${shape.status} to "File not found"`, async () => {
        const { backend, registry, client } = makeBackend()
        const bucketId = await seedBucket(registry)
        client.headError = shape
        try {
          await backend.getFileInfo(bucketId, FILE, OWNER)
          expect.fail('should have thrown')
        } catch (e: any) {
          expect(e.message).to.contain('File not found')
        }
      })
    }

    it('maps a non-not-found error (403) to a generic message, not "File not found"', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      client.headError = { name: 'AccessDenied', status: 403 }
      try {
        await backend.getFileInfo(bucketId, FILE, OWNER)
        expect.fail('should have thrown')
      } catch (e: any) {
        expect(e.message).to.equal('Persistent storage operation failed')
        expect(e.message).to.not.contain('AccessDenied')
      }
    })
  })

  describe('getFileInfo / getFileObject', () => {
    it('getFileInfo returns size and lastModified', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      const info = await backend.getFileInfo(bucketId, FILE, OWNER)
      expect(info.size).to.equal(Buffer.byteLength(client.object.body))
      expect(info.lastModified).to.equal(client.object.lastModified.getTime())
    })

    it('getFileObject returns the nodePersistentStorage descriptor', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      const obj = await backend.getFileObject(bucketId, FILE, OWNER)
      expect(obj).to.deep.equal({
        type: 'nodePersistentStorage',
        bucketId,
        fileName: FILE
      })
    })
  })

  describe('listFiles pagination', () => {
    it('merges pages and forwards the continuation token', async () => {
      const { backend, registry, client } = makeBackend()
      const bucketId = await seedBucket(registry)
      const prefix = `buckets/${bucketId}/`
      client.listPages = [
        {
          Contents: [{ Key: `${prefix}a.txt`, Size: 1, LastModified: new Date(1000) }],
          IsTruncated: true,
          NextContinuationToken: 'tok-1'
        },
        {
          Contents: [{ Key: `${prefix}b.txt`, Size: 2, LastModified: new Date(2000) }],
          IsTruncated: false
        }
      ]
      const files = await backend.listFiles(bucketId, OWNER)
      expect(files.map((f) => f.name).sort()).to.deep.equal(['a.txt', 'b.txt'])
      const listCalls = client.sent.filter((c) => c.name === 'ListObjectsV2Command')
      expect(listCalls.length).to.equal(2)
      expect(listCalls[0].input.ContinuationToken).to.equal(undefined)
      expect(listCalls[1].input.ContinuationToken).to.equal('tok-1')
      expect(listCalls[0].input.Delimiter).to.equal('/')
    })

    it('returns [] for an empty bucket', async () => {
      const { backend, registry } = makeBackend()
      const bucketId = await seedBucket(registry)
      const files = await backend.listFiles(bucketId, OWNER)
      expect(files).to.deep.equal([])
    })
  })

  describe('redactPersistentStorageSecrets (admin config-echo safety)', () => {
    it('masks accessKeyId and secretAccessKey (incl. RGW admin keys) in place', () => {
      const cfg: any = {
        persistentStorage: {
          type: 's3',
          options: {
            endpoint: 'https://s3.example.com',
            bucket: 'b',
            accessKeyId: 'AKIAREAL',
            secretAccessKey: 'supersecret',
            mode: 'realBucket',
            adminAccessKeyId: 'ADMINAK',
            adminSecretAccessKey: 'adminsecret',
            bucketOwnerUid: 'ocean'
          }
        }
      }
      redactPersistentStorageSecrets(cfg)
      const HIDDEN = '[*** HIDDEN CONTENT ***]'
      expect(cfg.persistentStorage.options.secretAccessKey).to.equal(HIDDEN)
      expect(cfg.persistentStorage.options.accessKeyId).to.equal(HIDDEN)
      expect(cfg.persistentStorage.options.adminSecretAccessKey).to.equal(HIDDEN)
      expect(cfg.persistentStorage.options.adminAccessKeyId).to.equal(HIDDEN)
      // endpoint/bucket/uid are not secrets and are left intact
      expect(cfg.persistentStorage.options.bucket).to.equal('b')
      expect(cfg.persistentStorage.options.bucketOwnerUid).to.equal('ocean')
    })

    it('is a no-op for a localfs / missing options config', () => {
      const cfg: any = {
        persistentStorage: { type: 'localfs', options: { folder: '/x' } }
      }
      expect(() => redactPersistentStorageSecrets(cfg)).to.not.throw()
      expect(() => redactPersistentStorageSecrets({})).to.not.throw()
      expect(cfg.persistentStorage.options.folder).to.equal('/x')
    })

    it('masks secrets when persistentStorage is a JSON string (env-var form)', () => {
      const cfg: any = {
        persistentStorage: JSON.stringify({
          type: 's3',
          options: {
            bucket: 'b',
            accessKeyId: 'AKIAREAL',
            secretAccessKey: 'supersecret'
          }
        })
      }
      redactPersistentStorageSecrets(cfg)
      // still a string, but the secrets inside are masked (no plaintext echoed)
      expect(cfg.persistentStorage).to.be.a('string')
      expect(cfg.persistentStorage).to.not.contain('supersecret')
      expect(cfg.persistentStorage).to.not.contain('AKIAREAL')
      const parsed = JSON.parse(cfg.persistentStorage)
      expect(parsed.options.secretAccessKey).to.equal('[*** HIDDEN CONTENT ***]')
      expect(parsed.options.accessKeyId).to.equal('[*** HIDDEN CONTENT ***]')
      expect(parsed.options.bucket).to.equal('b')
    })
  })

  describe('restorePersistentStorageSecrets (push round-trip safety)', () => {
    const real = { bucket: 'b', accessKeyId: 'AKIAREAL', secretAccessKey: 'supersecret' }
    const masked = {
      bucket: 'b',
      accessKeyId: '[*** HIDDEN CONTENT ***]',
      secretAccessKey: '[*** HIDDEN CONTENT ***]'
    }

    it('restores placeholder secrets from the source (object form)', () => {
      const target: any = { persistentStorage: { type: 's3', options: { ...masked } } }
      const source: any = { persistentStorage: { type: 's3', options: { ...real } } }
      restorePersistentStorageSecrets(target, source)
      expect(target.persistentStorage.options.secretAccessKey).to.equal('supersecret')
      expect(target.persistentStorage.options.accessKeyId).to.equal('AKIAREAL')
    })

    it('leaves an explicitly changed secret untouched', () => {
      const target: any = {
        persistentStorage: {
          type: 's3',
          options: { ...masked, secretAccessKey: 'brand-new-secret' }
        }
      }
      const source: any = { persistentStorage: { type: 's3', options: { ...real } } }
      restorePersistentStorageSecrets(target, source)
      expect(target.persistentStorage.options.secretAccessKey).to.equal(
        'brand-new-secret'
      )
      // the still-masked accessKeyId is restored
      expect(target.persistentStorage.options.accessKeyId).to.equal('AKIAREAL')
    })

    it('restores when target persistentStorage is a JSON string', () => {
      const target: any = {
        persistentStorage: JSON.stringify({ type: 's3', options: { ...masked } })
      }
      const source: any = { persistentStorage: { type: 's3', options: { ...real } } }
      restorePersistentStorageSecrets(target, source)
      const parsed = JSON.parse(target.persistentStorage)
      expect(parsed.options.secretAccessKey).to.equal('supersecret')
      expect(parsed.options.accessKeyId).to.equal('AKIAREAL')
    })

    it('restores when target is a double-encoded JSON string', () => {
      const target: any = {
        persistentStorage: JSON.stringify(
          JSON.stringify({ type: 's3', options: { ...masked } })
        )
      }
      const source: any = { persistentStorage: { type: 's3', options: { ...real } } }
      restorePersistentStorageSecrets(target, source)
      // re-serialized to a single-encoded string, with the secrets restored
      const parsed = JSON.parse(target.persistentStorage)
      expect(parsed.options.secretAccessKey).to.equal('supersecret')
    })
  })

  describe('hasUnresolvedPersistentStorageSecret (push poison-value guard)', () => {
    it('is true when a secret is still the placeholder (no source to restore from)', () => {
      const cfg: any = {
        persistentStorage: {
          type: 's3',
          options: {
            bucket: 'b',
            accessKeyId: 'AKIAREAL',
            secretAccessKey: '[*** HIDDEN CONTENT ***]'
          }
        }
      }
      expect(hasUnresolvedPersistentStorageSecret(cfg)).to.equal(true)
    })

    it('is false once real credentials are present', () => {
      const cfg: any = {
        persistentStorage: {
          type: 's3',
          options: { bucket: 'b', accessKeyId: 'AKIAREAL', secretAccessKey: 'real' }
        }
      }
      expect(hasUnresolvedPersistentStorageSecret(cfg)).to.equal(false)
    })

    it('detects an unresolved placeholder inside a JSON-string config', () => {
      const cfg: any = {
        persistentStorage: JSON.stringify({
          type: 's3',
          options: { bucket: 'b', secretAccessKey: '[*** HIDDEN CONTENT ***]' }
        })
      }
      expect(hasUnresolvedPersistentStorageSecret(cfg)).to.equal(true)
    })

    it('is false for localfs / missing options', () => {
      expect(
        hasUnresolvedPersistentStorageSecret({
          persistentStorage: { type: 'localfs', options: { folder: '/x' } }
        })
      ).to.equal(false)
      expect(hasUnresolvedPersistentStorageSecret({})).to.equal(false)
    })
  })

  describe('redactPersistentStorageSecrets (double-encoded JSON string)', () => {
    it('masks secrets inside a double-encoded persistentStorage string', () => {
      const cfg: any = {
        persistentStorage: JSON.stringify(
          JSON.stringify({
            type: 's3',
            options: {
              bucket: 'b',
              accessKeyId: 'AKIAREAL',
              secretAccessKey: 'supersecret'
            }
          })
        )
      }
      redactPersistentStorageSecrets(cfg)
      expect(cfg.persistentStorage).to.not.contain('supersecret')
      expect(cfg.persistentStorage).to.not.contain('AKIAREAL')
    })
  })

  describe('constructor SSRF validation', () => {
    it('throws for a private-range endpoint not in allowedPrivateUrlRanges', () => {
      expect(
        () =>
          new PersistentStorageS3(
            makeFakeNode({ endpoint: 'http://127.0.0.1:9000' }),
            new MemoryBucketRegistry()
          )
      ).to.throw(/Invalid persistent storage S3 endpoint/)
    })

    it('accepts a loopback endpoint when it is allowed', () => {
      expect(
        () =>
          new PersistentStorageS3(
            makeFakeNode({
              endpoint: 'http://127.0.0.1:9000',
              allowedPrivateUrlRanges: ['127.0.0.1/32']
            }),
            new MemoryBucketRegistry()
          )
      ).to.not.throw()
    })
  })
})

// ---- realBucket mode (Ceph RGW: one real bucket per logical bucket, hard per-bucket quota) ----

class FakeAdmin implements RgwAdminClient {
  public calls: Array<{ bucket: string; uid: string; bytes: number }> = []
  async setBucketQuota(bucket: string, uid: string, maxSizeBytes: number): Promise<void> {
    this.calls.push({ bucket, uid, bytes: maxSizeBytes })
  }

  async checkAccess(_uid: string): Promise<void> {
    // no-op in tests
  }
}

function makeRealBucketNode(opts?: {
  maxBucketSizeBytes?: number
  adminCreds?: boolean
}): OceanNode {
  const adminCreds = opts?.adminCreds !== false
  return {
    getConfig: () => ({
      allowedPrivateUrlRanges: [] as string[],
      persistentStorage: {
        enabled: true,
        type: 's3',
        accessLists: [] as AccessList[],
        allowBucketSharing: false,
        maxBucketSizeBytes: opts?.maxBucketSizeBytes ?? 10 * 1024 * 1024 * 1024,
        options: {
          endpoint: 'https://s3.example.com',
          bucket: 'ocean-node-ps',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          forcePathStyle: true,
          mode: 'realBucket',
          adminAccessKeyId: adminCreds ? 'admin-ak' : undefined,
          adminSecretAccessKey: adminCreds ? 'admin-sk' : undefined,
          bucketOwnerUid: adminCreds ? 'ocean' : undefined
        }
      }
    })
  } as unknown as OceanNode
}

function makeRealBucketBackend(opts?: { maxBucketSizeBytes?: number }): {
  backend: PersistentStorageS3
  registry: MemoryBucketRegistry
  client: MockS3Client
  admin: FakeAdmin
} {
  const registry = new MemoryBucketRegistry()
  const backend = new PersistentStorageS3(makeRealBucketNode(opts), registry)
  const client = new MockS3Client()
  ;(backend as any).client = client
  const admin = new FakeAdmin()
  ;(backend as any).adminClient = admin
  backend.isAllowed = (_consumer, accessLists) => Promise.resolve(accessLists.length > 0)
  return { backend, registry, client, admin }
}

describe('PersistentStorageS3 realBucket mode (Ceph RGW per-bucket quota)', () => {
  const REAL = (id: string) => `on-ps-${id}`
  const GiB = 1024 * 1024 * 1024

  it('createNewBucket creates a dedicated real bucket (random name) and sets its hard quota', async () => {
    const { backend, registry, client, admin } = makeRealBucketBackend()
    const res = await backend.createNewBucket([], OWNER, 'lbl')
    const row = await registry.getBucket(res.bucketId)
    expect(row).to.not.equal(null)
    // The real bucket name is a FRESH random name under the prefix — NOT derived from the logical id —
    // recorded as the authoritative marker. CreateBucket and the quota both target that exact name.
    const realName = row!.realBucketName as string
    expect(realName).to.match(/^on-ps-[0-9a-f-]{36}$/)
    expect(realName).to.not.equal(REAL(res.bucketId)) // independent of the logical id
    expect(client.lastOfType('CreateBucketCommand')?.input.Bucket).to.equal(realName)
    expect(admin.calls).to.have.length(1)
    expect(admin.calls[0].bucket).to.equal(realName)
    expect(admin.calls[0].uid).to.equal('ocean')
    expect(admin.calls[0].bytes).to.equal(10 * GiB)
  })

  it('createNewBucket sets an abort-incomplete-multipart lifecycle rule on the real bucket', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const res = await backend.createNewBucket([], OWNER)
    const realName = (await registry.getBucket(res.bucketId))!.realBucketName as string
    const lc = client.lastOfType('PutBucketLifecycleConfigurationCommand')
    expect(lc?.input.Bucket).to.equal(realName)
    const rule = lc?.input.LifecycleConfiguration?.Rules?.[0]
    expect(rule?.Status).to.equal('Enabled')
    expect(rule?.AbortIncompleteMultipartUpload?.DaysAfterInitiation).to.equal(1)
  })

  it('refuses to construct in realBucket mode without a positive per-bucket quota (fail closed)', () => {
    expect(
      () =>
        new PersistentStorageS3(
          makeRealBucketNode({ maxBucketSizeBytes: 0 }),
          new MemoryBucketRegistry()
        )
    ).to.throw(/maxBucketSizeBytes/i)
  })

  it('rolls back the real bucket when setting the quota fails (no orphan bucket, no registry row)', async () => {
    const { backend, registry, client, admin } = makeRealBucketBackend()
    admin.setBucketQuota = async () => {
      throw new Error('rgw quota failed')
    }
    let threw = false
    try {
      await backend.createNewBucket([], OWNER)
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)
    // the real bucket was created, then destroyed on the quota failure
    expect(client.lastOfType('CreateBucketCommand')).to.not.equal(undefined)
    expect(client.lastOfType('DeleteBucketCommand')).to.not.equal(undefined)
    // and no registry row was left behind
    expect(await registry.listAllBuckets()).to.have.length(0)
  })

  it('rejects a pre-existing real bucket even when RGW CreateBucket would SUCCEED (idempotent PUT)', async () => {
    // Ceph RGW returns 200 on PUT Bucket for an already-owned bucket, so a successful CreateBucket is NOT
    // proof we created it. The create-time HeadBucket probe detects the pre-existing real bucket and the
    // create is REJECTED (conflict): CreateBucket is never attempted, no quota is applied, the bucket is
    // never destroyed, and the reservation row is rolled back. CreateBucket is left to SUCCEED (the RGW
    // behaviour), proving the guard does NOT rely on a CreateBucket error.
    const { backend, registry, client, admin } = makeRealBucketBackend()
    client.forceHeadExists = true // the (randomly-named) real bucket is reported already present
    let err: any
    try {
      await backend.createNewBucket([], OWNER, 'lbl', undefined, 10)
    } catch (e) {
      err = e
    }
    expect(err).to.be.instanceOf(BucketIdConflictError)
    // Existence was detected via HeadBucket, so CreateBucket was never even attempted.
    expect(client.lastOfType('CreateBucketCommand')).to.equal(undefined)
    expect(admin.calls).to.have.length(0) // quota never applied to a bucket we did not create
    expect(client.lastOfType('DeleteBucketCommand')).to.equal(undefined) // never destroyed
    expect(await registry.listAllBuckets()).to.have.length(0) // reservation row rolled back
  })

  it('a pre-existing real bucket is left intact even if the quota backend is failing (reject before quota)', async () => {
    // The reuse is rejected BEFORE setBucketQuota runs, so even a failing quota apply can never trigger a
    // destroyRealBucket on the pre-existing bucket — its objects are safe regardless of the quota backend.
    const { backend, registry, client, admin } = makeRealBucketBackend()
    client.forceHeadExists = true
    admin.setBucketQuota = async () => {
      throw new Error('rgw quota failed')
    }
    let err: any
    try {
      await backend.createNewBucket([], OWNER, undefined, undefined, 10)
    } catch (e) {
      err = e
    }
    expect(err).to.be.instanceOf(BucketIdConflictError)
    expect(admin.calls).to.have.length(0) // quota never attempted on a bucket we did not create
    expect(client.lastOfType('CreateBucketCommand')).to.equal(undefined)
    expect(client.lastOfType('DeleteBucketCommand')).to.equal(undefined) // never destroyed
    expect(await registry.listAllBuckets()).to.have.length(0)
  })

  it('rejects when the real bucket name is owned by another user (HeadBucket 403); never creates/deletes', async () => {
    // A 403 on the existence probe means the name exists under a different owner — never adopt it.
    const { backend, registry, client, admin } = makeRealBucketBackend()
    client.headBucketError = { name: 'AccessDenied', status: 403 }
    let err: any
    try {
      await backend.createNewBucket([], OWNER)
    } catch (e) {
      err = e
    }
    expect(err).to.be.instanceOf(BucketIdConflictError)
    expect(client.lastOfType('CreateBucketCommand')).to.equal(undefined)
    expect(client.lastOfType('DeleteBucketCommand')).to.equal(undefined)
    expect(admin.calls).to.have.length(0)
    expect(await registry.listAllBuckets()).to.have.length(0)
  })

  it('aborts (not a conflict) and rolls back the reservation when the existence probe fails transiently', async () => {
    // A transient HeadBucket failure (not a clean 404/403) must NOT be treated as "absent, safe to
    // create": surface a generic error (so the caller retries) and roll back the reservation row, without
    // creating or deleting anything.
    const { backend, registry, client, admin } = makeRealBucketBackend()
    client.headBucketError = { name: 'ServiceUnavailable', status: 503 }
    let err: any
    try {
      await backend.createNewBucket([], OWNER)
    } catch (e) {
      err = e
    }
    expect(err).to.be.instanceOf(Error)
    expect(err).to.not.be.instanceOf(BucketIdConflictError) // transient error, not a conflict
    expect(client.lastOfType('CreateBucketCommand')).to.equal(undefined)
    expect(admin.calls).to.have.length(0)
    expect(await registry.listAllBuckets()).to.have.length(0)
  })

  it('two nodes sharing one RGW + prefix but separate registries never collide on one logical id', async () => {
    // The cross-node race: two Ocean nodes with SEPARATE registries but the SAME RGW data user + prefix
    // receive the same caller-supplied id. Because each node names its real bucket with a FRESH random id
    // (NOT derived from the logical id), their HeadBucket probes and CreateBucket calls target DIFFERENT
    // real buckets — so even if node B creates between node A's probe and create (or after), neither can
    // adopt or delete the other's objects. This namespace isolation closes the HeadBucket→CreateBucket
    // TOCTOU that one-writer-per-registry could not.
    const sharedRgw = new MockS3Client() // one RGW namespace shared by both nodes
    const mk = () => {
      const registry = new MemoryBucketRegistry()
      const backend = new PersistentStorageS3(makeRealBucketNode(), registry)
      ;(backend as any).client = sharedRgw
      ;(backend as any).adminClient = new FakeAdmin()
      backend.isAllowed = (_c, lists) => Promise.resolve(lists.length > 0)
      return { backend, registry }
    }
    const a = mk()
    const b = mk()
    const sharedId = '99999999-8888-4777-8666-555555555555' // same caller-supplied id on both nodes

    const ra = await a.backend.createNewBucket([], OWNER, 'a', undefined, 10, sharedId)
    const rb = await b.backend.createNewBucket([], OWNER, 'b', undefined, 10, sharedId)

    const rowA = await a.registry.getBucket(ra.bucketId)
    const rowB = await b.registry.getBucket(rb.bucketId)
    // Same logical id, but two DIFFERENT real buckets — no collision, no adoption.
    expect(rowA!.realBucketName).to.not.equal(rowB!.realBucketName)
    // Both real buckets exist in the shared RGW; neither create deleted or re-quota'd the other.
    expect(sharedRgw.existingBuckets.has(rowA!.realBucketName as string)).to.equal(true)
    expect(sharedRgw.existingBuckets.has(rowB!.realBucketName as string)).to.equal(true)
    expect(sharedRgw.existingBuckets.size).to.equal(2)
  })

  it('deleteBucket is idempotent when the real bucket is already gone (NoSuchBucket)', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    // Simulate a retried teardown: the real bucket (and its objects) are already gone.
    client.listError = { name: 'NoSuchBucket' }
    const ok = await backend.deleteBucket(bucketId)
    expect(ok).to.equal(true)
    expect(await registry.getBucket(bucketId)).to.equal(null)
  })

  // The layout guard reads the persisted per-bucket marker (row.realBucketName), not an S3 probe.
  const SEED_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' // the id seedBucket uses
  const SECOND_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'

  it('realBucket mode: starts when every row has a marker matching the current prefix', async () => {
    const { backend, registry } = makeRealBucketBackend()
    await seedBucket(registry, OWNER, [], REAL(SEED_ID))
    await (backend as any).verifyLayoutForMode() // resolves, no throw
  })

  it('realBucket mode: refuses when a row has no marker (prefix-created data)', async () => {
    const { backend, registry } = makeRealBucketBackend()
    await seedBucket(registry, OWNER, [], null) // prefix-created row (null marker)
    let threw = false
    try {
      await (backend as any).verifyLayoutForMode()
    } catch (e: any) {
      threw = true
      expect(e.message).to.match(/prefix|orphaning/i)
    }
    expect(threw).to.equal(true)
  })

  it('realBucket mode: tolerates a marker that does not match the current prefix (names are read, not derived)', async () => {
    // Real bucket names are READ from the marker, not derived from the id + prefix, so a later
    // realBucketPrefix change does NOT strand existing buckets (their ops still target the stored name).
    // Startup proceeds; the prefix only governs the random name of NEW buckets.
    const { backend, registry } = makeRealBucketBackend()
    await seedBucket(registry, OWNER, [], `old-prefix-${SEED_ID}`)
    await (backend as any).verifyLayoutForMode() // resolves, no throw
  })

  it('realBucket mode: checks EVERY row, not just the first', async () => {
    const { backend, registry } = makeRealBucketBackend()
    await seedBucket(registry, OWNER, [], REAL(SEED_ID)) // first row consistent
    await registry.upsertBucket(SECOND_ID, OWNER, '[]', null, 1, null, null, null, null) // second: no marker
    let threw = false
    try {
      await (backend as any).verifyLayoutForMode()
    } catch (e: any) {
      threw = true
      expect(e.message).to.contain(SECOND_ID)
    }
    expect(threw).to.equal(true)
  })

  it('prefix mode: starts when rows have no marker', async () => {
    const { backend, registry } = makeBackend()
    await seedBucket(registry, OWNER, [], null)
    await (backend as any).verifyLayoutForMode() // resolves, no throw
  })

  it('prefix mode: refuses when a row has a marker (realBucket-created data)', async () => {
    const { backend, registry } = makeBackend()
    await seedBucket(registry, OWNER, [], REAL(SEED_ID))
    let threw = false
    try {
      await (backend as any).verifyLayoutForMode()
    } catch (e: any) {
      threw = true
      expect(e.message).to.match(/realBucket|stranding/i)
    }
    expect(threw).to.equal(true)
  })

  it('deleteBucket canonicalizes an uppercase id so storage and registry stay in sync', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry) // registry row keyed by the lowercase UUID
    const ok = await backend.deleteBucket(bucketId.toUpperCase())
    expect(ok).to.equal(true)
    // the (lowercased) real bucket was removed AND the registry row is gone
    expect(client.lastOfType('DeleteBucketCommand')?.input.Bucket).to.equal(
      REAL(bucketId)
    )
    expect(await registry.getBucket(bucketId)).to.equal(null)
  })

  it('file ops target the per-bucket real bucket with the bare fileName as key', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    await backend.getFileInfo(bucketId, FILE, OWNER)
    const head = client.lastOfType('HeadObjectCommand')
    expect(head?.input.Bucket).to.equal(REAL(bucketId))
    expect(head?.input.Key).to.equal(FILE)
  })

  it('mount remote points at the real bucket root', async () => {
    const { backend, registry } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry, OWNER, [{ '8996': ['0xabc'] }])
    const mount = await backend.getDockerBucketMountObject(bucketId, OWNER, 'ro')
    expect(mount.VolumeOptions?.DriverConfig?.Options?.remote).to.equal(
      `:s3:${REAL(bucketId)}`
    )
  })

  it('deleteBucket empties and removes the real bucket and the registry row', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    const ok = await backend.deleteBucket(bucketId)
    expect(ok).to.equal(true)
    expect(client.lastOfType('ListObjectsV2Command')?.input.Bucket).to.equal(
      REAL(bucketId)
    )
    expect(client.lastOfType('DeleteBucketCommand')?.input.Bucket).to.equal(
      REAL(bucketId)
    )
    expect(await registry.getBucket(bucketId)).to.equal(null)
  })

  it('setBucketQuota forwards to the RGW admin client', async () => {
    const { backend, registry, admin } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    await backend.setBucketQuota(bucketId, 5 * GiB)
    const last = admin.calls[admin.calls.length - 1]
    expect(last.bucket).to.equal(REAL(bucketId))
    expect(last.bytes).to.equal(5 * GiB)
  })

  it('setBucketQuota rejects a non-positive size (0 would lock the bucket)', async () => {
    const { backend, registry, admin } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    for (const bad of [0, -1, Number.NaN]) {
      let threw = false
      try {
        await backend.setBucketQuota(bucketId, bad)
      } catch {
        threw = true
      }
      expect(threw, `size ${bad} must be rejected`).to.equal(true)
    }
    expect(admin.calls).to.have.length(0) // never forwarded to the admin client
  })

  // ---- #19 / #25 / S3:621 / S3:631 : quarantine + fail-closed reconcile regression tests ----

  it('reconcile quarantines a bucket whose quota apply fails, and uploadFile then REFUSES it (#19)', async () => {
    const { backend, registry, admin } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry, OWNER, [], REAL('x'))
    // RGW rejects the per-bucket quota apply → that bucket must be quarantined, not left uncapped.
    admin.setBucketQuota = async () => {
      throw new Error('RGW admin down')
    }
    await backend.reconcileQuotas()
    expect(backend.getQuarantinedBuckets()).to.include(bucketId)
    // A write to the quarantined (uncapped) bucket is refused BEFORE any S3 call.
    let err: any
    try {
      await backend.uploadFile(bucketId, FILE, Readable.from(Buffer.from('x')), OWNER)
    } catch (e) {
      err = e
    }
    expect(err).to.be.instanceOf(PersistentStorageQuotaExceededError)
  })

  it('a successful setBucketQuota clears the quarantine so a paid upgrade restores writes (S3:621)', async () => {
    const { backend, registry, admin } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry, OWNER, [], REAL('x'))
    admin.setBucketQuota = async () => {
      throw new Error('RGW admin down')
    }
    await backend.reconcileQuotas()
    expect(backend.getQuarantinedBuckets()).to.include(bucketId)
    // RGW recovers; a paid upgrade applies the cap directly. That success MUST lift the quarantine
    // immediately — not leave the paid bucket upload-blocked until the next reconcile / a restart.
    admin.setBucketQuota = async () => {}
    await backend.setBucketQuota(bucketId, 5 * GiB)
    expect(backend.getQuarantinedBuckets()).to.not.include(bucketId)
  })

  it('a later successful reconcile clears a prior quarantine', async () => {
    const { backend, registry, admin } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry, OWNER, [], REAL('x'))
    let fail = true
    admin.setBucketQuota = async () => {
      if (fail) throw new Error('RGW admin down')
    }
    await backend.reconcileQuotas()
    expect(backend.getQuarantinedBuckets()).to.include(bucketId)
    fail = false
    await backend.reconcileQuotas()
    expect(backend.getQuarantinedBuckets()).to.not.include(bucketId)
  })

  it('reconcile FAILS CLOSED (throws) when buckets cannot be listed (S3:631)', async () => {
    const { backend, registry } = makeRealBucketBackend()
    // Cannot enumerate → cannot prove any paid bucket is capped → must throw so startup refuses.
    registry.listAllBuckets = async () => {
      throw new Error('registry read failed')
    }
    let threw = false
    try {
      await backend.reconcileQuotas()
    } catch {
      threw = true
    }
    expect(
      threw,
      'reconcile must throw on a listing failure in realBucket mode'
    ).to.equal(true)
  })

  it('maps RGW TooManyBuckets to a clear bucket-limit error (and leaves no registry row)', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    client.createBucketError = { name: 'TooManyBuckets' }
    let msg = ''
    try {
      await backend.createNewBucket([], OWNER)
    } catch (e: any) {
      msg = e.message
    }
    expect(msg).to.match(/bucket limit|max_buckets/i)
    expect(await registry.listAllBuckets()).to.have.length(0)
  })

  it('deleteBucket surfaces a partial delete failure (DeleteObjects Errors)', async () => {
    const { backend, registry, client } = makeRealBucketBackend()
    const bucketId = await seedBucket(registry)
    client.listContents = [{ Key: 'f1', Size: 1, LastModified: new Date() }]
    client.deleteObjectsErrors = [{ Key: 'f1' }]
    let threw = false
    try {
      await backend.deleteBucket(bucketId)
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)
    // the row is NOT removed, because teardown failed before dbDeleteBucket
    expect(await registry.getBucket(bucketId)).to.not.equal(null)
  })

  it('refuses to construct without admin credentials', () => {
    expect(
      () =>
        new PersistentStorageS3(
          makeRealBucketNode({ adminCreds: false }),
          new MemoryBucketRegistry()
        )
    ).to.throw(/adminAccessKeyId/i)
  })

  it('prefix mode is unaffected: no bucket create, keys keep the prefix', async () => {
    const { backend, registry, client } = makeBackend()
    await backend.createNewBucket([], OWNER, 'lbl')
    expect(client.lastOfType('CreateBucketCommand')).to.equal(undefined)
    const bucketId = await seedBucket(registry)
    await backend.getFileInfo(bucketId, FILE, OWNER)
    const head = client.lastOfType('HeadObjectCommand')
    expect(head?.input.Bucket).to.equal('ocean-node-ps')
    expect(head?.input.Key).to.contain(`buckets/${bucketId}/${FILE}`)
  })
})
