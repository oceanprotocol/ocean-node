import { OceanNode } from '../../OceanNode.js'
import { P2P_LOGGER } from '../logging/common.js'
import { provideLimit } from '../../components/P2P/provideLimiter.js'
import { indexingCapabilityContent } from '../../components/P2P/indexingCapability.js'
import {
  classifyP2PError,
  logProvideFailure,
  P2P_ERROR
} from '../../components/P2P/errors.js'

/**
 * Re-advertise the indexing capability for every chain the node is actually indexing, so the
 * DHT provider records do not expire (kad-dht provider records live ~48 h). This is the indexing
 * analog of `p2pAnnounceC2D`, and is wired into `scheduleCronJobs` the same way: once on startup
 * and then every REPUBLISH_INTERVAL_HOURS.
 *
 * It keys off the live indexer's *started* chains (`getStartedChains()`), never off config, so it
 * can never announce a chain the running node is not genuinely indexing — and on a node with the
 * Indexer disabled it is a harmless no-op (no indexer, nothing to enumerate). The first announce
 * for a chain happens immediately on its first crawl, via the CRAWLING_STARTED listener in
 * OceanP2P; this cron is the periodic refresh plus a backstop for an announce that found no DHT
 * peers at first crawl (advertiseString returns false and queues, and the next tick re-provides).
 */
export async function p2pAnnounceIndexing(node: OceanNode) {
  try {
    const indexer = node.getIndexer()
    if (!indexer) {
      return
    }
    const p2p = node.getP2PNode()
    if (!p2p) {
      return
    }
    // Keyed on the serialized string itself so the dedupe guard is trivially correct. A chain is
    // never started twice, but building the Set keeps this identical in shape to p2pAnnounceC2D
    // and tolerant of any future duplicate in getStartedChains().
    const capabilities = new Set<string>()
    for (const chainId of indexer.getStartedChains()) {
      try {
        capabilities.add(indexingCapabilityContent({ chainId }))
      } catch (err) {
        // A malformed chainId is a programming error, not a network failure: log and skip it
        // rather than aborting the whole announce for the other chains.
        P2P_LOGGER.error(
          `p2pAnnounceIndexing: skipping invalid chainId ${chainId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }
    if (capabilities.size === 0) {
      return
    }
    // Bounded concurrency and a real await, exactly as p2pAnnounceC2D does: a bare
    // `advertiseString(...)` in a loop would launch one un-awaited provide per capability at once.
    let advertised = 0
    let failed = 0
    await Promise.all(
      [...capabilities].map((content) =>
        provideLimit(async () => {
          try {
            // false means the provide was not attempted - no DHT peers to write to yet, so the
            // string was queued for a later flush - and must not count as advertised.
            if (await p2p.advertiseString(content)) {
              advertised++
            }
          } catch (err) {
            // timeouts are normal in a sparse DHT: only other failures count towards the summary
            if (classifyP2PError(err).name !== P2P_ERROR.timeout) failed++
            logProvideFailure(
              P2P_LOGGER,
              err,
              `p2pAnnounceIndexing: failed to advertise ${content}`
            )
          }
        })
      )
    )
    const summary = `p2pAnnounceIndexing: advertised ${advertised}/${capabilities.size} indexing capability strings`
    if (failed > 0) {
      P2P_LOGGER.warn(`${summary} (${failed} failed)`)
    } else {
      P2P_LOGGER.debug(summary)
    }
  } catch (err) {
    // The scheduler starts this job fire-and-forget, on boot and on every tick. Anything that
    // escapes here would be an unhandled rejection, which this process turns into process.exit(1)
    // via its unhandledRejection handler - so an announce failure must never be able to take the
    // node down. Everything above the per-item catch (the indexer/p2p lookups, the enumerate
    // loop) is guarded here.
    P2P_LOGGER.error(
      `p2pAnnounceIndexing: aborted: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}
