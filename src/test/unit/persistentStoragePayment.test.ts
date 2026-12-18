import { expect } from 'chai'
import sinon from 'sinon'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { Wallet, getAddress } from 'ethers'
import { randomUUID } from 'crypto'

import type { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import { PersistentStorageFactory } from '../../components/persistentStorage/PersistentStorageFactory.js'
import {
  PersistentStorageInitializePaymentHandler,
  PersistentStoragePayBucketHandler,
  PersistentStorageListPacksHandler,
  reserveFreshBucketId,
  tryLockBucket,
  unlockBucket
} from '../../components/core/handler/persistentStoragePayment.js'
import { PersistentStorageCreateBucketHandler } from '../../components/core/handler/persistentStorage.js'
import { sweepExpiredBuckets } from '../../utils/cronjobs/scheduleCronJobs.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'
import type { PersistentStoragePricing } from '../../@types/PersistentStorage.js'
import { JobType, PROTOCOL_COMMANDS, ZERO_PAYMENT_TX } from '../../utils/constants.js'

// Minimal in-memory registry with the paid-bucket columns.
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
    return [...this.rows.values()].filter(
      (r) => r.expiresAt !== null && r.expiresAt !== undefined && r.expiresAt < cutoffMs
    )
  }

  // eslint-disable-next-line require-await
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

const TOKEN = '0x0000000000000000000000000000000000000001'
const PRICING: PersistentStoragePricing = {
  packs: {
    '8996': [
      {
        feeToken: TOKEN,
        packs: [
          { id: 'small', sizeGB: 1, durationDays: 30, price: 1 },
          { id: 'medium', sizeGB: 10, durationDays: 30, price: 10 },
          { id: 'large', sizeGB: 100, durationDays: 30, price: 100 }
        ]
      }
    ]
  },
  deleteGraceDays: 7,
  maxValidityDays: 365
}
const PERIOD_MS = 30 * 24 * 60 * 60 * 1000

type FakeEscrow = {
  createLock: sinon.SinonStub
  waitForTransaction: sinon.SinonStub
  confirmTransaction: sinon.SinonStub
  claimLock: sinon.SinonStub
  cancelExpiredLock: sinon.SinonStub
  getMinLockTime: (d: number) => number
  getPaymentAmountInWei: sinon.SinonStub
  getPaymentAmount: sinon.SinonStub
  getEscrowContractAddressForChain: sinon.SinonStub
}

function makeEscrow(): FakeEscrow {
  return {
    createLock: sinon.stub().resolves('0xlock'),
    waitForTransaction: sinon.stub().resolves(),
    // Receipt-confirming wait: true = mined with status 1. Defaults to confirmed; tests set it false
    // to simulate a reverted (status 0) / pending / dropped cancellation receipt.
    confirmTransaction: sinon.stub().resolves(true),
    claimLock: sinon.stub().resolves('0xclaim'),
    cancelExpiredLock: sinon.stub().resolves('0xcancel'),
    getMinLockTime: (d: number) => d + 60,
    getPaymentAmountInWei: sinon.stub().resolves(BigInt('10000000')),
    // Human-readable amount (feeToken units) returned by the initialize preview; '10' == medium price.
    getPaymentAmount: sinon.stub().resolves('10'),
    getEscrowContractAddressForChain: sinon.stub().returns('0xescrow')
  }
}

