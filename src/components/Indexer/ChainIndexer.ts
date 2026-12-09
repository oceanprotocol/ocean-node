import EventEmitter from 'node:events'
import { FallbackProvider, Log, Signer } from 'ethers'
import { SupportedNetwork } from '../../@types/blockchain.js'
import { LOG_LEVELS_STR } from '../../utils/logging/Logger.js'
import { isDefined, sleep } from '../../utils/util.js'
import { EVENTS, INDEXER_CRAWLING_EVENTS } from '../../utils/index.js'
import { INDEXER_LOGGER } from '../../utils/logging/common.js'
import { errorSummary } from '../../utils/logging/redact.js'
import {
  DEVELOPMENT_CHAIN_ID,
  addDiscoveredSubsidyProvider,
  getSubsidyAddressesForChain
} from '../../utils/address.js'
import { processBlocks, processChunkLogs, processSubsidyLogs } from './processor.js'
import { Blockchain } from '../../utils/blockchain.js'
import {
  getCrawlingInterval,
  getDeployedContractBlock,
  getNetworkHeight,
  isProviderError,
  retrieveChunkEvents,
  retrieveSubsidyChunkEvents
} from './utils.js'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { Database } from '../database/index.js'

// consecutive loop failures after which a recovery is logged at info and the throttle reset
const FAILURE_ESCALATION_THRESHOLD = 5

// Thrown by raceStop() when a stop is requested while an await is still pending, so the indexing
// loop can unwind promptly instead of blocking the stop() handshake on an unbounded RPC/DB call
// (which would otherwise deadlock: stop() busy-waits on isRunning, which the loop only clears when
// it exits).
class IndexerStoppedError extends Error {
  constructor(label: string) {
    super(`ChainIndexer stopped during ${label}`)
    this.name = 'IndexerStoppedError'
  }
}

export interface ReindexTask {
  txId: string
  chainId: number
  eventIndex?: number
}

/**
 * ChainIndexer - Handles blockchain indexing for a single chain
 * Runs in the main thread using async/await for non-blocking concurrent execution
 */
export class ChainIndexer {
  private config: OceanNodeConfig
  private rpcDetails: SupportedNetwork
  private stopSignal: boolean = false
  private isRunning: boolean = false
  private reindexBlock: number | null = null
  private reindexQueue: ReindexTask[] = []
  private eventEmitter: EventEmitter
  private blockchain: Blockchain
  private db: Database
  private consecutiveFailures: number = 0
  // Aborted by stop() so any await wrapped in raceStop() rejects promptly instead of blocking the
  // shutdown handshake on an unbounded RPC/DB call. Re-created in start() for each run.
  private abortController: AbortController = new AbortController()
  // True once this run has emitted CRAWLING_STARTED (the chain reached live data: networkHeight >
  // startBlock). Promoted from a crawl-loop local so it can be read from outside — the DHT indexing
  // announce advertises a chain only once it has genuinely started crawling, and the re-advertise
  // cron keys off this same flag (via OceanIndexer.getStartedChains) so a chain that is registered
  // but stalled, e.g. on a bad RPC, is never advertised. Reset to false at the top of each crawl
  // run, so a chain-indexer restart re-emits and re-advertises.
  private crawlingStarted: boolean = false
  // Independent sweep cursor for subsidy-provider events, decoupled from the core cursor
  // (lastIndexedBlock). Each tick the subsidy sweep advances this toward the core cursor; on a
  // failed subsidy getLogs or a failed subsidy write it is held back so the range is re-swept on a
  // later tick instead of being skipped — WITHOUT holding core indexing (see sweepSubsidyEvents,
  // and findings #2/#6). It is DURABLE: persisted after each advance (indexer store, under a
  // `subsidy-<chainId>` key) and reloaded on the first sweep of a run, so a range the sweep had not
  // yet covered when the process stopped is resumed rather than skipped — closing the mid-chunk
  // discovery gap across a restart. In memory it is null until the first sweep loads/anchors it.
  private subsidyCursor: number | null = null
  // The resume point this run will use as the subsidy baseline when NO cursor is stored yet, pinned
  // the first time a baseline is needed. Pinning it means a failed baseline write does not let the
  // target drift up to the (meanwhile advanced) core cursor on a later tick — which would skip the
  // un-swept range. null until first needed; reset each run (see loadOrInitSubsidyCursor).
  private subsidyBaselineTarget: number | null = null

  constructor(
    blockchain: Blockchain,
    rpcDetails: SupportedNetwork,
    eventEmitter: EventEmitter,
    database: Database,
    _config: OceanNodeConfig
  ) {
    this.blockchain = blockchain
    this.eventEmitter = eventEmitter
    this.rpcDetails = rpcDetails
    this.db = database
    this.config = _config
  }

  /**
   * Whether this chain indexer has reached live data in its current run — i.e. it has emitted
   * CRAWLING_STARTED (networkHeight > startBlock). A chain that is registered but still stalled
   * (e.g. an unreachable RPC) reports false. Used by OceanIndexer.getStartedChains so the DHT
   * indexing re-advertise cron announces only chains the node is genuinely indexing.
   */
  public hasStartedCrawling(): boolean {
    return this.crawlingStarted
  }

