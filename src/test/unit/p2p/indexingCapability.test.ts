import { expect } from 'chai'
import sinon from 'sinon'
import { indexingCapabilityContent } from '../../../components/P2P/indexingCapability.js'
import { P2P_LOGGER } from '../../../utils/logging/common.js'
import { p2pAnnounceIndexing } from '../../../utils/cronjobs/p2pAnnounceIndexing.js'
import { OceanIndexer } from '../../../components/Indexer/index.js'

/**
 * Golden vectors for the indexing-capability content string.
 *
 * A cooperating implementation of this same format lives in a separate package that this
 * repository does not depend on — the discovery (query) side runs there (ocean.js / ocean-cli),
 * the announce side runs here. Both derive the same content id from the same input (`chainId`)
 * via independently written code, so this table is the contract between the two: if either side
 * ever disagrees with a row here, a discovery silently returns zero providers instead of failing
 * loudly, which is exactly why the bytes are pinned down explicitly, row for row, identically in
 * both repositories.
 *
 * The table is append-only. Editing or removing an existing row changes what bytes get hashed
 * for everything already relying on it, which is a breaking format change, not a routine update.
 */
describe('Indexing capability format: golden vectors', () => {
  describe('serialization', () => {
    const vectors: Array<{ chainId: number; expected: string }> = [
      { chainId: 1, expected: '{"indexing":{"chainId":1}}' },
      { chainId: 137, expected: '{"indexing":{"chainId":137}}' },
      { chainId: 8996, expected: '{"indexing":{"chainId":8996}}' },
      { chainId: 11155111, expected: '{"indexing":{"chainId":11155111}}' },
      { chainId: 23294, expected: '{"indexing":{"chainId":23294}}' },
      // prefix-related ids must never collide (1 vs 10 vs 100), common production chains,
      // and the largest integer a JS number represents exactly (cross-language boundary:
      // ocean.js / ocean-cli must emit these as plain decimal digits, no exponent or separators)
      { chainId: 10, expected: '{"indexing":{"chainId":10}}' },
      { chainId: 100, expected: '{"indexing":{"chainId":100}}' },
      { chainId: 56, expected: '{"indexing":{"chainId":56}}' },
      { chainId: 42161, expected: '{"indexing":{"chainId":42161}}' },
      { chainId: 80002, expected: '{"indexing":{"chainId":80002}}' },
      {
        chainId: Number.MAX_SAFE_INTEGER,
        expected: '{"indexing":{"chainId":9007199254740991}}'
      }
    ]

    for (const { chainId, expected } of vectors) {
      it(`{chainId: ${chainId}} -> ${expected}`, () => {
        expect(indexingCapabilityContent({ chainId })).to.equal(expected)
      })
    }
  })

  describe('validation', () => {
    const invalid: Array<{ label: string; chainId: any }> = [
      { label: 'zero', chainId: 0 },
      { label: 'negative', chainId: -1 },
      { label: 'non-integer', chainId: 1.5 },
      { label: 'NaN', chainId: NaN },
      { label: 'undefined', chainId: undefined },
      { label: 'string', chainId: '1' },
      { label: 'numeric-looking string with padding', chainId: ' 1' },
      { label: 'null', chainId: null },
      { label: 'boolean true', chainId: true },
      { label: 'Infinity', chainId: Infinity },
      { label: 'negative zero', chainId: -0 },
      { label: 'bigint', chainId: 1n },
      { label: 'object', chainId: {} },
      // above Number.MAX_SAFE_INTEGER: isSafeInteger rejects it, so it can never reach the
      // exponential-serialization path (1e+21) that a mirror implementation could not reproduce
      { label: 'unsafe integer 1e21', chainId: 1e21 },
      { label: 'MAX_SAFE_INTEGER + 1', chainId: Number.MAX_SAFE_INTEGER + 1 }
    ]

    for (const { label, chainId } of invalid) {
      it(`throws on a ${label} chainId`, () => {
        expect(() => indexingCapabilityContent({ chainId })).to.throw(
          'must be a positive safe integer'
        )
      })
    }
  })

  describe('required negative test: no qualifier can influence the serialized string', () => {
    // The typed shape is exactly {chainId} - there is nowhere to put a network name or block
    // height, so this asserts that extra data spread onto the object cannot change the bytes.
    it('produces the same string regardless of any extra network/block data nearby', () => {
      const plain = indexingCapabilityContent({ chainId: 137 })
      const withExtra = { chainId: 137, network: 'polygon', block: 12345 } as const
      expect(indexingCapabilityContent(withExtra)).to.equal(plain)
    })
  })
})

