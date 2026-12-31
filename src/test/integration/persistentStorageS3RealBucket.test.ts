/**
 * PersistentStorageS3 `realBucket` (Ceph RGW) integration tests against a live RGW.
 *
 * Unlike the mocked unit suite, this exercises the real RGW **Admin Ops API** (hard per-bucket quota)
 * together with the real S3 data path, so it validates what a mock cannot:
 *  - the hand-rolled SigV4 Admin Ops request is actually ACCEPTED by RGW (not merely well-formed),
 *  - the quota is applied with the **correct units** (read back `bucket_quota.max_size` == the bytes set),
 *  - each logical bucket is its own real bucket (neighbour isolation), and
 *  - a wrong admin credential fails CLOSED at init (the admin probe).
 *
 * Barge already ships a single-node Ceph RGW (compose-files/storage.yml): S3 + Admin Ops on port 7480,
 * system user `.admin` with keys `ocean123` / `ocean123secret`. Defaults below point there; override via
 * env for another cluster. If RGW is unreachable, the credentials are rejected, or the admin user is not
 * authorised for Admin Ops, the whole suite is SKIPPED (it never fails a run that simply has no RGW).
 *
 * Env:
 *   - S3_TEST_ENDPOINT             (default http://172.15.0.7:7480)
 *   - S3_TEST_ACCESS_KEY_ID        (default ocean123)        — data creds (own the buckets)
 *   - S3_TEST_SECRET_ACCESS_KEY    (default ocean123secret)
 *   - RGW_ADMIN_ENDPOINT           (default = S3_TEST_ENDPOINT)
 *   - RGW_ADMIN_ACCESS_KEY_ID      (default = S3_TEST_ACCESS_KEY_ID)   — Admin Ops creds
 *   - RGW_ADMIN_SECRET_ACCESS_KEY  (default = S3_TEST_SECRET_ACCESS_KEY)
 *   - RGW_BUCKET_OWNER_UID         (default .admin)          — uid that owns the data buckets
 *
 * NOTE on enforcement: RGW checks bucket quota against cached usage stats (`rgw_bucket_quota_ttl`,
 * default ~600s), so a write that pushes a bucket over quota is only refused once stats catch up. That
 * makes a live "exceed → rejected" assertion non-deterministic in CI, so this suite verifies the quota
 * is SET correctly (read-back) rather than timing out waiting for eventual enforcement.
 */

/* eslint-disable require-await -- in-memory test double implements an async interface synchronously */
import { expect } from 'chai'
import { Readable } from 'stream'
import { Wallet, getAddress } from 'ethers'
import ipaddr from 'ipaddr.js'

import {
  DeleteBucketCommand,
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
import { RgwAdminHttpClient } from '../../components/persistentStorage/rgwAdminClient.js'
import { createSafeHttpAgents } from '../../utils/safeUrl.js'
import { DEFAULT_TEST_TIMEOUT } from '../utils/utils.js'

const S3_TEST_ENDPOINT = process.env.S3_TEST_ENDPOINT || 'http://172.15.0.7:7480'
const S3_TEST_ACCESS_KEY_ID = process.env.S3_TEST_ACCESS_KEY_ID || 'ocean123'
const S3_TEST_SECRET_ACCESS_KEY =
  process.env.S3_TEST_SECRET_ACCESS_KEY || 'ocean123secret'
const RGW_ADMIN_ENDPOINT = process.env.RGW_ADMIN_ENDPOINT || S3_TEST_ENDPOINT
const RGW_ADMIN_ACCESS_KEY_ID =
  process.env.RGW_ADMIN_ACCESS_KEY_ID || S3_TEST_ACCESS_KEY_ID
const RGW_ADMIN_SECRET_ACCESS_KEY =
  process.env.RGW_ADMIN_SECRET_ACCESS_KEY || S3_TEST_SECRET_ACCESS_KEY
const RGW_BUCKET_OWNER_UID = process.env.RGW_BUCKET_OWNER_UID || '.admin'

// Node-defined per-bucket hard quota applied at create (must be > 0 in realBucket mode).
const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024 // 1 GiB

function allowedRangesForEndpoint(...endpoints: string[]): string[] {
  const ranges = [
    '172.15.0.0/16',
    '172.16.0.0/12',
    '10.0.0.0/8',
    '192.168.0.0/16',
    '127.0.0.0/8'
  ]
  for (const endpoint of endpoints) {
    try {
      const host = new URL(endpoint).hostname
      if (ipaddr.isValid(host) && !ranges.includes(host)) ranges.unshift(host)
    } catch {
      // non-URL endpoint: fall back to the default ranges
    }
  }
  return ranges
}

// In-memory BucketRegistry: ownership/ACL run for real; the bytes + quota go to the live RGW.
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
      // Persist the real bucket name the backend supplies (random, not derived). createNewBucket routes
      // through dbInsertBucketIfAbsent, which falls back to this upsert when the registry omits the
      // conflict-safe insert (safe here: single process) — so dropping it would strand the marker and
      // make realBucketOf() throw, leaving the real bucket uncleaned.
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
    return 0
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

  updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null,
    sizeGB?: number | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return Promise.resolve(false)
    row.expiresAt = expiresAt
    row.paymentJson = paymentJson
    if (sizeGB !== undefined) row.sizeGB = sizeGB
    return Promise.resolve(true)
  }

  listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    return Promise.resolve(
      [...this.rows.values()].filter(
        (r) => r.expiresAt !== null && r.expiresAt !== undefined && r.expiresAt < cutoffMs
      )
    )
  }

  listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    return Promise.resolve(
      [...this.rows.values()].filter(
        (r) =>
          (r.expiresAt === null || r.expiresAt === undefined) &&
          r.sizeGB !== null &&
          r.sizeGB !== undefined &&
          r.sizeGB > minSizeGB &&
          r.createdAt < createdBeforeSeconds
      )
    )
  }
}

