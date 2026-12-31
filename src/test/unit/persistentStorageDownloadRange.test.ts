import { expect } from 'chai'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'
import { Wallet } from 'ethers'

import type { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import { PersistentStorageDownloadFileHandler } from '../../components/core/handler/persistentStorage.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'
import { PROTOCOL_COMMANDS } from '../../utils/constants.js'

// Minimal in-memory bucket registry; this suite exercises range/offset reads, not
// DB-backed bucket metadata or sharing.
class InMemoryBucketRegistry implements BucketRegistry {
  private rows = new Map<string, BucketRow>()

  // eslint-disable-next-line require-await
  async upsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes: number | null = null,
    projectId: number | null = null,
    realBucketName: string | null = null,
    sizeGB: number | null = null
  ): Promise<void> {
    const existing = this.rows.get(bucketId)
    if (existing) {
      // Contract: a conflict updates only the access list; size is fixed at creation.
      existing.accessListJson = accessListJson
      existing.writeAccessListJson = writeAccessListJson
      return
    }
    this.rows.set(bucketId, {
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson,
      createdAt,
      label,
      maxSizeBytes,
      projectId,
      realBucketName,
      sizeGB,
      expiresAt: null,
      paymentJson: null
    })
  }

  // eslint-disable-next-line require-await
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

  // eslint-disable-next-line require-await
  async listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.expiresAt !== null && r.expiresAt < cutoffMs)
      .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0))
  }

  // eslint-disable-next-line require-await
  async listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    return [...this.rows.values()].filter(
      (r) =>
        r.expiresAt === null &&
        r.sizeGB !== null &&
        r.sizeGB > minSizeGB &&
        r.createdAt < createdBeforeSeconds
    )
  }

  // eslint-disable-next-line require-await
  async getBucket(bucketId: string): Promise<BucketRow | null> {
    return this.rows.get(bucketId) ?? null
  }

  // eslint-disable-next-line require-await
  async listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.owner === owner)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  // eslint-disable-next-line require-await
  async listAllBuckets(): Promise<BucketRow[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  // eslint-disable-next-line require-await
  async getMaxProjectId(): Promise<number> {
    let max = 0
    for (const r of this.rows.values()) {
      if (typeof r.projectId === 'number' && r.projectId > max) max = r.projectId
    }
    return max
  }

  // eslint-disable-next-line require-await
  async deleteBucket(bucketId: string): Promise<boolean> {
    return this.rows.delete(bucketId)
  }

  // eslint-disable-next-line require-await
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

  // eslint-disable-next-line require-await
  async updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row) return false
    if (owner && row.owner !== owner) return false
    row.maxSizeBytes = maxSizeBytes
    row.projectId = projectId
    return true
  }
}

