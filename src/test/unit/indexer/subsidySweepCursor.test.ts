import { expect } from 'chai'
import EventEmitter from 'node:events'
import { ChainIndexer } from '../../../components/Indexer/ChainIndexer.js'

// A chainId NOT present in the ocean-contracts address book, so only config-supplied subsidy
// providers apply (keeps the test deterministic — no address-book providers leak in).
const CHAIN = 999999999
const PROVIDER = '0x00000000000000000000000000000000deadbeef'

// Build a ChainIndexer wired with only the collaborators loadOrInitSubsidyCursor/sweepSubsidyEvents
// touch: a mock indexer store (records updateSubsidyCursor calls, returns a chosen stored cursor and
// a chosen persist outcome) and a provider whose getLogs behaviour the test controls. Both private
// methods are invoked via `as any` (the pattern other indexer unit tests use).
function makeIndexer(opts: {
  getLogs: (filter: any) => Promise<any[]>
  storedCursor: number | null
  persistOk?: boolean
  // per-call persist outcome (overrides persistOk); lets a test fail the first write then succeed
  persist?: (block: number) => boolean
  // when it returns true, the cursor READ rejects (lets a test fail the first read then recover)
  readError?: () => boolean
}) {
  const updates: Array<{ chainId: number; block: number }> = []
  const db = {
    indexer: {
      retrieveSubsidyCursor: (_chainId: number) =>
        opts.readError && opts.readError()
          ? Promise.reject(new Error('subsidy cursor read failed'))
          : Promise.resolve(opts.storedCursor),
      updateSubsidyCursor: (chainId: number, block: number) => {
        updates.push({ chainId, block })
        const ok = opts.persist ? opts.persist(block) : opts.persistOk !== false
        return Promise.resolve(ok)
      }
    }
  } as any
  const blockchain = { getSupportedChain: () => CHAIN } as any
  const rpcDetails = { chunkSize: 100 } as any
  const config = { subsidyProviders: { [String(CHAIN)]: [PROVIDER] } } as any
  const indexer = new ChainIndexer(blockchain, rpcDetails, new EventEmitter(), db, config)
  const provider = { getLogs: opts.getLogs } as any
  const loadOrInit = (coreStartBlock: number): Promise<void> =>
    (indexer as any).loadOrInitSubsidyCursor(coreStartBlock)
  const sweep = (coreCursor: number): Promise<void> =>
    (indexer as any).sweepSubsidyEvents({} as any, provider, coreCursor)
  const cursor = (): number | null => (indexer as any).subsidyCursor
  return { loadOrInit, sweep, cursor, updates }
}

