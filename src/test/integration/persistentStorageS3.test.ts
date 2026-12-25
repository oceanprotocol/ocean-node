/**
 * PersistentStorageS3 integration tests against a live S3-compatible endpoint
 * (Ceph RGW, MinIO, or AWS S3).
 *
 * Unlike the mocked unit suite (`src/test/unit/persistentStorageS3.test.ts`), this exercises the
 * real AWS SDK against a running object store: HeadBucket init, the streaming multipart Upload,
 * ListObjectsV2 pagination/prefixing, Range reads, checksum streaming and delete — i.e. the file
 * bytes actually travel to and from the server. It therefore validates behaviour a mock cannot:
 * the real 404/416 error shapes, the prefix isolation between logical buckets, and that the
 * multipart Upload path completes against a real endpoint.
 *
 * Prerequisites (same endpoint used by `storage/s3Storage.test.ts`):
 * - An S3-compatible endpoint reachable at S3_TEST_ENDPOINT (default: http://172.15.0.7:7480).
 * - Credentials + a real bucket to store objects in:
 *   - S3_TEST_ENDPOINT          (optional, default http://172.15.0.7:7480)
 *   - S3_TEST_ACCESS_KEY_ID     (optional, default ocean123)
 *   - S3_TEST_SECRET_ACCESS_KEY (optional, default ocean123secret)
 *   - S3_TEST_BUCKET            (optional, default testbucket)
 *
 * The suite creates the real bucket if missing and stores every object under a unique per-run key
 * prefix, which it sweeps clean in after(). If the endpoint is unreachable or auth fails during
 * setup, the whole suite is skipped (it never fails a run that simply has no S3 available).
 */

/* eslint-disable require-await -- in-memory test double implements an async interface synchronously */
import { expect } from 'chai'
import { Readable } from 'stream'
import { createHash, randomUUID } from 'crypto'
import { Wallet, getAddress } from 'ethers'
import ipaddr from 'ipaddr.js'

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client
} from '@aws-sdk/client-s3'

import type { OceanNode } from '../../OceanNode.js'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import type { AccessList } from '../../@types/AccessList.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'
import { PersistentStorageS3 } from '../../components/persistentStorage/PersistentStorageS3.js'
import { PersistentStorageAccessDeniedError } from '../../components/persistentStorage/PersistentStorageFactory.js'
import { DEFAULT_TEST_TIMEOUT } from '../utils/utils.js'

const S3_TEST_ENDPOINT = process.env.S3_TEST_ENDPOINT || 'http://172.15.0.7:7480'
const S3_TEST_ACCESS_KEY_ID = process.env.S3_TEST_ACCESS_KEY_ID || 'ocean123'
const S3_TEST_SECRET_ACCESS_KEY =
  process.env.S3_TEST_SECRET_ACCESS_KEY || 'ocean123secret'
const S3_TEST_BUCKET = process.env.S3_TEST_BUCKET || 'testbucket'

// Every object this run writes lives under this prefix, so after() can sweep only its own keys and
// never touch unrelated objects in a shared test bucket.
const RUN_PREFIX = `ps-it-${Date.now()}`

function canRunS3Tests(): boolean {
  return Boolean(S3_TEST_ACCESS_KEY_ID && S3_TEST_SECRET_ACCESS_KEY && S3_TEST_BUCKET)
}

function createTestS3Client(): S3Client {
  return new S3Client({
    endpoint: S3_TEST_ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: S3_TEST_ACCESS_KEY_ID,
      secretAccessKey: S3_TEST_SECRET_ACCESS_KEY
    }
  })
}

/**
 * The S3 backend SSRF-checks its endpoint in the constructor, so a private/LAN test endpoint
 * (e.g. Ceph RGW on 172.15.0.7, MinIO on localhost) must be allow-listed. Allow the endpoint's own
 * host when it is an IP literal, plus the common private/docker ranges, so the suite runs wherever
 * the operator points S3_TEST_ENDPOINT.
 */
