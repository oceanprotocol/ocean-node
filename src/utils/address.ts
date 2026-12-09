import fs from 'fs'
import addresses from '@oceanprotocol/contracts/addresses/address.json' with { type: 'json' }
import { CORE_LOGGER } from './logging/common.js'
import { LOG_LEVELS_STR } from './logging/Logger.js'
import { errorSummary } from './logging/redact.js'
import { isDefined } from './util.js'
import { getMaxDiscoveredSubsidyProvidersPerChain } from './constants.js'

/**
 * Get the artifacts address from the address.json file
 * either from the env or from the ocean-contracts dir
 * @returns data or null
 */
export function getOceanArtifactsAdresses(): any {
  try {
    if (isDefined(process.env.ADDRESS_FILE)) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const data = fs.readFileSync(process.env.ADDRESS_FILE, 'utf8')
      return JSON.parse(data)
    }
    return addresses
  } catch (error) {
    CORE_LOGGER.throttled(
      'addressFile',
      LOG_LEVELS_STR.LEVEL_ERROR,
      `Cannot read ADDRESS_FILE ${process.env.ADDRESS_FILE}: ${errorSummary(error)}; using bundled addresses`
    )
    return addresses
  }
}

/**
 * Get the artifacts address from the address.json file, for the given chain
 * either from the env or from the ocean-contracts dir, safer than above, because sometimes the network name
 * is mispeled, best example "optimism_sepolia" vs "optimism-sepolia"
 * @returns data or null
 */
export function getOceanArtifactsAdressesByChainId(chain: number): any {
  try {
    const data = getOceanArtifactsAdresses()
    if (data) {
      const networks = Object.keys(data)
      for (const network of networks) {
        if (data[network].chainId === chain) {
          return data[network]
        }
      }
    }
    // just warn about this missing configuration if running locally
    if (chain === DEVELOPMENT_CHAIN_ID && !isDefined(process.env.ADDRESS_FILE)) {
      CORE_LOGGER.throttled(
        'addressFile:development',
        LOG_LEVELS_STR.LEVEL_WARN,
        'Cannot find contract artifacts addresses for "development" chain. Please set the "ADDRESS_FILE" environmental variable!'
      )
    }
  } catch (error) {
    CORE_LOGGER.error(
      `Cannot resolve contract addresses for chain ${chain}: ${errorSummary(error)}`
    )
  }
  return null
}

export function getOceanTokenAddressForChain(chainId: number): string | null {
  const addresses = getOceanArtifactsAdressesByChainId(chainId)
  if (addresses && addresses.Ocean) return addresses.Ocean
  return null
}

/**
 * Escrow contract the node pays/claims through and whose events the indexer tracks.
 * Enterprise nodes use EnterpriseEscrow (same events/ABI as Escrow, plus the enterprise
 * network fee), falling back to Escrow on chains where EnterpriseEscrow is not deployed.
 * Core and Indexer must resolve it through here so they never disagree.
 * @returns address as found in the address file, or null
 */
export function getEscrowAddressForChain(
  chainId: number,
  isEnterprise: boolean = false
): string | null {
  const addresses = getOceanArtifactsAdressesByChainId(chainId)
  if (!addresses) return null
  if (isEnterprise) {
    if (addresses.EnterpriseEscrow) return addresses.EnterpriseEscrow
    if (addresses.Escrow) {
      CORE_LOGGER.throttled(
        `enterpriseEscrow:${chainId}`,
        LOG_LEVELS_STR.LEVEL_WARN,
        `EnterpriseEscrow is not deployed on chain ${chainId}; enterprise node falls back to Escrow`
      )
    }
  }
  return addresses.Escrow || null
}

/**
 * In-memory registry of subsidy-provider addresses DISCOVERED at runtime from escrow events
 * already indexed (the `provider` field on Subsidized / LockSponsored / SponsorRefunded). This
 * is the third address source (after node config `SUBSIDY_PROVIDERS` and the address book
 * `SubsidyProviders`): any provider that sponsors a lock on the Escrow this node settles through
 * surfaces its address here for free, so a new provider is picked up without a config change.
 *
 * Keyed by chainId → set of LOWER-CASED addresses. Process-local, bounded, forward-only and
 * best-effort:
 *   - It is NOT rebuilt from history on restart — the indexer resumes from `lastIndexedBlock` and
 *     does not re-read old escrow events. A discovery-only provider (not in config / address book)
 *     is re-learned the next time an escrow event names it; the durable record of a provider that
 *     has emitted subsidy events is its `subsidy_providers` row. Hydrating this set from that
 *     collection at startup (and a bounded backfill from a provider's first-seen block) are
 *     documented follow-ups.
 *   - The caller (EscrowEventProcessor) VALIDATES an address on-chain before registering it, so an
 *     attacker-chosen `provider` value that is not actually a subsidy provider never enters the
 *     dispatch-trusted set.
 *   - The set is CAPPED per chain (FIFO eviction) so a flood of distinct `provider` values cannot
 *     grow it (or the address-filtered getLogs array) without bound.
 */
const discoveredSubsidyProviders: Map<number, Set<string>> = new Map()

// Shape of the (optional) config the subsidy-address helpers read: the per-chain `SUBSIDY_PROVIDERS`
// map plus the enterprise flag used to resolve the Escrow address.
type SubsidyConfig = {
  subsidyProviders?: Record<string, string[]> | null
  isEnterprise?: boolean
}