  /**
   * Start indexing - returns immediately, runs in background
   */
  // eslint-disable-next-line require-await
  async start(): Promise<void> {
    if (this.isRunning) {
      INDEXER_LOGGER.warn(
        `Chain ${this.blockchain.getSupportedChain()} is already running`
      )
      return
    }

    this.stopSignal = false
    // Fresh controller for this run (a previous run's controller may already be aborted).
    this.abortController = new AbortController()
    this.isRunning = true

    // Start crawling but DON'T await - let it run in background
    this.indexLoop().catch((err) => {
      INDEXER_LOGGER.error(
        `Indexer error for chain ${this.blockchain.getSupportedChain()}: ${err?.message ?? err}`
      )
      this.isRunning = false
    })
  }

  /**
   * Stop indexing gracefully
   */
  async stop(): Promise<void> {
    this.stopSignal = true
    // Unblock any await the loop is currently parked on (raceStop), so the busy-wait below ends
    // promptly instead of hanging until an unbounded RPC/DB call returns.
    this.abortController.abort()
    INDEXER_LOGGER.debug(
      `Stopping indexer for chain ${this.blockchain.getSupportedChain()}, waiting for graceful shutdown...`
    )

    // Wait for graceful shutdown
    while (this.isRunning) {
      await sleep(100)
    }

    INDEXER_LOGGER.info(`Chain ${this.blockchain.getSupportedChain()}: indexer stopped`)
  }

