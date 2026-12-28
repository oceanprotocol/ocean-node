import { OceanP2P } from './components/P2P/index.js'
import { OceanProvider } from './components/Provider/index.js'
import { OceanIndexer } from './components/Indexer/index.js'
import { Database } from './components/database/index.js'
import express, { Express } from 'express'
import { OceanNode } from './OceanNode.js'
import { KeyManager } from './components/KeyManager/index.js'
import { BlockchainRegistry } from './components/BlockchainRegistry/index.js'
import { httpRoutes } from './components/httpRoutes/index.js'
import { getConfiguration, computeCodebaseHash } from './utils/index.js'
import {
  checkVolumePluginForConfig,
  dockerDaemonEndpoint
} from './components/persistentStorage/volumePlugin.js'

import {
  enableFileLoggingFallback,
  ensureLogOutput,
  flushLogs,
  GENERIC_EMOJIS,
  getLoggingSummary,
  LOG_LEVELS_STR,
  USE_DB_TRANSPORT
} from './utils/logging/Logger.js'
import fs from 'fs'
import https from 'https'
import { OCEAN_NODE_LOGGER } from './utils/logging/common.js'
import { redactUrls } from './utils/logging/redact.js'
import path from 'path'
import { fileURLToPath } from 'url'
import cors from 'cors'
import { scheduleCronJobs } from './utils/cronjobs/scheduleCronJobs.js'
import { requestValidator } from './components/httpRoutes/requestValidator.js'
import {
  checkPersistentStorageQuotaSupport,
  setQuotaRuntimeSupport,
  type QuotaSupport
} from './components/persistentStorage/quotaSupport.js'
import { PersistentStorageLocalFS } from './components/persistentStorage/PersistentStorageLocalFS.js'
import {
  isExplicitlyFalse,
  isBucketQuotaSeccompEnabled,
  fileSetattrGuardEffective
} from './components/c2d/seccomp.js'
import type { OceanNodeDBConfig } from './@types/OceanNode.js'
// Telemetry gauge registration. These modules depend on `@opentelemetry/api` only (no SDK), so
// importing them here does not pull the OTel SDK into the graph ahead of the `--import` bootstrap
// (`telemetry/otel.js`). `otel.ts` itself is loaded via `--import`, never statically imported here.
import { registerP2PGauges } from './telemetry/p2pGauges.js'
import { registerComputeGauges } from './telemetry/computeGauges.js'

const app: Express = express()

// A database server frequently takes longer to accept
// connections than the node itself takes to boot. Database.init() gives
// up after a single failed attempt, which leaves the node running permanently
// without Indexer and without C2D.

async function initDatabaseWithRetry(
  dbConfig: OceanNodeDBConfig,
  maxAttempts: number,
  retryDelay: number,
  maxRetryDelay: number
): Promise<Database | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const database = await Database.init(dbConfig)
    if (database) {
      if (attempt > 1) {
        OCEAN_NODE_LOGGER.info(`Database initialized after ${attempt} attempts`)
      }
      return database
    }
    if (attempt === maxAttempts) {
      break
    }
    const delay = Math.min(retryDelay * 2 ** (attempt - 1), maxRetryDelay)
    OCEAN_NODE_LOGGER.warn(
      `Database initialization failed (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms`
    )
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return null
}

// log the stack, then give the log files a moment to flush before exiting
let crashing = false
function exitAfterCrash(message: string, err: unknown): void {
  OCEAN_NODE_LOGGER.error(
    `${message}: ${redactUrls(
      err instanceof Error ? err.stack || err.message : String(err)
    )}`
  )
  if (crashing) return
  crashing = true
  void flushLogs().finally(() => process.exit(1))
}
process.on('uncaughtException', (err) => {
  exitAfterCrash('Uncaught exception', err)
})
process.on('unhandledRejection', (err) => {
  exitAfterCrash('Unhandled rejection', err)
})

