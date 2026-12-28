import { OceanNode } from '../../OceanNode.js'
import { P2P_LOGGER } from '../logging/common.js'
import { provideLimit } from '../../components/P2P/provideLimiter.js'
import {
  storageCapabilityContent,
  storageBucketsUpTo,
  bytesToWholeGB
} from '../../components/P2P/storageCapability.js'
import {
  classifyP2PError,
  logProvideFailure,
  P2P_ERROR
} from '../../components/P2P/errors.js'
import type { PersistentStorageFactory } from '../../components/persistentStorage/PersistentStorageFactory.js'

// The storage capability strings this process believes are advertised on the DHT. Each run
// diffs the freshly computed set against this one and cancels whatever dropped out (a pack or a
// whole storage config the operator removed at runtime), so a withdrawn capability stops being
// reprovided on the DHT instead of lingering forever (issue #1658 / PR #1685). In-memory by
// design: this is the live, same-process reconciliation path only.
//
// Known gap, identical to p2pAnnounceC2D's (see its "issue #1658 S5" note): this set resets on
// restart. A capability advertised before a restart, then REMOVED from config while the node was
// down, is not in the fresh set and so is never cancelled — kad-dht's reprovider keeps reproviding
// that stale provider record indefinitely (it reprovides the node's own records even past their
// TTL — see P2P/index.ts). A client that discovers the node for a pack/size it no longer offers
// self-corrects by verifying against `status` (the bucket is only a prefilter). A cross-restart
// sweep is out of scope here, as it is for C2D; config changes made while the node is RUNNING are
// reconciled correctly (startup first run has an empty set, so it never mass-cancels).
let announcedStorage = new Set<string>()

// A pack with an unusable sizeGB is warned about once per process, then logged at debug.
const warnedInvalidPacks = new Set<string>()

/**
 * Test-only: clears the cross-run tracking so a suite's diff scenarios do not leak state into
 * one another. Not used in production (there the state is process-lifetime).
 */
export function resetAnnouncedStorageForTests(): void {
  announcedStorage = new Set<string>()
  warnedInvalidPacks.clear()
  runChain = Promise.resolve()
}

function logInvalidPack(key: string, message: string): void {
  if (warnedInvalidPacks.has(key)) {
    P2P_LOGGER.debug(message)
    return
  }
  warnedInvalidPacks.add(key)
  P2P_LOGGER.warn(message)
}

/**
 * The set of storage capability strings this node should currently advertise, derived entirely
 * from local, authoritative config — never from a network fetch. That is the key difference
 * from `p2pAnnounceC2D`, whose capability set comes from `fetchEnvironments()` (possibly an
 * external OPERATOR_SERVICE_URL cluster) and therefore needs hysteresis + a skip-on-empty guard
 * against a transient partial result. Here an empty set is always a real "storage removed" state
 * (config reloaded to no packs / storage disabled), so it is acted on immediately — a withdrawn
 * capability must be cancelled, not left to leak on the DHT.
 *
 * PAID mode: one Shape A (`size`-only) string per bucket up to each pack's `sizeGB`, plus one
 * Shape B (`size`+`chainId`+`token`) string per bucket for *paid* packs only. A `price === 0`
 * (free) pack emits Shape A with `free:true` and no Shape B — there is no payment to key on.
 *
 * FREE mode: a node with a per-bucket quota announces `free:true` Shape A strings up to that cap
 * (so a sized "I need 20 GB" query finds it); an unlimited free node has no finite size to
 * advertise, so it announces the single bare marker `{"storage":{"free":true}}`. The query side
 * must, for a free search, union the sized key with this bare marker — otherwise an unlimited
 * free node is invisible to a sized search.
 */