describe('OceanIndexer.getStartedChains', () => {
  // Exercises the real method on the prototype without constructing a full OceanIndexer (which
  // would start crawling). Only `this.indexers` is needed; each value stands in for a ChainIndexer
  // exposing hasStartedCrawling().
  function withIndexers(entries: Array<[number, boolean]>): OceanIndexer {
    const indexers = new Map(
      entries.map(([chainId, started]) => [
        chainId,
        { hasStartedCrawling: () => started } as any
      ])
    )
    const instance: any = Object.create(OceanIndexer.prototype)
    instance.indexers = indexers
    return instance as OceanIndexer
  }

  it('returns only chains whose indexer has started crawling', () => {
    const indexer = withIndexers([
      [1, true],
      [137, false], // registered but stalled (e.g. bad RPC) -> excluded
      [8996, true]
    ])
    expect(indexer.getStartedChains().sort()).to.deep.equal([1, 8996])
  })

  it('returns an empty array when nothing has started', () => {
    expect(withIndexers([[1, false]]).getStartedChains()).to.deep.equal([])
    expect(withIndexers([]).getStartedChains()).to.deep.equal([])
  })

  it('returns a fresh array that does not alias the indexer map', () => {
    const indexer = withIndexers([[1, true]])
    const chains = indexer.getStartedChains()
    chains.push(999)
    expect(indexer.getStartedChains()).to.deep.equal([1])
  })
})

