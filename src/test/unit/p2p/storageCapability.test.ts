import { expect } from 'chai'
import sinon from 'sinon'
import {
  storageCapabilityContent,
  storageBucketFor,
  storageBucketsUpTo,
  bytesToWholeGB
} from '../../../components/P2P/storageCapability.js'
import {
  p2pAnnounceStorage,
  computeStorageCapabilities,
  resetAnnouncedStorageForTests
} from '../../../utils/cronjobs/p2pAnnounceStorage.js'

const GB = 1024 * 1024 * 1024

/**
 * Golden vectors for the persistent-storage capability content string and its bucketing rule.
 *
 * A cooperating implementation of this same format lives in a separate package that this
 * repository does not depend on — the query side of a search runs there (ocean.js / ocean-cli /
 * on-mcp), and the announce side runs here. Both derive the same content id from the same inputs
 * via independently written code, so these tables are the contract between the two: if either
 * side ever disagrees with a row here, a search silently returns zero providers instead of
 * failing loudly, which is exactly why the bytes are pinned down explicitly, row for row,
 * identically in both repositories.
 *
 * The tables are append-only. Editing or removing an existing row changes what bytes get hashed
 * for everything already relying on it — a breaking format change, not a routine update.
 */
describe('Storage capability format: golden vectors', () => {
  describe('serialization', () => {
    const vectors: Array<{
      cap: Parameters<typeof storageCapabilityContent>[0]
      expected: string
    }> = [
      // bare free marker (unlimited free node)
      { cap: { free: true }, expected: '{"storage":{"free":true}}' },
      // bare free:false marker — valid bytes though the announcer never emits it; pinned so a
      // cooperating implementation that ever produces it agrees on the bytes.
      { cap: { free: false }, expected: '{"storage":{"free":false}}' },
      // Shape A: size-only
      { cap: { free: false, size: 1 }, expected: '{"storage":{"free":false,"size":1}}' },
      {
        cap: { free: false, size: 16 },
        expected: '{"storage":{"free":false,"size":16}}'
      },
      {
        cap: { free: false, size: 100 },
        expected: '{"storage":{"free":false,"size":100}}'
      },
      { cap: { free: true, size: 1 }, expected: '{"storage":{"free":true,"size":1}}' },
      { cap: { free: true, size: 8 }, expected: '{"storage":{"free":true,"size":8}}' },
      {
        cap: { free: false, size: 1048576 },
        expected: '{"storage":{"free":false,"size":1048576}}'
      },
      // free:true + payment key — valid bytes though the announcer never emits it (a free pack gets
      // no Shape B); pinned so the two sides cannot diverge if either ever builds it.
      {
        cap: { free: true, size: 4, chainId: 10, token: '0xDEADBEEF' },
        expected: '{"storage":{"free":true,"size":4,"chainId":10,"token":"0xdeadbeef"}}'
      },
      // Shape B: size + chainId + token (token lower-cased)
      {
        cap: {
          free: false,
          size: 100,
          chainId: 8453,
          token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
        },
        expected:
          '{"storage":{"free":false,"size":100,"chainId":8453,"token":"0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"}}'
      },
      {
        cap: {
          free: false,
          size: 1,
          chainId: 1,
          token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
        },
        expected:
          '{"storage":{"free":false,"size":1,"chainId":1,"token":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}}'
      }
    ]

    for (const { cap, expected } of vectors) {
      it(`${JSON.stringify(cap)} -> ${expected}`, () => {
        expect(storageCapabilityContent(cap)).to.equal(expected)
      })
    }

    it('lower-cases the token regardless of input casing (both sides must match)', () => {
      const upper = storageCapabilityContent({
        free: false,
        size: 2,
        chainId: 137,
        token: '0xABCDEF0123456789ABCDEF0123456789ABCDEF01'
      })
      const lower = storageCapabilityContent({
        free: false,
        size: 2,
        chainId: 137,
        token: '0xabcdef0123456789abcdef0123456789abcdef01'
      })
      expect(upper).to.equal(lower)
    })
  })

  describe('serialization: rejected shapes', () => {
    it('rejects chainId without token (and vice versa)', () => {
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 1 })
      ).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, token: '0xabc' })
      ).to.throw()
    })
    it('rejects a payment key with no size', () => {
      expect(() =>
        storageCapabilityContent({ free: false, chainId: 1, token: '0xabc' })
      ).to.throw()
    })
    it('rejects a non-positive-integer size', () => {
      expect(() => storageCapabilityContent({ free: false, size: 0 })).to.throw()
      expect(() => storageCapabilityContent({ free: false, size: 1.5 })).to.throw()
    })
    it('rejects a non-safe-integer chainId', () => {
      expect(() =>
        storageCapabilityContent({
          free: false,
          size: 1,
          chainId: Number.MAX_SAFE_INTEGER + 2,
          token: '0xabc'
        })
      ).to.throw()
    })
    it('rejects a zero / negative chainId', () => {
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 0, token: '0xabc' })
      ).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: -1, token: '0xabc' })
      ).to.throw()
    })
    it('rejects an empty-string token', () => {
      expect(() =>
        storageCapabilityContent({ free: false, size: 1, chainId: 1, token: '' })
      ).to.throw()
    })
    it('rejects NaN / negative size and a non-safe-integer size', () => {
      expect(() => storageCapabilityContent({ free: false, size: NaN })).to.throw()
      expect(() => storageCapabilityContent({ free: false, size: -4 })).to.throw()
      expect(() =>
        storageCapabilityContent({ free: false, size: Number.MAX_SAFE_INTEGER + 2 })
      ).to.throw()
    })
    it('rejects a non-boolean free', () => {
      expect(() => storageCapabilityContent({ free: 'yes' as any, size: 1 })).to.throw()
    })
  })

  describe('bucketing', () => {
    const vectors: Array<{ value: number; bucket: number }> = [
      { value: 1, bucket: 1 },
      { value: 2, bucket: 2 },
      { value: 3, bucket: 2 },
      { value: 4, bucket: 4 },
      { value: 7, bucket: 4 },
      { value: 15, bucket: 8 },
      { value: 20, bucket: 16 },
      { value: 100, bucket: 64 },
      { value: 1000, bucket: 512 }
    ]
    for (const { value, bucket } of vectors) {
      it(`${value} -> ${bucket}`, () => {
        expect(storageBucketFor(value)).to.equal(bucket)
      })
    }

    it('storageBucketFor rejects 0, negative, non-integer and NaN', () => {
      expect(() => storageBucketFor(0)).to.throw()
      expect(() => storageBucketFor(-2)).to.throw()
      expect(() => storageBucketFor(1.5)).to.throw()
      expect(() => storageBucketFor(NaN)).to.throw()
    })

    it('storageBucketsUpTo emits every power-of-two bucket up to max', () => {
      expect(storageBucketsUpTo(20)).to.deep.equal([1, 2, 4, 8, 16])
      expect(storageBucketsUpTo(1)).to.deep.equal([1])
      expect(storageBucketsUpTo(8)).to.deep.equal([1, 2, 4, 8])
    })
    it('storageBucketsUpTo returns [] for an invalid max', () => {
      expect(storageBucketsUpTo(0)).to.deep.equal([])
      expect(storageBucketsUpTo(1.5)).to.deep.equal([])
    })
  })

  // Shared bytes->GB conversion: the single source of truth for what a byte quota means on BOTH
  // the DHT announce (free-mode bucketing) and the status `freeSizeGB` field, so they can't drift.
  describe('bytesToWholeGB', () => {
    const GB_ = 1024 * 1024 * 1024
    it('rounds down to whole GB', () => {
      expect(bytesToWholeGB(10 * GB_)).to.equal(10)
      expect(bytesToWholeGB(10.9 * GB_)).to.equal(10)
    })
    it('returns 0 for sub-1GB, zero, negative and non-finite', () => {
      expect(bytesToWholeGB(Math.floor(0.5 * GB_))).to.equal(0)
      expect(bytesToWholeGB(0)).to.equal(0)
      expect(bytesToWholeGB(-5)).to.equal(0)
      expect(bytesToWholeGB(NaN)).to.equal(0)
      expect(bytesToWholeGB(Infinity)).to.equal(0)
    })
  })
})