// Graceful shutdown: flush the final telemetry batch before exiting so a deploy does not lose the
// last export. The OTel SDK is only present in the module cache when loaded via `--import`, so this
// resolves `shutdownTelemetry()` lazily and is a harmless no-op when telemetry is unconfigured.
// A re-entrancy guard makes a second signal (e.g. double Ctrl-C) a no-op, and a force-exit timer
// guarantees the process still dies if the OTLP flush stalls against an unreachable collector —
// so adding these handlers never makes shutdown slower than the previous signal-kills-immediately
// behavior.
let shuttingDown = false
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  OCEAN_NODE_LOGGER.info(`Received ${signal}, shutting down`)
  const forceExit = setTimeout(() => {
    OCEAN_NODE_LOGGER.warn('Shutdown timed out, forcing exit')
    process.exit(1)
  }, 10000)
  forceExit.unref()
  try {
    await (await import('./telemetry/otel.js')).shutdownTelemetry()
  } catch (e) {
    OCEAN_NODE_LOGGER.error(
      `Telemetry shutdown failed: ${e instanceof Error ? e.message : e}`
    )
  }
  await flushLogs()
  clearTimeout(forceExit)
  process.exit(0)
}
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT')
})
process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM')
})

// Probe for kernel-enforced per-bucket disk quotas (XFS/ext4 project quotas) on the localfs
// persistent-storage folder and apply the PERSISTENT_STORAGE_QUOTA_ENFORCED matrix:
//   enforced + available   → apply hard quotas (and reconcile existing buckets from the DB)
//   enforced + unavailable → FATAL: log + exit (the node refuses to start)
//   !enforced + available  → apply hard quotas (best-effort upgrade)
//   !enforced + unavailable→ warn once + continue with soft `du` accounting
// No-op (and never fatal) for a disabled PS backend or a non-localfs backend.
async function checkAndApplyPersistentStorageQuota(
  oceanNode: OceanNode,
  cfg: typeof config
): Promise<void> {
  const ps = cfg.persistentStorage
  if (!ps?.enabled) return
  const enforced = ps.quotaEnforced === true
  if (ps.type !== 'localfs') {
    const msg = `Persistent-storage quota enforcement is not applicable to backend "${ps.type}"`
    if (enforced) OCEAN_NODE_LOGGER.warn(`${msg}; continuing without hard quotas`)
    return
  }
  const storage = oceanNode.getPersistentStorage()
  if (!(storage instanceof PersistentStorageLocalFS)) return
  // Probe the directory that actually holds the bucket subtrees (baseFolder/buckets), not the base
  // folder: the quota commands act on dirs under here, so the probe must detect THIS filesystem's
  // type and mount point. If `buckets` is a different mount than baseFolder, probing baseFolder
  // would apply the wrong fs/mount point to every bucket quota (uncapped buckets, or false abort).
  const baseFolder = storage.getBucketsFolder()

  let support: QuotaSupport
  try {
    support = await checkPersistentStorageQuotaSupport(baseFolder)
  } catch (e) {
    support = {
      ok: false,
      reason: 'unknown',
      fsType: 'unknown',
      detail: e instanceof Error ? e.message : String(e)
    }
  }
  setQuotaRuntimeSupport(support)

  if (support.ok) {
    // Enforcement with a zero/unset per-bucket limit is contradictory: the host can hard-cap,
    // but reconcileQuotas / createNewBucket apply NO limit, so the node would run "enforced" yet
    // leave every bucket uncapped. Refuse to start rather than present a false guarantee.
    if (enforced && !storage.hasPerBucketQuota()) {
      OCEAN_NODE_LOGGER.error(
        `FATAL: PERSISTENT_STORAGE_QUOTA_ENFORCED is on but the node caps no buckets: ` +
          `PERSISTENT_STORAGE_MAX_BUCKET_SIZE is 0 and paid mode is not configured ` +
          `(no per-bucket limit). Set a positive limit, enable paid pricing, or disable ` +
          `enforcement. Refusing to start.`
      )
      await flushLogs()
      process.exit(1)
    }
    OCEAN_NODE_LOGGER.info(
      `Persistent-storage disk quotas available (fs=${support.fsType}, mount=${support.mountPoint}); applying per-bucket project quotas`
    )
    try {
      await storage.reconcileQuotas()
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      // An incomplete reconcile (a bucket that could not be hard-capped, or buckets that could not be
      // enumerated at all) is fatal both under ENFORCEMENT and in PAID mode: a paid bucket must never
      // be writable without the cap the tenant purchased. reconcileQuotas throws in exactly those two
      // cases, so honor it here — otherwise the throw is swallowed and startup continues with a
      // possibly-uncapped paid bucket (uploadFile would take the "dir exists → skip" path). Best-effort
      // only when neither enforced nor paid.
      if (enforced || storage.isPaidMode()) {
        OCEAN_NODE_LOGGER.error(
          `FATAL: quota reconcile failed in ${
            enforced ? 'enforced' : 'paid'
          } mode: ${detail}. Refusing to start.`
        )
        await flushLogs()
        process.exit(1)
      }
      OCEAN_NODE_LOGGER.error(`Quota reconcile failed: ${detail}`)
    }
    // Hard quotas are in place, but an rw-bucket workload can re-tag its files' project id to
    // escape/forge them unless the bucket-quota seccomp guard is attached (see components/c2d/
    // seccomp.ts). The guard defaults ON under enforcement, so warn only when it has been explicitly
    // disabled: the enforced quota is then a false guarantee for rw bucket mounts.
    if (enforced && isExplicitlyFalse(cfg.c2dBucketSeccompGuard)) {
      OCEAN_NODE_LOGGER.warn(
        `PERSISTENT_STORAGE_QUOTA_ENFORCED is on but C2D_BUCKET_SECCOMP_GUARD is disabled: an ` +
          `rw-bucket compute/service workload can re-tag its files' project id (ioctl ` +
          `FS_IOC_FSSETXATTR) to ESCAPE its own quota or FORGE another bucket's — CapDrop:[ALL] ` +
          `does not stop this. Remove C2D_BUCKET_SECCOMP_GUARD=false to restore the guard.`
      )
    } else if (
      // Guard relied upon (not explicitly disabled), but on a Linux >= 6.17 host the guard's
      // file_setattr(2) deny may be silently skipped by an older libseccomp. The node cannot verify
      // the (possibly remote) runtime, so it will REFUSE rw bucket mounts until the operator confirms
      // a capable runtime. Warn once at startup so this is not discovered only on the first job.
      isBucketQuotaSeccompEnabled(cfg.c2dBucketSeccompGuard, true) &&
      !fileSetattrGuardEffective(cfg.c2dSeccompFileSetattrSupported)
    ) {
      OCEAN_NODE_LOGGER.warn(
        `Per-bucket quota guard: this host's kernel (>= 6.17) has file_setattr(2), a non-ioctl ` +
          `path to re-tag a file's project id. The guard denies it by name, but the node cannot ` +
          `confirm the container runtime's libseccomp resolves it (needs >= 2.6.1). Read-write ` +
          `bucket mounts will be REFUSED until you set C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true ` +
          `(after confirming 'runc --version' reports libseccomp >= 2.6.1). ro mounts are unaffected.`
      )
    }
    return
  }

  const detail = `reason=${support.reason}${support.detail ? ` (${support.detail})` : ''}`
  if (enforced) {
    OCEAN_NODE_LOGGER.error(
      `FATAL: PERSISTENT_STORAGE_QUOTA_ENFORCED is on but kernel disk quotas are unavailable on ${baseFolder}: ${detail}. ` +
        `Configure XFS/ext4 project quotas (see docs/persistentStorage.md) or disable enforcement. Refusing to start.`
    )
    await flushLogs()
    process.exit(1)
  }
  // Paid mode (pricing.packs configured): the node is selling size-guaranteed buckets and cannot
  // honour those guarantees without hard quota enforcement. Refuse to start regardless of
  // PERSISTENT_STORAGE_QUOTA_ENFORCED — a silent start would accept escrow payments for a
  // size limit the node is not actually applying.
  if (storage.getPricing() !== null) {
    OCEAN_NODE_LOGGER.error(
      `FATAL: Paid persistent-storage (pricing.packs configured) requires kernel disk quota ` +
        `enforcement on ${baseFolder}, but quotas are unavailable: ${detail}. ` +
        `Refusing to start — continuing would accept escrow payments for size-limited buckets ` +
        `that the node cannot enforce. Fix the quota setup (see docs/persistentStorage.md, ` +
        `"LVM / device-mapper storage" note if the filesystem is on an LVM volume), ` +
        `or disable pricing.packs to run in free mode.`
    )
    await flushLogs()
    process.exit(1)
  }
  OCEAN_NODE_LOGGER.warn(
    `Persistent-storage kernel disk quotas are UNAVAILABLE on ${baseFolder}: ${detail}. ` +
      `Falling back to soft (du) accounting. ro whole-bucket mounts remain available, but rw ` +
      `whole-bucket mounts are REFUSED (they cannot be hard-capped). ` +
      `See docs/persistentStorage.md "Configuring XFS/ext4 project quotas".`
  )
}

