import { expect } from 'chai'
import sinon from 'sinon'
import { OceanP2P } from '../../../components/P2P/index.js'
import {
  OceanIndexer,
  INDEXER_DDO_EVENT_EMITTER,
  INDEXER_CRAWLING_EVENT_EMITTER
} from '../../../components/Indexer/index.js'
import { indexingCapabilityContent } from '../../../components/P2P/indexingCapability.js'
import {
  p2pAnnounceC2D,
  resetAnnouncedC2DForTests
} from '../../../utils/cronjobs/p2pAnnounceC2D.js'
import { OceanNode } from '../../../OceanNode.js'
import { p2pDhtCancel } from '../../../telemetry/metrics.js'
import { EVENTS, MetadataStates } from '../../../utils/index.js'
import { c2dCapabilityContent } from '../../../components/P2P/c2dCapability.js'

/**
 * Issue #1658: every DHT advertise must be paired with a cancel, or kad-dht reprovides our own
 * provider records forever.
 */

function p2pWith(contentRouting: any): any {
  const node: any = Object.create(OceanP2P.prototype)
  node._pendingAdvertise = []
  node.keyManager = { getPeerIdString: () => '12D3KooTestLocalPeer' }
  node._libp2p = {
    services: { dht: { routingTable: { size: 20 } } },
    getConnections: () => [{}],
    contentRouting
  }
  return node
}

describe('OceanP2P.cancelAdvertiseString', () => {
  afterEach(() => sinon.restore())

  it('cancels the same CID that advertiseString provided', async () => {
    const provide = sinon.stub().resolves()
    const cancelReprovide = sinon.stub().resolves()
    const node = p2pWith({ provide, cancelReprovide })
    await node.advertiseString('did:op:abc')
    await node.cancelAdvertiseString('did:op:abc')
    expect(provide.calledOnce).to.equal(true)
    expect(cancelReprovide.calledOnce).to.equal(true)
    expect(cancelReprovide.firstCall.args[0].toString()).to.equal(
      provide.firstCall.args[0].toString()
    )
  })

  it('drops the string from the pending-advertise retry queue, keeping others', async () => {
    const node = p2pWith({ cancelReprovide: sinon.stub().resolves() })
    node._pendingAdvertise = ['did:op:a', 'did:op:b']
    await node.cancelAdvertiseString('did:op:a')
    expect(node._pendingAdvertise).to.deep.equal(['did:op:b'])
  })

  it('works with zero DHT peers and is idempotent', async () => {
    const cancelReprovide = sinon.stub().resolves()
    const node = p2pWith({ cancelReprovide })
    node._libp2p.services.dht.routingTable.size = 0
    await node.cancelAdvertiseString('did:op:never')
    await node.cancelAdvertiseString('did:op:never')
    expect(cancelReprovide.calledTwice).to.equal(true)
  })

  it('counts ok / fail outcomes on p2pDhtCancel and rethrows', async () => {
    const add = sinon.stub(p2pDhtCancel, 'add')
    const cancelReprovide = sinon.stub()
    cancelReprovide.onFirstCall().resolves()
    cancelReprovide.onSecondCall().rejects(new Error('datastore boom'))
    const node = p2pWith({ cancelReprovide })
    await node.cancelAdvertiseString('did:op:x')
    let caught: Error
    try {
      await node.cancelAdvertiseString('did:op:x')
    } catch (e) {
      caught = e
    }
    expect(caught?.message).to.equal('datastore boom')
    expect(add.firstCall.args).to.deep.equal([1, { outcome: 'ok' }])
    expect(add.secondCall.args).to.deep.equal([1, { outcome: 'fail' }])
  })

  it('still removes from the pending queue when cancelReprovide fails', async () => {
    const node = p2pWith({ cancelReprovide: sinon.stub().rejects(new Error('x')) })
    node._pendingAdvertise = ['did:op:a']
    try {
      await node.cancelAdvertiseString('did:op:a')
    } catch (e) {}
    expect(node._pendingAdvertise).to.deep.equal([])
  })
})