describe('computeStorageCapabilities', () => {
  afterEach(() => resetAnnouncedStorageForTests())

  it('returns an empty set for no storage', () => {
    expect(computeStorageCapabilities(null).size).to.equal(0)
  })

  it('paid pack: emits Shape A and Shape B for every size bucket', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        {
          id: 'p1',
          sizeGB: 4,
          durationDays: 30,
          price: 10,
          chainId: 8453,
          feeToken: '0xTOKEN'
        }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    expect([...caps].sort()).to.deep.equal(
      [
        '{"storage":{"free":false,"size":1}}',
        '{"storage":{"free":false,"size":2}}',
        '{"storage":{"free":false,"size":4}}',
        '{"storage":{"free":false,"size":1,"chainId":8453,"token":"0xtoken"}}',
        '{"storage":{"free":false,"size":2,"chainId":8453,"token":"0xtoken"}}',
        '{"storage":{"free":false,"size":4,"chainId":8453,"token":"0xtoken"}}'
      ].sort()
    )
  })

  it('free pack (price 0): emits Shape A only, free:true, no payment key', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        {
          id: 'f1',
          sizeGB: 2,
          durationDays: 30,
          price: 0,
          chainId: 8453,
          feeToken: '0xTOKEN'
        }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    expect([...caps].sort()).to.deep.equal(
      ['{"storage":{"free":true,"size":1}}', '{"storage":{"free":true,"size":2}}'].sort()
    )
  })

  it('skips a pack with an invalid sizeGB (0 / NaN / fractional / negative) without throwing', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'z', sizeGB: 0, durationDays: 30, price: 1, chainId: 1, feeToken: '0xT' },
        { id: 'n', sizeGB: NaN, durationDays: 30, price: 1, chainId: 1, feeToken: '0xT' },
        { id: 'f', sizeGB: 1.5, durationDays: 30, price: 1, chainId: 1, feeToken: '0xT' },
        {
          id: 'neg',
          sizeGB: -4,
          durationDays: 30,
          price: 1,
          chainId: 1,
          feeToken: '0xT'
        },
        { id: 'ok', sizeGB: 1, durationDays: 30, price: 1, chainId: 1, feeToken: '0xT' }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    expect(caps.has('{"storage":{"free":false,"size":1}}')).to.equal(true)
    // only the valid pack contributed
    expect([...caps].every((c) => c.includes('"size":1'))).to.equal(true)
  })

  it('a pack with a blank feeToken is skipped, the others still announce (no run-wide abort)', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        // blank feeToken -> Shape B throws inside this pack; it must be dropped, not abort the run
        { id: 'bad', sizeGB: 2, durationDays: 30, price: 5, chainId: 1, feeToken: '' },
        { id: 'ok', sizeGB: 1, durationDays: 30, price: 5, chainId: 2, feeToken: '0xOK' }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    // the good pack is fully present...
    expect(caps.has('{"storage":{"free":false,"size":1}}')).to.equal(true)
    expect(
      caps.has('{"storage":{"free":false,"size":1,"chainId":2,"token":"0xok"}}')
    ).to.equal(true)
    // ...and nothing from the bad pack leaked (no partial Shape A for it either)
    expect([...caps].some((c) => c.includes('"size":2'))).to.equal(false)
  })

  it('mixed paid + free packs in one config: both shapes for paid, Shape A only for free', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        {
          id: 'paid',
          sizeGB: 2,
          durationDays: 30,
          price: 5,
          chainId: 1,
          feeToken: '0xT'
        },
        { id: 'free', sizeGB: 1, durationDays: 30, price: 0, chainId: 1, feeToken: '0xT' }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    expect([...caps].sort()).to.deep.equal(
      [
        // paid pack: Shape A + Shape B
        '{"storage":{"free":false,"size":1}}',
        '{"storage":{"free":false,"size":2}}',
        '{"storage":{"free":false,"size":1,"chainId":1,"token":"0xt"}}',
        '{"storage":{"free":false,"size":2,"chainId":1,"token":"0xt"}}',
        // free pack: Shape A only
        '{"storage":{"free":true,"size":1}}'
      ].sort()
    )
  })

  it('lower-cases a mixed-case pack feeToken at the announcer level', () => {
    const storage: any = {
      isPaidMode: () => true,
      listPacks: () => [
        {
          id: 'p',
          sizeGB: 1,
          durationDays: 30,
          price: 5,
          chainId: 8453,
          feeToken: '0xA0b86991C6218b36c1d19D4a2e9Eb0cE3606eB48'
        }
      ]
    }
    const caps = computeStorageCapabilities(storage)
    expect(
      caps.has(
        '{"storage":{"free":false,"size":1,"chainId":8453,"token":"0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"}}'
      )
    ).to.equal(true)
  })

  it('free mode with a quota: emits sized free:true buckets up to the cap', () => {
    const storage: any = {
      isPaidMode: () => false,
      getPerBucketQuotaBytes: () => 10 * GB
    }
    const caps = computeStorageCapabilities(storage)
    expect([...caps].sort()).to.deep.equal(
      [
        '{"storage":{"free":true,"size":1}}',
        '{"storage":{"free":true,"size":2}}',
        '{"storage":{"free":true,"size":4}}',
        '{"storage":{"free":true,"size":8}}'
      ].sort()
    )
  })

  it('free mode unlimited: emits only the bare free marker', () => {
    const storage: any = { isPaidMode: () => false, getPerBucketQuotaBytes: () => 0 }
    const caps = computeStorageCapabilities(storage)
    expect([...caps]).to.deep.equal(['{"storage":{"free":true}}'])
  })

  it('free mode sub-1GB quota: falls back to the bare free marker', () => {
    const storage: any = {
      isPaidMode: () => false,
      getPerBucketQuotaBytes: () => Math.floor(0.5 * GB)
    }
    const caps = computeStorageCapabilities(storage)
    expect([...caps]).to.deep.equal(['{"storage":{"free":true}}'])
  })
})