/**
 * Config (`SUBSIDY_PROVIDERS`) + address-book (`SubsidyProviders`) subsidy-provider addresses for a
 * chain, lower-cased. These "static" sources are ALWAYS part of getSubsidyAddressesForChain's union
 * and are NOT subject to the discovered-provider cap, so they are also excluded from the discovered
 * set itself (see addDiscoveredSubsidyProvider). `config` is optional; when absent only the address
 * book is included.
 */
function getStaticSubsidyAddresses(chainId: number, config?: SubsidyConfig): Set<string> {
  const out = new Set<string>()
  // 1) node config (per-chain map { [chainId]: string[] })
  const fromConfig = config?.subsidyProviders?.[String(chainId)]
  if (Array.isArray(fromConfig)) {
    for (const a of fromConfig) if (typeof a === 'string') out.add(a.toLowerCase())
  }
  // 2) address book `SubsidyProviders` for the chain (single address or array; tolerate absent)
  try {
    const book = getOceanArtifactsAdressesByChainId(chainId)
    const fromBook = book?.SubsidyProviders
    if (Array.isArray(fromBook)) {
      for (const a of fromBook) if (typeof a === 'string') out.add(a.toLowerCase())
    } else if (typeof fromBook === 'string') {
      out.add(fromBook.toLowerCase())
    }
  } catch {
    // address book is best-effort; config still applies
  }
  return out
}

/**
 * Register a subsidy-provider address discovered from an escrow `provider` field. The caller is
 * responsible for having validated on-chain that the address is actually a subsidy provider (see
 * EscrowEventProcessor) — this function only sanitizes and bounds the set. Pass `config` so a
 * configured / address-book provider is NOT stored here (it is already in the union and uncapped).
 */
export function addDiscoveredSubsidyProvider(
  chainId: number,
  address: string,
  config?: SubsidyConfig
): void {
  if (!address || typeof address !== 'string') return
  const lower = address.toLowerCase()
  // ignore the zero address / obviously invalid values
  if (!/^0x[0-9a-f]{40}$/.test(lower) || /^0x0{40}$/.test(lower)) return
  // Never store a configured / address-book ("static") provider in the discovered set: those
  // sources are always in getSubsidyAddressesForChain's union regardless and are not bounded by
  // the cap, so storing one here would only consume a capped slot and could FIFO-evict a genuine
  // discovery-only provider. Excluding them keeps the cap accounting to discovery-only addresses.
  if (getStaticSubsidyAddresses(chainId, config).has(lower)) return
  let set = discoveredSubsidyProviders.get(chainId)
  if (!set) {
    set = new Set<string>()
    discoveredSubsidyProviders.set(chainId, set)
  }
  if (set.has(lower)) return
  // FIFO eviction when at capacity (Set preserves insertion order). The cap is read fresh each
  // time so MAX_DISCOVERED_SUBSIDY_PROVIDERS can be tuned per deployment; only the discovered set
  // is bounded (config + address-book providers are never stored here).
  const cap = getMaxDiscoveredSubsidyProvidersPerChain()
  while (set.size >= cap) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
  set.add(lower)
}

/** The discovered subsidy-provider addresses for a chain (lower-cased). */
export function getDiscoveredSubsidyProviders(chainId: number): string[] {
  return Array.from(discoveredSubsidyProviders.get(chainId) ?? [])
}

/** Test/reset hook: clear the discovered-provider registry. */
export function clearDiscoveredSubsidyProviders(): void {
  discoveredSubsidyProviders.clear()
}

/**
 * The subsidy-provider contract addresses this node indexes on a given chain. Union of, in order:
 *   1. node config `SUBSIDY_PROVIDERS` (the authoritative set this node pays through), and
 *   2. the address book `SubsidyProviders` for the chain (best-effort; absent on many chains), and
 *   3. addresses discovered at runtime from escrow `provider` fields (addDiscoveredSubsidyProvider).
 * Returns a de-duplicated, LOWER-CASED list. Used both to build the address-scoped subsidy getLogs
 * query (fetch) and to route decoded logs to the SubsidyEventProcessor by emitting address
 * (dispatch). An empty list means this node indexes no subsidy providers on this chain.
 */
export function getSubsidyAddressesForChain(
  chainId: number,
  config?: SubsidyConfig
): string[] {
  const out = new Set<string>()

  // 1) + 2) config (`SUBSIDY_PROVIDERS`) + address book (`SubsidyProviders`), the static, uncapped
  // sources — same set excluded from the discovered registry by addDiscoveredSubsidyProvider.
  for (const a of getStaticSubsidyAddresses(chainId, config)) out.add(a)

  // 3) discovered from escrow events already indexed (bounded by the per-chain cap)
  for (const a of getDiscoveredSubsidyProviders(chainId)) out.add(a)

  // ENFORCE disjointness from the core Escrow contract: the dispatcher routes EVERY log from an
  // address in this set to the subsidy processor, so the Escrow address must never appear here
  // (otherwise escrow logs would be diverted and the escrow collection would stop being written).
  // Belt-and-suspenders alongside on-chain validation of discovered addresses: a misconfigured
  // SUBSIDY_PROVIDERS entry naming the Escrow is also neutralized here.
  const escrow = getEscrowAddressForChain(chainId, config?.isEnterprise)?.toLowerCase()
  if (escrow) out.delete(escrow)

  return Array.from(out)
}

// default token addresses per chain
export const OCEAN_ARTIFACTS_ADDRESSES_PER_CHAIN = addresses
export const DEVELOPMENT_CHAIN_ID = 8996

export const KNOWN_CONFIDENTIAL_EVMS = [
  BigInt(23294), // mainnet oasis_sapphire,
  BigInt(23295) // oasis_sapphire_testnet
]