describe('OceanP2P.advertiseString supersedes a stale pending cancel', () => {
  afterEach(() => sinon.restore())

  // A successful provide is the latest expressed intent, so it must drop any earlier withdrawal
  // still queued in _pendingCancel - otherwise a later flush would cancel the record we just
  // wrote (chain-stop cancel fails -> queued -> admin restarts the chain -> this re-advertise
  // succeeds -> stale retry deletes it). Symmetric to cancelAdvertiseString dropping _pendingAdvertise.
  it('drops the content from _pendingCancel, keeping others', async () => {
    const node = p2pWith({ provide: sinon.stub().resolves() })
    node._pendingCancel = ['did:op:abc', 'did:op:keep']
    const result = await node.advertiseString('did:op:abc')
    expect(result).to.equal(true)
    expect(node._pendingCancel).to.deep.equal(['did:op:keep'])
  })

  it('does not touch _pendingCancel when it could not provide (no peers)', async () => {
    const node = p2pWith({ provide: sinon.stub().resolves() })
    node._libp2p.services.dht.routingTable.size = 0
    node._libp2p.getConnections = (): any[] => []
    node._pendingCancel = ['did:op:abc']
    const result = await node.advertiseString('did:op:abc')
    expect(result).to.equal(false)
    expect(node._pendingCancel).to.deep.equal(['did:op:abc'])
  })

  // The flush iterates a snapshot (cancelList) but awaits each cancel. If a concurrent advertise
  // lands while an earlier entry is cancelling and removes a LATER entry from the live
  // _pendingCancel, the loop must honour the live queue, not the stale snapshot, or it deletes the
  // record that fresh advertise just wrote. (The interleaving CodeRabbit flagged on PR #1685.)
  it('_flushAdvertiseQueue skips a snapshot entry an advertise superseded mid-flush', async () => {
    const node: any = Object.create(OceanP2P.prototype)
    node._pendingAdvertise = []
    node._pendingCancel = ['did:op:a', 'did:op:b']
    const cancelAdvertiseString = sinon.stub().callsFake((content: string) => {
      if (content === 'did:op:a') {
        // a concurrent advertiseString for did:op:b completes while we await did:op:a's cancel:
        // it supersedes b's withdrawal and drops it from the live queue (per the advertiseString fix)
        node._pendingCancel = node._pendingCancel.filter((c: string) => c !== 'did:op:b')
      }
      return Promise.resolve()
    })
    node.cancelAdvertiseString = cancelAdvertiseString
    await node._flushAdvertiseQueue()
    // did:op:b must NOT be cancelled from the stale snapshot
    expect(cancelAdvertiseString.calledOnceWithExactly('did:op:a')).to.equal(true)
    expect(node._pendingCancel).to.deep.equal([])
  })
})

