import { expect } from 'chai'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { Wallet } from 'ethers'

import type { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import {
  PersistentStoragePaymentRequiredError,
  type PersistentStorageFactory
} from '../../components/persistentStorage/PersistentStorageFactory.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'
import type { PersistentStoragePricing } from '../../@types/PersistentStorage.js'

// In-memory registry mirroring the one in persistentStorageDownloadRange.test.ts, with the
// paid-bucket billing columns wired up.
class InMemoryBucketRegistry implements BucketRegistry {
  rows = new Map<string, BucketRow>()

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
    paymentJson: string | null,
    sizeGB?: number | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return false
    row.expiresAt = expiresAt
    row.paymentJson = paymentJson
    if (sizeGB !== undefined) row.sizeGB = sizeGB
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
    return [...this.rows.values()].filter((r) => r.owner === owner)
  }

  // eslint-disable-next-line require-await
  async deleteBucket(bucketId: string): Promise<boolean> {
    return this.rows.delete(bucketId)
  }

  updateBucketLabel(): Promise<boolean> {
    return Promise.resolve(true)
  }

  updateBucketAccessLists(): Promise<boolean> {
    return Promise.resolve(true)
  }

  // eslint-disable-next-line require-await
  async listAllBuckets(): Promise<BucketRow[]> {
    return [...this.rows.values()]
  }

  // eslint-disable-next-line require-await
  async getMaxProjectId(): Promise<number> {
    let max = 0
    for (const r of this.rows.values()) {
      if (typeof r.projectId === 'number' && r.projectId > max) max = r.projectId
    }
    return max
  }

  updateBucketQuota(): Promise<boolean> {
    return Promise.resolve(true)
  }
}

function makeBackend(
  folder: string,
  pricing?: PersistentStoragePricing
): { backend: PersistentStorageFactory; registry: InMemoryBucketRegistry } {
  let backend: PersistentStorageLocalFS
  const fakeNode = {
    getConfig: () => ({
      persistentStorage: {
        enabled: true,
        type: 'localfs',
        accessLists: [] as any[],
        pricing,
        options: { folder }
      }
    }),
    getPersistentStorage: () => backend
  } as unknown as OceanNode
  const registry = new InMemoryBucketRegistry()
  backend = new PersistentStorageLocalFS(fakeNode, registry)
  return { backend, registry }
}

const TOKEN = '0x0000000000000000000000000000000000000001'
const PRICING: PersistentStoragePricing = {
  packs: {
    '8996': [
      {
        feeToken: TOKEN,
        packs: [
          { id: 'small', sizeGB: 1, durationDays: 30, price: 1 },
          { id: 'medium', sizeGB: 10, durationDays: 30, price: 8 },
          { id: 'large', sizeGB: 100, durationDays: 30, price: 50 }
        ]
      }
    ]
  },
  deleteGraceDays: 7,
  maxValidityDays: 365
}