describe('Persistent storage paid buckets — pay/initialize handlers (packs, stubbed escrow)', () => {
  const owner = getAddress(Wallet.createRandom().address)
  let folder: string

  before(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-pay-'))
  })
  after(async () => {
    await fsp.rm(folder, { recursive: true, force: true })
  })
  afterEach(() => sinon.restore())

  // Build a node + storage + stubbed escrow. `createBucket` makes a single paid-mode bucket
  // (via createNewBucket directly — size 10, unpaid) so the renewal handler can act on it.
  async function setup(
    opts: { pricing?: PersistentStoragePricing; createBucket?: boolean } = {}
  ) {
    const escrow = makeEscrow()
    let storage: PersistentStorageLocalFS
    const node = {
      escrow,
      getConfig: () => ({
        persistentStorage: {
          enabled: true,
          type: 'localfs',
          accessLists: [] as any[],
          pricing: 'pricing' in opts ? opts.pricing : PRICING,
          options: { folder }
        }
      }),
      getPersistentStorage: () => storage,
      getKeyManager: () => ({ getEthAddress: () => '0xpayee' })
    } as unknown as OceanNode
    storage = new PersistentStorageLocalFS(node, new InMemoryBucketRegistry())
    let bucketId = ''
    if (opts.createBucket !== false) {
      ;({ bucketId } = await storage.createNewBucket([], owner, undefined, undefined, 10))
    }
    return { node, storage, escrow, bucketId }
  }

  function bind(handler: any, authAs: string = owner) {
    handler.verifyParamsAndRateLimits = () =>
      Promise.resolve({ stream: null, status: { httpStatus: 200, error: null } })
    handler.validateTokenOrSignature = () =>
      Promise.resolve({
        stream: null,
        status: { httpStatus: 200, error: null },
        consumerAddress: authAs
      })
    return handler
  }

  // Renewal task defaults to the same-size 'medium' pack (10 GB, price 10).
  const payTask = (bucketId: string, extra: Record<string, unknown> = {}) => ({
    command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET,
    consumerAddress: owner,
    signature: '0x',
    nonce: '1',
    bucketId,
    chainId: 8996,
    feeToken: TOKEN,
    packId: 'medium',
    ...extra
  })

  async function readJson(res: any) {
    const chunks: Buffer[] = []
    for await (const c of res.stream as NodeJS.ReadableStream) chunks.push(Buffer.from(c))
    return JSON.parse(Buffer.concat(chunks).toString())
  }

  it('renewal happy path: lock -> wait -> claim, bumps expiresAt and records the claim', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    const handler = bind(new PersistentStoragePayBucketHandler(node))
    const before = Date.now()
    const res = await handler.handle(payTask(bucketId))

    expect(res.status.httpStatus).to.equal(200)
    expect(escrow.createLock.calledOnce).to.equal(true)
    // JobType.STORAGE is the 7th createLock arg (index 6).
    expect(escrow.createLock.firstCall.args[6]).to.equal(JobType.STORAGE)
    // cost = pack price (medium = 10)
    expect(escrow.createLock.firstCall.args[4]).to.equal(10)
    expect(escrow.waitForTransaction.calledOnce).to.equal(true)
    expect(escrow.claimLock.calledOnce).to.equal(true)
    sinon.assert.callOrder(escrow.createLock, escrow.waitForTransaction, escrow.claimLock)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].claimTx).to.equal('0xclaim')
    expect(ledger[0].packId).to.equal('medium')
    expect(ledger[0].durationDays).to.equal(30)
    expect(ledger[0].cancelTx).to.equal('')
  })

  it('active bucket: a second renewal stacks on the existing expiresAt', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    await bind(new PersistentStoragePayBucketHandler(node)).handle(payTask(bucketId))
    const afterFirst = (await storage.getBucket(bucketId))!.expiresAt!
    escrow.claimLock.resetHistory()
    await bind(new PersistentStoragePayBucketHandler(node)).handle(payTask(bucketId))
    const afterSecond = (await storage.getBucket(bucketId))!.expiresAt!
    expect(afterSecond - afterFirst).to.be.closeTo(PERIOD_MS, 2000)
  })

  it('upgrade to a larger pack raises the bucket size', async () => {
    const { node, storage, bucketId } = await setup()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'large' })
    )
    expect(res.status.httpStatus).to.equal(200)
    expect((await storage.getBucket(bucketId))?.sizeGB).to.equal(100)
  })

  it('downgrade to a smaller pack => 400, no escrow call', async () => {
    const { node, escrow, bucketId } = await setup()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'small' })
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('unknown pack => 400, no escrow call', async () => {
    const { node, escrow, bucketId } = await setup()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'nope' })
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('foreign pack: a valid id on a chain the node does not price => 400, no escrow call', async () => {
    const { node, escrow, bucketId } = await setup()
    // 'medium' exists under chain 8996, but the node prices no packs on chain 1.
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { chainId: 1 })
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('foreign pack: a valid id under a feeToken the node does not price => 400, no escrow call', async () => {
    const { node, escrow, bucketId } = await setup()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, {
        feeToken: '0x00000000000000000000000000000000000000ff'
      })
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('upgrade quota apply is retried on transient failure, then succeeds (fix 3)', async () => {
    const { node, storage, bucketId } = await setup()
    const quota = sinon.stub(storage, 'setBucketQuota')
    quota.onCall(0).rejects(new Error('kernel busy'))
    quota.onCall(1).rejects(new Error('kernel busy'))
    quota.onCall(2).resolves()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'large' })
    )
    expect(res.status.httpStatus).to.equal(200)
    expect(quota.callCount).to.equal(3)
    // The paid size is recorded regardless of how many attempts the quota apply took.
    expect((await storage.getBucket(bucketId))?.sizeGB).to.equal(100)
  })

  it('upgrade still records the paid size when the quota apply never succeeds (fail-safe; reconciled at startup)', async () => {
    const { node, storage, bucketId } = await setup()
    sinon.stub(storage, 'setBucketQuota').rejects(new Error('backend down'))
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'large' })
    )
    // Escrow already claimed: the operation succeeds and the larger size is persisted (the bucket is
    // only under-provisioned until the startup reconcile re-applies the cap from the recorded size).
    expect(res.status.httpStatus).to.equal(200)
    expect((await storage.getBucket(bucketId))?.sizeGB).to.equal(100)
  })

  it('project ids are monotonic: a deleted max id is not reused (fix 2b)', async () => {
    const { storage } = await setup({ createBucket: false })
    // Paid mode (sizeGB > 0) => each create reserves a kernel project id on the row, even on a host
    // without kernel-quota support (the id is persisted before the cap is applied).
    const a = await storage.createNewBucket([], owner, undefined, undefined, 10)
    const b = await storage.createNewBucket([], owner, undefined, undefined, 10)
    const pidA = (await storage.getBucket(a.bucketId))?.projectId as number
    const pidB = (await storage.getBucket(b.bucketId))?.projectId as number
    expect(typeof pidA).to.equal('number')
    expect(pidB).to.be.greaterThan(pidA)
    // Delete the higher-id bucket (dropping the DB max), then create another: its id must still
    // exceed the deleted one — the in-process high-water prevents reuse.
    await storage.deleteBucket(b.bucketId)
    const c = await storage.createNewBucket([], owner, undefined, undefined, 10)
    const pidC = (await storage.getBucket(c.bucketId))?.projectId as number
    expect(pidC).to.be.greaterThan(pidB)
  })

  it('renewal beyond maxValidityDays is rejected (400) before charging', async () => {
    const pricing: PersistentStoragePricing = {
      ...PRICING,
      maxValidityDays: 40 // one 30-day pack fits; two would exceed
    }
    const { node, storage, escrow, bucketId } = await setup({ pricing })
    // First renewal OK (now + 30d < now + 40d).
    const r1 = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(r1.status.httpStatus).to.equal(200)
    escrow.createLock.resetHistory()
    // Second renewal would push to now + 60d > now + 40d => rejected.
    const r2 = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(r2.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
    void storage
  })

  it('createLock throws => 402, claim never called, expiresAt unchanged', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    escrow.createLock.rejects(new Error('insufficient funds'))
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.claimLock.called).to.equal(false)
    expect((await storage.getBucket(bucketId))?.expiresAt ?? null).to.equal(null)
  })

  it('claimLock returns null => lock cancelled, 402, intent records cancelTx', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    escrow.claimLock.resolves(null)
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger[0].cancelTx).to.equal('0xcancel')
  })

  it('pre-lock guard cannot be persisted => 500 before any lock is submitted (D3)', async () => {
    // The durable intent guard is written BEFORE createLock. If it cannot be persisted, no lock is ever
    // submitted (nothing to refund) and the request aborts pre-charge — strictly safer than locking
    // first and relying on a later refund.
    const { node, storage, escrow, bucketId } = await setup()
    sinon.stub(storage, 'dbUpdateBucketBilling').resolves(false)
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(500)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    expect(escrow.cancelExpiredLock.called).to.equal(false)
    expect((await storage.getBucket(bucketId))?.expiresAt ?? null).to.equal(null)
  })

  it('concurrent renewals on the same bucket: one 200, one 409, single lock', async () => {
    const { node, escrow, bucketId } = await setup()
    let release: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    escrow.createLock.callsFake(async () => {
      await gate
      return '0xlock'
    })
    const h1 = bind(new PersistentStoragePayBucketHandler(node)).handle(payTask(bucketId))
    const h2 = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(h2.status.httpStatus).to.equal(409)
    release!()
    const r1 = await h1
    expect(r1.status.httpStatus).to.equal(200)
    expect(escrow.createLock.calledOnce).to.equal(true)
  })

  it('non-owner cannot pay => 403, no escrow call', async () => {
    const stranger = getAddress(Wallet.createRandom().address)
    const { node, escrow, bucketId } = await setup()
    const res = await bind(new PersistentStoragePayBucketHandler(node), stranger).handle({
      ...payTask(bucketId),
      consumerAddress: stranger
    })
    expect(res.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('free mode => 400 (node does not charge)', async () => {
    const { node, escrow, bucketId } = await setup({ pricing: undefined })
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('crash between claim and finalize: 500, then retry credits without re-charging (B3)', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    const real = storage.dbUpdateBucketBilling.bind(storage)
    let calls = 0
    const stub = sinon
      .stub(storage, 'dbUpdateBucketBilling')
      .callsFake((...args: any[]) => {
        calls++
        if (calls <= 2) return (real as any)(...args) // pre-lock guard + write A (claimTx)
        return Promise.resolve(false) // write B (expiresAt bump, 3 attempts) fails
      })

    const first = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(first.status.httpStatus).to.equal(500)
    expect(escrow.claimLock.calledOnce).to.equal(true)
    let row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    let ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].claimTx).to.equal('0xclaim')
    expect(ledger[0].credited).to.equal(false)

    // Retry (DB healthy again): must complete the stuck payment, NOT charge again.
    stub.restore()
    escrow.createLock.resetHistory()
    escrow.claimLock.resetHistory()
    const before = Date.now()
    const retry = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(retry.status.httpStatus).to.equal(200)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].credited).to.equal(true)
  })

  it('legacy record (no credited field) is never re-credited on a later pay (B3 migration)', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    const future = Date.now() + PERIOD_MS
    const legacy = {
      chainId: 8996,
      token: TOKEN,
      lockTx: '0xoldlock',
      claimTx: '0xoldclaim',
      cancelTx: '',
      cost: 10,
      packId: 'medium',
      durationDays: 30,
      paidAt: Date.now() - PERIOD_MS
    }
    await storage.dbUpdateBucketBilling(bucketId, owner, future, JSON.stringify([legacy]))

    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(200)
    expect(escrow.createLock.calledOnce).to.equal(true)
    const row = await storage.getBucket(bucketId)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(2)
    // Exactly one new 30-day period on top of the legacy expiry — legacy not double-counted.
    expect(row!.expiresAt).to.be.closeTo(future + PERIOD_MS, 2000)
  })

  it('recovers a claimed-but-uncredited payment via /pay even after the pack is removed (D2)', async () => {
    // Pricing pruned down to a single 'small' pack: the 'medium' pack the customer originally bought
    // no longer resolves. /pay for that removed packId must still recover the already-claimed payment
    // (terms read from the ledger record), charging nothing — not fail at pack validation.
    const prunedPricing: PersistentStoragePricing = {
      ...PRICING,
      packs: {
        '8996': [
          {
            feeToken: TOKEN,
            packs: [{ id: 'small', sizeGB: 1, durationDays: 30, price: 1 }]
          }
        ]
      }
    }
    const { node, storage, escrow, bucketId } = await setup({ pricing: prunedPricing })
    const claimed = {
      chainId: 8996,
      token: TOKEN,
      lockTx: '0xlk',
      claimTx: '0xcl',
      cancelTx: '',
      cost: 10,
      packId: 'medium',
      durationDays: 30,
      sizeGB: 10,
      paidAt: Date.now(),
      credited: false
    }
    await storage.dbUpdateBucketBilling(bucketId, owner, null, JSON.stringify([claimed]))

    const before = Date.now()
    // payTask targets packId 'medium', which is no longer offered.
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(200)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    const body = await readJson(res)
    expect(body.recovered).to.equal(true)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger[0].credited).to.equal(true)
  })

  it('lock confirmation times out and refund fails => lock recorded in ledger, 402 (D3)', async () => {
    // A submitted lock whose confirmation times out AND whose refund cannot be confirmed must leave a
    // durable ledger record (lockTx, no claim, no cancel) so the lock is recoverable — not vanish with
    // a misleading "lock cancelled".
    const { node, storage, escrow, bucketId } = await setup()
    escrow.waitForTransaction.rejects(new Error('confirmation timeout'))
    escrow.cancelExpiredLock.rejects(new Error('rpc unavailable'))
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.claimLock.called).to.equal(false)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].lockTx).to.equal('0xlock')
    expect(ledger[0].claimTx).to.equal('')
    expect(ledger[0].cancelTx).to.equal('')
  })

  it('lock confirmation times out but refund IS confirmed => cancelled record, not paid (D3)', async () => {
    // When the refund is positively confirmed (the cancel receipt mines), the durable pre-lock guard is
    // marked cancelled (lock + cancel recorded) rather than left pending. The bucket is NOT paid, and a
    // cancelled record (cancelTx set) no longer counts as pending, so the sweep can reclaim it normally.
    const { node, storage, escrow, bucketId } = await setup()
    escrow.waitForTransaction
      .withArgs(8996, '0xlock')
      .rejects(new Error('confirmation timeout'))
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.claimLock.called).to.equal(false)
    expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
    // The cancel receipt ('0xcancel') status was checked (confirmTransaction) before trusting the refund.
    expect(escrow.confirmTransaction.calledWith(8996, '0xcancel')).to.equal(true)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].lockTx).to.equal('0xlock')
    expect(ledger[0].cancelTx).to.equal('0xcancel')
    expect(ledger[0].credited).to.equal(false)
  })

  it('lock confirmation times out, cancel receipt REVERTS (status 0) => lock recorded, 402 (D3)', async () => {
    // cancelExpiredLock returns a hash without awaiting its receipt, and ethers v6 resolves even on a
    // reverted (status 0) receipt. A hash is NOT proof of refund: confirmTransaction returns false for a
    // status-0 receipt, so the lock may still settle and MUST be retained in the ledger.
    const { node, storage, escrow, bucketId } = await setup()
    escrow.waitForTransaction
      .withArgs(8996, '0xlock')
      .rejects(new Error('confirmation timeout'))
    escrow.confirmTransaction.withArgs(8996, '0xcancel').resolves(false) // receipt.status === 0
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.claimLock.called).to.equal(false)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].lockTx).to.equal('0xlock')
    expect(ledger[0].cancelTx).to.equal('') // NOT recorded as cancelled — the receipt reverted
  })

  it('lock times out, cancel unconfirmed, LATER ledger writes fail => durable guard retained (D3)', async () => {
    // The pre-lock guard is persisted (write #1) BEFORE the lock is submitted. If the lock then times
    // out, the cancel is unconfirmed, and every subsequent write fails, the guard already written in #1
    // keeps the bucket pending and recoverable — no silent loss — even though the lockTx hash was never
    // stamped onto it (cancelExpiredLock cancels by bucketId, so the hash is not needed to reconcile).
    const { node, storage, escrow, bucketId } = await setup()
    const real = storage.dbUpdateBucketBilling.bind(storage)
    let calls = 0
    sinon.stub(storage, 'dbUpdateBucketBilling').callsFake((...args: any[]) => {
      calls++
      if (calls === 1) return (real as any)(...args) // the pre-lock guard persists
      return Promise.resolve(false) // every later write fails
    })
    escrow.waitForTransaction
      .withArgs(8996, '0xlock')
      .rejects(new Error('confirmation timeout'))
    escrow.cancelExpiredLock.rejects(new Error('rpc unavailable')) // cancel never confirms
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(402)
    expect(escrow.createLock.calledOnce).to.equal(true)
    expect(escrow.claimLock.called).to.equal(false)
    // The durable guard (written before the lock) survives: the bucket is still unpaid (expiresAt null)
    // but carries a pending record (no claim, no cancel) the sweep must NOT reclaim and a retry can
    // reconcile. lockTx stayed '' because the hash-stamp write failed; the record is pending regardless.
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt ?? null).to.equal(null)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].claimTx).to.equal('')
    expect(ledger[0].cancelTx).to.equal('')
    expect(ledger[0].credited).to.equal(false)
  })

  it('retry reconciles a durable empty-lockTx guard before charging fresh (D3)', async () => {
    // A prior attempt left a durable pre-lock guard whose lockTx was never stamped (empty). A retry must
    // treat it as an unresolved lock: cancel it by bucketId + confirm the receipt BEFORE charging again,
    // so the stranded lock is refunded and the bucket is never double-charged.
    const { node, storage, escrow, bucketId } = await setup()
    const guard = {
      chainId: 8996,
      token: TOKEN,
      lockTx: '', // the prior attempt's hash-stamp write never landed
      claimTx: '',
      cancelTx: '',
      cost: 10,
      packId: 'medium',
      durationDays: 30,
      sizeGB: 10,
      paidAt: Date.now(),
      credited: false
    }
    await storage.dbUpdateBucketBilling(bucketId, owner, null, JSON.stringify([guard]))

    const before = Date.now()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(200)
    // The stranded guard was cancelled (by bucketId) and its receipt confirmed before the fresh charge.
    expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
    expect(escrow.confirmTransaction.calledWith(8996, '0xcancel')).to.equal(true)
    expect(escrow.createLock.calledOnce).to.equal(true)
    expect(escrow.claimLock.calledOnce).to.equal(true)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    const ledger = JSON.parse(row!.paymentJson!)
    // The old guard is marked cancelled; a fresh credited record is appended.
    expect(ledger.some((p: any) => p.cancelTx === '0xcancel')).to.equal(true)
    expect(
      ledger.some((p: any) => p.claimTx === '0xclaim' && p.credited === true)
    ).to.equal(true)
  })

  it('pay-at-create: lock times out and cancel unconfirmed => bucket KEPT with the lock recorded (D3)', async () => {
    // On create, an unconfirmed-cancel timeout must NOT delete the pending bucket: the ledger holds
    // the only reference to the submitted lock, so the row is kept (pendingRecovery) for reconciliation.
    const { node, storage, escrow } = await setup({ createBucket: false })
    escrow.waitForTransaction
      .withArgs(8996, '0xlock')
      .rejects(new Error('confirmation timeout'))
    escrow.cancelExpiredLock.rejects(new Error('rpc unavailable'))
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.pendingRecovery).to.equal(true)
    expect(payload.expiresAt ?? null).to.equal(null)
    // The bucket row survives and records the submitted lock (no claim, no cancel).
    const owned = await storage.listBuckets(owner)
    expect(owned.length).to.equal(1)
    const ledger = JSON.parse((await storage.getBucket(payload.bucketId))!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].lockTx).to.equal('0xlock')
    expect(ledger[0].claimTx).to.equal('')
    expect(ledger[0].cancelTx).to.equal('')
  })

  it('recovers a claimed-but-uncredited payment via /pay with NO configured packs (D2)', async () => {
    // Operator removed EVERY pack => isPaidMode() is false. An owner must still recover an already-
    // claimed payment; the paid-mode gate applies only to a NEW purchase, not to recovery.
    const { node, storage, escrow, bucketId } = await setup({ pricing: undefined })
    expect(storage.isPaidMode()).to.equal(false)
    const claimed = {
      chainId: 8996,
      token: TOKEN,
      lockTx: '0xlk',
      claimTx: '0xcl',
      cancelTx: '',
      cost: 10,
      packId: 'medium',
      durationDays: 30,
      sizeGB: 10,
      paidAt: Date.now(),
      credited: false
    }
    await storage.dbUpdateBucketBilling(bucketId, owner, null, JSON.stringify([claimed]))
    const before = Date.now()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(200)
    expect(escrow.createLock.called).to.equal(false)
    const body = await readJson(res)
    expect(body.recovered).to.equal(true)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    expect(JSON.parse(row!.paymentJson!)[0].credited).to.equal(true)
  })

  it('pay-at-create: a bucket-id collision => 409, existing bucket untouched, no charge (D1 paid)', async () => {
    // Simulate a (cross-process) id collision: the conflict-safe reservation insert reports the id as
    // taken. createNewBucket throws BEFORE payment, so there is no charge and — crucially — the existing
    // bucket is never overwritten or deleted (the handler's delete-on-payment-failure path is unreached).
    const { node, storage, escrow } = await setup({ createBucket: false })
    const victim = await storage.createNewBucket([], owner, 'keep-me', undefined, 10)
    // super.dbInsertBucketIfAbsent resolves via the prototype, so stub the prototype (not the instance).
    sinon
      .stub(PersistentStorageFactory.prototype, 'dbInsertBucketIfAbsent')
      .resolves(false)
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    expect(res.status.httpStatus).to.equal(409)
    expect(escrow.createLock.called).to.equal(false)
    // The pre-existing bucket is intact.
    const row = await storage.getBucket(victim.bucketId)
    expect(row?.label).to.equal('keep-me')
  })

  it('create (free mode): a bucket-id collision => 409, no bucket added (D1 free)', async () => {
    const { node, storage } = await setup({ pricing: undefined, createBucket: false })
    sinon
      .stub(PersistentStorageFactory.prototype, 'dbInsertBucketIfAbsent')
      .resolves(false)
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ packId: undefined, chainId: undefined, feeToken: undefined }) as any
    )
    expect(res.status.httpStatus).to.equal(409)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('pay-at-create: a reservation LOOKUP failure aborts creation (500), no charge (D1 paid)', async () => {
    // getBucket swallows backend errors as null; the reservation instead uses dbGetBucket so a failed
    // lookup ABORTS creation rather than proceeding onto an id that might already be taken.
    const { node, storage, escrow } = await setup({ createBucket: false })
    sinon.stub(storage, 'dbGetBucket').rejects(new Error('registry unavailable'))
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    expect(res.status.httpStatus).to.equal(500)
    expect(escrow.createLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('create (free mode): a reservation LOOKUP failure aborts creation (500), no bucket (D1 free)', async () => {
    const { node, storage } = await setup({ pricing: undefined, createBucket: false })
    sinon.stub(storage, 'dbGetBucket').rejects(new Error('registry unavailable'))
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ packId: undefined, chainId: undefined, feeToken: undefined }) as any
    )
    expect(res.status.httpStatus).to.equal(500)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('pay-at-create: a caller-supplied key with a FAILED lookup aborts (500), no charge (D1 paid)', async () => {
    // The idempotency lookup for a caller-supplied key must fail CLOSED: dbGetBucket surfaces a backend
    // error so creation aborts, instead of getBucket swallowing it to null and falling through to
    // createNewBucket (where S3 realBucket mode would reuse/re-quota an existing bucket on a collision).
    const { node, storage, escrow } = await setup({ createBucket: false })
    sinon.stub(storage, 'dbGetBucket').rejects(new Error('registry unavailable'))
    const key = randomUUID()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ idempotencyKey: key }) as any
    )
    expect(res.status.httpStatus).to.equal(500)
    expect(escrow.createLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('create (free mode): a caller-supplied key with a FAILED lookup aborts (500), no bucket (D1 free)', async () => {
    const { node, storage } = await setup({ pricing: undefined, createBucket: false })
    sinon.stub(storage, 'dbGetBucket').rejects(new Error('registry unavailable'))
    const key = randomUUID()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({
        idempotencyKey: key,
        packId: undefined,
        chainId: undefined,
        feeToken: undefined
      }) as any
    )
    expect(res.status.httpStatus).to.equal(500)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('reserveFreshBucketId retries past a registered id and aborts on a lookup failure (D1)', async () => {
    // A node-generated id is reserved (generated + locked + absence-checked via dbGetBucket, which
    // surfaces errors) BEFORE any backend creation. A registered id => retry with a fresh one; a failed
    // lookup => abort (never treat the error as "absent"). Backend/mode-agnostic: covers free + paid.
    const { storage } = await setup({ createBucket: false })
    const seen: string[] = []
    const realGet = storage.dbGetBucket.bind(storage)
    const stub = sinon.stub(storage, 'dbGetBucket').callsFake((id: string) => {
      seen.push(id)
      // First candidate reports as already-registered to force exactly one retry.
      if (seen.length === 1) {
        return Promise.resolve({
          bucketId: id,
          owner,
          accessListJson: '[]',
          writeAccessListJson: '[]',
          createdAt: 0,
          label: null,
          maxSizeBytes: null,
          projectId: null,
          realBucketName: null,
          sizeGB: 10,
          expiresAt: null,
          paymentJson: null
        } as BucketRow)
      }
      return realGet(id)
    })

    const reserved = await reserveFreshBucketId(storage)
    expect(reserved).to.be.a('string')
    expect(seen.length).to.be.greaterThan(1) // retried past the collision
    expect(reserved).to.not.equal(seen[0]) // did not reuse the colliding id
    // The colliding id was released (not left locked) and was never deleted/overwritten.
    expect(tryLockBucket(seen[0])).to.equal(true)
    unlockBucket(seen[0])
    unlockBucket(reserved!) // release the reservation so it does not leak into other tests

    // A lookup failure aborts: reserveFreshBucketId rethrows and leaves no id locked.
    stub.rejects(new Error('registry unavailable'))
    let threw = false
    try {
      await reserveFreshBucketId(storage)
    } catch {
      threw = true
    }
    expect(threw).to.equal(true)
  })

  it('priced pack whose amount rounds to 0 wei => 400, no claim, no validity (S1)', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    escrow.createLock.resolves(ZERO_PAYMENT_TX)
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.claimLock.called).to.equal(false)
    expect((await storage.getBucket(bucketId))?.expiresAt ?? null).to.equal(null)
  })

  it('initialize quotes 400 when the amount rounds to 0 for a priced pack (S1)', async () => {
    const { node, escrow, bucketId } = await setup()
    escrow.getPaymentAmount.resolves('0')
    const res = await bind(new PersistentStorageInitializePaymentHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      bucketId,
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.status.httpStatus).to.equal(400)
  })

  it('legacy (null-size) bucket cannot be paid => 400, no escrow call (S6)', async () => {
    const { node, storage, escrow } = await setup()
    const { bucketId } = await storage.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      null
    )
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('initializePayment (renewal) returns the escrow preview and charges nothing', async () => {
    const { node, escrow, bucketId } = await setup()
    const handler = bind(new PersistentStorageInitializePaymentHandler(node))
    const res = await handler.handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      bucketId,
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.cost).to.equal(10) // medium price
    expect(payload.packId).to.equal('medium')
    expect(payload.sizeGB).to.equal(10)
    expect(payload.durationDays).to.equal(30)
    expect(payload.payee).to.equal('0xpayee')
    expect(payload.escrowAddress).to.equal('0xescrow')
    expect(payload.token).to.equal(TOKEN)
    // Amount is human-readable feeToken units (not wei); '10' == the medium pack price.
    expect(payload.amount).to.equal('10')
    expect(escrow.createLock.called).to.equal(false)
  })

  it('initializePayment (create preview, no bucketId) quotes the pack', async () => {
    const { node, bucketId } = await setup({ createBucket: false })
    void bucketId
    const res = await bind(new PersistentStorageInitializePaymentHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'large'
    })
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.cost).to.equal(100)
    expect(payload.sizeGB).to.equal(100)
  })

  it('listPacks returns the configured packs', async () => {
    const { node } = await setup({ createBucket: false })
    const res = await bind(new PersistentStorageListPacksHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_PACKS
    } as any)
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.paid).to.equal(true)
    expect(payload.deleteGraceDays).to.equal(7)
    expect(payload.maxValidityDays).to.equal(365)
    expect(payload.packs.map((p: any) => p.id).sort()).to.deep.equal([
      'large',
      'medium',
      'small'
    ])
  })

  // ── Free packs (price 0) + access-gated packs ─────────────────────────────
  // Pricing that adds a free pack (price 0, same 10 GB so it is a valid same-size renewal).
  const PRICING_WITH_FREE: PersistentStoragePricing = {
    ...PRICING,
    packs: {
      '8996': [
        {
          feeToken: TOKEN,
          packs: [
            { id: 'medium', sizeGB: 10, durationDays: 30, price: 10 },
            { id: 'free10', sizeGB: 10, durationDays: 30, price: 0 }
          ]
        }
      ]
    }
  }

  it('free pack (price 0): renewal bumps expiresAt with NO escrow lock/claim', async () => {
    const { node, storage, escrow, bucketId } = await setup({
      pricing: PRICING_WITH_FREE
    })
    const before = Date.now()
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'free10' })
    )
    expect(res.status.httpStatus).to.equal(200)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    const ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].cost).to.equal(0)
    expect(ledger[0].credited).to.equal(true)
    expect(ledger[0].claimTx).to.equal(ZERO_PAYMENT_TX)
  })

  it('free pack (price 0): pay-at-create makes a paid bucket with no escrow call', async () => {
    const { node, storage, escrow } = await setup({
      pricing: PRICING_WITH_FREE,
      createBucket: false
    })
    const before = Date.now()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      accessLists: [] as any[],
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'free10'
    } as any)
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.sizeGB).to.equal(10)
    expect(payload.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(1)
  })

  it('access-gated pack: a non-member renewal => 403, no escrow call', async () => {
    const { node, storage, escrow, bucketId } = await setup()
    sinon.stub(storage, 'isPackPurchasable').resolves(false)
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(res.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('access-gated pack: a non-member create => 403, no bucket, no charge', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    sinon.stub(storage, 'isPackPurchasable').resolves(false)
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      accessLists: [] as any[],
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    } as any)
    expect(res.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('access-gated pack: a non-member initializePayment quote => 403', async () => {
    const { node, storage } = await setup({ createBucket: false })
    sinon.stub(storage, 'isPackPurchasable').resolves(false)
    const res = await bind(new PersistentStorageInitializePaymentHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.status.httpStatus).to.equal(403)
  })

  it('listPacks surfaces a pack accessList so clients can preflight it', async () => {
    const gated: PersistentStoragePricing = {
      ...PRICING,
      packs: {
        '8996': [
          {
            feeToken: TOKEN,
            packs: [
              {
                id: 'staff',
                sizeGB: 10,
                durationDays: 30,
                price: 2,
                accessList: [{ '8996': ['0x00000000000000000000000000000000000000aa'] }]
              }
            ]
          }
        ]
      }
    }
    const { node } = await setup({ pricing: gated, createBucket: false })
    const res = await bind(new PersistentStorageListPacksHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_PACKS
    } as any)
    const payload = await readJson(res)
    const staff = payload.packs.find((p: any) => p.id === 'staff')
    expect(staff.accessList).to.deep.equal([
      { '8996': ['0x00000000000000000000000000000000000000aa'] }
    ])
  })

  // ── Access-gated packs exercised through the REAL gate (isPackPurchasable not stubbed) ──
  const STAFF_LIST = '0x00000000000000000000000000000000000000aa'
  const gatedPricing = (
    packs: Array<Record<string, unknown>>
  ): PersistentStoragePricing => ({
    ...PRICING,
    packs: { '8996': [{ feeToken: TOKEN, packs: packs as any }] }
  })

  it('access-gated pack: the REAL gate denies a non-member (fail-closed, no stub) => 403', async () => {
    // In the unit env the node has no chain wired, so checkAddressOnAccessList cannot resolve
    // membership and the gate must deny — proving the real (unstubbed) path is fail-closed.
    const pricing = gatedPricing([
      {
        id: 'staff',
        sizeGB: 10,
        durationDays: 30,
        price: 2,
        accessList: [{ '8996': [STAFF_LIST] }]
      }
    ])
    const { node, escrow, bucketId } = await setup({ pricing })
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'staff' })
    )
    expect(res.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('access-gated pack: a MEMBER (isAllowed stubbed true) is charged the gated price', async () => {
    const pricing = gatedPricing([
      {
        id: 'staff',
        sizeGB: 10,
        durationDays: 30,
        price: 2,
        accessList: [{ '8996': [STAFF_LIST] }]
      }
    ])
    const { node, storage, escrow, bucketId } = await setup({ pricing })
    sinon.stub(storage, 'isAllowed').resolves(true)
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'staff' })
    )
    expect(res.status.httpStatus).to.equal(200)
    // The DISCOUNTED gated price (2), not the public one, is what the escrow lock charges.
    expect(escrow.createLock.firstCall.args[4]).to.equal(2)
  })

  it('two packs (public + gated): a non-member buys the public one, is refused the gated one', async () => {
    const pricing = gatedPricing([
      { id: 'std', sizeGB: 10, durationDays: 30, price: 5 },
      {
        id: 'staff',
        sizeGB: 10,
        durationDays: 30,
        price: 2,
        accessList: [{ '8996': [STAFF_LIST] }]
      }
    ])
    const { node, escrow, bucketId } = await setup({ pricing })
    const ok = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'std' })
    )
    expect(ok.status.httpStatus).to.equal(200)
    expect(escrow.createLock.firstCall.args[4]).to.equal(5)
    escrow.createLock.resetHistory()
    const deny = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'staff' })
    )
    expect(deny.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('access-gated pack: the gate fails CLOSED (403) when the membership lookup throws', async () => {
    const pricing = gatedPricing([
      {
        id: 'staff',
        sizeGB: 10,
        durationDays: 30,
        price: 2,
        accessList: [{ '8996': [STAFF_LIST] }]
      }
    ])
    const { node, storage, escrow, bucketId } = await setup({ pricing })
    sinon.stub(storage, 'isAllowed').rejects(new Error('rpc down'))
    const res = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'staff' })
    )
    expect(res.status.httpStatus).to.equal(403)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('isPackPurchasable: empty/absent list = public; non-empty-but-unresolvable = deny', async () => {
    const { storage } = await setup({ createBucket: false })
    const base = { id: 'p', sizeGB: 1, durationDays: 1, price: 0 }
    expect(await storage.isPackPurchasable(base as any, owner)).to.equal(true)
    expect(
      await storage.isPackPurchasable({ ...base, accessList: [] } as any, owner)
    ).to.equal(true)
    // Non-empty list with no resolvable member (no chain in the unit env) => fail-closed deny.
    expect(
      await storage.isPackPurchasable(
        { ...base, accessList: [{ '8996': [STAFF_LIST] }] } as any,
        owner
      )
    ).to.equal(false)
    sinon.stub(storage, 'isAllowed').resolves(true)
    expect(
      await storage.isPackPurchasable(
        { ...base, accessList: [{ '8996': [STAFF_LIST] }] } as any,
        owner
      )
    ).to.equal(true)
  })

  it('free pack renewal cannot exceed maxValidityDays (same 400 as a paid renewal)', async () => {
    const pricing: PersistentStoragePricing = {
      ...gatedPricing([{ id: 'free10', sizeGB: 10, durationDays: 30, price: 0 }]),
      maxValidityDays: 40 // one 30-day free pack fits; two would exceed
    }
    const { node, bucketId } = await setup({ pricing })
    const r1 = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'free10' })
    )
    expect(r1.status.httpStatus).to.equal(200)
    const r2 = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId, { packId: 'free10' })
    )
    expect(r2.status.httpStatus).to.equal(400)
  })

  it('free pay-at-create: a persistBilling failure rolls the bucket back (no funds moved)', async () => {
    const pricing = gatedPricing([
      { id: 'free10', sizeGB: 10, durationDays: 30, price: 0 }
    ])
    const { node, storage } = await setup({ pricing, createBucket: false })
    sinon.stub(storage, 'dbUpdateBucketBilling').resolves(false)
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      accessLists: [] as any[],
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'free10'
    } as any)
    expect(res.status.httpStatus).to.equal(500)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('free pack initializePayment quote: cost 0, free:true, no escrow lookup', async () => {
    const pricing = gatedPricing([
      { id: 'free10', sizeGB: 10, durationDays: 30, price: 0 }
    ])
    const { node, escrow } = await setup({ pricing, createBucket: false })
    const res = await bind(new PersistentStorageInitializePaymentHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      chainId: 8996,
      feeToken: TOKEN,
      packId: 'free10'
    })
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.cost).to.equal(0)
    expect(payload.free).to.equal(true)
    expect(payload.escrowAddress).to.equal(undefined)
    expect(escrow.getEscrowContractAddressForChain.called).to.equal(false)
  })

  // ── Pay-at-create (bundled create + payment) ──────────────────────────────
  const createTask = (extra: Record<string, unknown> = {}) => ({
    command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
    consumerAddress: owner,
    signature: '0x',
    nonce: '1',
    accessLists: [] as any[],
    chainId: 8996,
    feeToken: TOKEN,
    packId: 'medium',
    ...extra
  })

  it('pay-at-create: creates the bucket paid, with size + expiry, after the escrow claim', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    const before = Date.now()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.sizeGB).to.equal(10)
    expect(payload.packId).to.equal('medium')
    expect(payload.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    expect(escrow.claimLock.calledOnce).to.equal(true)
    const row = await storage.getBucket(payload.bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
  })

  it('pay-at-create without a pack => 400, no bucket created, no escrow', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ packId: undefined, chainId: undefined, feeToken: undefined }) as any
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('pay-at-create rolls the bucket back when the payment fails BEFORE funds move', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    escrow.claimLock.resolves(null) // claim fails, lock cancelled => no funds moved
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    expect(res.status.httpStatus).to.equal(402)
    // The pending bucket was rolled back — the owner holds none.
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('pay-at-create: claim succeeds but finalize fails => bucket KEPT (not deleted), then /pay recovers without re-charging', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    // Fail the FINALIZE write (B) and its retries, after the intent (1) and claimTx (A, 2) writes.
    const real = storage.dbUpdateBucketBilling.bind(storage)
    let calls = 0
    const stub = sinon
      .stub(storage, 'dbUpdateBucketBilling')
      .callsFake((...args: any[]) => {
        calls++
        if (calls <= 2) return (real as any)(...args)
        return Promise.resolve(false)
      })

    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask() as any
    )
    // Funds moved: the handler must NOT roll back. It returns 200 with pendingRecovery + a bucketId.
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.pendingRecovery).to.equal(true)
    expect(payload.expiresAt ?? null).to.equal(null)
    expect(payload.bucketId).to.be.a('string')
    expect(escrow.claimLock.calledOnce).to.equal(true)
    // The bucket row survives with the claimed-but-uncredited ledger entry.
    const owned = await storage.listBuckets(owner)
    expect(owned.length).to.equal(1)
    const { bucketId } = payload
    let ledger = JSON.parse((await storage.getBucket(bucketId))!.paymentJson!)
    expect(ledger).to.have.length(1)
    expect(ledger[0].claimTx).to.equal('0xclaim')
    expect(ledger[0].credited).to.equal(false)

    // Owner completes it via /pay: the claimed payment is credited, with NO new charge.
    stub.restore()
    escrow.createLock.resetHistory()
    escrow.claimLock.resetHistory()
    const before = Date.now()
    const retry = await bind(new PersistentStoragePayBucketHandler(node)).handle(
      payTask(bucketId)
    )
    expect(retry.status.httpStatus).to.equal(200)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    const row = await storage.getBucket(bucketId)
    expect(row?.expiresAt).to.be.greaterThanOrEqual(before + PERIOD_MS)
    ledger = JSON.parse(row!.paymentJson!)
    expect(ledger).to.have.length(1) // still one payment — not double-charged
    expect(ledger[0].credited).to.equal(true)
  })

  it('idempotent create: a client idempotencyKey becomes the bucketId', async () => {
    const { node } = await setup({ createBucket: false })
    const key = randomUUID()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ idempotencyKey: key }) as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.bucketId).to.equal(key)
  })

  it('idempotent create: a retry with the same key returns the bucket and does NOT charge again', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    const key = randomUUID()
    const first = await readJson(
      await bind(new PersistentStorageCreateBucketHandler(node)).handle(
        createTask({ idempotencyKey: key }) as any
      )
    )
    expect(first.bucketId).to.equal(key)
    expect(first.expiresAt).to.be.a('number')
    expect(escrow.claimLock.calledOnce).to.equal(true)

    // Lost-response retry: same key again.
    escrow.createLock.resetHistory()
    escrow.claimLock.resetHistory()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ idempotencyKey: key }) as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const replay = await readJson(res)
    expect(replay.bucketId).to.equal(key)
    expect(replay.expiresAt).to.equal(first.expiresAt)
    // No second escrow charge, and still exactly one bucket.
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(1)
  })

  it('idempotent create: a retry after a pendingRecovery create does not re-charge', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    const key = randomUUID()
    const real = storage.dbUpdateBucketBilling.bind(storage)
    let calls = 0
    const stub = sinon
      .stub(storage, 'dbUpdateBucketBilling')
      .callsFake((...args: any[]) => {
        calls++
        if (calls <= 2) return (real as any)(...args)
        return Promise.resolve(false)
      })
    const first = await readJson(
      await bind(new PersistentStorageCreateBucketHandler(node)).handle(
        createTask({ idempotencyKey: key }) as any
      )
    )
    expect(first.pendingRecovery).to.equal(true)
    expect(escrow.claimLock.calledOnce).to.equal(true)
    stub.restore()

    // Retry create with the same key: replayed as pendingRecovery, NO second create/charge.
    escrow.createLock.resetHistory()
    escrow.claimLock.resetHistory()
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ idempotencyKey: key }) as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const replay = await readJson(res)
    expect(replay.bucketId).to.equal(key)
    expect(replay.pendingRecovery).to.equal(true)
    expect(replay.expiresAt ?? null).to.equal(null)
    expect(escrow.createLock.called).to.equal(false)
    expect(escrow.claimLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(1)
  })

  it('idempotent create: an invalid idempotencyKey => 400, no bucket, no charge', async () => {
    const { node, storage, escrow } = await setup({ createBucket: false })
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle(
      createTask({ idempotencyKey: 'not-a-uuid' }) as any
    )
    expect(res.status.httpStatus).to.equal(400)
    expect(escrow.createLock.called).to.equal(false)
    expect((await storage.listBuckets(owner)).length).to.equal(0)
  })

  it('idempotent create: a key already used by another owner => 409, no charge', async () => {
    const { node, escrow } = await setup({ createBucket: false })
    const key = randomUUID()
    await readJson(
      await bind(new PersistentStorageCreateBucketHandler(node)).handle(
        createTask({ idempotencyKey: key }) as any
      )
    )
    escrow.createLock.resetHistory()
    escrow.claimLock.resetHistory()
    const other = new Wallet(
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
    ).address
    const res = await bind(new PersistentStorageCreateBucketHandler(node), other).handle(
      createTask({ idempotencyKey: key, consumerAddress: other }) as any
    )
    expect(res.status.httpStatus).to.equal(409)
    expect(escrow.createLock.called).to.equal(false)
  })

  it('free mode: createBucket needs no pack and has no expiry', async () => {
    const { node, storage } = await setup({ pricing: undefined, createBucket: false })
    const res = await bind(new PersistentStorageCreateBucketHandler(node)).handle({
      command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      consumerAddress: owner,
      signature: '0x',
      nonce: '1',
      accessLists: [] as any[]
    } as any)
    expect(res.status.httpStatus).to.equal(200)
    const payload = await readJson(res)
    expect(payload.expiresAt ?? null).to.equal(null)
    void storage
  })
})

