import { ethers, Signer, FallbackProvider, Interface } from 'ethers'
import { INDEXER_LOGGER } from '../../../utils/logging/common.js'
import { errorSummary } from '../../../utils/logging/redact.js'
import { BaseEventProcessor } from './BaseProcessor.js'
import { SubsidyEventProcessor } from './SubsidyEventProcessor.js'
import {
  getEscrowAddressForChain,
  addDiscoveredSubsidyProvider
} from '../../../utils/address.js'
import { EVENTS, SUBSIDY_BACKFILL_LOOKBACK_BLOCKS } from '../../../utils/constants.js'
import { EscrowEvent } from '../../../@types/Escrow.js'
import { OceanNodeConfig } from '../../../@types/OceanNode.js'
import { isProviderError, SUBSIDY_EVENT_HASHES } from '../utils.js'
import EscrowJson from '@oceanprotocol/contracts/artifacts/contracts/escrow/Escrow.sol/Escrow.json' with { type: 'json' }

const escrowInterface = new Interface(EscrowJson.abi)

// Minimal probe to confirm a discovered address is actually a subsidy provider (both OPF and
// OneTime expose `subsidyKind()`; an unrelated contract — a datatoken, the Escrow, an EOA — does
// not), so a hostile/mistaken `provider` value in an escrow event can never inject an arbitrary
// address into the dispatch-trusted subsidy set.
const subsidyProbeInterface = new Interface([
  'function subsidyKind() view returns (uint8)'
])

// Addresses CONFIRMED to be subsidy providers (subsidyKind() resolved), per `${chainId}-${address}`.
// On every later escrow event that names one, it is re-registered (idempotently) WITHOUT re-probing,
// so a provider evicted from the discovered-provider cap (address.ts) returns to subsidy queries the
// next time it sponsors/reimburses a lock. The classification is immutable, so the eth_call probe
// runs at most once per address.
const confirmedSubsidyProviders = new Set<string>()
// Addresses probed and REJECTED (subsidyKind() reverted / not a contract) — not a subsidy provider.
// Never re-probed and never registered (closes the hijack where a crafted `provider` value would
// divert a core contract's logs). A transport failure records NEITHER set, so it is re-probed on a
// later escrow event rather than permanently dropped.
const rejectedForDiscovery = new Set<string>()

const addr = (v: any): string => v?.toString().toLowerCase()
const num = (v: any): string => v?.toString()

export class EscrowEventProcessor extends BaseEventProcessor {
  private readonly escrowAddress: string

  constructor(chainId: number, config: OceanNodeConfig) {
    super(chainId, config)
    // Escrow or EnterpriseEscrow (identical events), whichever this node pays through
    this.escrowAddress = getEscrowAddressForChain(chainId, config?.isEnterprise)
  }