  /**
   * Race an await against this indexer's stop. If stop() aborts while `operation` is still pending,
   * reject with IndexerStoppedError so indexLoop() unwinds immediately instead of blocking stop()
   * on an unbounded RPC/DB call. The underlying operation keeps running but its result is ignored;
   * its eventual settlement is consumed here so a late rejection is not left unhandled.
   */
  private raceStop<T>(operation: Promise<T>, label: string): Promise<T> {
    const { signal } = this.abortController
    if (signal.aborted) {
      return Promise.reject(new IndexerStoppedError(label))
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new IndexerStoppedError(label))
      signal.addEventListener('abort', onAbort, { once: true })
      operation.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  /**
   * Check if the indexer is currently running
   */
  isIndexing(): boolean {
    return this.isRunning
  }

  /**
   * Add a reindex task for a specific transaction
   */
  addReindexTask(task: ReindexTask): void {
    this.reindexQueue.push(task)
    INDEXER_LOGGER.info(`Added reindex task for tx ${task.txId} on chain ${task.chainId}`)
  }

  /**
   * Trigger a full chain reindex from a specific block
   */
  triggerReindexChain(blockNumber?: number): void {
    const deployBlock = getDeployedContractBlock(this.blockchain.getSupportedChain())
    let targetBlock =
      this.rpcDetails.startBlock && this.rpcDetails.startBlock >= deployBlock
        ? this.rpcDetails.startBlock
        : deployBlock

    // Use specific block if provided and valid
    if (blockNumber && !isNaN(blockNumber) && blockNumber > deployBlock) {
      targetBlock = blockNumber
    }

    this.reindexBlock = targetBlock
    INDEXER_LOGGER.info(
      `Triggered reindex for chain ${this.blockchain.getSupportedChain()} from block ${targetBlock}`
    )
  }

  /**
   * Main indexing loop - runs continuously until stopped
   */
  // Re-seed the in-memory discovered-subsidy-provider set from the durable `subsidy_providers`
  // collection before crawling. The discovered set is process-local and forward-only, so without
  // this a provider learned via discovery in a previous run (and not in config / the address book)
  // would be dropped on restart until another escrow event names it again. The collection is the
  // durable record of every provider that has emitted a subsidy event, so hydrating from it keeps
  // the forward crawl address-filtering for those providers immediately. Best-effort.
  private async hydrateDiscoveredSubsidyProviders(): Promise<void> {
    const chainId = this.blockchain.getSupportedChain()
    try {
      if (!this.db?.subsidyProviders) return
      // The store caps a single search page (escrowPage ≤ 250), so a chain with more providers
      // than one page would be only partially hydrated. Page through until a short/empty page.
      const pageSize = 250
      let offset = 0
      let count = 0
      for (;;) {
        // Don't keep working (or populate the registry) once a stop has been requested.
        if (this.stopSignal) return
        // Raced against stop like every other loop DB read: a stalled provider search must not
        // hold up stop() (which busy-waits on isRunning). The stop check after still guards against
        // a stopped run populating the registry.
        const rows = await this.raceStop(
          this.db.subsidyProviders.search({ chainId }, offset, pageSize),
          'hydrateDiscoveredSubsidyProviders'
        )
        if (this.stopSignal) return
        if (!rows || rows.length === 0) break
        for (const row of rows) {
          if (row?.address) {
            // Pass config so a configured / address-book provider is not stored in (and does not
            // consume a capped slot of) the discovery-only set during startup hydration.
            addDiscoveredSubsidyProvider(chainId, String(row.address), this.config)
            count++
          }
        }
        if (rows.length < pageSize) break
        offset += pageSize
      }
      if (count > 0) {
        INDEXER_LOGGER.debug(
          `Chain ${chainId}: hydrated ${count} subsidy provider(s) from subsidy_providers`
        )
      }
    } catch (err) {
      INDEXER_LOGGER.debug(
        `Chain ${chainId}: could not hydrate discovered subsidy providers: ${errorSummary(err)}`
      )
    }
  }

  private async indexLoop(): Promise<void> {
    await this.hydrateDiscoveredSubsidyProviders()

    let contractDeploymentBlock = getDeployedContractBlock(
      this.blockchain.getSupportedChain()
    )
    const isLocalChain = this.blockchain.getSupportedChain() === DEVELOPMENT_CHAIN_ID

    if (isLocalChain && !isDefined(contractDeploymentBlock)) {
      this.rpcDetails.startBlock = contractDeploymentBlock = 0
      INDEXER_LOGGER.warn(
        'Cannot get block info for local network, starting from block 0'
      )
    } else if (
      !isLocalChain &&
      !isDefined(contractDeploymentBlock) &&
      !isDefined(await this.getLastIndexedBlock())
    ) {
      INDEXER_LOGGER.error(
        `Chain ${this.blockchain.getSupportedChain()}: Both deployed block and last indexed block are null/undefined. Cannot proceed.`
      )
      this.isRunning = false
      return
    }

    const crawlingStartBlock =
      this.rpcDetails.startBlock && this.rpcDetails.startBlock > contractDeploymentBlock
        ? this.rpcDetails.startBlock
        : contractDeploymentBlock

    INDEXER_LOGGER.info(
      `Chain ${this.blockchain.getSupportedChain()}: start block ${crawlingStartBlock} (deploy ${contractDeploymentBlock}, configured startBlock ${this.rpcDetails.startBlock})`
    )

    let provider: FallbackProvider
    let signer: Signer
    try {
      provider = await this.raceStop(this.blockchain.getProvider(), 'getProvider')
      signer = await this.raceStop(this.blockchain.getSigner(), 'getSigner')
    } catch (error) {
      if (error instanceof IndexerStoppedError || this.stopSignal) {
        INDEXER_LOGGER.debug(
          `Chain ${this.blockchain.getSupportedChain()}: stop requested before indexing loop started`
        )
        this.isRunning = false
        return
      }
      throw error
    }
    const interval = getCrawlingInterval()
    let chunkSize = this.rpcDetails.chunkSize || 1
    let successfulRetrievalCount = 0
    let lockProcessing = false
    // Reset per run so a chain-indexer restart re-emits CRAWLING_STARTED and re-advertises.
    this.crawlingStarted = false
    // Clear the in-memory subsidy cursor and its pinned baseline target; loadOrInitSubsidyCursor
    // reloads the cursor from the store (or anchors it to the core resume point) — see below.
    this.subsidyCursor = null
    this.subsidyBaselineTarget = null

    while (!this.stopSignal) {
      if (!lockProcessing) {
        lockProcessing = true
        let iterationFailed = false

        try {
          // Self-heal: if the provider was destroyed (overlapping teardown), getProvider()
          // recreates it and getSigner() rebuilds against it. When healthy, both return the
          // cached instances at negligible cost.
          provider = await this.raceStop(this.blockchain.getProvider(), 'getProvider')
          signer = await this.raceStop(this.blockchain.getSigner(), 'getSigner')

          const lastIndexedBlock = await this.raceStop(
            this.getLastIndexedBlock(),
            'getLastIndexedBlock'
          )
          const networkHeight = await this.raceStop(
            getNetworkHeight(provider),
            'getNetworkHeight'
          )
          const startBlock =
            lastIndexedBlock && lastIndexedBlock > crawlingStartBlock
              ? lastIndexedBlock
              : crawlingStartBlock

          INDEXER_LOGGER.debug(
            `Indexing network '${this.rpcDetails.network}', Last indexed block: ${lastIndexedBlock}, Start block: ${startBlock}, Network height: ${networkHeight}`
          )

          // Load/establish the subsidy cursor BEFORE the core cursor can advance this tick (first
          // tick, and retried each tick until it succeeds). This persists a durable baseline ahead
          // of the core-cursor write, so a crash between that write and the subsidy sweep cannot
          // leave the restart with no subsidy cursor (which would re-anchor to the advanced core
          // cursor and skip this chunk's subsidy events). Isolated from core indexing: a failure
          // just leaves the cursor unset to retry.
          if (this.subsidyCursor === null) {
            await this.loadOrInitSubsidyCursor(startBlock)
          }

          // The block the subsidy sweep may advance to this tick: the newly confirmed core cursor
          // after a successful chunk, otherwise the current core cursor (startBlock) — so it never
          // sweeps past confirmed core blocks, and still retries a held range on an idle tick.
          let subsidyTarget = startBlock

          if (networkHeight > startBlock) {
            // Emit one-shot event (once per crawl run) when crawling actually starts
            if (!this.crawlingStarted) {
              this.crawlingStarted = true
              this.eventEmitter.emit(INDEXER_CRAWLING_EVENTS.CRAWLING_STARTED, {
                chainId: this.blockchain.getSupportedChain(),
                startBlock,
                networkHeight,
                contractDeploymentBlock
              })
            }

            const remainingBlocks = networkHeight - startBlock
            const blocksToProcess = Math.min(chunkSize, remainingBlocks)
            INDEXER_LOGGER.debug(
              `network: ${this.rpcDetails.network} processing ${blocksToProcess} blocks ...`
            )

            let chunkEvents: Log[] = []
            try {
              chunkEvents = await this.raceStop(
                retrieveChunkEvents(
                  signer,
                  provider,
                  this.blockchain.getSupportedChain(),
                  startBlock,
                  blocksToProcess,
                  this.config.isEnterprise,
                  this.config
                ),
                'retrieveChunkEvents'
              )
              successfulRetrievalCount++
            } catch (error) {
              // Let a stop unwind the loop instead of being treated as a getLogs failure.
              if (error instanceof IndexerStoppedError) throw error
              // Rethrow so the outer catch retries this range instead of advancing past it.
              if (isProviderError(error)) throw error
              chunkSize = Math.floor(chunkSize / 2) < 1 ? 1 : Math.floor(chunkSize / 2)
              successfulRetrievalCount = 0
              // throttled: the chunk size halves on every failure, so a bad RPC fails tick
              // after tick
              INDEXER_LOGGER.throttled(
                `indexer-getlogs-error-${this.blockchain.getSupportedChain()}`,
                LOG_LEVELS_STR.LEVEL_ERROR,
                `Chain ${this.blockchain.getSupportedChain()}: getLogs ${startBlock + 1}-${startBlock + blocksToProcess} failed (${errorSummary(error)}); range skipped, chunk size -> ${chunkSize}. ` +
                  'Consider that there may be an issue with your RPC provider. We recommend using private RPCs from reliable providers such as Infura or Alchemy.'
              )
            }

            try {
              // NOT raced against stop: processBlocks and updateLastIndexedBlockNumber WRITE to the
              // DB (stored DDOs/orders + the indexer cursor). They must run to completion before the
              // loop can exit, otherwise an orphaned write from a stopped run could race a
              // replacement indexer for the same chain. stop() waits for them (as it did before the
              // raceStop() wrapper existed); only the hang-prone RPC/DB reads above stay raced.
              const processedBlocks = await processBlocks(
                chunkEvents,
                signer,
                provider,
                this.blockchain.getSupportedChain(),
                startBlock,
                blocksToProcess,
                this.config
              )

              INDEXER_LOGGER.debug(
                `Processed ${Object.keys(processedBlocks.foundEvents).length} event types from ${chunkEvents.length} logs`
              )

              await this.updateLastIndexedBlockNumber(
                processedBlocks.lastBlock,
                lastIndexedBlock
              )

              this.emitNewlyIndexedAssets(processedBlocks.foundEvents)

              // Revert to original chunk size after 3 successful retrievals
              if (
                successfulRetrievalCount >= 3 &&
                chunkSize < (this.rpcDetails.chunkSize || 1)
              ) {
                chunkSize = this.rpcDetails.chunkSize || 1
                successfulRetrievalCount = 0
                INDEXER_LOGGER.debug(
                  `network: ${this.rpcDetails.network} Reverting chunk size back to original ${chunkSize} after 3 successful calls`
                )
              }
            } catch (error) {
              iterationFailed = true
              this.logLoopFailure(
                `Chain ${this.blockchain.getSupportedChain()}: processing blocks from ${startBlock + 1} failed (${errorSummary(error)}), retrying`
              )
              successfulRetrievalCount = 0
              // Since something went wrong, we will not update the last indexed block
              // so we will try to process the same chunk again after some sleep
              await sleep(interval)
            }

            // Only a successful core chunk confirms new blocks the subsidy sweep may advance over.
            if (!iterationFailed) subsidyTarget = startBlock + blocksToProcess
          } else {
            await sleep(interval)
          }

          // Independent subsidy sweep — runs EVERY tick, including idle ticks when the chain is
          // caught up (subsidyTarget === startBlock), so a range held back by an earlier subsidy
          // getLogs/write failure is retried as soon as the DB/RPC recovers, not only when a fresh
          // core chunk arrives. Isolated from the core cursor: a subsidy failure holds only the
          // subsidy cursor, never the core range. A stop surfaces as IndexerStoppedError, handled
          // by the outer catch below.
          if (!this.stopSignal) {
            await this.sweepSubsidyEvents(signer, provider, subsidyTarget)
          }

          // Process reindex queue. NOT raced: it writes to the DB and emits queue-pop events, so it
          // must finish before the loop exits rather than being orphaned past a stop.
          await this.processReindexQueue(provider, signer)

          // Handle chain reindex command. (The old `&& !lockProcessing` guard was always false
          // here — lockProcessing is set true at the top of this block — so a triggered full-chain
          // reindex never ran. reindexChain() clears reindexBlock on every path, so this cannot loop.)
          if (this.reindexBlock !== null) {
            const networkHeight = await this.raceStop(
              getNetworkHeight(provider),
              'getNetworkHeight'
            )
            // reindexChain WRITES to the DB (resets the cursor, purges assets). NOT raced, so it
            // can't be orphaned mid-mutation past a stop. It reads the current cursor itself for
            // rollback, so no block argument is passed.
            const result = await this.reindexChain(networkHeight)

            this.eventEmitter.emit(INDEXER_CRAWLING_EVENTS.REINDEX_CHAIN, {
              result,
              chainId: this.blockchain.getSupportedChain()
            })
          }
          if (!iterationFailed) this.logLoopRecovered()
        } catch (error) {
          // Stop requested mid-iteration (raceStop) or stopSignal set: exit the loop promptly
          // instead of logging a failure and sleeping/retrying. The finally still clears the lock,
          // then the while-condition sees stopSignal and the loop ends (isRunning cleared below).
          if (error instanceof IndexerStoppedError || this.stopSignal) {
            break
          }
          this.logLoopFailure(
            `Error in indexing loop for chain ${this.blockchain.getSupportedChain()}: ${errorSummary(error)}`
          )
          await sleep(interval)
        } finally {
          lockProcessing = false
        }
      } else {
        INDEXER_LOGGER.debug(
          `Processing already in progress for network ${this.rpcDetails.network}, waiting...`
        )
        await sleep(1000)
      }
    }

    this.isRunning = false
    INDEXER_LOGGER.debug(
      `Exiting indexer loop for chain ${this.blockchain.getSupportedChain()}`
    )
  }

  /**
   * Load the durable subsidy cursor, or establish a baseline when none is stored — called BEFORE the
   * core cursor can advance this tick, so a crash between the core-cursor write and the first subsidy
   * write cannot leave the restart with no subsidy cursor (which would re-anchor to the advanced core
   * cursor and skip an un-swept range). A stored value behind the resume point is resumed from (that
   * range is re-swept idempotently rather than skipped); otherwise we anchor to the resume point. When
   * nothing is stored, the baseline (the resume point) is PERSISTED first and adopted in memory ONLY if
   * the write persisted — so a swallowed write failure is retried next tick instead of masking an
   * unpersisted cursor. The baseline target (subsidyBaselineTarget) is PINNED on the first call this
   * run, before the read, and every retry uses it rather than the live core cursor — so neither a
   * failed read nor a failed write, followed by core advancing, can drift the baseline forward and
   * skip the earlier range. The read is raced against stop(); a genuine read failure leaves the
   * cursor unset to retry. The baseline is the resume point, so an upgraded node does not re-sweep
   * pre-upgrade history. (Residual, by design: if the baseline is NEVER persisted for an entire run AND
   * the process restarts, the pin is lost and the next run re-pins to the then-current resume point.
   * This needs at least one successful write to the same store the core cursor uses — for SQL the very
   * same `indexer` table — so when core writes are succeeding this is effectively unreachable; blocking
   * core on a subsidy write instead would break the required core/subsidy isolation.)
   */
  private async loadOrInitSubsidyCursor(coreStartBlock: number): Promise<void> {
    const chainId = this.blockchain.getSupportedChain()
    // Pin the baseline target the FIRST time this run reaches here — BEFORE the read. Doing it ahead
    // of the read means even a failed read (which returns early, below) still captures the earliest
    // resume point, so a later tick cannot drift the baseline up to the meanwhile-advanced core
    // cursor and skip the earlier range. It is only consumed when nothing is stored; a successful
    // read of a stored cursor takes the resume branch and ignores it.
    if (this.subsidyBaselineTarget === null) {
      this.subsidyBaselineTarget = coreStartBlock
    }
    let persisted: number | null
    try {
      persisted = await this.raceStop(
        this.db.indexer.retrieveSubsidyCursor(chainId),
        'retrieveSubsidyCursor'
      )
    } catch (error) {
      if (error instanceof IndexerStoppedError) throw error
      INDEXER_LOGGER.throttled(
        `indexer-subsidy-cursor-read-${chainId}`,
        LOG_LEVELS_STR.LEVEL_WARN,
        `Chain ${chainId}: could not read the subsidy cursor (${errorSummary(error)}); ` +
          `leaving it unset, will retry (core indexing unaffected).`
      )
      return
    }
    if (persisted !== null) {
      this.subsidyCursor = persisted < coreStartBlock ? persisted : coreStartBlock
      return
    }
    // Nothing stored: persist the pinned baseline (captured above, before the read) and adopt it in
    // memory only if the write succeeded. A failed write leaves the cursor unset to retry next tick,
    // from this SAME pinned block — never the meanwhile-advanced core cursor.
    const target = this.subsidyBaselineTarget
    const stored = await this.db.indexer.updateSubsidyCursor(chainId, target)
    if (stored) {
      this.subsidyCursor = target
    } else {
      INDEXER_LOGGER.throttled(
        `indexer-subsidy-cursor-init-${chainId}`,
        LOG_LEVELS_STR.LEVEL_WARN,
        `Chain ${chainId}: could not persist the initial subsidy baseline (${target}); ` +
          `leaving it unset, will retry from that same block (core indexing unaffected).`
      )
    }
  }

  /**
   * Sweep subsidy-provider events over the blocks the core crawl has already confirmed, advancing
   * an INDEPENDENT subsidy cursor. Decoupled from the core cursor on purpose: a failed subsidy
   * getLogs (#2) or a failed subsidy write (#6) holds only `subsidyCursor` and is re-swept on a
   * later tick, instead of being skipped — and NEVER holds the shared core cursor (which would
   * stall indexing of every other event type). create() is idempotent on `txHash-logIndex`, so a
   * re-sweep of a partially-processed range does not duplicate events.
   *
   * Advances at most one core chunk per tick. In steady state that keeps the subsidy cursor in
   * lockstep with the core cursor; after an outage the subsidy cursor lags and catches up once the
   * failing condition clears. A data/RPC failure just leaves the cursor unadvanced (logged); the
   * only throw is IndexerStoppedError when stop() interrupts a raced read, which the caller's loop
   * handler turns into a clean break.
   */
  private async sweepSubsidyEvents(
    signer: Signer,
    provider: FallbackProvider,
    coreCursor: number
  ): Promise<void> {
    const chainId = this.blockchain.getSupportedChain()
    // The cursor is loaded/established by loadOrInitSubsidyCursor BEFORE the core cursor advances
    // this tick. If that has not succeeded yet (DB read/write still failing), skip this tick: the
    // loop retries loadOrInit next tick. Core indexing is unaffected either way.
    if (this.subsidyCursor === null) return
    // Core did not advance, or the subsidy cursor has already caught up — nothing to do.
    if (this.subsidyCursor >= coreCursor) return
    // No providers known on this chain → keep the cursor in lockstep so a provider added later is
    // swept from that point on (its pre-registration events are covered by discovery backfill),
    // and we never try a getLogs with an empty address set.
    if (getSubsidyAddressesForChain(chainId, this.config).length === 0) {
      this.subsidyCursor = coreCursor
      await this.db.indexer.updateSubsidyCursor(chainId, coreCursor)
      return
    }

    const from = this.subsidyCursor + 1
    const span = Math.min(this.rpcDetails.chunkSize || 1, coreCursor - this.subsidyCursor)
    const toBlock = this.subsidyCursor + span

    let logs: Log[]
    try {
      logs = await this.raceStop(
        retrieveSubsidyChunkEvents(
          provider,
          chainId,
          this.subsidyCursor,
          span,
          this.config
        ),
        'retrieveSubsidyChunkEvents'
      )
    } catch (error) {
      if (error instanceof IndexerStoppedError || this.stopSignal) return
      // getLogs failed (#2): hold the cursor and retry the range on a later tick. The address set
      // may exceed an RPC's filter/body limit, or the RPC may be flaky — either way core indexing
      // is unaffected (separate cursor).
      INDEXER_LOGGER.throttled(
        `indexer-subsidy-getlogs-${chainId}`,
        LOG_LEVELS_STR.LEVEL_WARN,
        `Chain ${chainId}: subsidy getLogs ${from}-${toBlock} failed (${errorSummary(error)}); ` +
          `subsidy cursor held at ${this.subsidyCursor}, will retry (core indexing unaffected). ` +
          `The subsidy provider address set may be too large for the RPC's filter limit.`
      )
      return
    }

    try {
      // processSubsidyLogs returns false ONLY when a subsidy write failed (a skip is silent); a
      // provider/RPC error is rethrown and caught below. Either way we do NOT advance the cursor,
      // so the range is re-swept (idempotently) on a later tick.
      const allWritten = await processSubsidyLogs(
        logs,
        signer,
        provider,
        chainId,
        this.config
      )
      if (!allWritten) {
        INDEXER_LOGGER.throttled(
          `indexer-subsidy-write-${chainId}`,
          LOG_LEVELS_STR.LEVEL_WARN,
          `Chain ${chainId}: a subsidy event write failed in ${from}-${toBlock}; subsidy cursor ` +
            `held at ${this.subsidyCursor}, will re-sweep (core indexing unaffected).`
        )
        return
      }
    } catch (error) {
      // A provider error (or anything unexpected) mid-processing: hold the cursor and retry.
      INDEXER_LOGGER.throttled(
        `indexer-subsidy-process-${chainId}`,
        LOG_LEVELS_STR.LEVEL_WARN,
        `Chain ${chainId}: subsidy processing ${from}-${toBlock} failed (${errorSummary(error)}); ` +
          `subsidy cursor held at ${this.subsidyCursor}, will retry (core indexing unaffected).`
      )
      return
    }

    // Whole span fetched and written (or idempotently skipped): advance the subsidy cursor and
    // persist it, so a restart resumes here instead of re-anchoring to the core cursor and skipping
    // this range. updateSubsidyCursor never throws (a persist failure just means the next run may
    // re-sweep from the last persisted point — safe, since writes are idempotent).
    this.subsidyCursor = toBlock
    await this.db.indexer.updateSubsidyCursor(chainId, toBlock)
  }

  /**
   * Get the last indexed block from database
   */
  private async getLastIndexedBlock(): Promise<number | null> {
    const { indexer } = this.db
    try {
      const networkDetails = await indexer.retrieve(this.blockchain.getSupportedChain())
      if (networkDetails && networkDetails.lastIndexedBlock) {
        return networkDetails.lastIndexedBlock
      }
      INDEXER_LOGGER.debug(
        `Unable to get last indexed block from DB for chain ${this.blockchain.getSupportedChain()}`
      )
    } catch (err) {
      INDEXER_LOGGER.error(
        `Error retrieving last indexed block for chain ${this.blockchain.getSupportedChain()}: ${err}`
      )
    }
    return null
  }

  /**
   * Update the last indexed block in database
   */
  private async updateLastIndexedBlockNumber(
    block: number,
    lastKnownBlock?: number
  ): Promise<number> {
    try {
      if (isDefined(lastKnownBlock) && lastKnownBlock > block) {
        INDEXER_LOGGER.error(
          `Chain ${this.blockchain.getSupportedChain()}: Newest block number is lower than last known block, something is wrong`
        )
        return -1
      }

      const { indexer } = this.db
      const updatedIndex = await indexer.update(
        this.blockchain.getSupportedChain(),
        block
      )

      if (updatedIndex) {
        INDEXER_LOGGER.debug(
          `Chain ${this.blockchain.getSupportedChain()} - New last indexed block: ${updatedIndex.lastIndexedBlock}`
        )
        return updatedIndex.lastIndexedBlock
      } else {
        INDEXER_LOGGER.error(
          `Unable to update last indexed block to ${block} for chain ${this.blockchain.getSupportedChain()}`
        )
      }
    } catch (err) {
      INDEXER_LOGGER.error(
        `Error updating last indexed block for chain ${this.blockchain.getSupportedChain()}: ${err.message}`
      )
    }
    return -1
  }

  /**
   * Delete all assets from this chain
   */
  private async deleteAllAssetsFromChain(): Promise<number> {
    const { ddo } = this.db
    try {
      const numDeleted = await ddo.deleteAllAssetsFromChain(
        this.blockchain.getSupportedChain()
      )
      INDEXER_LOGGER.info(
        `Chain ${this.blockchain.getSupportedChain()}: deleted ${numDeleted} assets for reindex`
      )
      return numDeleted
    } catch (err) {
      INDEXER_LOGGER.error(
        `Error deleting all assets from chain ${this.blockchain.getSupportedChain()}: ${err}`
      )
      return -1
    }
  }

  /**
   * Perform a full chain reindex
   */
  private async reindexChain(networkHeight: number): Promise<boolean> {
    const targetBlock = this.reindexBlock
    if (targetBlock > networkHeight) {
      INDEXER_LOGGER.warn(
        `Invalid reindex block! ${targetBlock} is bigger than network height: ${networkHeight}. Continue indexing normally...`
      )
      this.reindexBlock = null
      return false
    }

    // Capture the cursor as it stands NOW, before updateLastIndexedBlockNumber overwrites it below,
    // so a failed asset purge can be rolled back to the real pre-reindex value instead of a stale
    // caller-supplied one. getLastIndexedBlock() returns null when there is no stored cursor OR the
    // read failed (it logs and swallows the error); either way we fall back to targetBlock on
    // rollback so we never write undefined.
    const previousCursor = await this.getLastIndexedBlock()

    const block = await this.updateLastIndexedBlockNumber(targetBlock)
    if (block === -1) {
      INDEXER_LOGGER.error(
        `Chain ${this.blockchain.getSupportedChain()}: reindex from block ${targetBlock} dropped, the last indexed block could not be reset. Continue indexing normally...`
      )
      this.reindexBlock = null
      return false
    }

    this.reindexBlock = null
    const res = await this.deleteAllAssetsFromChain()
    if (res === -1) {
      // Purge failed: restore the pre-reindex cursor so we don't leave it reset to the deployment
      // block while the old assets are still present. Never restore to undefined.
      const restoreTo = isDefined(previousCursor) ? previousCursor : targetBlock
      const restored = await this.updateLastIndexedBlockNumber(restoreTo)
      if (restored === -1) {
        INDEXER_LOGGER.error(
          `Chain ${this.blockchain.getSupportedChain()}: failed to restore last indexed block to ${restoreTo} after a failed reindex asset purge`
        )
      }
      return false
    }

    // Re-anchor the subsidy sweep to the reset point too, so it re-sweeps the re-crawled range
    // (idempotently) rather than staying ahead of the rewound core cursor. Persist the rewind so a
    // crash right after the reindex does not reload a stale cursor that is ahead of the reset core
    // cursor (which would skip the re-crawled range). Clear the in-memory value so the next sweep
    // re-anchors from this point.
    await this.db.indexer.updateSubsidyCursor(
      this.blockchain.getSupportedChain(),
      targetBlock
    )
    this.subsidyCursor = null
    // Also drop this run's PINNED baseline target so the next loadOrInitSubsidyCursor re-pins it to
    // the rewound resume point (the reset core cursor), not the run's original (higher) pin. This
    // matters only when nothing is stored (the baseline branch) — e.g. if the updateSubsidyCursor
    // above did not persist: without the reset, a stale pin ahead of the rewound cursor could skip
    // the re-crawled range. A normal forward tick never touches the pin, so forward progress keeps
    // its pin; only a reindex rewind lowers it.
    this.subsidyBaselineTarget = null

    // Success — including when zero assets were deleted (res === 0).
    return true
  }

  /**
   * Process the reindex queue for specific transactions
   * Uses FIFO (First-In, First-Out) order via shift()
   */
  private async processReindexQueue(
    provider: FallbackProvider,
    signer: Signer
  ): Promise<void> {
    while (this.reindexQueue.length > 0) {
      const reindexTask = this.reindexQueue.shift()
      try {
        const receipt = await provider.getTransactionReceipt(reindexTask.txId)
        if (receipt) {
          const log = receipt.logs[reindexTask.eventIndex]
          const logs = log ? [log] : receipt.logs
          await processChunkLogs(
            logs,
            signer,
            provider,
            this.blockchain.getSupportedChain(),
            this.config
          )

          // Emit event to clear from parent queue
          this.eventEmitter.emit(INDEXER_CRAWLING_EVENTS.REINDEX_QUEUE_POP, {
            txId: reindexTask.txId,
            chainId: reindexTask.chainId
          })
        } else {
          INDEXER_LOGGER.warn(
            `Chain ${reindexTask.chainId}: reindex tx ${reindexTask.txId} not found`
          )
        }
      } catch (error) {
        if (isProviderError(error)) {
          // Transient provider failure: preserve the task for a later retry (do not emit
          // REINDEX_QUEUE_POP) and rethrow so the loop's outer catch holds the cursor,
          // sleeps, and re-acquires a healthy provider before retrying.
          this.reindexQueue.unshift(reindexTask)
          throw error
        }
        INDEXER_LOGGER.error(`REINDEX Error for tx ${reindexTask.txId}: ${error.message}`)
      }
    }
  }

  /**
   * Log a failed loop iteration: warn at first, error once failures keep repeating
   */
  private logLoopFailure(message: string): void {
    this.consecutiveFailures++
    const chainId = this.blockchain.getSupportedChain()
    // throttled: the loop retries every interval while the RPC/DB problem lasts
    INDEXER_LOGGER.throttled(
      `indexer-loop-error-${chainId}`,
      LOG_LEVELS_STR.LEVEL_ERROR,
      `${message} (${this.consecutiveFailures} consecutive failures)`
    )
  }

  private logLoopRecovered(): void {
    if (this.consecutiveFailures === 0) return
    const chainId = this.blockchain.getSupportedChain()
    const message = `Chain ${chainId}: indexing recovered after ${this.consecutiveFailures} consecutive failures`
    // the throttle is only reset after a long run of failures: a flapping RPC that recovers
    // between failures keeps its error rate-limited instead of logging one line per flap
    if (this.consecutiveFailures >= FAILURE_ESCALATION_THRESHOLD) {
      INDEXER_LOGGER.info(message)
      INDEXER_LOGGER.resetThrottle(`indexer-loop-error-${chainId}`)
    } else {
      INDEXER_LOGGER.debug(message)
    }
    this.consecutiveFailures = 0
  }

  /**
   * Emit events for newly indexed assets
   */
  private emitNewlyIndexedAssets(events: any): void {
    const eventKeys = Object.keys(events)
    eventKeys.forEach((eventType) => {
      if (
        [
          EVENTS.METADATA_CREATED,
          EVENTS.METADATA_UPDATED,
          EVENTS.METADATA_STATE,
          EVENTS.ORDER_STARTED,
          EVENTS.ORDER_REUSED,
          EVENTS.DISPENSER_ACTIVATED,
          EVENTS.DISPENSER_DEACTIVATED,
          EVENTS.EXCHANGE_ACTIVATED,
          EVENTS.EXCHANGE_DEACTIVATED,
          EVENTS.EXCHANGE_RATE_CHANGED
        ].includes(eventType) &&
        // processors return null/undefined for events they skip
        events[eventType]
      ) {
        this.eventEmitter.emit(eventType, {
          chainId: this.blockchain.getSupportedChain(),
          data: events[eventType]
        })
      }
    })
  }
}
