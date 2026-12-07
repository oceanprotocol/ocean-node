import { ethers, Signer, FallbackProvider, Interface, LogDescription } from 'ethers'
import { INDEXER_LOGGER } from '../../../utils/logging/common.js'
import { BaseEventProcessor } from './BaseProcessor.js'
import { getSubsidyAddressesForChain } from '../../../utils/address.js'
import { QueryError } from '../../database/BaseDatabase.js'
import { OceanNodeConfig } from '../../../@types/OceanNode.js'
import {
  SubsidyEvent,
  SubsidyKind,
  SubsidyMode,
  SubsidyProvider,
  SubsidyTokenConfig
} from '../../../@types/Subsidy.js'
import OPFSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OPFSubsidyProvider.sol/OPFSubsidyProvider.json' with { type: 'json' }
import OneTimeSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OneTimeSubsidyProvider.sol/OneTimeSubsidyProvider.json' with { type: 'json' }

// The two subsidy-provider ABIs. We try each `parseLog` (address-routed, so whichever parses is
// valid). `Interface.parseLog` keys off topic0, so a log is decoded by the ABI that declares its
// exact signature. NOTE: for events whose signature is identical across BOTH ABIs (SubsidyLocked,
// SubsidyRefunded, SubsidyModeConfigSet, Withdraw) the OPF interface always wins the parse — the
// decoded VALUES are identical, so that is harmless for the stored row, but it is NOT a reliable
// `kind` signal. `kind` is therefore derived only from implementation-UNIQUE events (kindFromEvent)
// or the on-chain discriminator in seedFromChain — never from which interface happened to parse.
const opfInterface = new Interface(OPFSubsidyProvider.abi)
const oneTimeInterface = new Interface(OneTimeSubsidyProvider.abi)

const addr = (v: any): string => v?.toString().toLowerCase()
const num = (v: any): string => (v === undefined || v === null ? undefined : v.toString())

// Events only OPFSubsidyProvider (rolling-window) emits → kind = rolling-window.
const OPF_ONLY_EVENTS = new Set(['TokenLimitsSet'])
// Events only OneTimeSubsidyProvider emits → kind = one-time.
const ONETIME_ONLY_EVENTS = new Set([
  'TokenConfigSet',
  'UserCreditSet',
  'UserCreditUnset',
  'UserReset',
  'AllUsersReset'
])

export class SubsidyEventProcessor extends BaseEventProcessor {
  // Provider addresses whose characteristics we have SUCCESSFULLY seeded (via eth_call), per
  // `${chainId}-${address}`. Avoids an RPC round-trip on every subsequent event from the same
  // provider. A provider is added only when the seed actually read back (see seedFromChain), so a
  // transient RPC failure on first sight is retried on the next event rather than left unset.
  private static readonly seededProviders = new Set<string>()

  constructor(chainId: number, config: OceanNodeConfig) {
    super(chainId, config)
  }

  /** Test/reset hook: clear the per-process seeded-provider cache (keeps unit tests order-independent). */
  static clearSeededCache(): void {
    SubsidyEventProcessor.seededProviders.clear()
  }

  // Decode a log with whichever subsidy ABI declares its signature (OPF tried first). The two
  // SubsidyGranted variants have distinct topic0s, so each is decoded by the correct ABI.
  private decode(event: ethers.Log): LogDescription | null {
    const topics = Array.from(event.topics)
    try {
      const decoded = opfInterface.parseLog({ topics, data: event.data })
      if (decoded) return decoded
    } catch {
      // not an OPF signature — try OneTime below
    }
    try {
      const decoded = oneTimeInterface.parseLog({ topics, data: event.data })
      if (decoded) return decoded
    } catch {
      // neither ABI could decode it
    }
    return null
  }