describe('Persistent storage paid buckets — billing logic (packs)', () => {
  const owner = Wallet.createRandom().address
  let folder: string

  before(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-bill-'))
  })
  after(async () => {
    await fsp.rm(folder, { recursive: true, force: true })
  })

  it('free mode: no pricing => not paid, everything usable', () => {
    const { backend } = makeBackend(folder)
    expect(backend.isPaidMode()).to.equal(false)
    const row = {
      bucketId: 'b',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: null,
      expiresAt: null,
      paymentJson: null
    } as BucketRow
    expect(backend.getUsability(row)).to.equal('nonbilled')
  })

  it('empty packs is treated as free mode', () => {
    const { backend } = makeBackend(folder, { packs: {} } as PersistentStoragePricing)
    expect(backend.isPaidMode()).to.equal(false)
    expect(backend.getPricing()).to.equal(null)
  })

  it('resolvePack: by chain+token+id, unknown => null, token case-insensitive', () => {
    const { backend } = makeBackend(folder, PRICING)
    expect(backend.resolvePack(8996, TOKEN, 'medium')?.sizeGB).to.equal(10)
    expect(backend.resolvePack(8996, TOKEN.toUpperCase(), 'small')?.sizeGB).to.equal(1)
    expect(backend.resolvePack(8996, TOKEN, 'nope')).to.equal(null)
    expect(backend.resolvePack(1, TOKEN, 'medium')).to.equal(null)
  })

  it('listPacks: flattens all packs with chainId + feeToken', () => {
    const { backend } = makeBackend(folder, PRICING)
    const packs = backend.listPacks()
    expect(packs.length).to.equal(3)
    expect(packs.every((p) => p.chainId === 8996 && p.feeToken === TOKEN)).to.equal(true)
    expect(packs.map((p) => p.id).sort()).to.deep.equal(['large', 'medium', 'small'])
    // free mode => empty
    const { backend: free } = makeBackend(folder)
    expect(free.listPacks()).to.deep.equal([])
  })

  it('graceMs and maxValidityMs follow config', () => {
    const { backend } = makeBackend(folder, PRICING)
    expect(backend.graceMs()).to.equal(7 * 24 * 60 * 60 * 1000)
    expect(backend.maxValidityMs()).to.equal(365 * 24 * 60 * 60 * 1000)
  })

  it('getUsability transitions: unpaid -> active -> readonly -> expired', () => {
    const { backend } = makeBackend(folder, PRICING)
    const now = 1_000_000_000_000
    const base = {
      bucketId: 'b',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null as string | null,
      sizeGB: 10,
      paymentJson: null as string | null
    }
    expect(backend.getUsability({ ...base, expiresAt: null } as BucketRow, now)).to.equal(
      'unpaid'
    )
    expect(
      backend.getUsability({ ...base, expiresAt: now + 1000 } as BucketRow, now)
    ).to.equal('active')
    // just past expiry but within grace
    expect(
      backend.getUsability({ ...base, expiresAt: now - 1000 } as BucketRow, now)
    ).to.equal('readonly')
    // past expiry + grace
    expect(
      backend.getUsability(
        { ...base, expiresAt: now - backend.graceMs() - 1000 } as BucketRow,
        now
      )
    ).to.equal('expired')
  })

  it('a legacy (unsized) bucket stays nonbilled even in paid mode', () => {
    const { backend } = makeBackend(folder, PRICING)
    const row = {
      bucketId: 'legacy',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: null,
      expiresAt: null,
      paymentJson: null
    } as BucketRow
    expect(backend.getUsability(row)).to.equal('nonbilled')
  })

  it('assertBucketWritable: allows active, blocks unpaid/expired', async () => {
    const { backend, registry } = makeBackend(folder, PRICING)
    const now = Date.now()
    registry.rows.set('active', {
      bucketId: 'active',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: 10,
      expiresAt: now + 100000,
      paymentJson: null
    } as BucketRow)
    registry.rows.set('unpaid', {
      bucketId: 'unpaid',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: 10,
      expiresAt: null,
      paymentJson: null
    } as BucketRow)
    registry.rows.set('grace', {
      bucketId: 'grace',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: 10,
      expiresAt: now - 1000,
      paymentJson: null
    } as BucketRow)
    await backend.assertBucketWritable('active') // resolves
    let threw = false
    try {
      await backend.assertBucketWritable('unpaid')
    } catch (e) {
      threw = e instanceof PersistentStoragePaymentRequiredError
    }
    expect(threw, 'unpaid must be rejected').to.equal(true)
    threw = false
    try {
      await backend.assertBucketWritable('grace')
    } catch (e) {
      threw = e instanceof PersistentStoragePaymentRequiredError
    }
    expect(threw, 'read-only (grace) must be rejected for writes').to.equal(true)
  })

  it('createNewBucket persists the pack size', async () => {
    const { backend, registry } = makeBackend(folder, PRICING)
    const { bucketId } = await backend.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      10
    )
    expect(registry.rows.get(bucketId)?.sizeGB).to.equal(10)
  })

  it('listExpiredBuckets returns only buckets past expiry', async () => {
    const { backend, registry } = makeBackend(folder, PRICING)
    const now = Date.now()
    registry.rows.set('old', {
      bucketId: 'old',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: 10,
      expiresAt: now - 1000,
      paymentJson: null
    } as BucketRow)
    registry.rows.set('fresh', {
      bucketId: 'fresh',
      owner,
      accessListJson: '[]',
      createdAt: 0,
      label: null,
      sizeGB: 10,
      expiresAt: now + 1000,
      paymentJson: null
    } as BucketRow)
    const expired = await backend.dbListExpiredBuckets(now)
    expect(expired.map((b) => b.bucketId)).to.deep.equal(['old'])
  })
})
