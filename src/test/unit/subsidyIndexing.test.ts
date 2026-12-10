import { expect } from 'chai'
import { ethers, Interface } from 'ethers'
import OPFSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OPFSubsidyProvider.sol/OPFSubsidyProvider.json' with { type: 'json' }
import OneTimeSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OneTimeSubsidyProvider.sol/OneTimeSubsidyProvider.json' with { type: 'json' }
import {
  SUBSIDY_EVENT_SIGNATURES,
  SUBSIDY_EVENT_NAMES,
  EVENT_HASHES,
  EVENTS
} from '../../utils/constants.js'
// processor.js first: importing address/processor modules directly trips the import cycle
import '../../components/Indexer/processor.js'
import { SUBSIDY_EVENT_HASHES } from '../../components/Indexer/utils.js'
import {
  getSubsidyAddressesForChain,
  addDiscoveredSubsidyProvider,
  getDiscoveredSubsidyProviders,
  clearDiscoveredSubsidyProviders
} from '../../utils/address.js'
import { SubsidyEventProcessor } from '../../components/Indexer/processors/SubsidyEventProcessor.js'

const CHAIN = 987654

// Build a decoded-event log the processor can consume: { address, topics, data, blockNumber,
// transactionHash, index }. `iface` is the OPF or OneTime Interface.
function makeLog(
  iface: Interface,
  name: string,
  values: any[],
  opts: { address: string; block?: number; tx?: string; index?: number }
): any {
  const fragment = iface.getEvent(name)
  const { data, topics } = iface.encodeEventLog(fragment, values)
  return {
    address: opts.address,
    topics,
    data,
    blockNumber: opts.block ?? 100,
    transactionHash: opts.tx ?? '0x' + 'a'.repeat(64),
    index: opts.index ?? 0
  }
}

// A minimal in-memory DB + a provider whose every eth_call rejects (so seedFromChain is a no-op
// and `kind` is driven purely by the event stream — the path we want to pin).
function harness(providerAddress: string) {
  const events: any[] = []
  let providerRow: any = null
  const proc = new SubsidyEventProcessor(CHAIN, {
    subsidyProviders: { [String(CHAIN)]: [providerAddress] }
  } as any)
  ;(proc as any).getDatabase = () =>
    Promise.resolve({
      subsidyEvents: {
        create: (r: any) => {
          events.push(r)
          return Promise.resolve(r)
        }
      },
      subsidyProviders: {
        retrieve: () => Promise.resolve(providerRow),
        upsert: (row: any) => {
          providerRow = row
          return Promise.resolve(row)
        }
      }
    })
  const failingProvider = {
    call: () => Promise.reject(new Error('no rpc in unit test'))
  } as any
  return { proc, events, failingProvider, getRow: () => providerRow }
}

const opfIface = new Interface(OPFSubsidyProvider.abi)
const oneTimeIface = new Interface(OneTimeSubsidyProvider.abi)
const PROVIDER = '0x00000000000000000000000000000000deadbeef'
const ESCROW_A = '0x1111111111111111111111111111111111111111'
const NODE_A = '0x2222222222222222222222222222222222222222'
const PAYER_A = '0x3333333333333333333333333333333333333333'
const TOKEN_A = '0x4444444444444444444444444444444444444444'
const BIG = '340282366920938463463374607431768211455' // > 2^53, catches Number() coercion

