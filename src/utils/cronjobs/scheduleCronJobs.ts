// scheduleCronJobs.ts

import { Database } from '../../components/database/index.js'
import { OceanNode } from '../../OceanNode.js'
import { ENVIRONMENT_VARIABLES } from '../constants.js'
import { OCEAN_NODE_LOGGER } from '../logging/common.js'
import { LOG_LEVELS_STR } from '../logging/Logger.js'
import { scheduleCron } from './scheduleCron.js'
import { p2pAnnounceDDOS } from './p2pAnnounceDDOS.js'
import { p2pAnnounceC2D } from './p2pAnnounceC2D.js'
import { p2pAnnounceIndexing } from './p2pAnnounceIndexing.js'
import { p2pAnnounceStorage } from './p2pAnnounceStorage.js'
import { scheduleNodeMetricsJobs } from './nodeMetricsJobs.js'
import {
  tryLockBucket,
  unlockBucket,
  parsePayments
} from '../../components/core/handler/persistentStoragePayment.js'
import { isZeroPaymentTx } from '../constants.js'
import type { BucketPaymentRecord } from '../../components/persistentStorage/PersistentStorageFactory.js'
import { sleep } from '../util.js'

// A bucket must NEVER be swept while its ledger holds a payment whose funds may have moved but
// whose validity has not been applied — deleting it erases the only record of that payment and
// loses the funds. Two such states, both recoverable via `.../pay` or operator reconciliation:
//   • a CLAIMED but not-yet-credited record (funds moved, validity write pending), and
//   • a LOCK-only unresolved record (lock submitted, no claim/cancel yet — the claim may actually
//     have settled on-chain with the response lost; settlePackPayment refunds/credits it on retry).
// The zero-payment sentinel (free pack) is excluded. A fully-credited record (normal expiry) and a
// refunded one (cancelTx set) are NOT pending, so an ordinarily-expired bucket still sweeps.
function hasPendingPayment(paymentJson: string | null): boolean {
  return parsePayments(paymentJson).some(
    (p: BucketPaymentRecord) =>
      !isZeroPaymentTx(p.lockTx) &&
      !p.cancelTx &&
      ((p.claimTx && p.credited !== true) || !p.claimTx)
  )
}

// re-announce the C2D capability to the network every 4 hours
// (we can put smaller interval for testing purposes)
const REPUBLISH_INTERVAL_HOURS = 1000 * 60 * 60 * 4 // 4 hours
const CLEAN_EXPIRED_JOBS_THROTTLE_KEY = 'cron:cleanExpiredC2DJobs'
const CLEAN_EXPIRED_AUTH_TOKENS_THROTTLE_KEY = 'cron:cleanExpiredAuthTokens'
const CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY = 'cron:cleanExpiredBuckets'
// daily, at a quiet off-the-hour minute
const CLEAN_EXPIRED_AUTH_TOKENS_SCHEDULE = '17 2 * * *'