describe('Indexer relay: METADATA_UNADVERTISE emission', () => {
  let indexer: any
  let unadvertised: string[]
  let listener: (did: string) => void

  // These assertions count emits on the shared module-level INDEXER_* emitters, so any relay
  // handler leaked by an earlier suite (e.g. an OceanIndexer constructed and only
  // stopAllChainIndexers()'d, not stop()'d) would double-fire and break the counts. Snapshot the
  // crawling emitter's listeners, run each test on a clean slate, and restore them afterwards so
  // this suite is hermetic regardless of test order.
  let savedCrawlingListeners: Array<{
    event: string | symbol
    handler: (...a: any[]) => void
  }>
  before(() => {
    savedCrawlingListeners = []
    for (const event of INDEXER_CRAWLING_EVENT_EMITTER.eventNames()) {
      for (const handler of INDEXER_CRAWLING_EVENT_EMITTER.rawListeners(event)) {
        savedCrawlingListeners.push({ event, handler: handler as (...a: any[]) => void })
      }
    }
    INDEXER_CRAWLING_EVENT_EMITTER.removeAllListeners()
  })
  after(() => {
    INDEXER_CRAWLING_EVENT_EMITTER.removeAllListeners()
    for (const { event, handler } of savedCrawlingListeners) {
      INDEXER_CRAWLING_EVENT_EMITTER.on(event, handler)
    }
  })

  beforeEach(() => {
    indexer = Object.create(OceanIndexer.prototype)
    indexer.crawlingEventHandlers = []
    indexer.setupEventListeners()
    unadvertised = []
    listener = (did: string) => unadvertised.push(did)
    INDEXER_DDO_EVENT_EMITTER.on(EVENTS.METADATA_UNADVERTISE, listener)
  })
  afterEach(() => {
    INDEXER_DDO_EVENT_EMITTER.removeListener(EVENTS.METADATA_UNADVERTISE, listener)
    indexer.teardownEventListeners()
  })

  const fire = async (type: string, state: number | undefined, withData = true) => {
    INDEXER_CRAWLING_EVENT_EMITTER.emit(type, {
      chainId: 8996,
      data: withData
        ? {
            id: 'did:op:1',
            indexedMetadata: { nft: state === undefined ? {} : { state } }
          }
        : undefined
    })
    await new Promise((resolve) => setImmediate(resolve))
  }

  for (const [name, state] of [
    ['END_OF_LIFE', MetadataStates.END_OF_LIFE],
    ['DEPRECATED', MetadataStates.DEPRECATED],
    ['REVOKED', MetadataStates.REVOKED]
  ] as [string, number][]) {
    for (const type of [EVENTS.METADATA_STATE, EVENTS.METADATA_UPDATED]) {
      it(`emits on ${type} with state ${name}`, async () => {
        await fire(type, state)
        expect(unadvertised).to.deep.equal(['did:op:1'])
      })
    }
  }

  it('does NOT emit for ACTIVE, ORDERING_DISABLED or UNLISTED', async () => {
    for (const state of [
      MetadataStates.ACTIVE,
      MetadataStates.ORDERING_DISABLED,
      MetadataStates.UNLISTED
    ]) {
      await fire(EVENTS.METADATA_STATE, state)
    }
    expect(unadvertised).to.deep.equal([])
  })

  it('does NOT emit on METADATA_CREATED or ORDER_STARTED even with a non-discoverable state', async () => {
    await fire(EVENTS.METADATA_CREATED, MetadataStates.REVOKED)
    await fire(EVENTS.ORDER_STARTED, MetadataStates.REVOKED)
    expect(unadvertised).to.deep.equal([])
  })

  it('does not throw / emit when nft.state is missing or data is absent', async () => {
    await fire(EVENTS.METADATA_STATE, undefined)
    await fire(EVENTS.METADATA_STATE, MetadataStates.REVOKED, false)
    expect(unadvertised).to.deep.equal([])
  })
})

describe('OceanIndexer.stopChainIndexer cancels the capability advertisement', () => {
  afterEach(() => sinon.restore())

  function indexerWith(chainId: number) {
    const indexer: any = Object.create(OceanIndexer.prototype)
    indexer.indexers = new Map([[chainId, { stop: sinon.stub().resolves() }]])
    return indexer
  }

  it('cancels indexingCapabilityContent for that chain', async () => {
    const cancel = sinon.stub().resolves()
    sinon
      .stub(OceanNode, 'getInstance')
      .returns({ getP2PNode: () => ({ cancelAdvertiseString: cancel }) } as any)
    const indexer = indexerWith(8996)
    await indexer.stopChainIndexer(8996)
    expect(cancel.callCount).to.equal(1)
    expect(cancel.firstCall.args).to.deep.equal([
      indexingCapabilityContent({ chainId: 8996 })
    ])
    expect(indexer.indexers.has(8996)).to.equal(false)
  })

  it('does not cancel for an unknown chain', async () => {
    const cancel = sinon.stub().resolves()
    sinon
      .stub(OceanNode, 'getInstance')
      .returns({ getP2PNode: () => ({ cancelAdvertiseString: cancel }) } as any)
    await indexerWith(8996).stopChainIndexer(1)
    expect(cancel.called).to.equal(false)
  })

  it('does not fail when P2P is disabled or the cancel rejects', async () => {
    const getInstance = sinon.stub(OceanNode, 'getInstance')
    getInstance.returns({ getP2PNode: (): any => undefined } as any)
    await indexerWith(8996).stopChainIndexer(8996)
    const queueCancelRetry = sinon.stub()
    getInstance.returns({
      getP2PNode: () => ({
        cancelAdvertiseString: sinon.stub().rejects(new Error('x')),
        queueCancelRetry
      })
    } as any)
    const indexer = indexerWith(8996)
    await indexer.stopChainIndexer(8996)
    expect(indexer.indexers.has(8996)).to.equal(false)
    // a failed cancel is handed to the P2P retry queue rather than dropped (issue #1658 S2)
    expect(queueCancelRetry.calledOnce).to.equal(true)
  })
})