describe('PersistentStorageDownloadFileHandler Range/offset support', () => {
  const owner = Wallet.createRandom().address
  const content = Buffer.from('0123456789abcdefghij') // 20 bytes
  const fileName = 'data.bin'

  let folder: string
  let bucketId: string
  let handler: PersistentStorageDownloadFileHandler

  const download = (offset?: number) =>
    handler.handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      bucketId,
      fileName,
      offset
    } as any)

  const readAll = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
    const chunks: Buffer[] = []
    for await (const c of stream) chunks.push(Buffer.from(c))
    return Buffer.concat(chunks)
  }

  before(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-range-'))
    let backend: PersistentStorageLocalFS
    const fakeNode = {
      getConfig: () => ({
        persistentStorage: {
          enabled: true,
          type: 'localfs',
          accessLists: [] as any[],
          options: { folder }
        }
      }),
      getPersistentStorage: () => backend
    } as unknown as OceanNode
    backend = new PersistentStorageLocalFS(fakeNode, new InMemoryBucketRegistry())
    ;({ bucketId } = await backend.createNewBucket([], owner))
    await backend.uploadFile(bucketId, fileName, Readable.from([content]), owner)

    handler = new PersistentStorageDownloadFileHandler(fakeNode)
    // Bypass rate limiting / signature checks: not under test here.
    handler.verifyParamsAndRateLimits = () =>
      Promise.resolve({ stream: null, status: { httpStatus: 200, error: null } })
    handler.validateTokenOrSignature = () =>
      Promise.resolve({
        stream: null,
        status: { httpStatus: 200, error: null },
        consumerAddress: owner
      } as any)
  })

  after(async () => {
    await fsp.rm(folder, { recursive: true, force: true })
  })

  it('offset undefined returns 200 full body without Content-Range', async () => {
    const res = await download(undefined)
    expect(res.status.httpStatus).to.equal(200)
    expect(res.status.headers['Accept-Ranges']).to.equal('bytes')
    expect(res.status.headers['Content-Range']).to.equal(undefined)
    expect((await readAll(res.stream as NodeJS.ReadableStream)).equals(content)).to.equal(
      true
    )
  })

  it('offset 0 returns 200 full body', async () => {
    const res = await download(0)
    expect(res.status.httpStatus).to.equal(200)
    expect(res.status.headers['Content-Range']).to.equal(undefined)
    expect((await readAll(res.stream as NodeJS.ReadableStream)).equals(content)).to.equal(
      true
    )
  })

  it('offset > 0 returns 206 with correct headers and tail bytes', async () => {
    const res = await download(5)
    expect(res.status.httpStatus).to.equal(206)
    expect(res.status.headers['Content-Range']).to.equal('bytes 5-19/20')
    expect(res.status.headers['Content-Length']).to.equal('15')
    expect((await readAll(res.stream as NodeJS.ReadableStream)).toString()).to.equal(
      '56789abcdefghij'
    )
  })

  it('offset = size - 1 returns the last byte', async () => {
    const res = await download(19)
    expect(res.status.httpStatus).to.equal(206)
    expect(res.status.headers['Content-Range']).to.equal('bytes 19-19/20')
    expect((await readAll(res.stream as NodeJS.ReadableStream)).toString()).to.equal('j')
  })

  it('offset === size returns 416 with Content-Range bytes */size and no stream', async () => {
    const res = await download(20)
    expect(res.status.httpStatus).to.equal(416)
    expect(res.stream).to.equal(null)
    expect(res.status.headers['Content-Range']).to.equal('bytes */20')
  })

  it('offset > size returns 416', async () => {
    const res = await download(1000)
    expect(res.status.httpStatus).to.equal(416)
    expect(res.status.headers['Content-Range']).to.equal('bytes */20')
  })

  it('rejects invalid offsets with 400 (negative, fractional, NaN, unsafe)', async () => {
    for (const bad of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 2]) {
      const res = await download(bad)
      expect(res.status.httpStatus, `offset ${bad}`).to.equal(400)
      expect(res.stream).to.equal(null)
    }
  })

  it('offset on a missing file does not return 206/416', async () => {
    const res = await handler.handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      bucketId,
      fileName: 'missing.bin',
      offset: 5
    } as any)
    expect(res.status.httpStatus).to.not.be.oneOf([200, 206, 416])
    expect(res.stream).to.equal(null)
  })

  // S3-backed behaviour (#21): unlike localfs — where getReadableStreamWithInfo returns the size and
  // the handler's own offset>=size check yields 416 — the S3 backend learns the object size only from
  // the ranged GetObject, which THROWS InvalidRange ("not satisfiable") for an offset at/past EOF,
  // BEFORE the handler's size check. The handler must map that thrown error to 416, not 500. Drive the
  // handler over a storage stub that reproduces the S3 throw.
  it('maps an S3-style InvalidRange throw (offset at/past EOF) to 416, not 500', async () => {
    const size = content.length
    const s3Storage: any = {
      getReadableStreamWithInfo: (
        _b: string,
        _f: string,
        _o: string,
        offset?: number
      ) => {
        if (typeof offset === 'number' && offset >= size) {
          // exactly what PersistentStorageS3 throws for an unsatisfiable range
          const e: any = new Error('Requested range not satisfiable')
          e.name = 'InvalidRange'
          return Promise.reject(e)
        }
        return Promise.resolve({
          stream: Readable.from([content.subarray(offset ?? 0)]),
          size
        })
      }
    }
    const s3Node = {
      getConfig: () => ({ persistentStorage: { enabled: true, type: 's3' } }),
      getPersistentStorage: () => s3Storage
    } as unknown as OceanNode
    const s3Handler = new PersistentStorageDownloadFileHandler(s3Node)
    s3Handler.verifyParamsAndRateLimits = () =>
      Promise.resolve({ stream: null, status: { httpStatus: 200, error: null } })
    s3Handler.validateTokenOrSignature = () =>
      Promise.resolve({
        stream: null,
        status: { httpStatus: 200, error: null },
        consumerAddress: owner
      } as any)
    const req = (offset: number) =>
      s3Handler.handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
        consumerAddress: owner,
        signature: '0x',
        nonce: '1',
        bucketId,
        fileName,
        offset
      } as any)

    const atEof = await req(size) // offset === size → unsatisfiable (S3 throws)
    expect(atEof.status.httpStatus, 'offset==size (S3 throw) → 416 not 500').to.equal(416)
    expect(atEof.stream).to.equal(null)
    const beyond = await req(size + 10)
    expect(beyond.status.httpStatus, 'offset>size → 416').to.equal(416)
    const ok = await req(5) // valid range → 206
    expect(ok.status.httpStatus, 'valid S3 range → 206').to.equal(206)
  })
})