// const port = getRandomInt(6000,6500)

declare global {
  // eslint-disable-next-line no-unused-vars
  namespace Express {
    // eslint-disable-next-line no-unused-vars
    interface Request {
      oceanNode: OceanNode
      caller?: string | string[]
    }
  }
}

// (*) optional flag
const isStartup: boolean = true
// this is to avoid too much verbose logging, cause we're calling getConfig() from many parts
// and we are always running though the same process.env checks
// (we must start accessing the config from the OceanNode class only once we refactor)
OCEAN_NODE_LOGGER.logMessageWithEmoji(
  '[ Starting Ocean Node ]',
  true,
  GENERIC_EMOJIS.EMOJI_OCEAN_WAVE,
  LOG_LEVELS_STR.LEVEL_INFO
)

const config = await getConfiguration(true, isStartup)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
config.codeHash = await computeCodebaseHash(__dirname)

OCEAN_NODE_LOGGER.info(`Codebase hash: ${config.codeHash}`)
if (!config) {
  process.exit(1)
}

let node: OceanP2P = null
let indexer = null
const dbconn: Database | null = await initDatabaseWithRetry(
  config.dbConfig,
  config.dbInitMaxAttempts,
  config.dbInitRetryDelay,
  config.dbInitMaxRetryDelay
)
if (!dbconn) {
  // LOG_DB is on but there is no log database: write the failure to disk, or to the
  // console when LOG_FILES=false, so it is never lost
  if (USE_DB_TRANSPORT()) {
    const reason = 'DB init failed'
    if (!enableFileLoggingFallback(reason)) ensureLogOutput(reason)
  }
  // all state is in the database: exit so the orchestrator restarts the node
  OCEAN_NODE_LOGGER.error('Database failed to initialize, exiting')
  await flushLogs()
  process.exit(1)
}
OCEAN_NODE_LOGGER.info(getLoggingSummary())