  async processEvent(
    event: ethers.Log,
    chainId: number,
    signer: Signer,
    provider: FallbackProvider,
    eventName?: string
  ): Promise<any> {
    try {
      if (
        !this.escrowAddress ||
        event.address.toLowerCase() !== this.escrowAddress.toLowerCase()
      ) {
        return null
      }

      const decoded = escrowInterface.parseLog({
        topics: Array.from(event.topics),
        data: event.data
      })
      if (!decoded) return null

      const { args } = decoded
      if (!eventName) return null
      const record: EscrowEvent = {
        id: `${event.transactionHash}-${event.index}`,
        eventType: eventName,
        chainId,
        contract: event.address.toLowerCase(),
        block: event.blockNumber,
        txHash: event.transactionHash
      }

      switch (eventName) {
        case EVENTS.ESCROW_AUTH:
          record.payer = addr(args.payer)
          record.payee = addr(args.payee)
          record.token = addr(args.token)
          record.maxLockedAmount = num(args.maxLockedAmount)
          record.maxLockSeconds = num(args.maxLockSeconds)
          record.maxLockCounts = num(args.maxLockCounts)
          // Escrow v2: 0 = indefinite, >0 = unix ts after which the payee can no longer
          // create/extend locks. Indexed only (not enforced node-side).
          record.expiryTimestamp = num(args.expiryTimestamp)
          break
        case EVENTS.ESCROW_LOCK:
          record.payer = addr(args.payer)
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.amount = num(args.amount)
          record.expiry = num(args.expiry)
          record.token = addr(args.token)
          break
        case EVENTS.ESCROW_RELOCK:
          record.payer = addr(args.payer)
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.oldAmount = num(args.oldAmount)
          record.newAmount = num(args.newAmount)
          record.newExpiry = num(args.newExpiry)
          record.token = addr(args.token)
          break
        case EVENTS.ESCROW_CLAIMED:
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.token = addr(args.token)
          record.payer = addr(args.payer)
          record.amount = num(args.amount)
          record.proof = args.proof?.toString()
          break
        case EVENTS.ESCROW_CANCELED:
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.token = addr(args.token)
          record.payer = addr(args.payer)
          record.amount = num(args.amount)
          break
        case EVENTS.ESCROW_DEPOSIT:
        case EVENTS.ESCROW_WITHDRAW:
          record.payer = addr(args.payer)
          record.token = addr(args.token)
          record.amount = num(args.amount)
          break
        case EVENTS.ESCROW_SUBSIDIZED:
          // Subsidized(payee, payer, jobId, token, provider, subsidyAmount, bonusAmount)
          record.payee = addr(args.payee)
          record.payer = addr(args.payer)
          record.jobId = num(args.jobId)
          record.token = addr(args.token)
          record.provider = addr(args.provider)
          record.subsidyAmount = num(args.subsidyAmount)
          record.bonusAmount = num(args.bonusAmount)
          break
        case EVENTS.ESCROW_LOCK_SPONSORED:
          // LockSponsored(payer, payee, jobId, token, provider, amount)
          record.payer = addr(args.payer)
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.token = addr(args.token)
          record.provider = addr(args.provider)
          record.amount = num(args.amount)
          break
        case EVENTS.ESCROW_SPONSOR_REFUNDED:
          // SponsorRefunded(payer, payee, jobId, token, provider, amount, reclaimable)
          // reclaimable=true => push failed, parked for the provider to sweep.
          record.payer = addr(args.payer)
          record.payee = addr(args.payee)
          record.jobId = num(args.jobId)
          record.token = addr(args.token)
          record.provider = addr(args.provider)
          record.amount = num(args.amount)
          record.reclaimable = Boolean(args.reclaimable)
          break
        default:
          return null
      }

      // Dynamic discovery: a subsidy-provider address that sponsors/reimburses a lock on the
      // Escrow this node settles through surfaces here via the `provider` field. Register it so
      // the subsidy indexer picks it up on subsequent ranges without a config change (see
      // getSubsidyAddressesForChain). Forward-only; a bounded backfill is a follow-up.
      // Best-effort and NON-blocking: discovery must never fail escrow indexing.
      if (record.provider) {
        try {
          await this.discoverSubsidyProvider(
            chainId,
            record.provider,
            event.blockNumber,
            signer,
            provider
          )
        } catch (discErr) {
          INDEXER_LOGGER.debug(
            `[Escrow] subsidy-provider discovery skipped for ${record.provider}: ${discErr?.message}`
          )
        }
      }

      const { escrow } = await this.getDatabase()
      if (!escrow) return null
      const result = await escrow.create(record)
      INDEXER_LOGGER.debug(
        `[Escrow] ${eventName} indexed for tx ${event.transactionHash} on chain ${chainId}`
      )
      return result
    } catch (err) {
      this.rethrowIfProviderError(err)
      INDEXER_LOGGER.error(`Error processing Escrow ${eventName} event: ${err.message}`)
      return null
    }
  }