function allowedRangesForEndpoint(endpoint: string): string[] {
  const ranges = [
    '172.15.0.0/16',
    '172.16.0.0/12',
    '10.0.0.0/8',
    '192.168.0.0/16',
    '127.0.0.0/8'
  ]
  try {
    const host = new URL(endpoint).hostname
    if (ipaddr.isValid(host)) ranges.unshift(host)
  } catch {
    // non-URL endpoint: fall back to the default ranges
  }
  return ranges
}

// In-memory BucketRegistry: the registry layer runs for real (ownership/ACL), the file bytes go to
// the live S3 endpoint. The DB/blockchain machinery is irrelevant to the S3 I/O under test.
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

function makeNode(): OceanNode {
  const config = {
    allowedPrivateUrlRanges: allowedRangesForEndpoint(S3_TEST_ENDPOINT),
    persistentStorage: {
      enabled: true,
      type: 's3',
      accessLists: [] as AccessList[],
      allowBucketSharing: false,
      options: {
        endpoint: S3_TEST_ENDPOINT,
        bucket: S3_TEST_BUCKET,
        // unique per-run prefix inside the real bucket; keeps logical buckets at
        // <RUN_PREFIX>/buckets/<bucketId>/<file>
        objectKey: RUN_PREFIX,
        accessKeyId: S3_TEST_ACCESS_KEY_ID,
        secretAccessKey: S3_TEST_SECRET_ACCESS_KEY,
        forcePathStyle: true
      }
    }
  } as unknown as OceanNodeConfig
  return { getConfig: () => config } as unknown as OceanNode
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as Readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('PersistentStorageS3 integration (live S3 endpoint)', function () {
  this.timeout(DEFAULT_TEST_TIMEOUT)

  let s3Client: S3Client
  let registry: MemoryBucketRegistry
  let backend: PersistentStorageS3
  let owner: string

  before(async function () {
    if (!canRunS3Tests()) {
      this.skip()
      return
    }
    s3Client = createTestS3Client()

    // Prefer a pre-provisioned bucket: HeadBucket first, so credentials that can read/write but
    // NOT create buckets still run the suite. Only attempt CreateBucket when the bucket is missing.
    let bucketExists = false
    try {
      await s3Client.send(new HeadBucketCommand({ Bucket: S3_TEST_BUCKET }))
      bucketExists = true
    } catch (err: any) {
      const status = err.$metadata?.httpStatusCode
      const missing =
        status === 404 || err.name === 'NotFound' || err.name === 'NoSuchBucket'
      if (!missing) {
        // Not a "missing bucket" answer → endpoint unreachable / auth failure: no usable S3, skip.
        this.skip()
        return
      }
    }
    if (!bucketExists) {
      // Bucket missing: try to create it. If the credentials cannot create buckets, skip.
      try {
        await s3Client.send(new CreateBucketCommand({ Bucket: S3_TEST_BUCKET }))
      } catch (err: any) {
        const alreadyExists =
          err.name === 'BucketAlreadyExists' ||
          err.Code === 'BucketAlreadyExists' ||
          err.Code === 'BucketAlreadyOwnedByYou' ||
          err.$metadata?.httpStatusCode === 409
        if (!alreadyExists) {
          this.skip()
          return
        }
      }
    }

    owner = getAddress(Wallet.createRandom().address)
    registry = new MemoryBucketRegistry()
    backend = new PersistentStorageS3(makeNode(), registry)

    // init() does a real HeadBucket; if it fails the endpoint is not usable → skip the suite.
    try {
      await backend.init()
    } catch {
      this.skip()
    }
  })

  after(async function () {
    if (!s3Client) return
    // Sweep every object this run created under RUN_PREFIX; leave the rest of the bucket untouched.
    try {
      let continuationToken: string | undefined
      do {
        const resp = await s3Client.send(
          new ListObjectsV2Command({
            Bucket: S3_TEST_BUCKET,
            Prefix: `${RUN_PREFIX}/`,
            ContinuationToken: continuationToken
          })
        )
        for (const obj of resp.Contents ?? []) {
          if (obj.Key) {
            await s3Client.send(
              new DeleteObjectCommand({ Bucket: S3_TEST_BUCKET, Key: obj.Key })
            )
          }
        }
        continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined
      } while (continuationToken)
    } catch {
      // ignore cleanup errors
    }
    s3Client.destroy()
  })

  it('createNewBucket registers a bucket owned by the caller', async function () {
    const {
      bucketId,
      owner: bucketOwner,
      label
    } = await backend.createNewBucket([], owner)
    expect(bucketId).to.be.a('string')
    expect(getAddress(bucketOwner)).to.equal(owner)
    expect(label).to.be.a('string')
    expect(label!.length).to.be.greaterThan(0)
    const row = await registry.getBucket(bucketId)
    expect(row).to.not.equal(null)
    expect(getAddress(row!.owner)).to.equal(owner)
  })

  it('upload → list → getFileInfo → checksum → download roundtrip', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    const fileName = 'roundtrip.txt'
    const body = Buffer.from('persistent-storage s3 integration roundtrip body')

    const uploaded = await backend.uploadFile(
      bucketId,
      fileName,
      Readable.from(body),
      owner
    )
    expect(uploaded.name).to.equal(fileName)
    expect(uploaded.size).to.equal(body.length)

    const files = await backend.listFiles(bucketId, owner)
    const entry = files.find((f) => f.name === fileName)
    expect(entry, 'uploaded file should appear in listing').to.not.equal(undefined)
    expect(entry!.size).to.equal(body.length)

    const info = await backend.getFileInfo(bucketId, fileName, owner)
    expect(info.size).to.equal(body.length)
    expect(info.lastModified).to.be.a('number').and.greaterThan(0)

    const expectedChecksum = createHash('sha256').update(body).digest('hex')
    const checksum = await backend.getFileChecksum(bucketId, fileName, owner)
    expect(checksum).to.equal(expectedChecksum)

    const full = await drain(await backend.getReadableStream(bucketId, fileName, owner))
    expect(full.equals(body)).to.equal(true)
  })

  it('getReadableStream honours a byte offset (Range read)', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    const fileName = 'ranged.bin'
    const body = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    await backend.uploadFile(bucketId, fileName, Readable.from(body), owner)

    const offset = 10
    const partial = await drain(
      await backend.getReadableStream(bucketId, fileName, owner, offset)
    )
    expect(partial.toString()).to.equal(body.subarray(offset).toString())
  })

  it('getReadableStream past EOF maps to "not satisfiable" (416)', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    const fileName = 'short.bin'
    const body = Buffer.from('tiny')
    await backend.uploadFile(bucketId, fileName, Readable.from(body), owner)

    try {
      const stream = await backend.getReadableStream(
        bucketId,
        fileName,
        owner,
        body.length + 100
      )
      // Some servers defer the 416 to the body read; drain to surface it either way.
      await drain(stream)
      expect.fail('expected a range error for an offset past EOF')
    } catch (err: any) {
      expect(err.message.toLowerCase()).to.contain('not satisfiable')
    }
  })

  it('deleteFile removes the object; a second delete reports not found', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    const fileName = 'to-delete.txt'
    await backend.uploadFile(bucketId, fileName, Readable.from(Buffer.from('x')), owner)

    await backend.deleteFile(bucketId, fileName, owner)

    const files = await backend.listFiles(bucketId, owner)
    expect(files.find((f) => f.name === fileName)).to.equal(undefined)

    // Capture the error OUTSIDE the catch: an in-try expect.fail would be caught here and its
    // AssertionError message ("...not found") would satisfy the substring check, so a silent
    // success (no throw) would pass. Asserting a real error was caught closes that hole.
    let caught: any
    try {
      await backend.deleteFile(bucketId, fileName, owner)
    } catch (err: any) {
      caught = err
    }
    expect(caught, 'expected delete of a missing file to throw').to.be.an('error')
    expect(caught.message.toLowerCase()).to.contain('not found')
  })

  it('getFileInfo on a missing file maps to not found (real 404 shape)', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    let caught: any
    try {
      await backend.getFileInfo(bucketId, 'does-not-exist.txt', owner)
    } catch (err: any) {
      caught = err
    }
    expect(caught, 'expected getFileInfo on a missing file to throw').to.be.an('error')
    expect(caught.message.toLowerCase()).to.contain('not found')
  })

  it('logical buckets are isolated by key prefix', async function () {
    const a = await backend.createNewBucket([], owner)
    const b = await backend.createNewBucket([], owner)
    await backend.uploadFile(a.bucketId, 'a.txt', Readable.from(Buffer.from('A')), owner)
    await backend.uploadFile(b.bucketId, 'b.txt', Readable.from(Buffer.from('B')), owner)

    const aFiles = await backend.listFiles(a.bucketId, owner)
    const bFiles = await backend.listFiles(b.bucketId, owner)
    expect(aFiles.map((f) => f.name)).to.deep.equal(['a.txt'])
    expect(bFiles.map((f) => f.name)).to.deep.equal(['b.txt'])
  })

  it('listFiles on a fresh bucket is empty', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    const files = await backend.listFiles(bucketId, owner)
    expect(files).to.be.an('array').with.lengthOf(0)
  })

  it('rejects a non-owner, non-allow-listed consumer', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    await backend.uploadFile(
      bucketId,
      'owned.txt',
      Readable.from(Buffer.from('x')),
      owner
    )
    const stranger = getAddress(Wallet.createRandom().address)
    try {
      await backend.listFiles(bucketId, stranger)
      expect.fail('expected access to be denied for a stranger')
    } catch (err: any) {
      expect(err).to.be.instanceOf(PersistentStorageAccessDeniedError)
    }
  })

  it('operations on an unregistered bucket are rejected', async function () {
    // Capture the error OUTSIDE the catch: an in-try expect.fail would be caught here and, as an
    // AssertionError whose message need not contain "not found", could mask a silent success.
    let caught: any
    try {
      await backend.listFiles(randomUUID(), owner)
    } catch (err: any) {
      caught = err
    }
    expect(caught, 'expected a not-found error for an unregistered bucket').to.be.an(
      'error'
    )
    expect(caught.message.toLowerCase()).to.contain('not found')
  })

  it('streams a multipart upload (>16MB) through to a correct checksum', async function () {
    // The backend uses a 16MB multipart part size; a 20MB body forces the real CreateMultipartUpload
    // → UploadPart → CompleteMultipartUpload path (a single PutObject would not exercise it).
    const { bucketId } = await backend.createNewBucket([], owner)
    const fileName = 'large.bin'
    const size = 20 * 1024 * 1024
    const body = Buffer.alloc(size)
    for (let i = 0; i < size; i += 4096) body.writeUInt32BE(i, i)

    const uploaded = await backend.uploadFile(
      bucketId,
      fileName,
      Readable.from(body),
      owner
    )
    expect(uploaded.size).to.equal(size)

    const checksum = await backend.getFileChecksum(bucketId, fileName, owner)
    expect(checksum).to.equal(createHash('sha256').update(body).digest('hex'))
  })

  it('compute-mount methods return rclone volume mounts (Phase 3)', async function () {
    const { bucketId } = await backend.createNewBucket([], owner)
    await backend.uploadFile(bucketId, 'm.txt', Readable.from(Buffer.from('x')), owner)

    const inMount = await backend.getDockerMountObject(bucketId, 'm.txt', owner)
    expect(inMount.Type).to.equal('volume')
    expect(inMount.ReadOnly).to.equal(true)
    expect(inMount.Target).to.equal(`/data/persistentStorage/${bucketId}`)
    const inDriver = inMount.VolumeOptions?.DriverConfig
    expect(inDriver?.Name).to.be.a('string').and.not.equal('')
    expect(inDriver?.Options?.remote).to.contain(`/buckets/${bucketId}`)
    expect(inDriver?.Options?.['s3-endpoint']).to.equal(S3_TEST_ENDPOINT)

    const outMount = await backend.getDockerOutputMountObject(bucketId, owner)
    expect(outMount.Type).to.equal('volume')
    expect(outMount.ReadOnly).to.equal(false)
    expect(outMount.Target).to.equal('/data/outputs')

    // input mount of a missing file is rejected
    try {
      await backend.getDockerMountObject(bucketId, 'nope.txt', owner)
      expect.fail('expected a missing input file to be rejected')
    } catch (err: any) {
      expect(err.message.toLowerCase()).to.contain('not found')
    }
  })
})