// Create KeyManager and BlockchainRegistry
// KeyManager will determine provider type from config.keys.type and initialize in constructor
const keyManager = new KeyManager(config)
const blockchainRegistry = new BlockchainRegistry(keyManager, config)

if (config.hasP2P) {
  node = new OceanP2P(config, keyManager, dbconn)
  // node.start() is DEFERRED until AFTER the persistent-storage quota reconcile below (see the
  // "start P2P now" block). Starting libp2p here would let the node accept a P2P command — e.g. an
  // upload — before buckets are reconciled/quarantined: in that window an authenticated upload to an
  // existing bucket finds an empty quarantine set and skips quota verification (LocalFS:1031). Only
  // the node OBJECT is needed below (OceanNode.getInstance, gauges); listening starts once storage
  // is proven ready. HTTP (app.listen) already starts after the reconcile.
}
if (config.hasIndexer) {
  indexer = new OceanIndexer(dbconn, config, blockchainRegistry)
}
const provider = new OceanProvider(dbconn)

// Singleton instance across application
const oceanNode = OceanNode.getInstance(
  config,

  dbconn,
  node,
  provider,
  indexer,
  keyManager,
  blockchainRegistry
)
// Load the persisted maintenance (drain) flag into the in-memory cache (and apply the
// MAINTENANCE_MODE env override if set) BEFORE engines come up, to minimize the startup
// window in which an early P2P command could be dispatched before the flag is loaded.
// Guards internally for a missing config DB.
await oceanNode.loadMaintenanceMode()

