import { OceanNode } from '../../OceanNode.js'
import { P2P_LOGGER } from '../logging/common.js'
import { provideLimit } from '../../components/P2P/provideLimiter.js'
import { c2dCapabilityContent } from '../../components/P2P/c2dCapability.js'
import {
  classifyP2PError,
  logProvideFailure,
  P2P_ERROR
} from '../../components/P2P/errors.js'

// invalid resource configs are warned about once per process, then logged at debug
const warnedInvalidResources = new Set<string>()

// The C2D capability strings this process believes are advertised on the DHT. Each run diffs the
// freshly computed set against this one and cancels whatever dropped out (an env/resource the
// operator removed from the config), so a withdrawn capability stops being reprovided on the
// DHT instead of lingering forever (issue #1658). In-memory by design: this is the live
// reconciliation path only, it resets on restart (a cross-restart sweep was out of scope - see
// the follow-up tracked as issue #1658 S5).
let announcedC2D = new Set<string>()

// capability string -> number of consecutive runs it has been absent while still believed
// advertised. A capability is cancelled only after it has been absent for
// C2D_WITHDRAWAL_CONFIRM_RUNS consecutive runs (hysteresis), so a transient *partial*
// fetchEnvironments() result - an engine briefly returning a shorter non-empty list WITHOUT
// throwing, e.g. an external OPERATOR_SERVICE_URL cluster hiccup - cannot retract a still-present
// capability over a single blip (issue #1658 S4). The all-empty blip stays separately guarded
// below.
const missingStreakC2D = new Map<string, number>()
const C2D_WITHDRAWAL_CONFIRM_RUNS = 2

/**
 * Test-only: clears the cross-run capability tracking so a suite's diff scenarios do not leak
 * state into one another. Not used in production (there the state is process-lifetime).
 */
export function resetAnnouncedC2DForTests(): void {
  announcedC2D = new Set<string>()
  missingStreakC2D.clear()
}

function logInvalidResource(key: string, message: string): void {
  if (warnedInvalidResources.has(key)) {
    P2P_LOGGER.debug(message)
    return
  }
  warnedInvalidResources.add(key)
  P2P_LOGGER.warn(message)
}

/**
 * The name a resource is announced under: whatever the engine reports in `type` (the "hint
 * string used for grouping and display" — `cpu`, `ram`, `disk`, `gpu`, `fpga`, ...), falling
 * back to `id` when `type` is absent. This is deliberately not a closed set: nothing here
 * knows the difference between `cpu` and an accelerator type nobody has heard of yet, and
 * that is what lets a brand new resource announce correctly without a code change.
 */
function resourceName(resource: any): string | undefined {
  if (typeof resource?.type === 'string' && resource.type.length > 0) {
    return resource.type
  }
  if (typeof resource?.id === 'string' && resource.id.length > 0) {
    return resource.id
  }
  return undefined
}

/**
 * Every bucket at or below `max`, in the resource's own unit: `1, 2, 4, 8, ...` up to (and
 * including, if it is itself a power of two) `max`. A node with `cpu.max = 8` announces
 * buckets 1, 2, 4, 8 — four strings, not eight, and never a value above its true maximum.
 */
function bucketsUpTo(max: number): number[] {
  const buckets: number[] = []
  let bucket = 1
  while (bucket <= max) {
    buckets.push(bucket)
    bucket *= 2
  }
  return buckets
}

/**
 * Walks one flat list of resolved resources (either an environment's paid `resources` or its
 * `free.resources` — both are fully-resolved `ComputeResource[]` by the time
 * `fetchEnvironments()` returns them, so the two are handled identically) and adds the
 * serialized capability string for every announceable bucket into `capabilities`.
 *
 * This is the single loop that replaces the old switch on `resource.type` with cases for only
 * `cpu`/`gpu` and `ram`/`disk` and no default: that switch silently dropped any other resource
 * an operator configured (`fpga`, `pcie`, ...) with no announcement and no warning. Handling
 * "any resource with an integer max" generically here is what makes a new resource type need
 * no ocean-node release — the compute engine reporting it is the whole change.
 *
 * Units are never converted: `resource.max` is iterated in whatever unit the engine reports it
 * in (cores for cpu, GB for ram/disk, boards/devices for an accelerator). No `resource.model`,
 * `resource.kind` or `resource.description` is ever read here — none of that discriminates the
 * announced string, so there is exactly one capability per (free, bucket) pair, never two.
 */