function makeNode(opts?: { adminSecret?: string; quotaBytes?: number }): OceanNode {
  const config = {
    allowedPrivateUrlRanges: allowedRangesForEndpoint(
      S3_TEST_ENDPOINT,
      RGW_ADMIN_ENDPOINT
    ),
    persistentStorage: {
      enabled: true,
      type: 's3',
      accessLists: [] as AccessList[],
      allowBucketSharing: false,
      maxBucketSizeBytes: opts?.quotaBytes ?? DEFAULT_QUOTA_BYTES,
      options: {
        endpoint: S3_TEST_ENDPOINT,
        bucket: 'unused-in-realbucket-mode',
        accessKeyId: S3_TEST_ACCESS_KEY_ID,
        secretAccessKey: S3_TEST_SECRET_ACCESS_KEY,
        forcePathStyle: true,
        mode: 'realBucket',
        adminEndpoint: RGW_ADMIN_ENDPOINT,
        adminPath: 'admin',
        adminAccessKeyId: RGW_ADMIN_ACCESS_KEY_ID,
        adminSecretAccessKey: opts?.adminSecret ?? RGW_ADMIN_SECRET_ACCESS_KEY,
        bucketOwnerUid: RGW_BUCKET_OWNER_UID
      }
    }
  } as unknown as OceanNodeConfig
  return { getConfig: () => config } as unknown as OceanNode
}

function makeDataClient(): S3Client {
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

function makeAdminClient(): RgwAdminHttpClient {
  const { httpAgent, httpsAgent } = createSafeHttpAgents(
    allowedRangesForEndpoint(RGW_ADMIN_ENDPOINT)
  )
  return new RgwAdminHttpClient({
    endpoint: RGW_ADMIN_ENDPOINT,
    adminPath: 'admin',
    accessKeyId: RGW_ADMIN_ACCESS_KEY_ID,
    secretAccessKey: RGW_ADMIN_SECRET_ACCESS_KEY,
    region: 'us-east-1',
    httpAgent,
    httpsAgent
  })
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as Readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function bucketExists(client: S3Client, name: string): Promise<boolean> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: name }))
    return true
  } catch (e: any) {
    const status = e?.$metadata?.httpStatusCode
    if (status === 404 || e?.name === 'NotFound' || e?.name === 'NoSuchBucket') {
      return false
    }
    throw e
  }
}