export async function scheduleCronJobs(node: OceanNode) {
  await sleep(2000) // wait for 2 seconds to ensure the node is fully initialized
  try {
    scheduleDeleteLogsJob(await node.getDatabase())
  } catch (e) {
    OCEAN_NODE_LOGGER.error(`Error when deleting old logs: ${e.message}`)
  }
  try {
    scheduleCleanExpiredC2DJobs(await node.getDatabase())
  } catch (e) {
    OCEAN_NODE_LOGGER.error(`Error when deleting expired c2d jobs: ${e.message}`)
  }
  try {
    scheduleAuthTokenCleanup(await node.getDatabase())
  } catch (e) {
    OCEAN_NODE_LOGGER.error(`Error when deleting expired auth tokens: ${e.message}`)
  }
  try {
    scheduleNodeMetricsJobs(node, await node.getDatabase())
  } catch (e) {
    OCEAN_NODE_LOGGER.error(`Error when scheduling node metrics jobs: ${e.message}`)
  }
  try {
    scheduleCleanExpiredBuckets(node)
  } catch (e) {
    OCEAN_NODE_LOGGER.error(`Error when scheduling expired bucket cleanup: ${e.message}`)
  }
  // Both announce jobs are started fire-and-forget, so nothing awaits their promise: a
  // rejection would be an unhandled rejection, and this process installs an
  // `unhandledRejection` handler that calls `process.exit(1)`. A failed announce must never be
  // able to stop the node, so every call site attaches a handler of its own even though both
  // jobs already guard their own bodies.
  const runAnnounceJob = (
    name: string,
    job: (target: OceanNode) => Promise<void>
  ): void => {
    job(node).catch((err) => {
      OCEAN_NODE_LOGGER.error(
        `Error in ${name} cron job: ${err instanceof Error ? err.message : String(err)}`
      )
    })
  }

  // Startup only, deliberately not on an interval. kad-dht runs its own reprovider against
  // the p2p datastore - provider records live 48 h and are refreshed hourly against a 24 h
  // threshold - so a periodic full re-provide on top of it would only duplicate that work at
  // ~20 outbound DHT streams per DDO. What the reprovider cannot do is recover from a
  // datastore that came up empty (a container started without its persistent mount, a wiped
  // volume), because there is then nothing left in it to refresh. That is the gap this one
  // pass fills: it walks the DDO store and re-provides everything the node holds, once per
  // process.
  runAnnounceJob('p2pAnnounceDDOS', p2pAnnounceDDOS)

  // execute p2pAnnounceC2D immediately on startup
  // and then every REPUBLISH_INTERVAL_HOURS
  runAnnounceJob('p2pAnnounceC2D', p2pAnnounceC2D)
  setInterval(
    () => runAnnounceJob('p2pAnnounceC2D', p2pAnnounceC2D),
    REPUBLISH_INTERVAL_HOURS
  )

  // Re-advertise the indexing capability for every indexed chain on the same cadence as the C2D
  // announce: once on startup (a backstop for the per-chain CRAWLING_STARTED announce in case no
  // DHT peers were reachable yet) and then every REPUBLISH_INTERVAL_HOURS so provider records do
  // not expire. A no-op on a node without the Indexer.
  runAnnounceJob('p2pAnnounceIndexing', p2pAnnounceIndexing)
  setInterval(
    () => runAnnounceJob('p2pAnnounceIndexing', p2pAnnounceIndexing),
    REPUBLISH_INTERVAL_HOURS
  )

  // Advertise the persistent-storage packs (and free-tier storage) this node offers on the same
  // cadence as the C2D announce: once on startup and then every REPUBLISH_INTERVAL_HOURS so the
  // provider records do not expire. An admin pushConfig that changes the storage config fires an
  // extra immediate announce (see pushConfigHandler), so a pack added/removed at runtime does not
  // wait out the interval. A no-op on a node without persistent storage configured.
  runAnnounceJob('p2pAnnounceStorage', p2pAnnounceStorage)
  setInterval(
    () => runAnnounceJob('p2pAnnounceStorage', p2pAnnounceStorage),
    REPUBLISH_INTERVAL_HOURS
  )
}

function scheduleDeleteLogsJob(dbconn: Database | null) {
  // Schedule the cron job to run daily at midnight

  if (dbconn && dbconn.logs) {
    const expression =
      process.env[ENVIRONMENT_VARIABLES.CRON_DELETE_DB_LOGS.name] || '0 0 * * *'
    scheduleCron(expression, async () => {
      try {
        const deletedLogsNum = await dbconn.logs.deleteOldLogs()
        OCEAN_NODE_LOGGER.debug(`${deletedLogsNum} old DB log entries deleted`)
      } catch (err) {
        OCEAN_NODE_LOGGER.error(`Error deleting old logs: ${err.message}`)
      }
    })
  } else {
    OCEAN_NODE_LOGGER.debug(
      'Logs CronJob: Database connection not established or logs instance not available (skipped).'
    )
  }
}

function scheduleCleanExpiredC2DJobs(dbconn: Database | null) {
  // Schedule the cron job to run every 5 minutes or whatever specified

  if (dbconn && dbconn.c2d) {
    const expression =
      process.env[ENVIRONMENT_VARIABLES.CRON_CLEANUP_C2D_STORAGE.name] || '*/5 * * * *'
    scheduleCron(expression, async () => {
      try {
        const deleted = await dbconn.c2d.cleanStorageExpiredJobs()
        OCEAN_NODE_LOGGER.resetThrottle(CLEAN_EXPIRED_JOBS_THROTTLE_KEY)
        OCEAN_NODE_LOGGER.debug(`${deleted} expired C2D jobs cleaned`)
      } catch (err) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_JOBS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_ERROR,
          `Error deleting expired jobs: ${err.message}`
        )
      }
    })
  } else {
    OCEAN_NODE_LOGGER.warn(
      'C2D CronJob: Database connection not established or C2D instance not available (skipped).'
    )
  }
}