  async processEvent(
    event: ethers.Log,
    chainId: number,
    signer: Signer,
    provider: FallbackProvider,
    eventName?: string
  ): Promise<any> {
    try {
      // Defensive backstop (mirrors EscrowEventProcessor's own address check): only index logs
      // emitted by a known subsidy-provider address for this chain. The dispatcher already
      // routed us here by address, so this just guards against a direct/misrouted call.
      const providerAddress = event.address.toLowerCase()
      const subsidyAddresses = new Set(
        getSubsidyAddressesForChain(chainId, this.getConfig())
      )
      if (subsidyAddresses.size > 0 && !subsidyAddresses.has(providerAddress)) {
        return null
      }

      const decoded = this.decode(event)
      if (!decoded) {
        INDEXER_LOGGER.debug(
          `[Subsidy] could not decode log ${event.transactionHash}-${event.index} from ${providerAddress}; skipping`
        )
        return null
      }
      const { args } = decoded

      const record: SubsidyEvent = {
        id: `${event.transactionHash}-${event.index}`,
        eventType: decoded.name,
        chainId,
        provider: providerAddress,
        block: event.blockNumber,
        txHash: event.transactionHash
      }

      // Map the fields each event carries. Named args are read defensively (undefined when the
      // event doesn't carry them). uint256 values are kept as raw decimal strings.
      switch (decoded.name) {
        case 'SubsidyGranted':
          // OPF: (escrow, node, payer, token, amount, dayIndex, weekIndex, monthIndex)
          // OneTime: (escrow, node, payer, token, amount, round)
          record.escrow = addr(args.escrow)
          record.node = addr(args.node)
          record.payer = addr(args.payer)
          record.token = addr(args.token)
          record.amount = num(args.amount)
          record.dayIndex = num(args.dayIndex)
          record.weekIndex = num(args.weekIndex)
          record.monthIndex = num(args.monthIndex)
          record.round = num(args.round)
          break
        case 'SubsidyLocked':
          // (escrow, lockId, payer, node, token, amount)
          record.escrow = addr(args.escrow)
          record.lockId = args.lockId?.toString()
          record.payer = addr(args.payer)
          record.node = addr(args.node)
          record.token = addr(args.token)
          record.amount = num(args.amount)
          break
        case 'SubsidyRefunded':
          // (escrow, lockId, payer, token, amount)
          record.escrow = addr(args.escrow)
          record.lockId = args.lockId?.toString()
          record.payer = addr(args.payer)
          record.token = addr(args.token)
          record.amount = num(args.amount)
          break
        case 'SubsidyModeConfigSet':
          record.mode = Number(args.mode)
          break
        case 'TokenLimitsSet':
          // OPF: (token, pctBps, daily, weekly, monthly, enabled)
          record.token = addr(args.token)
          record.pctBps = num(args.pctBps)
          record.daily = num(args.daily)
          record.weekly = num(args.weekly)
          record.monthly = num(args.monthly)
          record.enabled = Boolean(args.enabled)
          break
        case 'TokenConfigSet':
          // OneTime: (token, pctBps, defaultCredit, enabled)
          record.token = addr(args.token)
          record.pctBps = num(args.pctBps)
          record.defaultCredit = num(args.defaultCredit)
          record.enabled = Boolean(args.enabled)
          break
        case 'UserCreditSet':
          // (payer, token, amount)
          record.payer = addr(args.payer)
          record.token = addr(args.token)
          record.amount = num(args.amount)
          break
        case 'UserCreditUnset':
          // (payer, token)
          record.payer = addr(args.payer)
          record.token = addr(args.token)
          break
        case 'UserReset':
          // (payer, newUserRound)
          record.payer = addr(args.payer)
          record.round = num(args.newUserRound)
          break
        case 'AllUsersReset':
          // (newGlobalRound)
          record.round = num(args.newGlobalRound)
          break
        case 'Withdraw':
          // (token, to, amount)
          record.token = addr(args.token)
          record.to = addr(args.to)
          record.amount = num(args.amount)
          break
        default:
          // An unexpected (but address-verified) subsidy event: store it with whatever common
          // fields it happens to carry so nothing a known provider emits is silently dropped.
          if (args.token !== undefined) record.token = addr(args.token)
          if (args.amount !== undefined) record.amount = num(args.amount)
          break
      }

      const { subsidyEvents } = await this.getDatabase()
      if (!subsidyEvents) {
        INDEXER_LOGGER.debug('[Subsidy] subsidy_events database is not available')
        return null
      }
      const result = await subsidyEvents.create(record)
      if (!result) {
        // The store returns null on a WRITE failure (vs the event row on success, [] is not a
        // thing here). Signal it DISTINCTLY from a skip — a skip returns null (see the address
        // backstop above and the decode guard) — by returning false, so the ChainIndexer's
        // retryable subsidy sweep holds its cursor and re-sweeps this range instead of advancing
        // past a lost event. create is idempotent on `txHash-logIndex`, so the retry never
        // duplicates. (See #6: a failed subsidy write must not advance the crawl past the event.)
        INDEXER_LOGGER.error(
          `[Subsidy] failed to store ${decoded.name} ${record.id} on chain ${chainId}`
        )
        return false
      }
      INDEXER_LOGGER.debug(
        `[Subsidy] ${decoded.name} indexed for tx ${event.transactionHash} on chain ${chainId}`
      )

      // Keep the provider's characteristics row current. A failure here returns false (rather than
      // being silently dropped) so the ChainIndexer subsidy sweep holds its cursor and re-sweeps
      // this range: the event row above is already stored and re-running is idempotent, so this
      // recovers a failed TokenLimitsSet/TokenConfigSet (whose per-token config would otherwise be
      // lost until the token's next config event). It holds ONLY the subsidy cursor, never the core
      // cursor. upsertProviderCharacteristics never throws.
      const charOk = await this.upsertProviderCharacteristics(
        chainId,
        providerAddress,
        decoded,
        event.blockNumber,
        event.index,
        provider
      )
      if (!charOk) {
        INDEXER_LOGGER.warn(
          `[Subsidy] characteristics write failed for ${providerAddress} on chain ${chainId}; ` +
            `holding the subsidy cursor to re-sweep ${record.id} (idempotent).`
        )
        return false
      }

      return result
    } catch (err) {
      this.rethrowIfProviderError(err)
      // A write the store could not run surfaces as QueryError (the SQL stores' orNull rethrows it
      // rather than returning null). Treat it like any other subsidy WRITE failure: return false so
      // the sweep holds its cursor and re-sweeps the range (idempotently), instead of null — which
      // the sweep reads as "nothing failed" and advances past the event (#6).
      if (err instanceof QueryError) {
        INDEXER_LOGGER.error(
          `[Subsidy] subsidy_events write could not run (QueryError) on chain ${chainId}: ${err.message}`
        )
        return false
      }
      INDEXER_LOGGER.error(`Error processing Subsidy event: ${err.message}`)
      return null
    }
  }