describe('Subsidy indexing — constants & address resolution', () => {
  describe('SUBSIDY_EVENT_HASHES vs the shipped OPF/OneTime ABIs', () => {
    it('each canonical signature hash equals ethers.id(sig)', () => {
      for (const sig of SUBSIDY_EVENT_SIGNATURES) {
        expect(SUBSIDY_EVENT_HASHES).to.include(ethers.id(sig))
      }
    })

    it('covers every event topic0 the OPF + OneTime ABIs declare (for the names we index)', () => {
      const opf = new Interface(OPFSubsidyProvider.abi)
      const oneTime = new Interface(OneTimeSubsidyProvider.abi)
      for (const iface of [opf, oneTime]) {
        iface.forEachEvent((ev) => {
          if (SUBSIDY_EVENT_NAMES.includes(ev.name)) {
            // ev.topicHash is the keccak of the canonical signature
            expect(SUBSIDY_EVENT_HASHES).to.include(ev.topicHash)
          }
        })
      }
    })

    it('contains BOTH SubsidyGranted variants (OPF 8-arg, OneTime 6-arg) as distinct topic0s', () => {
      const opfGranted = ethers.id(
        'SubsidyGranted(address,address,address,address,uint256,uint256,uint256,uint256)'
      )
      const oneTimeGranted = ethers.id(
        'SubsidyGranted(address,address,address,address,uint256,uint256)'
      )
      expect(opfGranted).to.not.equal(oneTimeGranted)
      expect(SUBSIDY_EVENT_HASHES).to.include(opfGranted)
      expect(SUBSIDY_EVENT_HASHES).to.include(oneTimeGranted)
    })
  })

  describe('the Withdraw collision that motivates address-routing', () => {
    it('subsidy Withdraw shares topic0 with the Escrow Withdraw event', () => {
      const withdrawTopic0 = ethers.id('Withdraw(address,address,uint256)')
      // present in the subsidy fetch filter
      expect(SUBSIDY_EVENT_HASHES).to.include(withdrawTopic0)
      // AND already mapped to the escrow Withdraw type in EVENT_HASHES — same topic0, different
      // emitter. Topic0 dispatch alone cannot tell them apart; emitting-address routing can.
      expect(EVENT_HASHES[withdrawTopic0]?.type).to.equal(EVENTS.ESCROW_WITHDRAW)
    })

    it('subsidy events are NOT registered in EVENT_HASHES (dispatch is by address)', () => {
      // Only the shared `Withdraw` topic0 appears (as the escrow type); the subsidy-specific
      // topic0s (SubsidyGranted/Locked/…) must be absent so they never topic0-dispatch.
      const subsidySpecific = SUBSIDY_EVENT_HASHES.filter(
        (h) => h !== ethers.id('Withdraw(address,address,uint256)')
      )
      for (const h of subsidySpecific) {
        expect(EVENT_HASHES[h], `unexpected EVENT_HASHES entry for ${h}`).to.equal(
          undefined
        )
      }
    })

    it('EVENTS.SUBSIDY is a single dispatch key, not an enumerated per-event list', () => {
      expect(EVENTS.SUBSIDY).to.equal('Subsidy')
    })
  })

  describe('getSubsidyAddressesForChain — union of config + address book + discovered', () => {
    beforeEach(() => clearDiscoveredSubsidyProviders())
    afterEach(() => clearDiscoveredSubsidyProviders())

    it('returns the node-config providers (lower-cased, de-duplicated)', () => {
      const A = '0xAbC0000000000000000000000000000000000001'
      const config = { subsidyProviders: { [String(CHAIN)]: [A, A] } }
      const out = getSubsidyAddressesForChain(CHAIN, config)
      expect(out).to.deep.equal([A.toLowerCase()])
    })

    it('unions config with addresses discovered from escrow provider fields', () => {
      const A = '0xAbC0000000000000000000000000000000000001'
      const B = '0xdEf0000000000000000000000000000000000002'
      const config = { subsidyProviders: { [String(CHAIN)]: [A] } }
      addDiscoveredSubsidyProvider(CHAIN, B)
      const out = getSubsidyAddressesForChain(CHAIN, config).sort()
      expect(out).to.deep.equal([A.toLowerCase(), B.toLowerCase()].sort())
    })

    it('returns an empty list when the node knows no providers on the chain', () => {
      expect(
        getSubsidyAddressesForChain(CHAIN, { subsidyProviders: null })
      ).to.deep.equal([])
      expect(getSubsidyAddressesForChain(CHAIN, undefined)).to.deep.equal([])
    })

    it('discovery ignores the zero address and malformed values', () => {
      addDiscoveredSubsidyProvider(CHAIN, '0x' + '0'.repeat(40)) // zero
      addDiscoveredSubsidyProvider(CHAIN, 'not-an-address')
      addDiscoveredSubsidyProvider(CHAIN, '') // empty
      expect(getDiscoveredSubsidyProviders(CHAIN)).to.deep.equal([])
    })

    it('discovered addresses are stored lower-cased and de-duplicated', () => {
      const A = '0xAbC0000000000000000000000000000000000001'
      addDiscoveredSubsidyProvider(CHAIN, A)
      addDiscoveredSubsidyProvider(CHAIN, A.toLowerCase())
      expect(getDiscoveredSubsidyProviders(CHAIN)).to.deep.equal([A.toLowerCase()])
    })
  })
})