// Deletes paid buckets whose validity ended more than the configured grace period ago.
// Acts only in paid mode (pricing configured); a free-mode node has no expiring buckets.
// The sweep is idempotent and catch-up-safe: deleteBucket treats a missing bucket as a no-op.
function scheduleCleanExpiredBuckets(node: OceanNode) {
  const expression =
    process.env[ENVIRONMENT_VARIABLES.CRON_CLEANUP_EXPIRED_BUCKETS.name] || '*/10 * * * *'
  // ALWAYS schedule — do NOT return early when persistent storage is absent at startup. A node that
  // starts without storage can enable paid storage later via pushConfig, and neither the handler nor
  // reloadPersistentStorage() (re)schedules this cron; without the callback installed here, expired
  // buckets would then never be swept until a restart. The tick itself decides paid-vs-free on each
  // run reading LIVE config (sweepExpiredBuckets returns 0 when storage is absent or the node is not
  // in paid mode), so an idle callback on a storage-less node is a cheap no-op.
  scheduleCron(expression, async () => {
    try {
      await sweepExpiredBuckets(node)
    } catch (err) {
      OCEAN_NODE_LOGGER.throttled(
        CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
        LOG_LEVELS_STR.LEVEL_ERROR,
        `Error sweeping expired buckets: ${err.message}`
      )
    }
  })
}

/**
 * Delete paid buckets whose validity ended more than the grace period ago, plus pending buckets
 * abandoned before their first payment credited. Exported for testing. Returns the count deleted;
 * a no-op (0) when storage is absent or the node is not in paid mode. A bucket is skipped when it is
 * locked by an in-flight payment, no longer genuinely expired/unpaid on re-read, holds a
 * claimed-but-uncredited payment, or is still mounted by a running compute/service job.
 */