// Persistent-storage per-bucket disk quota capability check (localfs only). Runs before
// engines so a quota-enforced node refuses to start if kernel project quotas are unavailable.
await checkAndApplyPersistentStorageQuota(oceanNode, config)

await oceanNode.addC2DEngines()
// Attach the compute observable-gauge callbacks. No-ops cleanly when C2D is disabled
// (getC2DEngines() is undefined) or when telemetry is unconfigured.
registerComputeGauges(oceanNode.getC2DEngines())

// Startup gate: S3 persistent storage mounts buckets into compute via a Docker volume plugin
// (Phase 3). Check it on every built Docker engine's own live client, so each daemon (unix socket
// OR TCP/TLS) that could mount a bucket is verified with the exact client it mounts through. If the
// plugin is missing/disabled or a daemon is unreachable, refuse to start rather than run a backend
// that cannot mount. (With no Docker engines it falls back to a one-off socket probe.)
if (config.persistentStorage?.enabled && config.persistentStorage.type === 's3') {
  const dockerDaemons = (oceanNode.getC2DEngines()?.getAllEngines() ?? [])
    .map((engine: any, i: number) => {
      if (!engine?.docker) return null
      // Label the daemon by the endpoint its client actually uses (TCP host:port when configured,
      // since that overwrites a socket client; else the socket path) so a multi-daemon failure
      // names the daemon the operator must fix, not just an index.
      const endpoint =
        dockerDaemonEndpoint(engine.getC2DConfig?.()?.connection) || `#${i}`
      return { docker: engine.docker, label: `docker engine ${endpoint}` }
    })
    .filter((d: any): d is { docker: any; label: string } => d !== null)
  try {
    await checkVolumePluginForConfig(config, dockerDaemons)
    // Eagerly initialize the S3 backend at startup. OceanNode only CONSTRUCTS the backend; init()
    // (the S3 endpoint/credential probe, the RGW admin-endpoint probe, and verifyLayoutForMode) runs
    // lazily on the first op that calls getClient() — and the output / whole-bucket mount paths never
    // call it. Without this, a bad endpoint/creds, an unreachable/unauthorized RGW admin endpoint, or
    // a mode/layout that no longer matches the existing buckets would NOT fail at startup, and a
    // prefix→realBucket flip could hand a compute job a mount for a real bucket that does not exist.
    // Fail closed here, which is the contract docs/persistentStorage.md promises ("refuses to start").
    const storage = oceanNode.getPersistentStorage()
    if (storage) {
      await storage.init()
      // Re-apply every realBucket's hard RGW quota from its recorded sizeGB. The localfs reconcile
      // runs in checkAndApplyPersistentStorageQuota (which returns early for non-localfs backends),
      // so S3 would otherwise never self-heal a bucket whose paid-size quota apply failed at
      // create/upgrade — leaving a tenant capped below what they paid for. No-op in prefix mode.
      try {
        await storage.reconcileQuotas()
      } catch (e: any) {
        // realBucket reconcile throws only when it cannot enumerate buckets (so it cannot prove the
        // paid RGW caps are applied). Rethrow to the outer handler, which fails closed (exit 1) — the
        // node must not serve possibly-uncapped paid buckets. Prefix mode returns early and never throws.
        throw new Error(
          `S3 persistent storage quota reconcile failed at startup: ${
            e instanceof Error ? e.message : String(e)
          }`
        )
      }
    }
  } catch (e) {
    OCEAN_NODE_LOGGER.error(
      `S3 persistent storage cannot be enabled: ${e instanceof Error ? e.message : String(e)}`
    )
    await flushLogs()
    process.exit(1)
  }
}