function collectCapabilities(
  resources: any[] | undefined,
  free: boolean,
  envId: string,
  capabilities: Set<string>
): void {
  if (!resources) return
  for (const resource of resources) {
    const name = resourceName(resource)
    if (!name) {
      logInvalidResource(
        `${envId}:`,
        `p2pAnnounceC2D: env "${envId}" has a resource with neither "type" nor "id" set; not announced`
      )
      continue
    }
    const { max } = resource ?? {}
    // A resource whose max is absent, non-numeric, non-integer or below 1 is not announced,
    // and the reason is logged — never silently skipped, which is the bug this replaces.
    if (!Number.isInteger(max) || max < 1) {
      logInvalidResource(
        `${envId}:${name}`,
        `p2pAnnounceC2D: env "${envId}" resource "${name}" has an invalid max (${max}); not announced`
      )
      continue
    }
    for (const bucket of bucketsUpTo(max)) {
      capabilities.add(c2dCapabilityContent({ free, resource: name, value: bucket }))
    }
  }
}

export async function p2pAnnounceC2D(node: OceanNode) {
  try {
    const computeEngines = node.getC2DEngines()
    if (!computeEngines) {
      return
    }
    let result
    try {
      result = await computeEngines.fetchEnvironments()
    } catch (err) {
      P2P_LOGGER.error(
        `p2pAnnounceC2D: failed to fetch environments: ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }
    // Keyed on the serialized string itself, so the dedupe guard is trivially correct: two
    // resources (or a paid and a free resource sharing a bucket) that would otherwise produce
    // the same bytes collapse into a single announcement, instead of comparing object
    // references that are never equal.
    const capabilities = new Set<string>()
    for (const env of result) {
      collectCapabilities(env.resources, false, env.id, capabilities)
      if (env.free?.resources) {
        collectCapabilities(env.free.resources, true, env.id, capabilities)
      }
    }
    const p2p = node.getP2PNode()
    if (!p2p) {
      return
    }
    // Cancel capabilities that were advertised last run but are gone now (a removed env or
    // resource): the inverse of the advertise loop below. cancelAdvertiseString is a local,
    // cheap datastore delete with no network fan-out, so it does not go through provideLimit.
    // Done before re-advertising so a capability that merely changed buckets is not briefly
    // dropped. The tracked set becomes the current capabilities (plus any cancel that failed,
    // kept so the next run retries it) regardless of advertise outcome, since it records what
    // *should* be advertised now, not what the network PUT happened to achieve.
    //
    // Guard against a transient fetch that returns NO environments (an engine briefly down, or a
    // partial result that resolved to an empty list): treating that as "every capability was
    // withdrawn" would cancel the node's entire C2D advertisement over a blip, to be re-added
    // only on the next tick (hours later). A real "operator removed all compute" case simply
    // waits for the next non-empty run, or a restart. We keep the previous set untouched so the
    // next run diffs against it. A partial shrink (some envs present) is NOT specially guarded -
    // it is indistinguishable from a real removal here.
    if (result.length === 0) {
      if (announcedC2D.size > 0) {
        P2P_LOGGER.warn(
          'p2pAnnounceC2D: fetchEnvironments returned no environments; skipping cancel/advertise this run to avoid retracting all capabilities over a transient blip'
        )
      }
      return
    }
    // Hysteresis: advance the consecutive-absent streak for every believed-advertised capability,
    // and cancel one only once it has been absent for C2D_WITHDRAWAL_CONFIRM_RUNS consecutive runs
    // (issue #1658 S4). A capability present again this run resets its streak.
    const toCancel: string[] = []
    for (const content of announcedC2D) {
      if (capabilities.has(content)) {
        missingStreakC2D.delete(content)
        continue
      }
      const streak = (missingStreakC2D.get(content) ?? 0) + 1
      if (streak >= C2D_WITHDRAWAL_CONFIRM_RUNS) {
        toCancel.push(content)
        missingStreakC2D.delete(content)
      } else {
        missingStreakC2D.set(content, streak)
      }
    }
    const failedToCancel: string[] = []
    if (toCancel.length > 0) {
      await Promise.all(
        toCancel.map(async (content) => {
          try {
            await p2p.cancelAdvertiseString(content)
          } catch (err) {
            // A failed cancel means the DHT record is still (being) reprovided, so keep this
            // string in the tracked set and retry the cancel next run. Dropping it would leak
            // the record forever - the exact issue #1658 behaviour the cancel exists to stop.
            failedToCancel.push(content)
            P2P_LOGGER.warn(
              `p2pAnnounceC2D: failed to cancel withdrawn capability ${content}: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          }
        })
      )
      P2P_LOGGER.debug(
        `p2pAnnounceC2D: cancelled ${toCancel.length - failedToCancel.length}/${
          toCancel.length
        } withdrawn c2d capability strings`
      )
    }
    // Push failed cancels to the confirm threshold so the next run re-cancels them immediately
    // (they are still on the DHT) instead of waiting out the hysteresis window again.
    for (const content of failedToCancel) {
      missingStreakC2D.set(content, C2D_WITHDRAWAL_CONFIRM_RUNS)
    }
    // Believed-advertised after this run = current capabilities + those still inside the confirm
    // window (streak set, not yet cancelled) + failed cancels (retry next run). A fresh set, never
    // `capabilities` itself, so the retained entries are not also fed to the advertise loop below
    // (they must be cancelled, not re-advertised).
    announcedC2D = new Set<string>([
      ...capabilities,
      ...missingStreakC2D.keys(),
      ...failedToCancel
    ])
    // bounded concurrency and a real await. The bare `p2p.advertiseString(...)` in a
    // `for` loop launched one un-awaited provide per capability CID, all at once.
    let advertised = 0
    let failed = 0
    await Promise.all(
      [...capabilities].map((content) =>
        provideLimit(async () => {
          try {
            // false means the provide was not attempted - no DHT peers to write to yet, so
            // the string was queued for a later flush - and must not count as advertised.
            if (await p2p.advertiseString(content)) {
              advertised++
            }
          } catch (err) {
            // timeouts are normal in a sparse DHT: only other failures count towards the summary
            if (classifyP2PError(err).name !== P2P_ERROR.timeout) failed++
            logProvideFailure(
              P2P_LOGGER,
              err,
              `p2pAnnounceC2D: failed to advertise ${content}`
            )
          }
        })
      )
    )
    // A real count: `advertiseString` rejects on a failed provide, so the catch wrapping it
    // fires and that string is not counted, and it returns false when it only queued.
    const summary = `p2pAnnounceC2D: advertised ${advertised}/${capabilities.size} c2d capability strings`
    if (failed > 0) {
      P2P_LOGGER.warn(`${summary} (${failed} failed)`)
    } else {
      P2P_LOGGER.debug(summary)
    }
  } catch (err) {
    // The scheduler starts this job fire-and-forget, on boot and on every tick. Anything that
    // escapes here is an unhandled rejection, which is fatal on Node >= 15 - and this process
    // installs an `unhandledRejection` handler that calls `process.exit(1)`, so an announce
    // failure would take the whole node down. Everything except the environment fetch - the
    // engine lookup, the resource range loops, the P2P handle - was outside any handler.
    P2P_LOGGER.error(
      `p2pAnnounceC2D: aborted: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}