export async function sweepExpiredBuckets(node: OceanNode): Promise<number> {
  const storage = node.getPersistentStorage()
  if (!storage || !storage.isPaidMode()) return 0
  // A bucket still mounted into a running compute/service job must NOT be deleted out from under
  // the live container: skip it this run and let a later sweep reclaim it once the job ends.
  const engines = node.getC2DEngines()
  const isBucketInUse = (bucketId: string): Promise<boolean> =>
    engines ? engines.isBucketInUse(bucketId) : Promise.resolve(false)
  const cutoff = Date.now() - storage.graceMs()
  const expired = await storage.dbListExpiredBuckets(cutoff)
  let deleted = 0
  for (const bucket of expired) {
    // Hold the SAME per-bucket lock a pay/extend takes, so the read→delete below cannot
    // interleave with a renewal: if a payment holds the lock we skip this run; while we hold
    // it a payment is rejected (409). Inside the lock, re-read and only delete if still
    // genuinely expired past grace (defends against a renewal that finished before the lock).
    if (!tryLockBucket(bucket.bucketId)) continue
    try {
      const fresh = await storage.getBucket(bucket.bucketId)
      if (!fresh || storage.getUsability(fresh) !== 'expired') continue
      // Never delete an expired bucket whose ledger holds a claimed-but-uncredited or unresolved
      // lock-only payment (e.g. a renewal that claimed/locked escrow then failed before the
      // validity write): that must be credited/reconciled, not lost. Same guard the unpaid sweep uses.
      if (hasPendingPayment(fresh.paymentJson)) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_INFO,
          `Skipping sweep of expired bucket ${bucket.bucketId}: it holds a pending (claimed-but-uncredited or unresolved) payment (awaiting recovery)`
        )
        continue
      }
      if (await isBucketInUse(bucket.bucketId)) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_INFO,
          `Deferring deletion of expired bucket ${bucket.bucketId}: still mounted by a running job`
        )
        continue
      }
      // Re-validate AFTER the async mount check: that await yields, and an admin pushConfig can
      // change pricing/grace (node-wide — NOT under this per-bucket lock) or swap the storage
      // backend in that window, either of which can make the bucket no longer sweep-eligible.
      // Confirm the backend is still the active paid one and the bucket is still expired past grace
      // with no pending payment, so a policy change during the wait cannot trigger a stale deletion.
      const active = node.getPersistentStorage()
      if (!active || active !== storage || !active.isPaidMode()) continue
      const recheck = await active.getBucket(bucket.bucketId)
      if (
        !recheck ||
        active.getUsability(recheck) !== 'expired' ||
        hasPendingPayment(recheck.paymentJson)
      )
        continue
      await active.deleteBucket(bucket.bucketId)
      deleted++
    } catch (e) {
      OCEAN_NODE_LOGGER.throttled(
        CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
        LOG_LEVELS_STR.LEVEL_ERROR,
        `Error deleting expired bucket ${bucket.bucketId}: ${e.message}`
      )
    } finally {
      unlockBucket(bucket.bucketId)
    }
  }
  // Also reclaim PENDING buckets abandoned before their first payment credited (expiresAt null),
  // older than the grace window. With pay-at-create a bucket row is persisted only transiently
  // while its first escrow claim is in flight, so an `unpaid` row older than the grace window is
  // one a crash left behind before the claim completed — reclaim it rather than leak the row/dir.
  const createdCutoffSeconds = Math.floor((Date.now() - storage.graceMs()) / 1000)
  const unpaid = await storage.dbListUnpaidBuckets(createdCutoffSeconds)
  for (const bucket of unpaid) {
    // Same per-bucket lock as above: a first payment in flight blocks deletion, and the
    // re-read ensures we only delete a bucket that is still genuinely unpaid.
    if (!tryLockBucket(bucket.bucketId)) continue
    try {
      const fresh = await storage.getBucket(bucket.bucketId)
      if (!fresh || storage.getUsability(fresh) !== 'unpaid') continue
      // NEVER delete a bucket whose ledger holds a payment whose funds may have moved but are not
      // yet credited — a CLAIMED-but-uncredited record (e.g. a pay-at-create that claimed escrow
      // then crashed/failed before the validity write) OR a LOCK-only unresolved record (lock
      // submitted, no claim/cancel yet — the claim may have settled on-chain with the response
      // lost). Deleting it would erase the only record of the payment and lose the funds; it must
      // be credited/refunded via a `.../pay` retry or operator reconciliation instead.
      if (hasPendingPayment(fresh.paymentJson)) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_INFO,
          `Skipping sweep of unpaid bucket ${bucket.bucketId}: it holds a pending (claimed-but-uncredited or unresolved) payment (awaiting recovery)`
        )
        continue
      }
      if (await isBucketInUse(bucket.bucketId)) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_INFO,
          `Deferring deletion of unpaid bucket ${bucket.bucketId}: still mounted by a running job`
        )
        continue
      }
      // Re-validate AFTER the async mount check (see the expired loop): a config change or backend
      // swap during the await can make the bucket no longer sweep-eligible. Confirm against the
      // currently-active paid backend and the still-unpaid state before the destructive delete.
      const active = node.getPersistentStorage()
      if (!active || active !== storage || !active.isPaidMode()) continue
      const recheck = await active.getBucket(bucket.bucketId)
      if (
        !recheck ||
        active.getUsability(recheck) !== 'unpaid' ||
        hasPendingPayment(recheck.paymentJson)
      )
        continue
      await active.deleteBucket(bucket.bucketId)
      deleted++
    } catch (e) {
      OCEAN_NODE_LOGGER.throttled(
        CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY,
        LOG_LEVELS_STR.LEVEL_ERROR,
        `Error deleting abandoned unpaid bucket ${bucket.bucketId}: ${e.message}`
      )
    } finally {
      unlockBucket(bucket.bucketId)
    }
  }
  OCEAN_NODE_LOGGER.resetThrottle(CLEAN_EXPIRED_BUCKETS_THROTTLE_KEY)
  if (deleted > 0)
    OCEAN_NODE_LOGGER.info(`${deleted} expired/abandoned bucket(s) deleted`)
  return deleted
}

function scheduleAuthTokenCleanup(dbconn: Database | null) {
  if (dbconn && dbconn.authToken) {
    scheduleCron(CLEAN_EXPIRED_AUTH_TOKENS_SCHEDULE, async () => {
      try {
        const deleted = await dbconn.authToken.deleteExpiredTokens(Date.now())
        OCEAN_NODE_LOGGER.resetThrottle(CLEAN_EXPIRED_AUTH_TOKENS_THROTTLE_KEY)
        OCEAN_NODE_LOGGER.debug(`${deleted} expired auth tokens deleted`)
      } catch (err) {
        OCEAN_NODE_LOGGER.throttled(
          CLEAN_EXPIRED_AUTH_TOKENS_THROTTLE_KEY,
          LOG_LEVELS_STR.LEVEL_ERROR,
          `Error deleting expired auth tokens: ${err.message}`
        )
      }
    })
  } else {
    OCEAN_NODE_LOGGER.warn(
      'Auth token CronJob: Database connection not established or auth token instance not available (skipped).'
    )
  }
}