  /**
   * Validate a discovered `provider` address on-chain and, only if it is really a subsidy
   * provider, register it in the discovered set. We `eth_call subsidyKind()`:
   *   - resolves           → it is a subsidy provider → confirm + register (probe once).
   *   - reverts/not-a-fn   → NOT a subsidy provider (datatoken, Escrow, EOA, …) → mark rejected so
   *                          we never re-probe it, and never register it (closes the hijack where
   *                          a crafted `provider` value diverts a core contract's logs).
   *   - transport failure  → record neither set, so a later escrow event re-attempts it.
   * A provider already CONFIRMED is re-registered (idempotently) without re-probing, so one that was
   * evicted from the discovered-provider cap returns to subsidy queries when it is next named.
   * At most one eth_call per address.
   */
  private async discoverSubsidyProvider(
    chainId: number,
    providerAddress: string,
    discoveryBlock: number,
    signer: Signer,
    provider: FallbackProvider
  ): Promise<void> {
    const key = `${chainId}-${providerAddress.toLowerCase()}`
    // Already confirmed: re-register (idempotent — restores an evicted entry) and skip the probe.
    // The forward sweep then covers it again; we do not re-run the one-shot backfill.
    if (confirmedSubsidyProviders.has(key)) {
      addDiscoveredSubsidyProvider(chainId, providerAddress, this.getConfig())
      return
    }
    // Already probed and rejected: not a subsidy provider, never register.
    if (rejectedForDiscovery.has(key)) return
    const contract = new ethers.Contract(providerAddress, subsidyProbeInterface, provider)
    try {
      await contract.subsidyKind()
      // resolved → genuine subsidy provider
      confirmedSubsidyProviders.add(key)
      addDiscoveredSubsidyProvider(chainId, providerAddress, this.getConfig())
      // One-shot bounded backfill: the forward subsidy query for THIS range already ran without
      // this provider, so its same-tx / recent events were missed. Catch them now.
      await this.backfillSubsidyProvider(
        chainId,
        providerAddress,
        discoveryBlock,
        signer,
        provider
      )
    } catch (err) {
      // A transport/RPC error must be retried later, so record NEITHER set. A contract revert
      // (not a subsidy provider) is final → mark rejected so we stop calling it.
      if (!isProviderError(err)) rejectedForDiscovery.add(key)
    }
  }

  /**
   * One-shot, BOUNDED backfill of a newly discovered provider's own subsidy events over
   * [discoveryBlock - SUBSIDY_BACKFILL_LOOKBACK_BLOCKS, discoveryBlock], address-filtered to the
   * provider, processed through a SubsidyEventProcessor. Closes the gap where the forward crawl's
   * subsidy query for the discovering range ran before the provider was known (so same-tx
   * SubsidyLocked/SubsidyGranted and recent config events would otherwise be permanently missed).
   * The provider is already in the discovered set (so the processor's address backstop passes),
   * and `create` is idempotent on `txHash-logIndex`, so any overlap with the forward crawl is a
   * no-op. Best-effort: a failure here never affects escrow indexing.
   */
  private async backfillSubsidyProvider(
    chainId: number,
    providerAddress: string,
    discoveryBlock: number,
    signer: Signer,
    provider: FallbackProvider
  ): Promise<void> {
    try {
      const fromBlock = Math.max(0, discoveryBlock - SUBSIDY_BACKFILL_LOOKBACK_BLOCKS)
      const logs = await provider.getLogs({
        fromBlock,
        toBlock: discoveryBlock,
        address: providerAddress,
        topics: [SUBSIDY_EVENT_HASHES]
      })
      if (!logs.length) return
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)
      const subsidyProcessor = new SubsidyEventProcessor(chainId, this.getConfig())
      for (const log of logs) {
        await subsidyProcessor.processEvent(
          log,
          chainId,
          signer,
          provider,
          EVENTS.SUBSIDY
        )
      }
      INDEXER_LOGGER.debug(
        `[Escrow] backfilled ${logs.length} subsidy event(s) for newly discovered provider ` +
          `${providerAddress} over blocks [${fromBlock}, ${discoveryBlock}] on chain ${chainId}`
      )
    } catch (err) {
      INDEXER_LOGGER.debug(
        `[Escrow] subsidy backfill failed for ${providerAddress} on chain ${chainId}: ${errorSummary(
          err
        )}`
      )
    }
  }
}
