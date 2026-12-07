// Types for subsidy-provider indexing. A subsidy provider is identified by its on-chain
// ADDRESS and classified by its CHARACTERISTICS (payment mode + limit model), read from its
// stable view interface rather than from distinctive event names. See
// src/components/Indexer/processors/SubsidyEventProcessor.ts and the plan
// `ocean-node-subsidy-events.plan.md`.

// Payment mode, from `subsidyModeConfig() -> uint8` / the `SubsidyModeConfigSet(uint8)` event.
// BOTH=0, REFUND_ONLY=1 (claim-time reimbursement = postpaid), PREPAID_ONLY=2 (lock-time
// sponsorship = prepaid, zero-deposit).
export type SubsidyMode = 'both' | 'refund' | 'prepaid'

// Limit model / which provider implementation. 'rolling-window' = OPFSubsidyProvider
// (daily/weekly/monthly ceilings); 'one-time' = OneTimeSubsidyProvider (per-round credit).
export type SubsidyKind = 'rolling-window' | 'one-time'

/**
 * One indexed subsidy-provider event. `id = txHash-logIndex`, `provider` is the EMITTING
 * subsidy-provider contract address (lower-cased). `eventType` is the decoded on-chain event
 * name (e.g. `SubsidyGranted`, `TokenLimitsSet`, `Withdraw`). All event-specific fields are
 * optional — only those carried by the given event are set. uint256 values are stored as raw
 * decimal strings to avoid precision loss.
 */
export interface SubsidyEvent {
  id: string
  eventType: string
  chainId: number
  provider: string
  block: number
  txHash: string
  // common / lifecycle fields
  escrow?: string
  node?: string
  payer?: string
  token?: string
  amount?: string
  lockId?: string
  to?: string
  // OPF SubsidyGranted rolling-window accounting
  dayIndex?: string
  weekIndex?: string
  monthIndex?: string
  // OneTime SubsidyGranted per-round accounting / UserReset / AllUsersReset
  round?: string
  // characteristics-carrying config events
  mode?: number
  pctBps?: string
  daily?: string
  weekly?: string
  monthly?: string
  defaultCredit?: string
  enabled?: boolean
}

// Per-token limit/credit config captured from TokenLimitsSet (OPF) / TokenConfigSet (OneTime).
export interface SubsidyTokenConfig {
  token: string
  pctBps?: string
  daily?: string
  weekly?: string
  monthly?: string
  defaultCredit?: string
  enabled?: boolean
}

/**
 * A subsidy provider's characteristics row. `id = chainId-address`. `kind`/`mode`/`version` are
 * the classification a client filters on; `tokens` holds the latest per-token config seen (not
 * individually queryable). Seeded on first sight of a provider address (via eth_call to
 * `subsidyKind()`/`subsidyModeConfig()`/`version()`) and kept current from the config events.
 */
export interface SubsidyProvider {
  id: string
  chainId: number
  address: string
  kind?: SubsidyKind
  mode?: SubsidyMode
  version?: number
  // Latest per-token config, one entry per token address. Stored as an ARRAY (not a map keyed by
  // address) so the Typesense/Elastic schema has a BOUNDED set of child fields — a map with
  // dynamic token-address keys would make the metadata DB infer an unbounded field per token.
  tokens?: SubsidyTokenConfig[]
  firstSeenBlock?: number
  lastUpdatedBlock?: number
  // Log index of the event that last advanced lastUpdatedBlock, used as a same-block tiebreak so a
  // replay of an earlier log in that block (e.g. a targeted reindexTx) cannot overwrite a later
  // one's config. (Cross-block, per-token ordering is not tracked — see upsertProviderCharacteristics.)
  lastUpdatedLogIndex?: number
}