describe('Persistent storage paid buckets — expiry/unpaid sweep (sweepExpiredBuckets)', () => {
  const owner = getAddress(Wallet.createRandom().address)
  let folder: string
  const DAY = 24 * 60 * 60 * 1000
  const graceMs = (PRICING.deleteGraceDays as number) * DAY

  before(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-sweep-'))
  })
  after(async () => {
    await fsp.rm(folder, { recursive: true, force: true })
  })

  // A node whose C2DEngines reports `mountedIds` as in-use (mounted by a running job).
  function makeNode(registry: BucketRegistry, mountedIds: Set<string> = new Set()) {
    let storage: PersistentStorageLocalFS
    const node = {
      getConfig: () => ({
        persistentStorage: {
          enabled: true,
          type: 'localfs',
          accessLists: [] as any[],
          pricing: PRICING,
          options: { folder }
        }
      }),
      getPersistentStorage: () => storage,
      getC2DEngines: () => ({
        isBucketInUse: (bucketId: string) => Promise.resolve(mountedIds.has(bucketId))
      })
    } as unknown as OceanNode
    storage = new PersistentStorageLocalFS(node, registry)
    return { node, storage }
  }

  // Seed a bucket row directly (bypassing createNewBucket) so createdAt/expiresAt/paymentJson are
  // exactly controlled. createdAt is in SECONDS; expiresAt in MILLISECONDS.
  async function seed(
    registry: BucketRegistry,
    id: string,
    opts: {
      createdAtMs: number
      sizeGB: number | null
      expiresAt: number | null
      paymentJson?: string | null
    }
  ) {
    await registry.upsertBucket(
      id,
      owner,
      '[]',
      null,
      Math.floor(opts.createdAtMs / 1000),
      null,
      null,
      null,
      null,
      opts.sizeGB
    )
    if (opts.expiresAt !== null || opts.paymentJson != null) {
      await registry.updateBucketBilling(
        id,
        owner,
        opts.expiresAt,
        opts.paymentJson ?? null
      )
    }
  }

  it('deletes expired-past-grace and clean abandoned-unpaid buckets; keeps active, within-grace, claimed-uncredited, and mounted', async () => {
    const registry = new InMemoryBucketRegistry()
    const now = Date.now()
    // deleteBucket validates the id as a UUID, so every seeded bucket must use a real UUID.
    const ids = {
      expired: randomUUID(),
      unpaidClean: randomUUID(),
      active: randomUUID(),
      withinGrace: randomUUID(),
      unpaidClaimed: randomUUID(),
      expiredMounted: randomUUID()
    }
    // deleted
    await seed(registry, ids.expired, {
      createdAtMs: now - 1000,
      sizeGB: 10,
      expiresAt: now - graceMs - 10_000,
      paymentJson: '[]'
    })
    await seed(registry, ids.unpaidClean, {
      createdAtMs: now - graceMs - DAY,
      sizeGB: 10,
      expiresAt: null
    })
    // kept
    await seed(registry, ids.active, {
      createdAtMs: now,
      sizeGB: 10,
      expiresAt: now + PERIOD_MS
    })
    await seed(registry, ids.withinGrace, {
      createdAtMs: now - 1000,
      sizeGB: 10,
      expiresAt: now - 1000
    })
    await seed(registry, ids.unpaidClaimed, {
      createdAtMs: now - graceMs - DAY,
      sizeGB: 10,
      expiresAt: null,
      paymentJson: JSON.stringify([
        { chainId: 8996, token: TOKEN, lockTx: '0xl', claimTx: '0xc', credited: false }
      ])
    })
    await seed(registry, ids.expiredMounted, {
      createdAtMs: now - 1000,
      sizeGB: 10,
      expiresAt: now - graceMs - 10_000,
      paymentJson: '[]'
    })

    const { node } = makeNode(registry, new Set([ids.expiredMounted]))
    const deleted = await sweepExpiredBuckets(node)

    expect(deleted).to.equal(2)
    expect(await registry.getBucket(ids.expired)).to.equal(null)
    expect(await registry.getBucket(ids.unpaidClean)).to.equal(null)
    expect((await registry.getBucket(ids.active))?.bucketId).to.equal(ids.active)
    expect((await registry.getBucket(ids.withinGrace))?.bucketId).to.equal(
      ids.withinGrace
    )
    expect((await registry.getBucket(ids.unpaidClaimed))?.bucketId).to.equal(
      ids.unpaidClaimed
    )
    expect((await registry.getBucket(ids.expiredMounted))?.bucketId).to.equal(
      ids.expiredMounted
    )
  })

  it('keeps an abandoned-unpaid bucket that holds a durable empty-lockTx guard (D3)', async () => {
    // A pre-lock guard (lockTx '' , no claim, no cancel) marks a payment attempt whose lock may be live
    // on-chain (its hash-stamp write failed). The unpaid sweep must NOT reclaim such a bucket —
    // hasPendingPayment treats an empty-lockTx record as pending — else a settling lock would be stranded
    // with its row deleted. This is exactly the state left behind after a failed ledger write.
    const registry = new InMemoryBucketRegistry()
    const now = Date.now()
    const id = randomUUID()
    await seed(registry, id, {
      createdAtMs: now - graceMs - DAY,
      sizeGB: 10,
      expiresAt: null,
      paymentJson: JSON.stringify([
        {
          chainId: 8996,
          token: TOKEN,
          lockTx: '',
          claimTx: '',
          cancelTx: '',
          credited: false
        }
      ])
    })
    const { node } = makeNode(registry)
    const deleted = await sweepExpiredBuckets(node)
    expect(deleted).to.equal(0)
    expect((await registry.getBucket(id))?.bucketId).to.equal(id)
  })

  it('is a no-op in free mode (no pricing)', async () => {
    const registry = new InMemoryBucketRegistry()
    const now = Date.now()
    await seed(registry, 'expired', {
      createdAtMs: now - 1000,
      sizeGB: 10,
      expiresAt: now - graceMs - 10_000,
      paymentJson: '[]'
    })
    let storage: PersistentStorageLocalFS
    const node = {
      getConfig: () => ({
        persistentStorage: {
          enabled: true,
          type: 'localfs',
          accessLists: [] as any[],
          options: { folder }
        }
      }),
      getPersistentStorage: () => storage,
      getC2DEngines: (): undefined => undefined
    } as unknown as OceanNode
    storage = new PersistentStorageLocalFS(node, registry)
    const deleted = await sweepExpiredBuckets(node)
    expect(deleted).to.equal(0)
    expect((await registry.getBucket('expired'))?.bucketId).to.equal('expired')
  })
})