describe('p2pAnnounceIndexing', () => {
  afterEach(() => sinon.restore())

  function buildFakeNode(opts: {
    startedChains?: number[]
    hasIndexer?: boolean
    hasP2P?: boolean
    advertiseResult?: boolean | ((content: string) => Promise<boolean>)
  }) {
    const advertised: string[] = []
    const advertiseString = sinon.stub().callsFake((content: string) => {
      advertised.push(content)
      if (typeof opts.advertiseResult === 'function') {
        return opts.advertiseResult(content)
      }
      return Promise.resolve(opts.advertiseResult ?? true)
    })
    const node: any = {
      getIndexer: () =>
        opts.hasIndexer === false
          ? undefined
          : { getStartedChains: () => opts.startedChains ?? [] },
      getP2PNode: () => (opts.hasP2P === false ? undefined : { advertiseString })
    }
    return { node, advertised, advertiseString }
  }

  it('advertises one capability string per started chain', async () => {
    const { node, advertised } = buildFakeNode({ startedChains: [1, 137, 8996] })
    await p2pAnnounceIndexing(node)
    expect(advertised.sort()).to.deep.equal(
      [
        '{"indexing":{"chainId":1}}',
        '{"indexing":{"chainId":137}}',
        '{"indexing":{"chainId":8996}}'
      ].sort()
    )
  })

  it('is a no-op when the node has no indexer', async () => {
    const { node, advertiseString } = buildFakeNode({ hasIndexer: false })
    await p2pAnnounceIndexing(node)
    expect(advertiseString.called).to.equal(false)
  })

  it('is a no-op when the node has no P2P', async () => {
    const { node, advertiseString } = buildFakeNode({
      startedChains: [1],
      hasP2P: false
    })
    await p2pAnnounceIndexing(node)
    expect(advertiseString.called).to.equal(false)
  })

  it('is a no-op when no chains have started', async () => {
    const { node, advertiseString } = buildFakeNode({ startedChains: [] })
    await p2pAnnounceIndexing(node)
    expect(advertiseString.called).to.equal(false)
  })

  it('dedupes a chain that appears more than once', async () => {
    const { node, advertised } = buildFakeNode({ startedChains: [137, 137] })
    await p2pAnnounceIndexing(node)
    expect(advertised).to.deep.equal(['{"indexing":{"chainId":137}}'])
  })

  it('does not throw when a provide rejects (failure is logged, not propagated)', async () => {
    const { node, advertiseString } = buildFakeNode({
      startedChains: [1],
      advertiseResult: () => Promise.reject(new Error('boom'))
    })
    await p2pAnnounceIndexing(node)
    expect(advertiseString.called).to.equal(true)
  })

  describe('edge cases', () => {
    function stubLogger() {
      return {
        debug: sinon.stub(P2P_LOGGER, 'debug'),
        warn: sinon.stub(P2P_LOGGER, 'warn'),
        error: sinon.stub(P2P_LOGGER, 'error')
      }
    }

    it('skips an invalid started chain but still advertises the valid ones', async () => {
      const log = stubLogger()
      const { node, advertised } = buildFakeNode({ startedChains: [1, 0, -5, 1.5, 137] })
      await p2pAnnounceIndexing(node)
      expect(advertised.sort()).to.deep.equal(
        ['{"indexing":{"chainId":1}}', '{"indexing":{"chainId":137}}'].sort()
      )
      // one error log per invalid id, and no top-level abort
      const errors = log.error.getCalls().map((c) => String(c.args[0]))
      expect(errors.filter((e) => e.includes('skipping invalid chainId'))).to.have.length(
        3
      )
      expect(errors.some((e) => e.includes('aborted'))).to.equal(false)
    })

    it('is a no-op (no provide) when every started chain is invalid', async () => {
      stubLogger()
      const { node, advertiseString } = buildFakeNode({ startedChains: [0, NaN] })
      await p2pAnnounceIndexing(node)
      expect(advertiseString.called).to.equal(false)
    })

    it('does not count advertiseString()===false (queued, no DHT peers) as advertised', async () => {
      const log = stubLogger()
      const { node, advertiseString } = buildFakeNode({
        startedChains: [1, 137],
        advertiseResult: false
      })
      await p2pAnnounceIndexing(node)
      expect(advertiseString.callCount).to.equal(2)
      const summary = log.debug.getCalls().map((c) => String(c.args[0]))
      expect(summary.some((l) => l.includes('advertised 0/2'))).to.equal(true)
      // queued is not a failure: no warn summary
      expect(log.warn.called).to.equal(false)
    })

    it('counts only true results in a mixed true/false run', async () => {
      const log = stubLogger()
      const { node } = buildFakeNode({
        startedChains: [1, 137],
        advertiseResult: (c) => Promise.resolve(c.includes('"chainId":1}'))
      })
      await p2pAnnounceIndexing(node)
      const summary = log.debug.getCalls().map((c) => String(c.args[0]))
      expect(summary.some((l) => l.includes('advertised 1/2'))).to.equal(true)
    })

    it('one rejecting provide does not stop the others, and is reported as failed', async () => {
      const log = stubLogger()
      const { node, advertised } = buildFakeNode({
        startedChains: [1, 137, 8996],
        advertiseResult: (c) =>
          c.includes('"chainId":137}')
            ? Promise.reject(new Error('boom'))
            : Promise.resolve(true)
      })
      await p2pAnnounceIndexing(node)
      expect(advertised).to.have.length(3)
      const warns = log.warn.getCalls().map((c) => String(c.args[0]))
      expect(
        warns.some((l) => l.includes('advertised 2/3') && l.includes('(1 failed)'))
      ).to.equal(true)
    })

    it('a timeout is logged at debug and not counted as failed (no warn summary)', async () => {
      const log = stubLogger()
      const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
      const { node } = buildFakeNode({
        startedChains: [1],
        advertiseResult: () => Promise.reject(timeout)
      })
      await p2pAnnounceIndexing(node)
      expect(log.warn.called).to.equal(false)
      expect(log.error.called).to.equal(false)
    })

    it('swallows a throwing getStartedChains() (top-level guard, no unhandled rejection)', async () => {
      const log = stubLogger()
      const node: any = {
        getIndexer: () => ({
          getStartedChains: () => {
            throw new Error('indexer gone')
          }
        }),
        getP2PNode: () => ({ advertiseString: sinon.stub() })
      }
      await p2pAnnounceIndexing(node) // must resolve
      expect(String(log.error.firstCall.args[0])).to.contain('aborted')
    })

    it('swallows a throwing getP2PNode()', async () => {
      stubLogger()
      const node: any = {
        getIndexer: () => ({ getStartedChains: () => [1] }),
        getP2PNode: () => {
          throw new Error('p2p gone')
        }
      }
      await p2pAnnounceIndexing(node)
    })

    it('advertises on every invocation (re-provide each tick, no stale per-process memo)', async () => {
      const { node, advertiseString } = buildFakeNode({ startedChains: [1] })
      await p2pAnnounceIndexing(node)
      await p2pAnnounceIndexing(node)
      expect(advertiseString.callCount).to.equal(2)
    })

    it('picks up a chain that started between ticks', async () => {
      const chains = [1]
      const advertised: string[] = []
      const node: any = {
        getIndexer: () => ({ getStartedChains: () => [...chains] }),
        getP2PNode: () => ({
          advertiseString: (c: string) => {
            advertised.push(c)
            return Promise.resolve(true)
          }
        })
      }
      await p2pAnnounceIndexing(node)
      chains.push(137)
      await p2pAnnounceIndexing(node)
      expect(advertised).to.deep.equal([
        '{"indexing":{"chainId":1}}',
        '{"indexing":{"chainId":1}}',
        '{"indexing":{"chainId":137}}'
      ])
    })
  })
})