  /**
   * Upsert the `(chainId, address)` characteristics row. On FIRST sight of a provider we seed
   * kind/mode/version via eth_call (always-current snapshot of pre-existing state); every
   * config event then keeps the row current (no RPC). Per-token limits/credit from
   * TokenLimitsSet/TokenConfigSet are merged into `tokens`.
   *
   * Returns false (never throws) when the row could not be read or written, so the caller can hold
   * the subsidy cursor and re-sweep (idempotently) — recovering a failed config write rather than
   * dropping it.
   */
  private async upsertProviderCharacteristics(
    chainId: number,
    address: string,
    decoded: LogDescription,
    block: number,
    logIndex: number,
    provider: FallbackProvider
  ): Promise<boolean> {
    const db = await this.getDatabase()
    if (!db.subsidyProviders) return true // nothing to persist here; not a failure

    const id = `${chainId}-${address}`
    let existing: SubsidyProvider | null
    try {
      existing = ((await db.subsidyProviders.retrieve(id)) as SubsidyProvider) || null
    } catch (readErr) {
      // A read failure must NOT overwrite the stored row with a reset (see the store's retrieve
      // contract). Report failure so the sweep re-sweeps and retries, preserving the stored row.
      INDEXER_LOGGER.debug(
        `[Subsidy] characteristics read failed for ${address} on chain ${chainId}: ${readErr?.message}`
      )
      return false
    }

    const row: SubsidyProvider = existing
      ? { ...existing }
      : { id, chainId, address, firstSeenBlock: block }

    // Ordering guard: config is time-varying, so an OLDER event (e.g. a manual reindexTx of a past
    // tx, which reaches this via processReindexQueue) must NOT overwrite newer mode/token values
    // nor move the watermark backward. Ordered by (block, logIndex): a strictly newer block, or the
    // same block at an equal/higher log index — so replaying an EARLIER log in a block cannot
    // overwrite a later one's config. `kind` is immutable per provider and `version` comes from a
    // live eth_call, so both are always safe to fill.
    //
    // NOTE: a SINGLE watermark gates ALL characteristics, so an out-of-order OLDER per-token config
    // (for a token with no newer config) processed after an unrelated newer event is skipped. That
    // only arises under manual reindexTx (not the forward crawl, which is in order) on this
    // best-effort, on-chain-re-derivable registry; a per-token/per-field watermark is a follow-up.
    const priorBlock = existing?.lastUpdatedBlock ?? -1
    const priorLogIndex = existing?.lastUpdatedLogIndex ?? -1
    const isCurrentOrNewer =
      block > priorBlock || (block === priorBlock && logIndex >= priorLogIndex)

    // kind: ONLY from an implementation-UNIQUE event. A shared event (SubsidyLocked/Refunded/
    // ModeConfig/Withdraw) must NOT set kind — it would be wrong, since the OPF interface wins the
    // parse for all of them. When kind is still unknown, seedFromChain's on-chain discriminator
    // resolves it.
    const kindFromEvent = this.kindFromEvent(decoded)
    if (kindFromEvent) row.kind = kindFromEvent

    // Seed mode/version/kind once via eth_call (covers state that predates the events we saw).
    // Cache the provider as seeded only AFTER the row is persisted below, so neither a transient
    // RPC failure (seed didn't read back) nor a failed upsert (row with the seeded values never
    // stored) leaves a cached seed whose values were lost — the next event retries in both cases.
    let seededNow = false
    if (!SubsidyEventProcessor.seededProviders.has(id)) {
      seededNow = await this.seedFromChain(row, address, provider)
    }

    if (isCurrentOrNewer) {
      // Keep mode current from the event stream (authoritative over a stale seed).
      if (decoded.name === 'SubsidyModeConfigSet') {
        const mode = this.modeFromUint(Number(decoded.args.mode))
        if (mode) row.mode = mode
      }

      // Merge per-token config (array keyed by token address; same token overwrites, new appends).
      if (decoded.name === 'TokenLimitsSet' || decoded.name === 'TokenConfigSet') {
        const token = addr(decoded.args.token)
        const cfg: SubsidyTokenConfig = { token }
        cfg.pctBps = num(decoded.args.pctBps)
        cfg.enabled = Boolean(decoded.args.enabled)
        if (decoded.name === 'TokenLimitsSet') {
          cfg.daily = num(decoded.args.daily)
          cfg.weekly = num(decoded.args.weekly)
          cfg.monthly = num(decoded.args.monthly)
        } else {
          cfg.defaultCredit = num(decoded.args.defaultCredit)
        }
        const others = (row.tokens || []).filter((t) => t.token !== token)
        row.tokens = [...others, cfg]
      }
    }

    // Advance the (block, logIndex) watermark only for a current-or-newer event; an older replay
    // keeps the stored watermark (never moves it backward).
    if (isCurrentOrNewer) {
      row.lastUpdatedBlock = block
      row.lastUpdatedLogIndex = logIndex
    } else {
      row.lastUpdatedBlock = priorBlock
      row.lastUpdatedLogIndex = priorLogIndex
    }

    const upserted = await db.subsidyProviders.upsert(row)
    if (!upserted) return false
    if (seededNow) SubsidyEventProcessor.seededProviders.add(id)
    return true
  }