describe('ChainIndexer subsidy sweep — durable cursor restart', () => {
  it('persists the baseline BEFORE the core cursor advances, so a failure then restart re-sweeps the range', async () => {
    // First run: nothing stored yet; the first subsidy getLogs FAILS (e.g. ES index error).
    const run1Filters: any[] = []
    const run1 = makeIndexer({
      storedCursor: null,
      getLogs: (f) => {
        run1Filters.push(f)
        return Promise.reject(new Error('es index error'))
      }
    })
    // loadOrInit runs BEFORE the core cursor advances (coreStartBlock = pre-chunk resume = 100).
    await run1.loadOrInit(100)
    // The resume baseline (100) was persisted immediately, before any sweep.
    expect(run1.updates).to.deep.equal([{ chainId: CHAIN, block: 100 }])
    expect(run1.cursor()).to.equal(100)

    // Core advances to 150 this tick; the sweep then fails on getLogs and does NOT advance.
    await run1.sweep(150)
    expect(run1Filters.length, 'the subsidy getLogs was attempted').to.equal(1)
    expect(run1.updates, 'the sweep did not advance past the baseline').to.deep.equal([
      { chainId: CHAIN, block: 100 }
    ])

    // "Restart": the core cursor is now 150 (advanced + persisted), and the subsidy baseline 100 is
    // stored. A fresh ChainIndexer (in-memory cursor null) must resume from the stored baseline,
    // NOT re-anchor to the advanced core cursor (which would skip blocks 101-150).
    const run2Filters: any[] = []
    const run2 = makeIndexer({
      storedCursor: 100,
      getLogs: (f) => {
        run2Filters.push(f)
        return Promise.resolve([]) // recovered; no subsidy logs in the range
      }
    })
    await run2.loadOrInit(150)
    expect(
      run2.cursor(),
      'resumes from the stored baseline, not the advanced core cursor'
    ).to.equal(100)
    await run2.sweep(200)
    expect(run2Filters.length).to.equal(1)
    expect(
      run2Filters[0].fromBlock,
      'resumes from the persisted baseline (101), not the advanced core cursor (151)'
    ).to.equal(101)
  })

  it('does not adopt the baseline in memory when the persist write fails (swallowed error)', async () => {
    const filters: any[] = []
    const run = makeIndexer({
      storedCursor: null,
      persistOk: false, // the baseline write is swallowed by the backend
      getLogs: (f) => {
        filters.push(f)
        return Promise.resolve([])
      }
    })
    await run.loadOrInit(100)
    // Write was attempted but failed → the cursor stays null (so the next tick retries) rather than
    // appearing established while nothing was stored.
    expect(run.updates).to.deep.equal([{ chainId: CHAIN, block: 100 }])
    expect(run.cursor(), 'cursor stays unset on a failed baseline write').to.equal(null)

    // The sweep then no-ops (no getLogs) because the cursor is still unset.
    await run.sweep(150)
    expect(filters.length, 'sweep skips while the baseline is unpersisted').to.equal(0)
  })

  it('a failed baseline write does not let the target drift to the advanced core cursor', async () => {
    let allowWrite = false // first write fails, then the DB recovers
    const filters: any[] = []
    const run = makeIndexer({
      storedCursor: null,
      persist: () => allowWrite,
      getLogs: (f) => {
        filters.push(f)
        return Promise.resolve([])
      }
    })

    // Tick 1: resume point is 100; the baseline write FAILS, so the cursor stays unset.
    await run.loadOrInit(100)
    expect(run.cursor()).to.equal(null)
    expect(run.updates).to.deep.equal([{ chainId: CHAIN, block: 100 }])

    // Core advances to 150 and the DB recovers. Tick 2 calls loadOrInit with the ADVANCED core
    // cursor (150) as coreStartBlock — but the pinned baseline target is still the original 100.
    allowWrite = true
    await run.loadOrInit(150)
    expect(
      run.cursor(),
      'anchors to the pinned original resume point, not the advanced core cursor'
    ).to.equal(100)
    expect(run.updates[run.updates.length - 1]).to.deep.equal({
      chainId: CHAIN,
      block: 100
    })

    // And the sweep then covers the earlier range [101, 150], not just [151, ...].
    await run.sweep(150)
    expect(filters[0].fromBlock, 'sweeps from the pinned baseline + 1').to.equal(101)
  })

  it('a failed initial cursor READ does not let the baseline drift to the advanced core cursor', async () => {
    let failRead = true // first read rejects, then recovers (returns "nothing stored")
    const filters: any[] = []
    const run = makeIndexer({
      storedCursor: null,
      readError: () => failRead,
      getLogs: (f) => {
        filters.push(f)
        return Promise.resolve([])
      }
    })

    // Tick 1: resume point 100; the read FAILS, so loadOrInit returns with the cursor unset — but
    // the baseline target is pinned (before the read) to 100.
    await run.loadOrInit(100)
    expect(run.cursor()).to.equal(null)
    expect(run.updates, 'no write attempted when the read failed').to.deep.equal([])

    // Core advances to 150 and the read recovers (nothing stored). Tick 2 calls loadOrInit with the
    // ADVANCED core cursor (150), but the pinned baseline is still 100.
    failRead = false
    await run.loadOrInit(150)
    expect(
      run.cursor(),
      'anchors to the pinned original resume point, not the advanced core cursor'
    ).to.equal(100)
    expect(run.updates[run.updates.length - 1]).to.deep.equal({
      chainId: CHAIN,
      block: 100
    })

    await run.sweep(150)
    expect(filters[0].fromBlock, 'sweeps from the pinned baseline + 1').to.equal(101)
  })
})