describe('p2pAnnounceStorage: advertise + cancel reconciliation', () => {
  beforeEach(() => resetAnnouncedStorageForTests())
  afterEach(() => {
    resetAnnouncedStorageForTests()
    sinon.restore()
  })

  function buildFakeNode(storage: any) {
    const advertised: string[] = []
    const cancelled: string[] = []
    const advertiseString = sinon.stub().callsFake((content: string) => {
      advertised.push(content)
      return Promise.resolve(true)
    })
    const cancelAdvertiseString = sinon.stub().callsFake((content: string) => {
      cancelled.push(content)
      return Promise.resolve()
    })
    const node: any = {
      getP2PNode: () => ({ advertiseString, cancelAdvertiseString }),
      getPersistentStorage: () => storage
    }
    return { node, advertised, cancelled, advertiseString, cancelAdvertiseString }
  }

  it('no-op when P2P is not available', async () => {
    const node: any = { getP2PNode: (): any => null, getPersistentStorage: () => ({}) }
    await p2pAnnounceStorage(node) // must not throw
  })

  it('advertises the computed capabilities on first run', async () => {
    const storage = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 2, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const { node, advertised } = buildFakeNode(storage)
    await p2pAnnounceStorage(node)
    expect(advertised.sort()).to.deep.equal(
      [
        '{"storage":{"free":false,"size":1}}',
        '{"storage":{"free":false,"size":2}}',
        '{"storage":{"free":false,"size":1,"chainId":1,"token":"0xt"}}',
        '{"storage":{"free":false,"size":2,"chainId":1,"token":"0xt"}}'
      ].sort()
    )
  })

  it('cancels a withdrawn capability on the next run (no hysteresis for local config)', async () => {
    // First run advertises a 2 GB pack.
    const twoGB = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 2, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const first = buildFakeNode(twoGB)
    await p2pAnnounceStorage(first.node)

    // Second run: pack shrank to 1 GB, so the size:2 strings must be cancelled immediately.
    const oneGB = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const second = buildFakeNode(oneGB)
    await p2pAnnounceStorage(second.node)
    expect(second.cancelled.sort()).to.deep.equal(
      [
        '{"storage":{"free":false,"size":2}}',
        '{"storage":{"free":false,"size":2,"chainId":1,"token":"0xt"}}'
      ].sort()
    )
  })

  it('cancels everything when storage is removed (empty set is authoritative)', async () => {
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const first = buildFakeNode(paid)
    await p2pAnnounceStorage(first.node)

    // storage now null (disabled via reload): the previously advertised strings must be cancelled.
    const second = buildFakeNode(null)
    await p2pAnnounceStorage(second.node)
    expect(second.cancelled.sort()).to.deep.equal(
      [
        '{"storage":{"free":false,"size":1}}',
        '{"storage":{"free":false,"size":1,"chainId":1,"token":"0xt"}}'
      ].sort()
    )
    expect(second.advertised).to.deep.equal([])
  })

  it('retries a failed cancel on the next run', async () => {
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const first = buildFakeNode(paid)
    await p2pAnnounceStorage(first.node)

    // Withdraw storage, but make the first cancel attempt fail.
    const advertised: string[] = []
    const cancelCalls: string[] = []
    let failOnce = true
    const node: any = {
      getP2PNode: () => ({
        advertiseString: sinon.stub().callsFake((c: string) => {
          advertised.push(c)
          return Promise.resolve(true)
        }),
        cancelAdvertiseString: sinon.stub().callsFake((c: string) => {
          cancelCalls.push(c)
          if (failOnce) {
            failOnce = false
            return Promise.reject(new Error('datastore delete failed'))
          }
          return Promise.resolve()
        })
      }),
      getPersistentStorage: (): any => null
    }
    await p2pAnnounceStorage(node) // one cancel fails
    await p2pAnnounceStorage(node) // retried
    // The failed string was attempted twice overall (once failing, once succeeding).
    const sizeOne = '{"storage":{"free":false,"size":1}}'
    expect(cancelCalls.filter((c) => c === sizeOne).length).to.be.greaterThan(1)
  })

  it('a successful-cancel string converges: no further cancel on a third run', async () => {
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    await p2pAnnounceStorage(buildFakeNode(paid).node) // advertise
    const second = buildFakeNode(null)
    await p2pAnnounceStorage(second.node) // cancel all (succeeds)
    const third = buildFakeNode(null)
    await p2pAnnounceStorage(third.node) // nothing left to cancel
    expect(third.cancelled).to.deep.equal([])
    expect(third.advertised).to.deep.equal([])
  })

  it('advertiseString returning false does not throw and keeps the string tracked for retry', async () => {
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    // First run: no DHT peers yet -> advertiseString resolves false (queued, not advertised).
    const queued: string[] = []
    const nodeA: any = {
      getP2PNode: () => ({
        advertiseString: sinon.stub().callsFake((c: string) => {
          queued.push(c)
          return Promise.resolve(false)
        }),
        cancelAdvertiseString: sinon.stub().resolves()
      }),
      getPersistentStorage: () => paid
    }
    await p2pAnnounceStorage(nodeA) // must not throw
    expect(queued.length).to.be.greaterThan(0)

    // The strings stay tracked (believed-advertised), so a later run with the SAME config does not
    // re-cancel them (they are still in `capabilities`, so toCancel stays empty).
    const second = buildFakeNode(paid)
    await p2pAnnounceStorage(second.node)
    expect(second.cancelled).to.deep.equal([])
  })

  it('one advertise failure does not stop the other strings advertising, and never throws', async () => {
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 2, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const okAdvertised: string[] = []
    const node: any = {
      getP2PNode: () => ({
        advertiseString: sinon.stub().callsFake((c: string) => {
          if (c === '{"storage":{"free":false,"size":1}}') {
            return Promise.reject(new Error('provide failed'))
          }
          okAdvertised.push(c)
          return Promise.resolve(true)
        }),
        cancelAdvertiseString: sinon.stub().resolves()
      }),
      getPersistentStorage: () => paid
    }
    await p2pAnnounceStorage(node) // must not throw despite one rejection
    // the other three strings still advertised
    expect(okAdvertised.length).to.equal(3)
  })

  it('never throws (and never mass-cancels) when getPersistentStorage throws — process-fatal guard', async () => {
    // An unhandled rejection in this fire-and-forget job would hit the process-wide
    // unhandledRejection -> process.exit(1) handler, killing the node. The top-level try/catch must
    // absorb it. A throw mid-compute must also not leave the set mutated into a mass-cancel.
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 1, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    await p2pAnnounceStorage(buildFakeNode(paid).node) // seed announcedStorage

    const throwing: any = {
      getP2PNode: () => ({
        advertiseString: sinon.stub().resolves(true),
        cancelAdvertiseString: sinon.stub().resolves()
      }),
      getPersistentStorage: () => {
        throw new Error('storage lookup blew up')
      }
    }
    await p2pAnnounceStorage(throwing) // must resolve, not reject

    // The tracked set is untouched: a later healthy run with the same config cancels nothing.
    const after = buildFakeNode(paid)
    await p2pAnnounceStorage(after.node)
    expect(after.cancelled).to.deep.equal([])
  })

  it('serializes overlapping runs so the shared tracked set is not corrupted', async () => {
    // Fire a cron-like run and a pushConfig-like run WITHOUT awaiting the first, to force overlap.
    // runChain must serialize them so the final reconciliation is correct: run 1 advertises a 2 GB
    // pack, run 2 sees storage removed and cancels exactly what run 1 advertised.
    const paid = {
      isPaidMode: () => true,
      listPacks: () => [
        { id: 'p1', sizeGB: 2, durationDays: 30, price: 5, chainId: 1, feeToken: '0xT' }
      ]
    }
    const first = buildFakeNode(paid)
    const second = buildFakeNode(null)
    const p1 = p2pAnnounceStorage(first.node)
    const p2 = p2pAnnounceStorage(second.node) // queued behind p1
    await Promise.all([p1, p2])
    // run 1 advertised all 4 strings; run 2 cancelled exactly those (it saw the full set, not a
    // half-populated one).
    expect(first.advertised.length).to.equal(4)
    expect(second.cancelled.sort()).to.deep.equal([...first.advertised].sort())
    expect(second.advertised).to.deep.equal([])
  })
})
