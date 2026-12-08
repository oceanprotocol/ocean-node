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
import {
  PersistentStorageS3,
  PersistentStorageS3MountNotSupportedError
} from '../../components/persistentStorage/PersistentStorageS3.js'
import { PersistentStorageAccessDeniedError } from '../../components/persistentStorage/PersistentStorageFactory.js'
import { PersistentStorageConfigSchema } from '../../utils/config/schemas.js'

// In-memory BucketRegistry so the backend's registry layer runs for real without a DB.
class MemoryBucketRegistry implements BucketRegistry {
  private rows = new Map<string, BucketRow>()
  async upsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    createdAt: number,
    label: string | null
  ): Promise<void> {
    const existing = this.rows.get(bucketId)
    if (existing) {
      existing.accessListJson = accessListJson
      return
    }
    this.rows.set(bucketId, { bucketId, owner, accessListJson, createdAt, label })
  }

  async getBucket(bucketId: string): Promise<BucketRow | null> {
    return this.rows.get(bucketId) ?? null
  }

  async listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.owner === owner)
      .sort((a, b) => a.createdAt - b.createdAt)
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
}

// Records the last command the backend sent, and returns canned responses by command name.
type SentCommand = { name: string; input: any }
class MockS3Client {
  public sent: SentCommand[] = []
  public object: { body: string; lastModified: Date } = {
    body: 'hello-persistent-s3',
    lastModified: new Date('2024-01-02T03:04:05.000Z')
  }

  public listContents: Array<{ Key: string; Size: number; LastModified: Date }> = []

  async send(command: any): Promise<any> {
    const { name } = command.constructor
    this.sent.push({ name, input: command.input })
    switch (name) {
      case 'HeadBucketCommand':
        return {}
      case 'HeadObjectCommand':
        return {
          ContentLength: Buffer.byteLength(this.object.body),
          LastModified: this.object.lastModified
        }
      case 'GetObjectCommand': {
        const range: string | undefined = command.input.Range
        let { body } = this.object
        if (range) {
          const start = parseInt(range.replace('bytes=', '').split('-')[0], 10)
          body = body.slice(start)
        }
        return {
          Body: Readable.from(Buffer.from(body)),
          $metadata: { httpStatusCode: range ? 206 : 200 }
        }
      }
      case 'ListObjectsV2Command':
        return { Contents: this.listContents, IsTruncated: false }
      case 'DeleteObjectCommand':
        return {}
      default:
        throw new Error(`Unexpected command in mock: ${name}`)
    }
  }

  lastOfType(name: string): SentCommand | undefined {
    return [...this.sent].reverse().find((c) => c.name === name)
  }
}

function makeBackend(opts?: { allowBucketSharing?: boolean; objectKey?: string }): {
  backend: PersistentStorageS3
  registry: MemoryBucketRegistry
  client: MockS3Client
} {
  const registry = new MemoryBucketRegistry()
  const fakeNode = {
    getConfig: () => ({
      allowedPrivateUrlRanges: [] as string[],
      persistentStorage: {
        enabled: true,
        type: 's3',
        accessLists: [] as AccessList[],
        allowBucketSharing: opts?.allowBucketSharing ?? false,
        options: {
          endpoint: 'https://s3.example.com',
          bucket: 'ocean-node-ps',
          objectKey: opts?.objectKey,
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          forcePathStyle: true
        }
      }
    })
  } as unknown as OceanNode

  const backend = new PersistentStorageS3(fakeNode, registry)
  const client = new MockS3Client()
  // Bypass the real init()/HeadBucket network call and inject the mock client.
  ;(backend as any).initialized = true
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
  accessList: AccessList[] = []
): Promise<string> {
  const bucketId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  await registry.upsertBucket(
    bucketId,
    owner,
    JSON.stringify(accessList),
    Math.floor(Date.now() / 1000),
    'label'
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

  describe('compute mount methods (Phase 3, not implemented)', () => {
    it('getDockerMountObject throws MountNotSupported', async () => {
      const { backend } = makeBackend()
      try {
        await backend.getDockerMountObject('b', 'f', OWNER)
        expect.fail('should have thrown')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageS3MountNotSupportedError)
      }
    })

    it('getDockerOutputMountObject throws MountNotSupported', async () => {
      const { backend } = makeBackend()
      try {
        await backend.getDockerOutputMountObject('b', OWNER)
        expect.fail('should have thrown')
      } catch (e) {
        expect(e).to.be.instanceOf(PersistentStorageS3MountNotSupportedError)
      }
    })
  })
})