// Start P2P ONLY now — after BOTH the localfs (checkAndApplyPersistentStorageQuota) and S3
// persistent-storage quota reconciles above have completed (and failed closed via process.exit on
// error). This closes the startup window in which libp2p would otherwise accept an upload before
// reconcile/quarantine ran. HTTP (app.listen) likewise starts only after this point.
if (config.hasP2P && node) {
  await node.start()
  // Attach the P2P observable-gauge callbacks now that libp2p is up. No-ops cleanly when telemetry
  // is unconfigured.
  registerP2PGauges(node)
}

function removeExtraSlashes(req: any, res: any, next: any) {
  req.url = req.url.replace(/\/{2,}/g, '/')
  next()
}

if (config.hasHttp) {
  // Controls how req.ip / req.caller are derived from the connection and X-Forwarded-For.
  // Default (false) ignores the client-supplied header and uses the real socket peer, so a
  // client cannot spoof its address to evade rate limiting or the deny list. Operators who
  // terminate behind a trusted reverse proxy set TRUST_PROXY (e.g. 1, 'loopback', or a
  // CIDR list) so Express resolves the real client IP from the trusted hops only.
  app.set('trust proxy', config.trustProxy ?? false)
  app.use(cors())
  app.use((req, res, next) => {
    // req.ip respects the `trust proxy` setting above (see requestValidator for details). The
    // `|| ''` fallback (matching requestValidator) guarantees a defined string: otherwise an
    // undefined req.caller would make handleDirectProtocolCommand's `caller !== undefined` guard
    // skip the override and fall back to trusting a client-supplied body `caller`.
    req.caller = req.ip || req.socket.remoteAddress || ''
    req.oceanNode = oceanNode
    // Express 4 left req.body as {} when there was nothing to parse; Express 5 leaves
    // it undefined, which turns every `req.body.x` read and `const {x} = req.body`
    // in the route handlers into a TypeError. Seeding it here restores the Express 4
    // shape for the whole app. body-parser still parses normally: it only resets
    // req.body when the property is absent, and assigns unconditionally on success.
    if (req.body === undefined) {
      req.body = {}
    }
    next()
  }, requestValidator)

  app.use(removeExtraSlashes)
  app.use('/', httpRoutes)

  let httpsStarted = false
  if (config.httpCertPath && config.httpKeyPath) {
    try {
      const options = {
        cert: fs.readFileSync(config.httpCertPath),
        key: fs.readFileSync(config.httpKeyPath)
      }
      https.createServer(options, app).listen(config.httpPort, () => {
        OCEAN_NODE_LOGGER.info(`HTTPS server listening on port ${config.httpPort}`)
      })
      httpsStarted = true
    } catch (err) {
      OCEAN_NODE_LOGGER.error(
        `Error starting HTTPS server, falling back to HTTP: ${err.message}`
      )
    }
  }
  if (!httpsStarted) {
    app.listen(config.httpPort, () => {
      OCEAN_NODE_LOGGER.info(`HTTP server listening on port ${config.httpPort}`)
    })
  }

  // Call the function to schedule the cron job to delete old logs
  scheduleCronJobs(oceanNode)
}