  // Implementation-specific events uniquely identify the provider kind; shared events do not.
  private kindFromEvent(decoded: LogDescription): SubsidyKind | undefined {
    if (OPF_ONLY_EVENTS.has(decoded.name)) return 'rolling-window'
    if (ONETIME_ONLY_EVENTS.has(decoded.name)) return 'one-time'
    if (decoded.name === 'SubsidyGranted') {
      // OPF carries day/week/month indices (8 args); OneTime carries a single round (6 args).
      return decoded.args.monthIndex !== undefined ? 'rolling-window' : 'one-time'
    }
    return undefined
  }

  private modeFromUint(v: number): SubsidyMode | undefined {
    // SubsidyModeConfig enum: BOTH=0, REFUND_ONLY=1 (postpaid), PREPAID_ONLY=2 (prepaid).
    if (v === 0) return 'both'
    if (v === 1) return 'refund'
    if (v === 2) return 'prepaid'
    return undefined
  }

  /**
   * Best-effort eth_call seed of mode/version (and kind when still unknown) from the provider's
   * stable view interface. Returns true only when the seed actually read something back
   * (`version()`, present on every real provider, is the liveness probe): a true return means the
   * RPC answered, so the caller can stop retrying; a false return (transport failure / unreachable)
   * means retry on the next event. Never throws.
   */
  private async seedFromChain(
    row: SubsidyProvider,
    address: string,
    provider: FallbackProvider
  ): Promise<boolean> {
    // Both ABIs expose subsidyModeConfig()/version()/subsidyKind()/currentDayIndex()|globalRound();
    // reuse the module-level Interfaces rather than rebuilding them.
    const opf = new ethers.Contract(address, opfInterface, provider)
    let liveness = false

    try {
      const versionRaw = await opf.version()
      if (versionRaw !== undefined && versionRaw !== null) {
        row.version = Number(versionRaw)
        liveness = true // the RPC answered a real provider view call
      }
    } catch {
      // transport failure OR a contract without version(); either way, not seeded yet
    }

    // mode and kind are ALSO recoverable from the event stream (SubsidyModeConfigSet keeps mode
    // current; kindFromEvent derives kind), so they do NOT gate liveness. Only `version()` — which
    // has no event fallback — does: gating on it means a provider is never cached as seeded with
    // version left unread, so a transient version() failure is retried on the next event.
    try {
      const modeRaw = await opf.subsidyModeConfig()
      const mode = this.modeFromUint(Number(modeRaw))
      if (mode && !row.mode) row.mode = mode
    } catch {
      // optional (mode also arrives via SubsidyModeConfigSet events)
    }

    if (!row.kind) {
      // Discriminate by a kind-specific view fn: OPF has currentDayIndex(), OneTime globalRound().
      try {
        await opf.currentDayIndex()
        row.kind = 'rolling-window'
      } catch {
        try {
          const oneTime = new ethers.Contract(address, oneTimeInterface, provider)
          await oneTime.globalRound()
          row.kind = 'one-time'
        } catch {
          // leave kind unset; a later implementation-specific event will resolve it
        }
      }
    }

    return liveness
  }
}