export function computeStorageCapabilities(
  storage: PersistentStorageFactory | null
): Set<string> {
  const capabilities = new Set<string>()
  if (!storage) return capabilities

  if (storage.isPaidMode()) {
    for (const pack of storage.listPacks()) {
      const packKey = `${pack.chainId}:${pack.feeToken}:${pack.id}`
      if (!Number.isInteger(pack.sizeGB) || pack.sizeGB < 1) {
        logInvalidPack(
          packKey,
          `p2pAnnounceStorage: pack "${pack.id}" (chain ${pack.chainId}) has an invalid sizeGB (${pack.sizeGB}); not announced`
        )
        continue
      }
      // One malformed pack (e.g. a blank feeToken that makes Shape B throw) must not abort the
      // whole announce for every other pack. Build this pack's strings into a local set first;
      // only merge them once the whole pack serialized cleanly, so a throw mid-pack leaves no
      // partial entry and the other packs still advertise. Mirrors the per-resource skip above.
      try {
        const free = pack.price === 0
        const packCaps = new Set<string>()
        for (const bucket of storageBucketsUpTo(pack.sizeGB)) {
          // Shape A: discoverable by a size-only query.
          packCaps.add(storageCapabilityContent({ free, size: bucket }))
          // Shape B: discoverable by a size + token + chain query. Only for paid packs — a free
          // pack costs nothing, so keying it on a payment token would be meaningless.
          if (!free) {
            packCaps.add(
              storageCapabilityContent({
                free,
                size: bucket,
                chainId: pack.chainId,
                token: pack.feeToken
              })
            )
          }
        }
        for (const content of packCaps) capabilities.add(content)
      } catch (err) {
        logInvalidPack(
          packKey,
          `p2pAnnounceStorage: pack "${pack.id}" (chain ${pack.chainId}) could not be serialized (${
            err instanceof Error ? err.message : String(err)
          }); not announced`
        )
      }
    }
    return capabilities
  }

  // FREE mode: announce from the node-level offer, not a pack.
  const sizeGB = bytesToWholeGB(storage.getPerBucketQuotaBytes())
  if (sizeGB >= 1) {
    for (const bucket of storageBucketsUpTo(sizeGB)) {
      capabilities.add(storageCapabilityContent({ free: true, size: bucket }))
    }
  } else {
    // Unlimited (no quota) or a sub-1GB quota that cannot be expressed as an integer bucket:
    // announce the bare "offers free storage" marker. A free search unions this with its sized
    // lookup, so the node is still found.
    capabilities.add(storageCapabilityContent({ free: true }))
  }
  return capabilities
}

// Serializes all invocations so two runs never interleave their read-diff-rebuild of the shared
// `announcedStorage` set. Unlike p2pAnnounceC2D (cron only), this job has TWO independent callers
// — the REPUBLISH_INTERVAL_HOURS cron and the admin pushConfig re-announce — which can otherwise
// overlap: run A reads the set, awaits a cancel/provide, and run B reads the same stale set in
// between. Chaining each run after the previous keeps the diff atomic and makes correctness local
// to this file rather than depending on the cross-run advertise/cancel tombstones in P2P/index.ts.
// (Those tombstones — _advertiseInFlight / _cancelledWhileAdvertising / _pendingCancel — still own
// the lower-level advertise-in-flight-vs-cancel race for a single content string; this only
// serializes the set reconciliation.)
let runChain: Promise<void> = Promise.resolve()

/**
 * Advertise (and cancel withdrawn) persistent-storage capabilities on the DHT, so users can
 * discover which nodes sell or give away storage. The direct analog of `p2pAnnounceC2D` and
 * `p2pAnnounceIndexing`, wired into `scheduleCronJobs` the same way (once on startup, then every
 * REPUBLISH_INTERVAL_HOURS) and additionally fired on an admin `pushConfig` that changes the
 * persistentStorage config, so a pack added or removed at runtime advertises / cancels at once.
 *
 * Invocations are serialized (see `runChain`) so the cron and the pushConfig re-announce cannot
 * interleave their reconciliation of the shared tracked set.
 *
 * A no-op on a node without P2P or without persistent storage configured.
 */