describe('p2pAnnounceC2D cancels withdrawn capabilities', () => {
  // The cron keeps the previous run's capability set in module-level state; reset it so these
  // scenarios do not leak into one another (and are independent of suite ordering).
  beforeEach(() => resetAnnouncedC2DForTests())
  afterEach(() => {
    resetAnnouncedC2DForTests()
    sinon.restore()
  })

  function fakeNode(
    environments: any[],
    cancel: sinon.SinonStub = sinon.stub().resolves()
  ) {
    const advertised: string[] = []
    const node: any = {
      getC2DEngines: () => ({ fetchEnvironments: sinon.stub().resolves(environments) }),
      getP2PNode: () => ({
        advertiseString: (c: string): Promise<boolean> => {
          advertised.push(c)
          return Promise.resolve(true)
        },
        cancelAdvertiseString: cancel
      })
    }
    return { node, advertised, cancel }
  }
  const env = (max: number): any[] => [
    { id: 'e', resources: [{ id: 'fpgaX', type: 'fpgaX', max, min: 1 }] }
  ]

  it('cancels a dropped capability only after it is absent for two consecutive runs (hysteresis)', async () => {
    const first = fakeNode(env(4)) // buckets 1, 2, 4
    await p2pAnnounceC2D(first.node)
    const second = fakeNode(env(2))
    await p2pAnnounceC2D(second.node)
    // first absent run: a candidate only, nothing cancelled yet (S4 hysteresis guard)
    expect(second.cancel.called).to.equal(false)
    const still = new Set(second.advertised)
    const dropped = first.advertised.filter((c) => !still.has(c))
    expect(dropped.length).to.be.greaterThan(0)
    // second consecutive absent run: the dropped strings are now confirmed withdrawn, so cancelled
    const third = fakeNode(env(2))
    await p2pAnnounceC2D(third.node)
    expect(third.cancel.args.map((a) => a[0]).sort()).to.deep.equal(dropped.sort())
    // a fourth identical run cancels nothing (already withdrawn)
    const fourth = fakeNode(env(2))
    await p2pAnnounceC2D(fourth.node)
    expect(fourth.cancel.called).to.equal(false)
  })

  it('does not cancel a capability that reappears within the confirm window', async () => {
    await p2pAnnounceC2D(fakeNode(env(4)).node)
    await p2pAnnounceC2D(fakeNode(env(2)).node) // candidate drop (buckets > 2)
    const back = fakeNode(env(4)) // reappears before the drop is confirmed
    await p2pAnnounceC2D(back.node)
    expect(back.cancel.called).to.equal(false)
    // the streak was reset, so a fresh drop must again take two consecutive runs
    await p2pAnnounceC2D(fakeNode(env(2)).node) // candidate again
    const confirm = fakeNode(env(2))
    await p2pAnnounceC2D(confirm.node)
    expect(confirm.cancel.called).to.equal(true)
  })

  it('keeps going and does not throw when a cancel rejects', async () => {
    await p2pAnnounceC2D(fakeNode(env(8)).node)
    await p2pAnnounceC2D(fakeNode(env(1)).node) // candidate drop, no cancel yet
    const failing = sinon.stub().rejects(new Error('x'))
    const { node, advertised } = fakeNode(env(1), failing)
    await p2pAnnounceC2D(node) // confirm run: cancel attempted and rejects
    expect(failing.called).to.equal(true)
    // the surviving capability is still advertised despite the cancel failure
    expect(advertised).to.include(
      c2dCapabilityContent({ free: false, resource: 'fpgaX', value: 1 })
    )
  })

  it('retries a withdrawn capability whose cancel failed, instead of forgetting it', async () => {
    await p2pAnnounceC2D(fakeNode(env(4)).node) // previous set: buckets of max 4
    await p2pAnnounceC2D(fakeNode(env(1)).node) // candidate drop
    // shrink stays at max 1 so the dropped buckets are now confirmed, but their cancel fails
    const failing = sinon.stub().rejects(new Error('datastore boom'))
    await p2pAnnounceC2D(fakeNode(env(1), failing).node)
    const failed = failing.args.map((a) => a[0]).sort()
    expect(failed.length).to.be.greaterThan(0)
    // a later identical run retries exactly those failed cancels (retained and pushed back to the
    // confirm threshold, not dropped from tracking), and advertises only the still-present capability
    const retry = fakeNode(env(1))
    await p2pAnnounceC2D(retry.node)
    expect(retry.cancel.args.map((a) => a[0]).sort()).to.deep.equal(failed)
    expect(retry.advertised.some((c) => failed.includes(c))).to.equal(false)
  })

  it('does NOT cancel everything when fetchEnvironments transiently returns no envs', async () => {
    await p2pAnnounceC2D(fakeNode(env(4)).node) // establishes a non-empty previous set
    const blip = fakeNode([]) // transient: zero environments
    await p2pAnnounceC2D(blip.node)
    expect(blip.cancel.called).to.equal(false)
    // the previous set is preserved, so a later identical run cancels nothing either
    const recovered = fakeNode(env(4))
    await p2pAnnounceC2D(recovered.node)
    expect(recovered.cancel.called).to.equal(false)
  })
})