describe('PersistentStorageS3 realBucket integration (live Ceph RGW + Admin Ops)', function () {
  this.timeout(DEFAULT_TEST_TIMEOUT)

  let dataClient: S3Client
  let registry: MemoryBucketRegistry
  let backend: PersistentStorageS3
  let owner: string
  // Real bucket names created during the run, swept in after().
  const created = new Set<string>()

  before(async function () {
    dataClient = makeDataClient()
    registry = new MemoryBucketRegistry()
    owner = getAddress(Wallet.createRandom().address)
    try {
      backend = new PersistentStorageS3(makeNode(), registry)
      // init() probes data creds (ListBuckets) AND admin creds (checkAccess). Any failure — RGW
      // unreachable, bad creds, or admin user not authorised for Admin Ops — means no usable
      // realBucket environment, so skip the whole suite rather than fail.
      await backend.init()
    } catch {
      this.skip()
    }
  })

  after(async function () {
    if (!dataClient) return
    for (const name of created) {
      try {
        // Sweep each real bucket this run created with the data client: empty it, then remove it.
        let token: string | undefined
        do {
          const listed: any = await dataClient.send(
            new ListObjectsV2Command({ Bucket: name, ContinuationToken: token })
          )
          for (const obj of listed.Contents ?? []) {
            if (obj.Key) {
              await dataClient.send(
                new DeleteObjectCommand({ Bucket: name, Key: obj.Key })
              )
            }
          }
          token = listed.IsTruncated ? listed.NextContinuationToken : undefined
        } while (token)
        await dataClient.send(new DeleteBucketCommand({ Bucket: name }))
      } catch {
        // best-effort cleanup
      }
    }
    dataClient.destroy()
  })

  // Resolve the real bucket name from the authoritative registry marker (names are random, not derived
  // from the logical id), so assertions and the after() cleanup target the bucket actually created.
  async function realBucketOf(bucketId: string): Promise<string> {
    const row = await registry.getBucket(bucketId)
    if (!row?.realBucketName) {
      throw new Error(`no realBucketName marker for ${bucketId}`)
    }
    return row.realBucketName
  }

  async function createBucket(): Promise<string> {
    const { bucketId } = await backend.createNewBucket([], owner)
    created.add(await realBucketOf(bucketId))
    return bucketId
  }

  it('creates a dedicated real bucket per logical bucket and registers it', async function () {
    const bucketId = await createBucket()
    expect(await bucketExists(dataClient, await realBucketOf(bucketId))).to.equal(true)
    const row = await registry.getBucket(bucketId)
    expect(row).to.not.equal(null)
    expect(getAddress(row!.owner)).to.equal(owner)
  })

  it('applies the hard quota with byte units (read back == bytes set)', async function () {
    const bucketId = await createBucket()
    // Set at create time to maxBucketSizeBytes (1 GiB). Read it back from RGW and confirm the exact
    // byte value — this is the deterministic proof that max-size is interpreted as BYTES, not KiB.
    const quota = await adminClientOrInit().getBucketQuota(await realBucketOf(bucketId))
    expect(quota.enabled).to.equal(true)
    expect(quota.maxSizeBytes).to.equal(DEFAULT_QUOTA_BYTES)

    // Change it to an arbitrary non-round byte value and confirm it round-trips exactly.
    const newBytes = 5 * 1024 * 1024 + 123
    await backend.setBucketQuota(bucketId, newBytes)
    const quota2 = await adminClientOrInit().getBucketQuota(await realBucketOf(bucketId))
    expect(quota2.maxSizeBytes).to.equal(newBytes)
  })

  it('file ops roundtrip against the per-bucket real bucket', async function () {
    const bucketId = await createBucket()
    const fileName = 'rt.bin'
    const body = Buffer.from('realbucket roundtrip body ' + Date.now())

    await backend.uploadFile(bucketId, fileName, Readable.from(body), owner)

    const files = await backend.listFiles(bucketId, owner)
    expect(files.map((f) => f.name)).to.include(fileName)

    const info = await backend.getFileInfo(bucketId, fileName, owner)
    expect(info.size).to.equal(body.length)

    const stream = await backend.getReadableStream(bucketId, fileName, owner)
    expect((await drain(stream)).equals(body)).to.equal(true)

    await backend.deleteFile(bucketId, fileName, owner)
    const after = await backend.listFiles(bucketId, owner)
    expect(after.map((f) => f.name)).to.not.include(fileName)
  })

  it('isolates neighbours: a file in one bucket is not visible in another', async function () {
    const a = await createBucket()
    const b = await createBucket()
    await backend.uploadFile(a, 'only-in-a.txt', Readable.from(Buffer.from('a')), owner)
    const listB = await backend.listFiles(b, owner)
    expect(listB).to.have.length(0)
    const listA = await backend.listFiles(a, owner)
    expect(listA.map((f) => f.name)).to.deep.equal(['only-in-a.txt'])
  })

  it('deleteBucket empties and removes the real bucket (and the registry row)', async function () {
    const bucketId = await createBucket()
    // Capture the real name BEFORE deleteBucket drops the registry row (and with it the marker).
    const realBucket = await realBucketOf(bucketId)
    await backend.uploadFile(bucketId, 'f.txt', Readable.from(Buffer.from('x')), owner)
    const ok = await backend.deleteBucket(bucketId)
    expect(ok).to.equal(true)
    created.delete(realBucket)
    expect(await bucketExists(dataClient, realBucket)).to.equal(false)
    expect(await registry.getBucket(bucketId)).to.equal(null)
  })

  it('fails closed at init with a wrong admin credential', async function () {
    const badBackend = new PersistentStorageS3(
      makeNode({ adminSecret: 'definitely-wrong-secret' }),
      new MemoryBucketRegistry()
    )
    let threw = false
    try {
      await badBackend.init()
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)
  })

  // The admin client is lazily needed only by the quota-read-back test; build it on first use.
  let _admin: RgwAdminHttpClient | null = null
  function adminClientOrInit(): RgwAdminHttpClient {
    if (!_admin) _admin = makeAdminClient()
    return _admin
  }
})