export function p2pAnnounceStorage(node: OceanNode): Promise<void> {
  // never let a prior rejection break the chain (the body never throws, but be defensive)
  const next = runChain.catch(() => {}).then(() => announceStorageOnce(node))
  runChain = next
  return next
}

async function announceStorageOnce(node: OceanNode): Promise<void> {
  try {
    const p2p = node.getP2PNode()
    if (!p2p) {
      return
    }
    const storage = node.getPersistentStorage()
    const capabilities = computeStorageCapabilities(storage)

    // Cancel capabilities advertised last run but gone now (a removed pack, or storage disabled):
    // the inverse of the advertise loop below. cancelAdvertiseString is a local, cheap datastore
    // delete with no network fan-out, so it does not go through provideLimit. Done before
    // re-advertising so a capability that merely changed buckets is not briefly dropped. No
    // hysteresis / skip-on-empty guard (unlike p2pAnnounceC2D): the capability set is derived
    // from local authoritative config, which cannot transiently under-report, so an empty set is
    // a real withdrawal that must be cancelled rather than ignored.
    const toCancel: string[] = []
    for (const content of announcedStorage) {
      if (!capabilities.has(content)) toCancel.push(content)
    }
    const failedToCancel: string[] = []
    if (toCancel.length > 0) {
      await Promise.all(
        toCancel.map(async (content) => {
          try {
            await p2p.cancelAdvertiseString(content)
          } catch (err) {
            // A failed cancel means the DHT record is still (being) reprovided, so keep this
            // string in the tracked set and retry the cancel next run. Dropping it would leak the
            // record forever — the exact issue #1658 behaviour the cancel exists to stop.
            failedToCancel.push(content)
            P2P_LOGGER.warn(
              `p2pAnnounceStorage: failed to cancel withdrawn capability ${content}: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          }
        })
      )
      P2P_LOGGER.debug(
        `p2pAnnounceStorage: cancelled ${toCancel.length - failedToCancel.length}/${
          toCancel.length
        } withdrawn storage capability strings`
      )
    }
    // Believed-advertised after this run = current capabilities + failed cancels (retry next
    // run). A fresh set, never `capabilities` itself, so a failed cancel is not also fed to the
    // advertise loop below (it must be cancelled, not re-advertised).
    announcedStorage = new Set<string>([...capabilities, ...failedToCancel])

    // Bounded concurrency and a real await, exactly as p2pAnnounceC2D does: a bare
    // `advertiseString(...)` in a loop would launch one un-awaited provide per capability at once.
    let advertised = 0
    let failed = 0
    await Promise.all(
      [...capabilities].map((content) =>
        provideLimit(async () => {
          try {
            // false means the provide was not attempted — no DHT peers to write to yet, so the
            // string was queued for a later flush — and must not count as advertised.
            if (await p2p.advertiseString(content)) {
              advertised++
            }
          } catch (err) {
            // timeouts are normal in a sparse DHT: only other failures count towards the summary
            if (classifyP2PError(err).name !== P2P_ERROR.timeout) failed++
            logProvideFailure(
              P2P_LOGGER,
              err,
              `p2pAnnounceStorage: failed to advertise ${content}`
            )
          }
        })
      )
    )
    const summary = `p2pAnnounceStorage: advertised ${advertised}/${capabilities.size} storage capability strings`
    if (failed > 0) {
      P2P_LOGGER.warn(`${summary} (${failed} failed)`)
    } else {
      P2P_LOGGER.debug(summary)
    }
  } catch (err) {
    // The scheduler starts this job fire-and-forget, on boot and on every tick. Anything that
    // escapes here would be an unhandled rejection, which this process turns into process.exit(1)
    // via its unhandledRejection handler — so an announce failure must never be able to take the
    // node down.
    P2P_LOGGER.error(
      `p2pAnnounceStorage: aborted: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}