describe('OceanP2P.onMetadataCreated / onMetadataUnadvertise (listener bodies)', () => {
  afterEach(() => sinon.restore())

  function node() {
    const n: any = Object.create(OceanP2P.prototype)
    n.advertiseString = sinon.stub().resolves(true)
    n.cancelAdvertiseString = sinon.stub().resolves()
    return n
  }

  it('advertises a DID in a discoverable state (and for a missing state)', () => {
    for (const state of [
      undefined,
      MetadataStates.ACTIVE,
      MetadataStates.ORDERING_DISABLED,
      MetadataStates.UNLISTED
    ]) {
      const n = node()
      n.onMetadataCreated('did:op:a', state)
      expect(n.advertiseString.calledOnceWithExactly('did:op:a')).to.equal(true)
      expect(n.cancelAdvertiseString.called).to.equal(false)
    }
  })

  it('refuses to advertise a born non-discoverable DID, and cancels defensively', () => {
    for (const state of [
      MetadataStates.END_OF_LIFE,
      MetadataStates.DEPRECATED,
      MetadataStates.REVOKED
    ]) {
      const n = node()
      n.onMetadataCreated('did:op:b', state)
      expect(n.advertiseString.called).to.equal(false)
      expect(n.cancelAdvertiseString.calledOnceWithExactly('did:op:b')).to.equal(true)
    }
  })

  it('onMetadataUnadvertise cancels the DID', () => {
    const n = node()
    n.onMetadataUnadvertise('did:op:c')
    expect(n.cancelAdvertiseString.calledOnceWithExactly('did:op:c')).to.equal(true)
  })

  it('swallows a rejected advertise/cancel so no unhandled rejection escapes', async () => {
    const n = node()
    n.advertiseString = sinon.stub().rejects(new Error('provide boom'))
    n.cancelAdvertiseString = sinon.stub().rejects(new Error('cancel boom'))
    // None of these should throw synchronously or reject up to the caller.
    n.onMetadataCreated('did:op:d', MetadataStates.ACTIVE)
    n.onMetadataCreated('did:op:e', MetadataStates.REVOKED)
    n.onMetadataUnadvertise('did:op:f')
    await new Promise((resolve) => setImmediate(resolve))
    // Reaching here with the rejections handled internally is the assertion.
    expect(n.advertiseString.called).to.equal(true)
  })
})