describe('SubsidyEventProcessor — decode, mapping & characteristics', () => {
  beforeEach(() => {
    SubsidyEventProcessor.clearSeededCache()
    clearDiscoveredSubsidyProviders()
  })
  afterEach(() => SubsidyEventProcessor.clearSeededCache())

  it('decodes SubsidyGranted (OPF): day/week/month set, round undefined, kind=rolling-window', async () => {
    const { proc, events, failingProvider, getRow } = harness(PROVIDER)
    const log = makeLog(
      opfIface,
      'SubsidyGranted',
      [ESCROW_A, NODE_A, PAYER_A, TOKEN_A, BIG, '1', '2', '3'],
      { address: PROVIDER, block: 500, tx: '0x' + 'b'.repeat(64), index: 7 }
    )
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    expect(events).to.have.length(1)
    const r = events[0]
    expect(r.id).to.equal(`0x${'b'.repeat(64)}-7`)
    expect(r.eventType).to.equal('SubsidyGranted')
    expect(r.provider).to.equal(PROVIDER)
    expect(r.amount).to.equal(BIG) // uint256 kept as decimal string, no Number() coercion
    expect(r.dayIndex).to.equal('1')
    expect(r.weekIndex).to.equal('2')
    expect(r.monthIndex).to.equal('3')
    expect(r.round).to.equal(undefined)
    expect(getRow().kind).to.equal('rolling-window')
  })

  it('decodes SubsidyGranted (OneTime): round set, indices undefined, kind=one-time', async () => {
    const { proc, events, failingProvider, getRow } = harness(PROVIDER)
    const log = makeLog(
      oneTimeIface,
      'SubsidyGranted',
      [ESCROW_A, NODE_A, PAYER_A, TOKEN_A, BIG, '42'],
      { address: PROVIDER }
    )
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    const r = events[0]
    expect(r.round).to.equal('42')
    expect(r.dayIndex).to.equal(undefined)
    expect(r.monthIndex).to.equal(undefined)
    expect(getRow().kind).to.equal('one-time')
  })

  it('TokenLimitsSet → kind=rolling-window + per-token daily/weekly/monthly', async () => {
    const { proc, events, failingProvider, getRow } = harness(PROVIDER)
    const log = makeLog(
      opfIface,
      'TokenLimitsSet',
      [TOKEN_A, '10000', '111', '222', '333', true],
      { address: PROVIDER }
    )
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    expect(events[0].pctBps).to.equal('10000')
    const row = getRow()
    expect(row.kind).to.equal('rolling-window')
    expect(row.tokens).to.have.length(1)
    expect(row.tokens[0]).to.include({
      token: TOKEN_A,
      daily: '111',
      weekly: '222',
      monthly: '333',
      enabled: true
    })
  })

  it('TokenConfigSet → kind=one-time + defaultCredit', async () => {
    const { proc, failingProvider, getRow } = harness(PROVIDER)
    const log = makeLog(oneTimeIface, 'TokenConfigSet', [TOKEN_A, '10000', '555', true], {
      address: PROVIDER
    })
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    const row = getRow()
    expect(row.kind).to.equal('one-time')
    expect(row.tokens[0]).to.include({ token: TOKEN_A, defaultCredit: '555' })
  })

  it('REGRESSION: a shared-signature first event (SubsidyLocked) must NOT misclassify kind', async () => {
    // SubsidyLocked parses under BOTH ABIs; decode() tries OPF first. The old code set
    // kind=parsedBy='rolling-window'. With eth_call seeding disabled (failing provider), kind
    // must stay UNSET rather than be wrongly pinned to rolling-window.
    const { proc, getRow, failingProvider } = harness(PROVIDER)
    const log = makeLog(
      opfIface,
      'SubsidyLocked',
      [ESCROW_A, '0x' + 'c'.repeat(64), PAYER_A, NODE_A, TOKEN_A, BIG],
      { address: PROVIDER }
    )
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    expect(getRow().kind).to.equal(undefined)
  })

  it('SubsidyModeConfigSet maps 0/1/2 → both/refund/prepaid; 3 leaves mode unset', async () => {
    for (const [v, expected] of [
      ['0', 'both'],
      ['1', 'refund'],
      ['2', 'prepaid'],
      ['3', undefined]
    ] as const) {
      const { proc, events, failingProvider, getRow } = harness(PROVIDER)
      const log = makeLog(opfIface, 'SubsidyModeConfigSet', [v], { address: PROVIDER })
      await proc.processEvent(
        log as any,
        CHAIN,
        {} as any,
        failingProvider,
        EVENTS.SUBSIDY
      )
      expect(events[0].mode).to.equal(Number(v))
      expect(getRow().mode).to.equal(expected)
    }
  })

  it('Withdraw (shares escrow topic0) is decoded as a subsidy Withdraw record', async () => {
    const { proc, events, failingProvider } = harness(PROVIDER)
    const log = makeLog(opfIface, 'Withdraw', [TOKEN_A, PAYER_A, BIG], {
      address: PROVIDER
    })
    await proc.processEvent(log as any, CHAIN, {} as any, failingProvider, EVENTS.SUBSIDY)
    expect(events[0].eventType).to.equal('Withdraw')
    expect(events[0].to).to.equal(PAYER_A.toLowerCase())
    expect(events[0].amount).to.equal(BIG)
  })

  it('backstop: a log from an address NOT in the subsidy set is dropped', async () => {
    const { proc, events, failingProvider } = harness(PROVIDER)
    const log = makeLog(opfIface, 'Withdraw', [TOKEN_A, PAYER_A, '1'], {
      address: '0x9999999999999999999999999999999999999999'
    })
    const res = await proc.processEvent(
      log as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    expect(res).to.equal(null)
    expect(events).to.have.length(0)
  })

  it('firstSeenBlock is preserved across upserts; lastUpdatedBlock advances', async () => {
    const { proc, failingProvider, getRow } = harness(PROVIDER)
    await proc.processEvent(
      makeLog(opfIface, 'TokenLimitsSet', [TOKEN_A, '1', '1', '1', '1', true], {
        address: PROVIDER,
        block: 100
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    await proc.processEvent(
      makeLog(opfIface, 'SubsidyModeConfigSet', ['2'], {
        address: PROVIDER,
        block: 250,
        index: 1
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    const row = getRow()
    expect(row.firstSeenBlock).to.equal(100)
    expect(row.lastUpdatedBlock).to.equal(250)
    expect(row.mode).to.equal('prepaid')
  })

  it('an older replayed event does not regress mode or move lastUpdatedBlock backward', async () => {
    const { proc, failingProvider, getRow } = harness(PROVIDER)
    // newer config first: mode PREPAID at block 250
    await proc.processEvent(
      makeLog(opfIface, 'SubsidyModeConfigSet', ['2'], {
        address: PROVIDER,
        block: 250
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    expect(getRow().mode).to.equal('prepaid')
    expect(getRow().lastUpdatedBlock).to.equal(250)

    // an OLDER replay (e.g. a manual reindexTx of a past tx): mode REFUND at block 100 must NOT win
    await proc.processEvent(
      makeLog(opfIface, 'SubsidyModeConfigSet', ['1'], {
        address: PROVIDER,
        block: 100
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    const row = getRow()
    expect(row.mode, 'older mode must not overwrite the newer one').to.equal('prepaid')
    expect(row.lastUpdatedBlock, 'watermark must not move backward').to.equal(250)
  })

  it('a same-block replay of an earlier log does not overwrite a later one (logIndex tiebreak)', async () => {
    const { proc, failingProvider, getRow } = harness(PROVIDER)
    // the later log in block 500 (index 2): mode PREPAID
    await proc.processEvent(
      makeLog(opfIface, 'SubsidyModeConfigSet', ['2'], {
        address: PROVIDER,
        block: 500,
        index: 2
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    expect(getRow().mode).to.equal('prepaid')

    // replay an EARLIER log in the SAME block (index 1): mode REFUND must NOT win
    await proc.processEvent(
      makeLog(opfIface, 'SubsidyModeConfigSet', ['1'], {
        address: PROVIDER,
        block: 500,
        index: 1
      }) as any,
      CHAIN,
      {} as any,
      failingProvider,
      EVENTS.SUBSIDY
    )
    expect(
      getRow().mode,
      'an earlier same-block log must not overwrite the later one'
    ).to.equal('prepaid')
  })

  it('a failed characteristics write makes processEvent return false (sweep re-sweeps)', async () => {
    const events: any[] = []
    const proc = new SubsidyEventProcessor(CHAIN, {
      subsidyProviders: { [String(CHAIN)]: [PROVIDER] }
    } as any)
    ;(proc as any).getDatabase = () =>
      Promise.resolve({
        // event write succeeds (authoritative row stored) ...
        subsidyEvents: {
          create: (r: any) => {
            events.push(r)
            return Promise.resolve(r)
          }
        },
        // ... but the characteristics upsert fails (returns null)
        subsidyProviders: {
          retrieve: () => Promise.resolve(null),
          upsert: () => Promise.resolve(null)
        }
      })
    const failing = {
      call: () => Promise.reject(new Error('no rpc in unit test'))
    } as any

    const res = await proc.processEvent(
      makeLog(opfIface, 'TokenLimitsSet', [TOKEN_A, '1', '1', '1', '1', true], {
        address: PROVIDER,
        block: 10
      }) as any,
      CHAIN,
      {} as any,
      failing,
      EVENTS.SUBSIDY
    )
    expect(res, 'a characteristics write failure must signal the sweep').to.equal(false)
    expect(
      events,
      'the event row is still stored (re-sweep is idempotent)'
    ).to.have.length(1)
  })
})
