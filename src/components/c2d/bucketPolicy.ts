import { CORE_LOGGER } from '../../utils/logging/common.js'
import {
  PersistentStorageAccessDeniedError,
  PersistentStorageFactory
} from '../persistentStorage/PersistentStorageFactory.js'

// C10: running-time bucket-policy enforcement for compute jobs and on-demand services.
//
// Admission-time checks (validateBucketMounts, the quota gate, the ACL check at start) cannot stop a
// container that is ALREADY running. The compute engine therefore re-checks each running job/service
// on its tick, using the pure helpers here. Kept out of the engine class so they can be tested
// against a REAL PersistentStorage + on-chain access lists without constructing a Docker engine.

export type BucketMount = { bucketId: string; mode: 'ro' | 'rw' }

// How often a RUNNING job/service re-validates the on-chain ACL of its mounted buckets. The cheap
// local quarantine check runs every call; only the on-chain ACL read is throttled to this.
export const BUCKET_ACL_RECHECK_INTERVAL_MS = 60_000

// The bucket mounts a job/service holds, for the running-time policy re-check: its buckets[] entries
// plus the output bucket (always mounted rw at /data/outputs).
export function jobBucketMounts(job: {
  buckets?: { bucketId: string; mode?: string }[]
  outputBucketId?: string
}): BucketMount[] {
  const mounts: BucketMount[] = (job.buckets ?? []).map((b) => ({
    bucketId: b.bucketId,
    mode: (b.mode ?? 'ro') === 'rw' ? 'rw' : 'ro'
  }))
  if (job.outputBucketId) mounts.push({ bucketId: job.outputBucketId, mode: 'rw' })
  return mounts
}

/**
 * For a RUNNING job/service holding bucket mounts, detect a policy violation that admission-time
 * checks cannot catch once the container is up — the bucket was QUARANTINED (its kernel cap could
 * not be (re)applied, so an rw mount is now an unbounded writer) or the owner's on-chain ACL was
 * REVOKED after start. Returns a short stop reason, or null to keep running.
 *
 * FAIL-SAFE: a transient ACL lookup error (RPC down) NEVER stops a healthy workload — only a definite
 * access-denied does. The on-chain ACL read is throttled per id (BUCKET_ACL_RECHECK_INTERVAL_MS via
 * `aclThrottle`); the quarantine check is local and runs every call.
 *
 * `checkAcl` gates the on-chain ACL read: the AWAITED compute path passes false and does only the
 * local quarantine check (so a slow/hanging RPC can never stall the InternalLoop, which awaits every
 * processJob), while the services pass runs with checkAcl=true. Compute jobs are short-lived and
 * their ACL was validated at admission; services are long-lived, which is where the ACL re-check
 * earns its keep.
 *
 * `aclThrottle` is the caller's per-id last-checked-at map (so the throttle survives across ticks);
 * `now` defaults to Date.now() and is injectable for tests.
 */
export async function bucketPolicyStopReason(
  ps: PersistentStorageFactory | undefined,
  aclThrottle: Map<string, number>,
  id: string,
  owner: string,
  mounts: BucketMount[],
  checkAcl: boolean,
  now: number = Date.now()
): Promise<string | null> {
  if (mounts.length === 0) return null
  if (!ps) return null

  // 1) Quarantine (local, every call): a quarantined bucket still mounted rw is an unbounded,
  //    uncapped writer — stop it. ro mounts do not write, so quarantine does not apply to them.
  const quarantined = new Set(ps.getQuarantinedBuckets())
  if (quarantined.size > 0) {
    for (const m of mounts) {
      if (m.mode === 'rw' && quarantined.has(m.bucketId)) {
        return `bucket ${m.bucketId} is quarantined (its disk quota could not be applied)`
      }
    }
  }

  // 2) ACL (on-chain, throttled): the owner may have lost access since start. A definite
  //    access-denied stops the workload (ro or rw); any other error is transient → do not stop.
  if (!checkAcl) return null
  const last = aclThrottle.get(id) ?? 0
  if (now - last >= BUCKET_ACL_RECHECK_INTERVAL_MS) {
    aclThrottle.set(id, now)
    for (const m of mounts) {
      try {
        // throwOnError=true: a transient RPC/lookup failure must surface as a NON-AccessDenied
        // error, not be collapsed into access-denied — otherwise an RPC blip would look like a
        // revocation and stop a healthy service. Only a definite on-chain denial throws
        // PersistentStorageAccessDeniedError and stops the workload.
        await ps.assertConsumerAllowedForBucket(owner, m.bucketId, m.mode, true)
      } catch (e) {
        if (e instanceof PersistentStorageAccessDeniedError) {
          return `access to bucket ${m.bucketId} (${m.mode}) was revoked for ${owner}`
        }
        // transient (RPC / lookup) error — fail safe, keep running, retry next interval
        CORE_LOGGER.debug(
          `[C10] ${id}: bucket ${m.bucketId} ACL re-check inconclusive (${
            (e as any)?.message ?? e
          }); not stopping`
        )
      }
    }
  }
  return null
}
