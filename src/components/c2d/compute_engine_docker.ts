/* eslint-disable security/detect-non-literal-fs-filename */
import { Readable, PassThrough } from 'stream'
import path from 'path'
import {
  C2DClusterType,
  C2DStatusNumber,
  C2DStatusText,
  DBComputeJobMetadata
} from '../../@types/C2D/C2D.js'
import type {
  C2DClusterInfo,
  ComputeEnvironment,
  ComputeEnvironmentServiceOnDemand,
  ComputeAlgorithm,
  ComputeOutput,
  ComputeAsset,
  ComputeJob,
  DBComputeJob,
  DBComputeJobPayment,
  ComputeResult,
  RunningPlatform,
  ComputeEnvFeesStructure,
  ComputeResourceRequest,
  ComputeEnvFees,
  ComputeResource,
  ComputeResourceKind,
  C2DEnvironmentConfig,
  ComputeResourcesPricingInfo,
  EnvironmentResourceRef,
  ContainerMetricsSnapshot,
  BucketMount
} from '../../@types/C2D/C2D.js'
import { BASE_CHAIN_ID, USDC_TOKEN_ADDRESS_BASE } from '../../utils/config.js'
import { C2DEngine, parseJobTimestamp } from './compute_engine_base.js'
import { C2DDatabase } from '../database/C2DDatabase.js'
import { Escrow } from '../core/utils/escrow.js'
import {
  restartSubsidyDropped,
  isNonEmpty,
  SubsidyGateError
} from '../core/utils/subsidyProviders.js'
import { create256Hash } from '../../utils/crypt.js'
import { Storage } from '../storage/index.js'
import Dockerode from 'dockerode'
import type {
  ContainerCreateOptions,
  HostConfig,
  MountSettings,
  VolumeCreateOptions
} from 'dockerode'
import * as tar from 'tar'
import * as tarStream from 'tar-stream'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  chmodSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  statSync,
  statfsSync,
  createReadStream,
  renameSync
} from 'fs'
import { pipeline } from 'node:stream/promises'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import { checkUrlHost, getSafeDispatcher } from '../../utils/safeUrl.js'
import { fetchHeadersTimeout } from '../../utils/http.js'
import { errorSummary, safeStringify } from '../../utils/logging/redact.js'
import {
  ENVIRONMENT_VARIABLES,
  JobType,
  ZERO_PAYMENT_TX,
  isZeroPaymentTx
} from '../../utils/constants.js'
import { FindDdoHandler } from '../core/handler/ddoHandler.js'
import { getQuotaRuntimeSupport } from '../persistentStorage/quotaSupport.js'
import {
  fileSetattrGuardEffective,
  isBucketQuotaSeccompEnabled,
  isTruthy as isSeccompTruthy
} from './seccomp.js'
import { bucketPolicyStopReason, jobBucketMounts } from './bucketPolicy.js'
import { OceanNode } from '../../OceanNode.js'
import { KeyManager } from '../KeyManager/index.js'
import {
  decryptFilesObject,
  omitDBComputeFieldsFromComputeJob,
  validateJobMetadataSize
} from './index.js'
import { ValidateParams } from '../httpRoutes/validateCommands.js'
import { DDOManager, Service } from '@oceanprotocol/ddo-js'
import { getOceanTokenAddressForChain } from '../../utils/address.js'
import { includesAddress, sameAddress } from '../../utils/evmAddress.js'
import { dockerRegistryAuth, OceanNodeConfig } from '../../@types/OceanNode.js'
import {
  BaseFileObject,
  EncryptMethod,
  isPersistentStorageType
} from '../../@types/fileObject.js'
import { getAddress, ZeroAddress } from 'ethers'
import {
  ServiceStatusNumber,
  ServiceStatusText,
  SERVICE_START_PENDING_STATUSES,
  isStoppedLike,
  DEFAULT_BUILD_TIMEOUT_SECONDS,
  MAX_SERVICE_PORTS,
  DEFAULT_SERVICE_HOST_PORT_RANGE,
  SERVICE_CACHE_PATH
} from '../../@types/C2D/ServiceOnDemand.js'
import type {
  ServiceEndpoint,
  ServiceJob,
  ServiceImagePullProgress,
  ServiceModelDownload,
  ServiceReadiness
} from '../../@types/C2D/ServiceOnDemand.js'
import {
  ImagePullTracker,
  probeCandidates,
  runServiceProbe,
  PROBE_INITIAL_DELAY_SECONDS,
  PROBE_PERIOD_SECONDS,
  READY_PROBE_PERIOD_SECONDS,
  READINESS_WARN_AFTER_SECONDS,
  DOWNLOAD_STALL_SECONDS
} from './serviceReadiness.js'
import { buildServiceEndpoints, tlsNameFor } from './serviceTls.js'
import { CaddyProxy } from './caddyProxy.js'
import { resolveServiceEngine, type ServiceEngineProfile } from './serviceEngines.js'
import {
  buildModelDownload,
  fetchModelTotalBytes,
  isModelDownloadComplete,
  ModelDownloadSampler,
  withReceivedBytes
} from './modelDownload.js'
import {
  MANIFEST_DISCOVERY_MS,
  MANIFEST_SAMPLING_MS,
  sampleDownloadManifest
} from './downloadManifest.js'
import type { DockerMountObject } from '../../@types/PersistentStorage.js'
import { resolveServiceImage } from './serviceResourceMatching.js'
import {
  SERVICE_OUTPUTS_PATH,
  ServiceResultError,
  ComputeResultError,
  emptyOutputsDirTar,
  tarToZip,
  type ServiceResult
} from './serviceOutputsZip.js'
import {
  collectServiceLogs,
  savedServiceLogsStream,
  SERVICE_LOGS_MAX_FILES,
  SERVICE_LOGS_TAIL_ENTRIES
} from './serviceLogs.js'
import {
  buildServiceHfPlan,
  getServiceHfMirrorSettings,
  hfPatchArchive,
  injectHfPatch,
  ServiceHfContainerSpec,
  ServiceHfPlan
} from './serviceHfMirror.js'
import { buildAlgoContainerEnv, mergeOwnerEnvs } from './containerEnvs.js'
import {
  buildSnapshot,
  describeSnapshot,
  formatBytes,
  getMetricsIntervalSeconds,
  isMetricsCollectionEnabled,
  isSnapshotStale,
  readContainerRxBytes,
  sampleContainerMetrics
} from './containerMetrics.js'
import { GpuMetricsService } from './gpu/index.js'
import {
  allocateHostPort,
  releaseHostPort,
  reserveHostPort,
  reserveSpecificHostPort,
  HostPortUnavailableError,
  seedAllocatedPorts,
  reservedHostPortsInRange,
  userDataToEnv,
  decryptUserData
} from '../core/service/utils.js'
import type {
  ComputeEngineAggregate,
  ComputeGpuAggregate,
  EnvResourceSnapshot
} from '../../telemetry/computeTypes.js'
import { cJobsFinished } from '../../telemetry/metrics.js'
import {
  addServiceVolumeUsage,
  createVolumeSizeCache,
  measureServiceLocalDiskUsage,
  SERVICE_DISK_CHECK_INTERVAL_MS,
  SERVICE_DISK_NEAR_RATIO,
  scheduleServiceDiskMeasurement,
  serviceDiskBackoffIntervalMs,
  serviceDiskCheckIntervalMs,
  serviceDiskTimeToQuotaMs,
  type ServiceDiskSample,
  type ServiceDiskUsage,
  type VolumeSizes
} from './serviceDiskUsage.js'

const C2D_CONTAINER_UID = 1000
const C2D_CONTAINER_GID = 1000

const trivyImage = 'aquasec/trivy:0.69.3' // Use pinned versions for safety

// Per-service persistent cache volume (SERVICE_CACHE_PATH). The name is prefixed so the
// boot/cron backstop can find orphaned volumes by name alone, even one Docker auto-created
// (unlabeled) because our explicit create failed. The label carries the serviceId so the
// sweep can map a volume back to its row without parsing the name.
const SERVICE_CACHE_VOLUME_PREFIX = 'ocean-svc-cache-'
const SERVICE_CACHE_VOLUME_LABEL = 'ocean-service'
// Node-identity label. On a Docker daemon SHARED by several Ocean nodes, every node sees
// every other node's ocean-svc-cache-* volumes. The sweep MUST only ever reconcile/remove
// volumes carrying THIS node's instance id, or one node would delete another's stopped (but
// paid, restartable) caches. A volume without this label is never treated as an orphan.
const SERVICE_CACHE_NODE_LABEL = 'ocean-node-instance'
// One-shot chmod helper: short cap (chmod is instant) and a small set of tiny images tried
// only when they are ALREADY present locally — the service image is preferred and nothing
// is ever pulled just to chmod.
const SERVICE_CACHE_CHMOD_TIMEOUT_MS = 30_000
const SERVICE_CACHE_CHMOD_FALLBACK_IMAGES = ['busybox', 'alpine']
// Tight resource box for the throwaway chmod helper: a tenant image's `chmod` in PATH could
// be a trojan, so bound what it can do during its short life.
const SERVICE_CACHE_CHMOD_MEMORY_BYTES = 64 * 1024 * 1024 // 64 MB
const SERVICE_CACHE_CHMOD_NANO_CPUS = 500_000_000 // 0.5 CPU
const SERVICE_CACHE_CHMOD_PIDS_LIMIT = 16

// ── Disk hard-cap (filesystem-quota) capability ──────────────────────────────────────────
// When the host filesystem supports project quotas, both of a job/service's writable areas are
// hard-capped at the FULL rented disk each (container root via HostConfig.StorageOpt, and the
// /data or /tmp/cache_bucket volume via the local driver's size DriverOpt), and the du/df
// sampling monitor is turned OFF for that job. Because the monitor is REMOVED, a create merely
// being accepted is not trusted: actual enforcement is probed ONCE per daemon at startup by
// writing past a tiny cap and requiring an ENOSPC. If either area cannot be confirmed capped,
// no caps are set and the monitor runs exactly as before (fail-safe).
interface DiskHardCapCapability {
  root: boolean // HostConfig.StorageOpt { size } enforces on the container writable layer
  volume: boolean // local-driver volume size DriverOpt enforces (ENOSPC/EDQUOT on overflow)
}
// Probed per daemon (keyed like createVolumeSizeCache), shared by engines on that daemon, and
// RE-probed periodically (the cleanup cron evicts this) so a host that loses — or gains —
// quotas, or an operator toggling DISK_HARD_CAP, is reflected without a node restart.
const daemonDiskHardCapCaps = new Map<string, Promise<DiskHardCapCapability>>()
// Probe: cap a throwaway area at 8 MB, FIRST write a small file well under the cap and require
// it to SUCCEED (so a genuinely full host cannot false-positive), THEN write past the cap and
// require the overflow to be BLOCKED — a non-zero container exit AND an ENOSPC/EDQUOT string.
// Only "small write OK AND overflow blocked" ⇒ enforced; anything else ⇒ unsupported (monitor).
const DISK_QUOTA_PROBE_CAP = '8m'
const DISK_QUOTA_PROBE_SMALL_MB = 1
const DISK_QUOTA_PROBE_WRITE_MB = 16
const DISK_QUOTA_PROBE_PATH = '/ocean-quota-probe'
const DISK_QUOTA_PROBE_SMALL_OK = 'ocean-probe-small-ok'
// xfs reports ENOSPC ("no space left on device"); ext4 project quotas report EDQUOT ("disk
// quota exceeded"). Either counts as the quota enforcing.
const DISK_QUOTA_PROBE_BLOCKED_PATTERNS = [
  'no space left on device',
  'disk quota exceeded'
]
const DISK_QUOTA_PROBE_TIMEOUT_MS = 30_000
// Label on the throwaway probe volumes, so leaked ones can be swept at the next probe.
const OCEAN_QUOTA_PROBE_LABEL = 'ocean-quota-probe'
// A StorageOpt rejection by the storage driver. Matched loosely (any "storage-opt"/"storage
// opt" mention) so a daemon reconfig since the probe strips-and-falls-back to the monitor
// instead of turning a create into a hard job failure.
const STORAGE_OPT_UNSUPPORTED_MATCHERS = ['storage-opt', 'storage opt']
const isStorageOptUnsupportedError = (message: string): boolean => {
  const m = (message ?? '').toLowerCase()
  return STORAGE_OPT_UNSUPPORTED_MATCHERS.some((s) => m.includes(s))
}
// DISK_HARD_CAP values (trimmed, case-insensitive) that force monitor-only mode.
const DISK_HARD_CAP_OFF_VALUES = ['false', '0', 'off', 'no']

// The local-driver option that applies a filesystem project quota to a named volume. Docker's
// `docker volume create -o size=<n>` maps to DriverOpts.size; the backing fs (where
// /var/lib/docker/volumes lives) must have project quotas on, which is exactly what the
// startup probe confirms. Centralized so the one working form is changed in a single place.
const diskQuotaDriverOpts = (gb: number): Record<string, string> => ({ size: `${gb}G` })
const diskQuotaStorageOpt = (gb: number): Record<string, string> => ({ size: `${gb}G` })

// Cross-process service lifecycle lock timing: locks are heartbeated every
// SERVICE_LOCK_HEARTBEAT_MS while an operation runs, and a lock not refreshed within
// SERVICE_LOCK_STALE_MS belongs to a crashed process and may be stolen. Staleness must
// be a comfortable multiple of the heartbeat so one missed beat (GC pause, busy DB)
// doesn't get a live operation's resources torn down under it.
const SERVICE_LOCK_HEARTBEAT_MS = 30_000
const SERVICE_LOCK_STALE_MS = 120_000
// `du` on a manifest folder runs in a user-controlled container, so it must not hold the probe.
const MANIFEST_DU_TIMEOUT_MS = 15_000
const MANIFEST_DIR_MEASURE_MS = 15_000
// A folder not there yet, or a `du` that failed or timed out, is retried less often.
const MANIFEST_DIR_RETRY_MS = 60_000

// Identifies one engine instance as a service-lock holder across processes. pid alone is
// not enough: pids are reused, and one process can host several engine instances.
const makeServiceLockHolderId = () =>
  `${process.pid}:${Math.random().toString(36).slice(2, 10)}`

// "Already gone" Docker errors (404 missing, 304 already stopped) are the desired end
// state of a teardown, so treat them as success.
const isBenignDockerError = (e: any) => e?.statusCode === 404 || e?.statusCode === 304

// Cleanup runs more than once and races the container's own exit, so "already stopped" /
// "already gone" is logged at debug and only a real failure at error.
const logDockerCleanupError = (e: any, msg: string) =>
  isBenignDockerError(e) ? CORE_LOGGER.debug(msg) : CORE_LOGGER.error(msg)

// Cap on processes/threads a service container may spawn, to stop a runaway workload from
// exhausting the host's pid space. Overridable per resource via init.advanced.PidsLimit,
// which a multi-process (one-worker-per-GPU) model server needs.
const SERVICE_DEFAULT_PIDS_LIMIT = 512

// Docker label put on persistent-storage (S3 volume-plugin) volumes so cleanup can find and remove
// every volume created for a given job/service without tracking bucketIds. Value = jobId/serviceId.
const PS_VOLUME_LABEL = 'ocean.c2d.psvol'

// A TLS port's host port belongs to Caddy, so the container does not publish it
function servicePortBindings(endpoints: ServiceEndpoint[]) {
  const PortBindings: Record<string, Array<{ HostPort: string }>> = {}
  const ExposedPorts: Record<string, Record<string, never>> = {}
  for (const ep of endpoints) {
    ExposedPorts[`${ep.containerPort}/tcp`] = {}
    if (!ep.tls)
      PortBindings[`${ep.containerPort}/tcp`] = [{ HostPort: String(ep.hostPort) }]
  }
  return { PortBindings, ExposedPorts }
}

export class C2DEngineDocker extends C2DEngine {
  private envs: ComputeEnvironment[] = []

  // Resolved disk hard-cap capability for this engine's daemon, probed once at start().
  // Undefined until start() runs ⇒ treated as "not hard-capped" (monitor on), fail-safe.
  private diskHardCapCapability?: DiskHardCapCapability

  public docker: Dockerode
  private cronTimer: any
  private cronTime: number = 2000
  private jobImageSizes: Map<string, number> = new Map()
  // Jobs for which whole-bucket disk subtraction is disabled because the buckets could not be
  // measured at baseline: baseline and runtime must agree, so neither subtracts for these jobs.
  // These jobs are STILL enforced — against the raw (bucket-inclusive) total — rather than skipped,
  // so a tenant cannot disable disk enforcement by making the bucket `du` time out (see A3 /
  // monitorDiskUsage). A read-only bucket's bytes then cancel between baseline and tick, leaving the
  // ephemeral disk correctly bounded; only a growing rw bucket is (conservatively) charged, and the
  // bucket's own kernel quota bounds that.
  private bucketAccountingDisabled: Set<string> = new Set()
  // Last successfully-measured total bytes under a job's whole-bucket mounts, keyed by jobId. Used
  // to fail CLOSED when a later tick cannot measure the buckets (a `du` timeout a tenant can force
  // with a bucket full of files): we subtract this last-known figure instead of SKIPPING
  // enforcement, so the algorithm's ephemeral disk stays bounded. Seeded at baseline.
  private jobBucketBytes: Map<string, number> = new Map()
  // C10: last time (ms) we re-checked bucket ACLs for a running job/service, keyed by jobId/serviceId.
  // Admission-time ACL/quarantine checks do not stop a container that is ALREADY running, so the tick
  // re-checks. The ACL check is an on-chain read, so it is throttled to this interval (the cheap,
  // local quarantine check runs every tick). Entries are cleared with the other per-job/service maps.
  private bucketPolicyAclCheckedAt: Map<string, number> = new Map()
  // Engine-wide resource aggregate, refreshed each time logMetricsSummary() runs (throttled
  // to C2D_METRICS_INTERVAL_SECONDS). Read by the OTel compute gauge callback
  // (`telemetry/computeGauges.ts`) — never populated from there, only observed.
  public lastAggregate?: ComputeEngineAggregate
  // Per-environment resource pool snapshot (declared capacity vs live use), refreshed each
  // time getComputeEnvironments() runs. Same read-only relationship with the gauge callback.
  public envResourceSnapshot?: EnvResourceSnapshot
  // Engine-wide queued job totals (summed across envs), refreshed each time
  // getComputeEnvironments() runs. logMetricsSummary() folds this cached value into
  // lastAggregate.queuedJobs/queuedFreeJobs since the per-tick summary is sync and cannot
  // afford the async per-env getUsedResources() call itself.
  private lastQueuedTotals?: { queued: number; queuedFree: number }
  // Best-effort GPU metrics collector (NVIDIA/NVML today). Lazily initializes its vendor
  // backends on first use by a GPU job; a pure-CPU node never loads any GPU code.
  private gpuMetrics: GpuMetricsService = new GpuMetricsService()
  // Host-wide GPU health snapshot: every GPU visible to this process, idle ones included.
  // Refreshed by refreshHostGpuSnapshot() on the metrics cadence and read (never written) by the
  // OTel compute gauge callback, same contract as lastAggregate/envResourceSnapshot. Stays
  // undefined on nodes that declare no GPU resources, so a pure-CPU node never touches NVML.
  public hostGpuSnapshot?: ComputeGpuAggregate[]
  private lastHostGpuSampleAt: number = 0
  // Last time the engine-wide metrics roll-up was logged. The loop ticks every 2s but snapshots
  // only refresh once per C2D_METRICS_INTERVAL_SECONDS, so the summary is throttled to match.
  private lastMetricsSummaryAt: number = 0
  private isInternalLoopRunning: boolean = false
  // Set true by stop() so a stopped engine cannot reschedule or run another InternalLoop pass.
  // Without this, an in-flight loop's finally → setNewTimer() resurrects the timer on a stopped
  // instance, leaving two engines (old + new, e.g. across a test restart) racing the same DB
  // and double-processing a job (→ Docker 409 "container name already in use").
  private stopped: boolean = false
  // The currently-running InternalLoop pass, so stop() can drain it before returning.
  private internalLoopPromise: Promise<void> | null = null
  // Per-service lifecycle lock: serviceIds with an exclusive operation in flight — the
  // loop-driven start pipeline (processServiceStart), restartService or stopService. At
  // most one such operation may run per service: the InternalLoop skips locked ids
  // (including its expiry sweep), restart/stop throw. Without this, the loop's
  // orphan-recovery tears down the network a concurrent restart just created (the
  // "network ocean-svc-<id> not found" failure) and start/stop/restart clobber each
  // other's docker resources and job status. The in-memory set serializes within this
  // process; the service_locks DB lease (acquired alongside it) extends the guarantee
  // across processes sharing the same DB file + Docker daemon.
  private serviceOpsInFlight: Set<string> = new Set()
  private serviceDiskCheckedAt: Map<string, number> = new Map()
  private serviceDiskChecksInFlight: Map<string, Promise<void>> = new Map()
  // serviceId -> the mounts last reported as unmeasurable, so the warning is logged once
  private serviceDiskUnmeasured: Map<string, string> = new Map()
  private serviceDiskSamples: Map<string, ServiceDiskSample> = new Map()
  private serviceVolumeSizes?: VolumeSizes
  // serviceId -> the address the readiness probe last reached the container on. Which address
  // works depends on how this node is deployed (on the host, or itself in Docker), so the probe
  // discovers it once and reuses it instead of walking the candidate list every few seconds.
  private serviceProbeUrls: Map<string, string> = new Map()
  // Per-service model-download sampling state (which cache files to stat, when to re-list them).
  private modelDownloadSampler = new ModelDownloadSampler()
  // serviceId -> last manifest check, for services the node cannot probe.
  private manifestCheckedAt: Map<string, number> = new Map()
  // serviceId -> containerId the "still not ready" warning was logged for.
  private readinessWarned: Map<string, string> = new Map()
  // serviceId -> when its listed download last moved, for a generically probed service.
  private downloadProgress: Map<
    string,
    { containerId: string; downloadedBytes: number; filesComplete: number; at: number }
  > = new Map()
  // serviceId -> manifest folder path -> last `du`.
  private manifestDirSizes: Map<
    string,
    Map<string, { containerId: string; bytes: number | null; at: number }>
  > = new Map()
  // serviceId -> its readiness probe (+ model-download sample) still running in the background.
  // The probe is launched fire-and-forget so a slow engine, Docker daemon or Hub never holds up
  // InternalLoop; this keeps one probe per service at a time and lets stop() drain them.
  private serviceProbesInFlight: Map<string, Promise<void>> = new Map()
  private readonly serviceLockHolderId: string = makeServiceLockHolderId()
  private serviceLockHeartbeatTimer: NodeJS.Timeout | null = null
  // The in-flight service lifecycle promises — processServiceStart() and expireService()
  // launched fire-and-forget by InternalLoop, plus handler-driven stopService()/restartService()
  // calls — so stop() can drain them before returning. Otherwise an op could outlive
  // stop() and race a restarted engine on the same shared DB.
  private serviceOpPromises: Set<Promise<unknown>> = new Set()
  private caddy: CaddyProxy | null = null // only on the TLS engine
  private tlsSync: Promise<boolean> = Promise.resolve(true)
  private tlsSyncQueued = false
  private imageCleanupTimer: NodeJS.Timeout | null = null
  private paymentClaimTimer: NodeJS.Timeout | null = null
  private scanDBUpdateTimer: NodeJS.Timeout | null = null
  private static DEFAULT_DOCKER_REGISTRY = 'https://registry-1.docker.io'
  private retentionDays: number
  private cleanupInterval: number
  private paymentClaimInterval: number
  private scanImages: boolean
  private scanImageDBUpdateInterval: number
  private trivyCachePath: string
  private cpuAllocations: Map<string, number[]> = new Map()
  private envCpuCoresMap: Map<string, number[]> = new Map()
  // Host core IDs jobs may be pinned to, expanded from the cpu resource's `cpuList`
  // config. null = no restriction (all host cores).
  private configuredCpuList: number[] | null = null
  private activeBuildAborts: Map<string, AbortController> = new Map()

  public constructor(
    clusterConfig: C2DClusterInfo,
    db: C2DDatabase,
    escrow: Escrow,
    keyManager: KeyManager,
    config: OceanNodeConfig
  ) {
    super(clusterConfig, db, escrow, keyManager, config)
    this.docker = null
    if (clusterConfig.connection.socketPath) {
      try {
        this.docker = new Dockerode({ socketPath: clusterConfig.connection.socketPath })
      } catch (e) {
        CORE_LOGGER.error(
          `C2D Engine ${clusterConfig.hash}: could not create Docker client (${clusterConfig.connection.socketPath}): ${e.message}`
        )
      }
    }
    if (this.docker && this.isTlsEngine()) {
      this.caddy = new CaddyProxy(this.docker, keyManager.getEthAddress())
      if (clusterConfig.connection.serviceOnDemand && !this.tlsNodeHost())
        CORE_LOGGER.info(
          "Service TLS off: set serviceOnDemand.nodeHost to the node's public IP or domain"
        )
    }
    this.retentionDays = clusterConfig.connection.imageRetentionDays || 7
    this.cleanupInterval = clusterConfig.connection.imageCleanupInterval
    this.paymentClaimInterval = clusterConfig.connection.paymentClaimInterval || 3600 // 1 hour
    this.scanImages = clusterConfig.connection.scanImages || false // default is not to scan images for now, until it's prod ready
    this.scanImageDBUpdateInterval = clusterConfig.connection.scanImageDBUpdateInterval

    if (
      clusterConfig.connection.protocol &&
      clusterConfig.connection.host &&
      clusterConfig.connection.port
    ) {
      try {
        this.docker = new Dockerode({
          protocol: clusterConfig.connection.protocol,
          host: clusterConfig.connection.host,
          port: clusterConfig.connection.port
        })
      } catch (e) {
        CORE_LOGGER.error(
          `C2D Engine ${clusterConfig.hash}: could not create Docker client (${clusterConfig.connection.host}:${clusterConfig.connection.port}): ${e.message}`
        )
      }
    }
    // trivy cache is the same for all engines
    this.trivyCachePath = path.join(
      process.cwd(),
      this.getC2DConfig().tempFolder,
      'trivy_cache'
    )
    try {
      if (!existsSync(this.getStoragePath()))
        mkdirSync(this.getStoragePath(), { recursive: true })
      if (!existsSync(this.trivyCachePath))
        mkdirSync(this.trivyCachePath, { recursive: true })
    } catch (e) {
      CORE_LOGGER.error(
        'Could not create Docker container temporary folders: ' + e.message
      )
    }

    // envs are build on start function
  }

  private processFeesForEnvironment(
    rawFees: ComputeEnvFeesStructure | undefined,
    supportedChains: number[]
  ): ComputeEnvFeesStructure | null {
    if (!rawFees || Object.keys(rawFees).length === 0) return null
    let fees: ComputeEnvFeesStructure = null
    for (const feeChain of Object.keys(rawFees)) {
      if (!supportedChains.includes(parseInt(feeChain))) continue
      if (fees === null) fees = {}
      if (!(feeChain in fees)) fees[feeChain] = []
      const tmpFees: ComputeEnvFees[] = []
      for (const [idx, feeEntry] of rawFees[feeChain].entries()) {
        if (!feeEntry.prices || feeEntry.prices.length === 0) {
          CORE_LOGGER.warn(
            `Unable to find prices for fee entry #${idx} (token ${
              feeEntry.feeToken ?? 'default'
            }) on chain ${feeChain}`
          )
          continue
        }
        if (!feeEntry.feeToken) {
          const tokenAddress = getOceanTokenAddressForChain(parseInt(feeChain))
          if (tokenAddress) {
            feeEntry.feeToken = tokenAddress
            tmpFees.push(feeEntry)
          } else {
            CORE_LOGGER.warn(
              `Unable to find Ocean token address for chain ${feeChain} and no custom token provided`
            )
          }
        } else {
          tmpFees.push(feeEntry)
        }
      }
      fees[feeChain] = tmpFees
    }
    return fees
  }

  public getStoragePath(): string {
    return this.getC2DConfig().tempFolder + this.getC2DConfig().hash
  }

  private resolveResourceKind(res: ComputeResource): ComputeResourceKind {
    if (res.kind) return res.kind
    if (res.init) return 'discrete'
    return 'fungible'
  }

  private resolveConnectionResourcePool(
    sysinfo: any,
    configResources: ComputeResource[] | undefined
  ): Map<string, ComputeResource> {
    const pool = new Map<string, ComputeResource>()

    const physicalCpu = sysinfo.NCPU
    const physicalRamGB = Math.floor(sysinfo.MemTotal / 1024 / 1024 / 1024)
    const physicalDiskGB = this.physicalLimits.get('disk') || 0

    pool.set('cpu', {
      id: 'cpu',
      type: 'cpu',
      kind: 'fungible',
      total: physicalCpu,
      max: physicalCpu,
      min: 1
    })
    pool.set('ram', {
      id: 'ram',
      type: 'ram',
      kind: 'fungible',
      total: physicalRamGB,
      max: physicalRamGB,
      min: 1
    })
    pool.set('disk', {
      id: 'disk',
      type: 'disk',
      kind: 'fungible',
      total: physicalDiskGB,
      max: physicalDiskGB,
      min: 0
    })

    for (const res of configResources ?? []) {
      const resolvedKind = this.resolveResourceKind(res)
      if (['cpu', 'ram', 'disk'].includes(res.id)) {
        const base = pool.get(res.id)
        const cap = this.physicalLimits.get(res.id) ?? res.total
        if (res.total > cap)
          CORE_LOGGER.warn(
            `Resource "${res.id}": configured total ${res.total} exceeds physical ${cap}, capping`
          )
        if (res.total !== undefined) base.total = Math.min(res.total, cap)
        // cpuList replaces total for the cpu resource (mutually exclusive by schema):
        // the effective total is the number of allowed cores.
        if (res.id === 'cpu' && res.cpuList)
          base.total = Math.min(this.parseCpusetString(res.cpuList).length, cap)
        base.max = res.max !== undefined ? Math.min(res.max, base.total) : base.total
        if (res.min !== undefined) base.min = res.min
        if (res.constraints !== undefined)
          base.constraints = structuredClone(res.constraints)
      } else {
        // Warn if a GPU resource has multiple DeviceIDs — each physical GPU should be its own resource.
        if (res.init?.deviceRequests?.DeviceIDs?.length > 1) {
          CORE_LOGGER.warn(
            `Resource "${res.id}": DeviceIDs has ${res.init.deviceRequests.DeviceIDs.length} entries. ` +
              `Each physical GPU should be its own resource with a single DeviceID.`
          )
        }
        const custom: ComputeResource = {
          ...res,
          kind: resolvedKind,
          max: res.max ?? res.total,
          min: res.min ?? 0
        }
        pool.set(res.id, custom)
        // Register in physicalLimits so checkGlobalResourceAvailability caps correctly.
        this.physicalLimits.set(res.id, res.total)
      }
    }
    return pool
  }

  private resolveEnvironmentResources(
    envDef: C2DEnvironmentConfig,
    pool: Map<string, ComputeResource>
  ): ComputeResource[] {
    const configuredRefs = envDef.resources || []
    // cpu/ram/disk are baseline resources every environment has (unlike opt-in discrete
    // resources such as GPUs) — guarantee they're always resolved, using pool defaults
    // when the config doesn't reference them, so a config that forgets one doesn't
    // silently lose all tracking/enforcement for it.
    const configuredIds = new Set(configuredRefs.map((r) => r.id))
    const baselineRefs: EnvironmentResourceRef[] = (['cpu', 'ram', 'disk'] as const)
      .filter((id) => !configuredIds.has(id))
      .map((id) => ({ id }))
    const refs: EnvironmentResourceRef[] = [...configuredRefs, ...baselineRefs]
    const result: ComputeResource[] = []
    for (const ref of refs) {
      const poolRes = pool.get(ref.id)
      if (!poolRes) {
        CORE_LOGGER.warn(`resource "${ref.id}" not in pool, skipping`)
        continue
      }
      const resolved: ComputeResource = {
        ...poolRes,
        init: poolRes.init ? structuredClone(poolRes.init) : undefined,
        constraints: poolRes.constraints
          ? structuredClone(poolRes.constraints)
          : undefined
      }

      if (poolRes.kind === 'fungible') {
        resolved.total =
          ref.total !== undefined ? Math.min(ref.total, poolRes.total) : poolRes.total
      }
      if (ref.max !== undefined) {
        if (ref.max > resolved.total) {
          CORE_LOGGER.warn(
            `Environment "${envDef.description || envDef.id || 'unknown'}": resource "${ref.id}" has max (${ref.max}) greater than total (${resolved.total}) — clamping max to ${resolved.total}. Fix your config so max <= total for this resource.`
          )
        }
        resolved.max = Math.min(ref.max, resolved.total)
      }
      if (ref.min !== undefined) resolved.min = ref.min
      if (ref.constraints !== undefined)
        resolved.constraints = structuredClone(ref.constraints)
      result.push(resolved)
    }
    return result
  }

  private createBenchmarkEnvironment(sysinfo: any, envConfig: any): void {
    // Collect all discrete accelerators (GPUs, FPGAs, etc.) from the connection-level resources.
    const discreteResources: ComputeResource[] = (envConfig.resources ?? []).filter(
      (res: ComputeResource) => this.resolveResourceKind(res) === 'discrete'
    )

    const benchmarkPrices: ComputeResourcesPricingInfo[] =
      discreteResources.length > 0 ? [{ id: discreteResources[0].id, price: 1 }] : []

    const benchmarkFees: ComputeEnvFeesStructure = {
      [BASE_CHAIN_ID]: [{ feeToken: USDC_TOKEN_ADDRESS_BASE, prices: benchmarkPrices }]
    }

    // Benchmark env uses resource refs: cpu/ram/disk are auto-detected; discrete accelerators listed by id.
    const gpuRefs = discreteResources.map((r) => ({ id: r.id }))
    const benchmarkEnv: C2DEnvironmentConfig = {
      description: 'Auto-generated benchmark environment',
      storageExpiry: 604800,
      maxJobDuration: 180,
      minJobDuration: 0,
      resources: [{ id: 'cpu' }, { id: 'ram' }, { id: 'disk' }, ...gpuRefs],
      access: {
        addresses: [],
        accessLists: [
          { [BASE_CHAIN_ID]: [getAddress('0xcb7Db55Ca9Aa9C3b25F5Bc266da63317fa02086a')] }
        ]
      },
      fees: benchmarkFees,
      enableNetwork: true
    }

    envConfig.environments.push(benchmarkEnv)
  }

  public override async start() {
    const config = this.getConfig()
    const envConfig = await this.getC2DConfig().connection
    if (!envConfig?.environments?.length) {
      CORE_LOGGER.warn(
        `Skipping C2D Engine ${this.getC2DConfig().hash}: no environments configured`
      )
      return
    }
    let sysinfo = null
    try {
      sysinfo = await this.docker.info()
    } catch (e) {
      CORE_LOGGER.error('Could not get docker info: ' + e.message)
      // since we cannot connect to docker, we cannot start the engine -> no envs
      return
    }

    this.physicalLimits.set('cpu', sysinfo.NCPU)
    this.physicalLimits.set('ram', Math.floor(sysinfo.MemTotal / 1024 / 1024 / 1024))

    // Probe (once per daemon) whether filesystem quotas actually enforce, so hard-capped
    // jobs/services can run with the disk monitor off. Logged prominently here; re-probed later
    // by the cleanup cron. Fail-safe to the monitor on any uncertainty.
    this.diskHardCapCapability = await this.resolveDiskHardCapCapability()
    CORE_LOGGER.info(
      `[disk] C2D Engine ${this.getC2DConfig().hash}: hard-cap ${
        this.isDiskHardCapActive()
          ? 'ENABLED — container root + data/cache volume capped at the rented disk, du/df monitor OFF for capped jobs'
          : 'DISABLED — using the du/df sampling disk monitor (see docs/diskQuota.md to enable host project quotas)'
      }`
    )

    // Build the HF client patch archive for services up front, so a broken image shows up
    // at boot (a failed build is retried on every service start).
    if (getServiceHfMirrorSettings(config).patch) {
      await hfPatchArchive().catch((e) =>
        CORE_LOGGER.error(
          `HF client patch unavailable (${e?.message}) — services start without it`
        )
      )
    }

    this.resolveConfiguredCpuList(envConfig, sysinfo.NCPU)
    try {
      const diskStats = statfsSync(this.getC2DConfig().tempFolder)
      const diskGB = Math.floor((diskStats.bsize * diskStats.blocks) / 1024 / 1024 / 1024)
      this.physicalLimits.set('disk', diskGB)
    } catch (e) {
      CORE_LOGGER.error('Could not detect physical disk size: ' + e.message)
    }

    // Determine supported chains
    const supportedChains: number[] = []
    if (config.supportedNetworks) {
      for (const chain of Object.keys(config.supportedNetworks)) {
        supportedChains.push(parseInt(chain))
      }
    }

    const platform: RunningPlatform = {
      architecture: sysinfo.Architecture,
      os: sysinfo.OSType
    }
    const consumerAddress = this.getKeyManager().getEthAddress()

    // Say once, per engine, whether runtime-metrics sampling is on and how often: "no stats on
    // my jobs" is otherwise indistinguishable from C2D_METRICS_INTERVAL_SECONDS=0.
    CORE_LOGGER.debug(
      isMetricsCollectionEnabled()
        ? `[metrics] C2D Engine ${this.getC2DConfig().hash}: sampling every ` +
            `${getMetricsIntervalSeconds()}s (C2D_METRICS_INTERVAL_SECONDS)`
        : `[metrics] C2D Engine ${this.getC2DConfig().hash}: collection DISABLED ` +
            `(C2D_METRICS_INTERVAL_SECONDS=0) — jobs and services will carry no runtimeMetrics`
    )

    if (config.enableBenchmark) {
      if (supportedChains.includes(parseInt(BASE_CHAIN_ID))) {
        this.createBenchmarkEnvironment(sysinfo, envConfig)
      } else {
        CORE_LOGGER.warn(
          `Skipping benchmark environment: Base chain (${BASE_CHAIN_ID}) is not in supportedNetworks`
        )
      }
    }

    const connectionPool = this.resolveConnectionResourcePool(
      sysinfo,
      envConfig.resources
    )

    for (let envIdx = 0; envIdx < envConfig.environments.length; envIdx++) {
      const envDef: C2DEnvironmentConfig = envConfig.environments[envIdx]

      const fees = this.processFeesForEnvironment(envDef.fees, supportedChains)
      const envResources = this.resolveEnvironmentResources(envDef, connectionPool)

      // Service duration cap. The daemon's serviceOnDemand.maxDurationSeconds is a hard
      // ceiling — an env may tighten it but never raise it, so a larger value is clamped
      // with a warning (same treatment a resource max above the pool total gets).
      const daemonServiceCap = this.getMaxServiceDuration()
      const { maxServiceDuration: envServiceCap } = envDef
      if (envServiceCap !== undefined && envServiceCap > daemonServiceCap) {
        CORE_LOGGER.warn(
          `Environment "${envDef.description || envDef.id || 'unknown'}": ` +
            `maxServiceDuration (${envServiceCap}) is greater than the daemon's ` +
            `serviceOnDemand.maxDurationSeconds (${daemonServiceCap}) — clamping to ` +
            `${daemonServiceCap}. An environment can only lower the daemon cap.`
        )
      }
      const maxServiceDuration = Math.min(
        envServiceCap ?? daemonServiceCap,
        daemonServiceCap
      )

      // Service floor. Mirror image of the cap: the daemon's serviceOnDemand.minDurationSeconds
      // is a hard floor an env may raise but not undercut, so a smaller per-env value is clamped
      // up with a warning. Absent, an env falls back to its own minJobDuration, which is what
      // services were already billed at — so an unconfigured node is unchanged.
      const daemonServiceFloor = this.getMinServiceDuration()
      const { minServiceDuration: envServiceFloor } = envDef
      if (envServiceFloor !== undefined && envServiceFloor < daemonServiceFloor) {
        CORE_LOGGER.warn(
          `Environment "${envDef.description || envDef.id || 'unknown'}": ` +
            `minServiceDuration (${envServiceFloor}) is below the daemon's ` +
            `serviceOnDemand.minDurationSeconds (${daemonServiceFloor}) — raising to ` +
            `${daemonServiceFloor}. An environment can only raise the daemon floor.`
        )
      }
      const minServiceDuration = Math.max(
        envServiceFloor ?? envDef.minJobDuration ?? 0,
        daemonServiceFloor
      )
      // Fatal, unlike the clamps above: those correct a value into a working range, whereas an
      // empty range leaves the env permanently unusable for services — every SERVICE_START would
      // 400. Refuse to boot rather than advertise an environment that can never be booked.
      if (minServiceDuration > maxServiceDuration) {
        const envName = envDef.description || envDef.id || 'unknown'
        const message =
          `Environment "${envName}": minServiceDuration (${minServiceDuration}) exceeds ` +
          `maxServiceDuration (${maxServiceDuration}) — no service duration can satisfy both, so ` +
          `every SERVICE_START would be rejected. Fix the environment's minServiceDuration / ` +
          `maxServiceDuration, or the daemon's serviceOnDemand.minDurationSeconds / ` +
          `maxDurationSeconds.`
        CORE_LOGGER.error(message)
        throw new Error(message)
      }

      const env: ComputeEnvironment = {
        id: '',
        runningJobs: 0,
        consumerAddress,
        platform,
        access: envDef.access || { addresses: [], accessLists: null },
        fees,
        resources: envResources,
        queuedJobs: 0,
        queuedFreeJobs: 0,
        queMaxWaitTime: 0,
        queMaxWaitTimeFree: 0,
        runMaxWaitTime: 0,
        runMaxWaitTimeFree: 0,
        enableNetwork: envDef.enableNetwork,
        features: {
          computeJobs: envDef.features?.computeJobs ?? true,
          services: envDef.features?.services ?? true,
          // Enabled unless the operator set it to false. Advertised to clients through the
          // features spread in getComputeEnvironments (same as computeJobs/services).
          serviceCache: envDef.features?.serviceCache ?? true
        },
        // Always advertised, even where features.services is false, because they state what
        // SERVICE_START would enforce — clients gate on features.services, not on absence.
        minServiceDuration,
        maxServiceDuration
      }

      if (envDef.storageExpiry !== undefined) env.storageExpiry = envDef.storageExpiry
      if (envDef.minJobDuration !== undefined) env.minJobDuration = envDef.minJobDuration
      if (envDef.maxJobDuration !== undefined) env.maxJobDuration = envDef.maxJobDuration
      if (envDef.maxJobs !== undefined) env.maxJobs = envDef.maxJobs
      if (envDef.buildTimeoutSeconds !== undefined)
        env.buildTimeoutSeconds = envDef.buildTimeoutSeconds
      if (envDef.description !== undefined) env.description = envDef.description

      // Free tier config for this environment
      if (envDef.free) {
        env.free = {
          access: envDef.free.access || { addresses: [], accessLists: null }
        }
        if (envDef.free.storageExpiry !== undefined)
          env.free.storageExpiry = envDef.free.storageExpiry
        if (envDef.free.minJobDuration !== undefined)
          env.free.minJobDuration = envDef.free.minJobDuration
        if (envDef.free.maxJobDuration !== undefined)
          env.free.maxJobDuration = envDef.free.maxJobDuration
        if (envDef.free.maxJobs !== undefined) env.free.maxJobs = envDef.free.maxJobs
        if (envDef.free.allowImageBuild !== undefined)
          env.free.allowImageBuild = envDef.free.allowImageBuild
        if (envDef.free.buildTimeoutSeconds !== undefined)
          env.free.buildTimeoutSeconds = envDef.free.buildTimeoutSeconds
        // Resolve free resource refs → full ComputeResource[] using the same connection pool.
        if (envDef.free.resources) {
          env.free.resources = this.resolveEnvironmentResources(
            { resources: envDef.free.resources } as C2DEnvironmentConfig,
            connectionPool
          )
        }
      }

      const envIdSuffix = envDef.id || String(envIdx)
      env.id =
        this.getC2DConfig().hash +
        '-' +
        create256Hash(JSON.stringify(env.fees) + envIdSuffix)

      this.envs.push(env)
      CORE_LOGGER.info(
        `Engine ${this.getC2DConfig().hash}: created environment ${env.id} (index=${envIdx}, resources=${envResources.map((r) => r.id).join(',')})`
      )
    }

    // CPU affinity: all environments share the same core pool — the configured cpuList
    // when present, otherwise the full physical core range.
    // allocateCpus() dynamically assigns free cores per job across all envs.
    const physicalCpuCount = this.physicalLimits.get('cpu') || 0
    const allCores =
      this.configuredCpuList ?? Array.from({ length: physicalCpuCount }, (_, i) => i)
    for (const env of this.envs) {
      const cpuRes = this.getResource(env.resources ?? [], 'cpu')
      if (cpuRes && cpuRes.total > 0) {
        // Each env gets its own copy: the pool array must never alias
        // this.configuredCpuList (or another env's pool), so a mutation of one can't
        // corrupt the others.
        this.envCpuCoresMap.set(env.id, [...allCores])
        CORE_LOGGER.debug(
          `CPU affinity: environment ${env.id} shares pool of ${allCores.length} cores${
            this.configuredCpuList
              ? ` (restricted by cpuList to [${allCores.join(',')}])`
              : ''
          }`
        )
      }
    }

    // Rebuild CPU allocations from running containers (handles node restart)
    await this.rebuildCpuAllocations()
    await this.rebuildServiceCpuAllocations()

    // Re-seed the in-memory allocated-host-port set from running service jobs (handles node
    // restart). Host-wide (all clusters) so a reservation held by a daemon that was removed from
    // config is still honored for its paid window — see seedAllocatedPorts. Idempotent, so it is
    // harmless that each engine runs it at boot.
    await seedAllocatedPorts(this.db).catch((e) => {
      CORE_LOGGER.error(`Could not seed allocated service ports: ${e.message}`)
    })

    // (re)starting: clear the stopped flag so the loop can schedule again
    this.stopped = false

    // only now set the timer
    if (!this.cronTimer) {
      this.setNewTimer()
    }
    this.startCrons()
  }

  public startCrons() {
    if (!this.docker) {
      CORE_LOGGER.debug('Docker not available, skipping crons')
      return
    }

    // Heartbeat the DB rows of every service lifecycle lock this instance holds, so a
    // multi-minute image pull/build isn't stolen as a stale lock by another process.
    if (!this.serviceLockHeartbeatTimer) {
      this.serviceLockHeartbeatTimer = setInterval(() => {
        if (this.serviceOpsInFlight.size === 0) return
        this.db.refreshServiceLocks(this.serviceLockHolderId).catch((e) => {
          CORE_LOGGER.error(`service lock heartbeat failed: ${e.message}`)
        })
      }, SERVICE_LOCK_HEARTBEAT_MS)
    }

    // Start image cleanup timer
    if (this.cleanupInterval) {
      if (this.imageCleanupTimer) {
        return // Already running
      }
      // Run initial cleanup after a short delay
      setTimeout(() => {
        this.cleanupOldImages().catch((e) => {
          CORE_LOGGER.error(`Initial image cleanup failed: ${e.message}`)
        })
      }, 60000) // Wait 1 minute after start

      // Set up periodic cleanup
      this.imageCleanupTimer = setInterval(() => {
        this.cleanupOldImages().catch((e) => {
          CORE_LOGGER.error(`Periodic image cleanup failed: ${e.message}`)
        })
      }, this.cleanupInterval * 1000)

      CORE_LOGGER.info(
        `Image cleanup timer started (interval: ${this.cleanupInterval / 60} minutes)`
      )
    }
    // start payments cron
    if (this.paymentClaimInterval) {
      if (this.paymentClaimTimer) {
        return // Already running
      }

      // Run initial cleanup after a short delay
      setTimeout(() => {
        this.claimPayments().catch((e) => {
          CORE_LOGGER.error(`Initial payments claim failed: ${e.message}`)
        })
      }, 60000) // Wait 1 minute after start

      // Set up periodic cleanup
      this.paymentClaimTimer = setInterval(() => {
        this.claimPayments().catch((e) => {
          CORE_LOGGER.error(`Periodic payments claim failed: ${e.message}`)
        })
      }, this.paymentClaimInterval * 1000)

      CORE_LOGGER.info(
        `Payments claim timer started (interval: ${this.paymentClaimInterval / 60} minutes)`
      )
    }
    // scan db updater cron
    if (this.scanImageDBUpdateInterval) {
      if (this.scanDBUpdateTimer) {
        return // Already running
      }

      // Run initial db cache
      setTimeout(() => {
        this.scanDBUpdate().catch((e) => {
          CORE_LOGGER.error(`scan DB Update Initial failed: ${e.message}`)
        })
      }, 30000) // Wait 30 seconds

      // Set up periodic cleanup
      this.scanDBUpdateTimer = setInterval(() => {
        this.scanDBUpdate().catch((e) => {
          CORE_LOGGER.error(`Periodic scan DB update failed: ${e.message}`)
        })
      }, this.scanImageDBUpdateInterval * 1000)

      CORE_LOGGER.info(
        `scan DB update timer started (interval: ${this.scanImageDBUpdateInterval / 60} minutes)`
      )
    }
  }

  public override async stop(): Promise<void> {
    // Mark stopped FIRST so the in-flight loop's finally won't reschedule and a queued timer
    // becomes a no-op. This keeps a stopped engine from racing a freshly-started one on the
    // same shared DB (which caused the same job to be processed twice).
    this.stopped = true
    // Clear the timer and reset the flag
    if (this.cronTimer) {
      clearTimeout(this.cronTimer)
      this.cronTimer = null
    }
    // Drain a currently-running InternalLoop pass so it fully completes before we return,
    // so the caller (e.g. addC2DEngines / tearDownAll) can start a new engine knowing the old
    // one is quiescent.
    if (this.internalLoopPromise) {
      await this.internalLoopPromise.catch(() => {})
      this.internalLoopPromise = null
    }
    if (this.serviceDiskChecksInFlight?.size > 0) {
      await Promise.allSettled([...this.serviceDiskChecksInFlight.values()])
      this.serviceDiskChecksInFlight.clear()
    }
    // Drain any in-flight service lifecycle ops — start pipelines launched by the loop
    // AND handler-driven stopService/restartService calls — so none continue (and touch
    // escrow/Docker on the shared DB) after the engine is considered stopped.
    if (this.serviceOpPromises.size > 0) {
      await Promise.allSettled([...this.serviceOpPromises])
      this.serviceOpPromises.clear()
    }
    // Background readiness probes write to the same DB; let them settle too. The optional chain
    // covers engines built without the constructor (e.g. test doubles).
    if (this.serviceProbesInFlight?.size > 0) {
      await Promise.allSettled([...this.serviceProbesInFlight.values()])
      this.serviceProbesInFlight.clear()
    }
    // A late Caddy load must not overwrite the next engine's config
    await this.tlsSync
    this.isInternalLoopRunning = false
    // Release any GPU metrics backends (e.g. nvmlShutdown). Best-effort, never throws; the
    // optional chain also covers engines built without the constructor (e.g. test doubles).
    this.gpuMetrics?.dispose()
    // Stop image cleanup timer
    if (this.imageCleanupTimer) {
      clearInterval(this.imageCleanupTimer)
      this.imageCleanupTimer = null
      CORE_LOGGER.debug('Image cleanup timer stopped')
    }
    if (this.paymentClaimTimer) {
      clearInterval(this.paymentClaimTimer)
      this.paymentClaimTimer = null
      CORE_LOGGER.debug('Payment claim timer stopped')
    }
    if (this.serviceLockHeartbeatTimer) {
      clearInterval(this.serviceLockHeartbeatTimer)
      this.serviceLockHeartbeatTimer = null
    }
  }

  public async updateImageUsage(image: string): Promise<void> {
    try {
      await this.db.updateImage(image)
    } catch (e) {
      CORE_LOGGER.error(`Failed to update image usage for ${image}: ${e.message}`)
    }
  }

  private async claimPayments(): Promise<void> {
    const currentTimestamp = BigInt(Math.floor(Date.now() / 1000))
    const envs: string[] = []
    const envsChains: string[] = []
    // Group jobs by operation type and chain for batch processing
    const jobsToClaim: Array<{
      job: DBComputeJob
      cost: number
      proof: string
    }> = []
    const jobsToCancel: DBComputeJob[] = []
    const jobsWithoutLock: DBComputeJob[] = []

    for (const env of this.envs) {
      envs.push(env.id)
      for (const chain in env.fees) {
        if (!envsChains.includes(chain)) envsChains.push(chain)
      }
    }

    // get all jobs that needs to be paid
    const jobs = await this.db.getJobsByStatus(envs, [
      C2DStatusNumber.AlgorithmFailed,
      C2DStatusNumber.DiskQuotaExceeded,
      C2DStatusNumber.ResultsFetchFailed,
      C2DStatusNumber.ResultsUploadFailed,
      C2DStatusNumber.JobSettle
    ])
    CORE_LOGGER.debug(`ClaimPayments: got ${jobs.length} jobs to check`)
    if (jobs.length > 0) {
      const providerAddress = this.getKeyManager().getEthAddress()
      const chains: Set<number> = new Set()
      // get all unique chains
      for (const job of jobs) {
        if (job.payment && job.payment.token) {
          chains.add(job.payment.chainId)
        }
      }

      // Get all locks for all chains
      const locks: any[] = []
      for (const chain of chains) {
        try {
          const contractLocks = await this.escrow.getLocks(
            chain,
            ZeroAddress,
            ZeroAddress,
            providerAddress
          )
          if (contractLocks) {
            locks.push(...contractLocks)
          }
        } catch (e) {
          CORE_LOGGER.error(`Failed to get locks for chain ${chain}: ${e.message}`)
        }
      }

      // Process each job to determine what operation is needed
      let duration
      for (const job of jobs) {
        // Calculate algo duration
        duration = parseFloat(job.algoStopTimestamp) - parseFloat(job.algoStartTimestamp)
        duration += this.getValidBuildDurationSeconds(job)

        // Free jobs or jobs without payment info - mark as finished
        if (job.isFree || !job.payment) {
          jobsWithoutLock.push(job)
          continue
        }

        // Find matching lock
        const lock = locks.find(
          (lock) => BigInt(lock.jobId.toString()) === BigInt(job.jobIdHash)
        )

        if (!lock) {
          // No lock found, mark as finished
          jobsWithoutLock.push(job)
          continue
        }

        // Check if lock is expired
        const lockExpiry = BigInt(lock.expiry.toString())
        if (currentTimestamp > lockExpiry) {
          // Lock expired, cancel it
          jobsToCancel.push(job)
          continue
        }

        // Get environment to calculate cost
        const env = await this.getComputeEnvironment(job.payment.chainId, job.environment)

        if (!env) {
          CORE_LOGGER.warn(
            `Environment not found for job ${job.jobId}, skipping payment claim`
          )
          continue
        }

        let minDuration = Math.abs(duration)
        if (minDuration > job.maxJobDuration) {
          minDuration = job.maxJobDuration
        }
        if (
          `minJobDuration` in env &&
          env.minJobDuration &&
          minDuration < env.minJobDuration
        ) {
          minDuration = env.minJobDuration
        }

        if (minDuration > 0) {
          // We need to claim payment
          const fee = env.fees?.[job.payment.chainId]?.find(
            (fee) => fee.feeToken === job.payment.token
          )

          if (!fee) {
            CORE_LOGGER.warn(
              `Fee not found for job ${job.jobId}, token ${job.payment.token}, skipping`
            )
            continue
          }

          const cost = this.getTotalCostOfJob(job.resources, minDuration, fee)
          // INVARIANT: the claim proof MUST use the default (metrics-free) omit shape so it
          // stays deterministic. Never pass { includeMetrics: true } here — runtimeMetrics is
          // volatile and would make the signed proof unstable.
          const proof = JSON.stringify(omitDBComputeFieldsFromComputeJob(job))
          jobsToClaim.push({ job, cost, proof })
        } else {
          // No payment due, cancel the lock
          jobsToCancel.push(job)
        }
      }

      // Batch process claims by chain
      const claimsByChain = new Map<
        number,
        Array<{ job: DBComputeJob; cost: number; proof: string }>
      >()
      for (const claim of jobsToClaim) {
        const { chainId } = claim.job.payment!
        if (!claimsByChain.has(chainId)) {
          claimsByChain.set(chainId, [])
        }
        claimsByChain.get(chainId)!.push(claim)
      }

      // Process batch claims
      for (const [chainId, claims] of claimsByChain.entries()) {
        if (claims.length === 0) continue

        try {
          const jobs = claims.map((c) => c.job)
          const tokens = jobs.map((j) => j.payment!.token)
          const payers = jobs.map((j) => j.owner)
          const amounts = claims.map((c) => c.cost)
          const proofs = claims.map((c) => c.proof)
          // Per-job subsidy overrides. An explicit user list ([] or non-empty) was frozen onto the
          // job at request time and is passed through unchanged; `undefined`/null here means the
          // user opted out, so the escrow falls back to the node config read live at claim time.
          const subsidyOverrides = jobs.map((j) => j.payment!.subsidyProviders ?? null)

          const txId = await this.escrow.claimLocks(
            chainId,
            jobs.map((j) => j.jobId),
            tokens,
            payers,
            amounts,
            proofs,
            JobType.COMPUTE,
            subsidyOverrides
          )
          if (txId) {
            // Update all jobs with the transaction ID
            for (const claim of claims) {
              if (claim.job.payment) {
                claim.job.payment.claimTx = txId
                claim.job.payment.cost = claim.cost
              }
              claim.job.status = C2DStatusNumber.JobFinished
              claim.job.statusText = C2DStatusText.JobFinished
              await this.db.updateJob(claim.job)
            }
            CORE_LOGGER.info(
              `Claimed ${claims.length} locks on chain ${chainId} (tx ${txId})`
            )
          }
        } catch (e) {
          CORE_LOGGER.error(
            `Failed to batch claim locks for chain ${chainId}: ${e.message}, falling back to one by one`
          )
          // Fallback to individual processing on batch failure
          for (const claim of claims) {
            try {
              const txId = await this.escrow.claimLock(
                chainId,
                claim.job.jobId,
                claim.job.payment!.token,
                claim.job.owner,
                claim.cost,
                claim.proof,
                JobType.COMPUTE,
                claim.job.payment!.subsidyProviders ?? null,
                // Mirror the lock: only a sentinel lock skips the claim. A real lock whose claim
                // cost rounds to 0 is still claimed (releases it), never stranded on-chain.
                claim.job.payment!.lockTx
              )
              if (txId) {
                if (claim.job.payment) {
                  claim.job.payment.claimTx = txId
                  claim.job.payment.cost = claim.cost
                }
                claim.job.status = C2DStatusNumber.JobFinished
                claim.job.statusText = C2DStatusText.JobFinished
                await this.db.updateJob(claim.job)
              }
            } catch (err) {
              CORE_LOGGER.error(
                `Failed to claim lock for job ${claim.job.jobId}: ${err.message}`
              )
            }
          }
        }
      }

      // Batch process cancellations by chain
      const cancellationsByChain = new Map<number, DBComputeJob[]>()
      for (const job of jobsToCancel) {
        const { chainId } = job.payment!
        if (!cancellationsByChain.has(chainId)) {
          cancellationsByChain.set(chainId, [])
        }
        cancellationsByChain.get(chainId)!.push(job)
      }

      // Process batch cancellations
      for (const [chainId, jobsToCancelBatch] of cancellationsByChain.entries()) {
        if (jobsToCancelBatch.length === 0) continue

        try {
          const jobIds = jobsToCancelBatch.map((j) => j.jobId)
          const tokens = jobsToCancelBatch.map((j) => j.payment!.token)
          const payers = jobsToCancelBatch.map((j) => j.owner)

          const txId = await this.escrow.cancelExpiredLocks(
            chainId,
            jobIds,
            tokens,
            payers
          )

          if (txId) {
            // Update all jobs
            for (const job of jobsToCancelBatch) {
              if (job.payment) job.payment.cancelTx = txId
              job.status = C2DStatusNumber.JobFinished
              job.statusText = C2DStatusText.JobFinished
              await this.db.updateJob(job)
            }
            CORE_LOGGER.info(
              `Cancelled ${jobsToCancelBatch.length} expired locks on chain ${chainId} (tx ${txId})`
            )
          }
        } catch (e) {
          CORE_LOGGER.error(
            `Failed to batch cancel locks for chain ${chainId}: ${e.message}, falling back to one by one`
          )
          // Fallback to individual processing on batch failure
          for (const job of jobsToCancelBatch) {
            try {
              const txId = await this.escrow.cancelExpiredLock(
                chainId,
                job.jobId,
                job.payment!.token,
                job.owner
              )
              if (txId) {
                if (job.payment) job.payment.cancelTx = txId
                job.status = C2DStatusNumber.JobFinished
                job.statusText = C2DStatusText.JobFinished
                await this.db.updateJob(job)
              }
            } catch (err) {
              CORE_LOGGER.error(
                `Failed to cancel lock for job ${job.jobId}: ${err.message}`
              )
            }
          }
        }
      }

      // Mark jobs without locks as finished
      for (const job of jobsWithoutLock) {
        job.status = C2DStatusNumber.JobFinished
        job.statusText = C2DStatusText.JobFinished
        if (job.payment) {
          // A zero-amount paid job never created an on-chain lock (lockTx is the 0xempty
          // sentinel), so getLocks found nothing — that is expected, not an anomaly. Record the
          // claim as 0xempty too, rather than the "nolock" marker used for genuinely orphaned jobs.
          const emptyTx = isZeroPaymentTx(job.payment.lockTx)
          job.payment.cancelTx = emptyTx ? ZERO_PAYMENT_TX : 'nolock'
          job.payment.claimTx = emptyTx ? ZERO_PAYMENT_TX : 'nolock'
        }
        await this.db.updateJob(job)
      }
    }
    // force clean of locks without jobs
    // ideally, we should never have locks without jobs in db
    // (handled above). This means somehow that db got deleted
    for (const chain of envsChains) {
      this.cleanUpUnknownLocks(chain, currentTimestamp)
    }
  }

  private async cleanUpUnknownLocks(chain: string, currentTimestamp: bigint) {
    try {
      const nodeAddress = this.getKeyManager().getEthAddress()
      const jobIds: any[] = []
      const tokens: string[] = []
      const payer: string[] = []

      const balocks = await this.escrow.getLocks(
        parseInt(chain),
        '0x0000000000000000000000000000000000000000',
        '0x0000000000000000000000000000000000000000',
        nodeAddress
      )
      if (!balocks || balocks.length === 0) {
        // null: the lock query failed (escrow already logged it); []: nothing to clean up
        CORE_LOGGER.debug(
          balocks
            ? `No locks found on chain ${chain}, skipping orphan-lock cleanup`
            : `Skipping orphan-lock cleanup on chain ${chain} (lock query failed)`
        )
        return
      }
      for (const lock of balocks) {
        const lockExpiry = BigInt(lock.expiry.toString())
        if (currentTimestamp > lockExpiry) {
          jobIds.push(lock.jobId.toString())
          tokens.push(lock.token)
          payer.push(lock.payer)
        }
      }
      if (jobIds.length > 0) {
        try {
          const tx = await this.escrow.cancelExpiredLocks(
            parseInt(chain),
            jobIds,
            tokens,
            payer,
            false
          )
          CORE_LOGGER.info(
            `Cancelled ${jobIds.length} expired orphan locks on chain ${chain} (tx ${tx})`
          )
        } catch (e) {
          // not critical, since we will try to cancel them at next run
          CORE_LOGGER.error(`Tried to cancel some locks, errored: ${e.message}`)
        }
      }
    } catch (e) {
      CORE_LOGGER.error(
        `Error during cleanup of unknown locks on chain ${chain}: ${e.message}`
      )
    }
  }

  private async cleanupOldImages(): Promise<void> {
    if (!this.docker) return

    try {
      const oldImages = await this.db.getOldImages(this.retentionDays)
      if (oldImages.length === 0) {
        CORE_LOGGER.debug('No old images to clean up')
        return
      }

      CORE_LOGGER.debug(`Starting cleanup of ${oldImages.length} old Docker images`)
      let cleaned = 0
      let failed = 0

      for (const image of oldImages) {
        try {
          const dockerImage = this.docker.getImage(image)
          await dockerImage.remove({ force: true })
          await this.db.deleteImage(image)
          cleaned++
          CORE_LOGGER.debug(`Successfully removed old image: ${image}`)
        } catch (e) {
          failed++
          // Image might be in use (409) or already deleted (404) - log but don't throw
          const msg = `Could not remove image ${image}: ${e.message}`
          if (e?.statusCode === 404 || e?.statusCode === 409) CORE_LOGGER.debug(msg)
          else CORE_LOGGER.warn(msg)
        }
      }

      CORE_LOGGER.info(
        `Image cleanup completed: ${cleaned} removed, ${failed} failed (may be in use)`
      )
    } catch (e) {
      CORE_LOGGER.error(`Error during image cleanup: ${e.message}`)
    }
  }

  // Build the daemon-level Service-on-Demand port-discovery block (range + in-use host ports)
  // ONCE per getComputeEnvironments call. Returned undefined when this daemon has no
  // Service-on-Demand config (or it is disabled / has no reachable nodeHost), in which case the
  // field is simply omitted from the environments. `usedHostPorts` is the union of two sources:
  //   1. running service jobs' endpoint host ports (persisted, authoritative — includes every
  //      status that still holds a reservation, Starting through Stopped),
  //   2. in-memory reservations (covers the brief in-flight window after a start reserves a port
  //      but before its job endpoints are persisted).
  // Both are filtered to this daemon's hostPortRange. The DB read is intentionally host-wide
  // (ALL clusters, not just this cluster's hash) and then range-filtered: a host port is a
  // host-wide resource, and because ranges are guaranteed disjoint across active daemons
  // (assertNoOverlappingServiceHostPortRanges), everything a job holds inside THIS range belongs
  // to this daemon — INCLUDING a port still held by a paid service of a daemon that was since
  // disabled or re-ranged onto a range this daemon now owns. Scoping to clusterHash would miss
  // that stale port and advertise it as free. (The allocator's own OS-freeness check in
  // reserveSpecificHostPort / allocateHostPort is the authoritative backstop that still prevents
  // a double-bind in that transition; this only keeps the advertised snapshot honest.)
  // Best-effort snapshot: the start handler's charge-safe reservation remains the real guarantee.
  private async buildServiceOnDemandPortInfo(): Promise<
    ComputeEnvironmentServiceOnDemand | undefined
  > {
    const sod = this.getC2DConfig().connection?.serviceOnDemand
    if (!sod?.enabled || !sod.nodeHost) return undefined
    const range: [number, number] = sod.hostPortRange ?? DEFAULT_SERVICE_HOST_PORT_RANGE
    const used = new Set<number>()
    try {
      const jobs = await this.db.getRunningServiceJobs() // host-wide; range-filtered below
      // Every non-terminal job (getRunningServiceJobs excludes Expired) still holds its reservation
      // until it is finalized — same rule as seedAllocatedPorts — so the advertised snapshot and
      // the allocator's in-memory set stay aligned.
      for (const job of jobs)
        for (const ep of job.endpoints ?? [])
          if (ep.hostPort >= range[0] && ep.hostPort <= range[1]) used.add(ep.hostPort)
    } catch (e) {
      // Degrade gracefully: a DB hiccup must not fail the whole environments response. The
      // in-memory reservations below still give a partial, safe-side view.
      CORE_LOGGER.warn(
        `buildServiceOnDemandPortInfo: could not read running service jobs for ` +
          `${this.getC2DConfig().hash}: ${e?.message}`
      )
    }
    for (const port of reservedHostPortsInRange(range)) used.add(port)
    return {
      nodeHost: sod.nodeHost,
      hostPortRange: range,
      usedHostPorts: [...used].sort((a, b) => a - b),
      maxPortsPerService: MAX_SERVICE_PORTS
    }
  }

  public override async getComputeEnvironments(
    chainId?: number
  ): Promise<ComputeEnvironment[]> {
    /**
     * Returns all cluster's compute environments, filtered by a specific chainId if needed. Env's id already contains the cluster hash
     */
    if (!this.docker) return []
    // Daemon-wide, computed once and stamped identically onto every env below: ports belong to
    // the host the Docker socket runs on, not to a single environment.
    const serviceOnDemandPortInfo = await this.buildServiceOnDemandPortInfo()
    const filteredEnvs = []
    // Rebuilt fresh each call from the inUse/total this method already stamps below — read
    // by the OTel compute gauge callback (`telemetry/computeGauges.ts`), never written there.
    const resourceSnapshot: EnvResourceSnapshot = {}
    // Engine-wide queued totals, summed across envs below. Only meaningful for an unfiltered
    // (all-envs) call, so a chainId-filtered call leaves the cached engine-wide value alone
    // rather than overwriting it with a partial sum.
    let queuedTotal = 0
    let queuedFreeTotal = 0
    const secureTls = !!this.caddy?.certReady
    // const systemInfo = this.docker ? await this.docker.info() : null
    for (const env of this.envs) {
      if (!chainId || (env.fees && Object.hasOwn(env.fees, String(chainId)))) {
        const computeEnv = JSON.parse(JSON.stringify(env))
        computeEnv.features = { ...computeEnv.features, secureTls }

        // TO DO - At some point in time we need to handle multiple runtimes
        // console.log('********************************')
        // console.log(systemInfo.GenericResources)
        // console.log('********************************')
        // if (systemInfo.Runtimes) computeEnv.runtimes = systemInfo.Runtimes
        // if (systemInfo.DefaultRuntime)
        // computeEnv.defaultRuntime = systemInfo.DefaultRuntime
        const {
          totalJobs,
          totalFreeJobs,
          usedResources,
          usedFreeResources,
          queuedJobs,
          queuedFreeJobs,
          maxWaitTime,
          maxWaitTimeFree,
          maxRunningTime,
          maxRunningTimeFree
        } = await this.getUsedResources(computeEnv)
        computeEnv.runningJobs = totalJobs
        computeEnv.runningfreeJobs = totalFreeJobs
        computeEnv.queuedJobs = queuedJobs
        computeEnv.queuedFreeJobs = queuedFreeJobs
        if (typeof queuedJobs === 'number') queuedTotal += queuedJobs
        if (typeof queuedFreeJobs === 'number') queuedFreeTotal += queuedFreeJobs
        computeEnv.queMaxWaitTime = maxWaitTime
        computeEnv.queMaxWaitTimeFree = maxWaitTimeFree
        computeEnv.runMaxWaitTime = maxRunningTime
        computeEnv.runMaxWaitTimeFree = maxRunningTimeFree
        if (computeEnv.resources) {
          for (let i = 0; i < computeEnv.resources.length; i++) {
            if (computeEnv.resources[i].id in usedResources)
              computeEnv.resources[i].inUse = usedResources[computeEnv.resources[i].id]
            else computeEnv.resources[i].inUse = 0
          }
        }
        if (computeEnv.free && computeEnv.free.resources) {
          for (let i = 0; i < computeEnv.free.resources.length; i++) {
            if (computeEnv.free.resources[i].id in usedFreeResources)
              computeEnv.free.resources[i].inUse =
                usedFreeResources[computeEnv.free.resources[i].id]
            else computeEnv.free.resources[i].inUse = 0
          }
        }

        // Telemetry-only: never let a snapshot-shaping bug affect the response above.
        try {
          const perEnv: Record<string, { total: number; inUse: number }> = {}
          for (const r of computeEnv.resources ?? []) {
            perEnv[r.id] = { total: r.total ?? 0, inUse: r.inUse ?? 0 }
          }
          resourceSnapshot[computeEnv.id] = perEnv
          // Free-tier resources share the same resource ids (cpu/ram/disk/gpu…) as the paid
          // pool but are a distinct pool, so they get a distinct snapshot key rather than
          // overwriting the paid entry above.
          if (computeEnv.free?.resources) {
            const perFreeEnv: Record<string, { total: number; inUse: number }> = {}
            for (const r of computeEnv.free.resources) {
              perFreeEnv[r.id] = { total: r.total ?? 0, inUse: r.inUse ?? 0 }
            }
            resourceSnapshot[`${computeEnv.id}:free`] = perFreeEnv
          }
        } catch (e) {
          CORE_LOGGER.throttled(
            `metrics:env-snapshot:${computeEnv?.id}`,
            'warn',
            `[metrics] env resource snapshot failed for ${computeEnv?.id}: ${e?.message}`
          )
        }

        // Stamp the daemon-level port-discovery block. Each env gets its own copy so a later
        // consumer mutating one env's block cannot bleed into another's.
        if (serviceOnDemandPortInfo)
          computeEnv.serviceOnDemand = {
            ...serviceOnDemandPortInfo,
            hostPortRange: [...serviceOnDemandPortInfo.hostPortRange],
            usedHostPorts: [...serviceOnDemandPortInfo.usedHostPorts]
          }

        filteredEnvs.push(computeEnv)
      }
    }

    // Unfiltered calls see every env, so they are authoritative and replace the snapshot
    // wholesale (dropping envs that no longer exist). A chainId-filtered call only sees that
    // chain's envs, so it must merge — refreshing its own entries without clobbering the
    // engine-wide picture other chains contributed. Queued totals are engine-wide, so they
    // are only trusted from an unfiltered call.
    if (!chainId) {
      this.envResourceSnapshot = resourceSnapshot
      this.lastQueuedTotals = { queued: queuedTotal, queuedFree: queuedFreeTotal }
    } else {
      this.envResourceSnapshot = {
        ...(this.envResourceSnapshot ?? {}),
        ...resourceSnapshot
      }
    }
    return filteredEnvs
  }

  private parseImage(image: string) {
    let registry = C2DEngineDocker.DEFAULT_DOCKER_REGISTRY
    let name = image
    let ref = 'latest'

    const atIdx = name.indexOf('@')
    const colonIdx = name.lastIndexOf(':')

    if (atIdx !== -1) {
      ref = name.slice(atIdx + 1)
      name = name.slice(0, atIdx)
    } else if (colonIdx !== -1 && !name.slice(colonIdx).includes('/')) {
      ref = name.slice(colonIdx + 1)
      name = name.slice(0, colonIdx)
    }

    const firstSlash = name.indexOf('/')
    if (firstSlash !== -1) {
      const potential = name.slice(0, firstSlash)
      // Docker's own domain detection (distribution/reference `splitDockerDomain`): the first
      // path segment is a REGISTRY host (not part of a Docker Hub repo name) when it contains a
      // '.' or ':', OR it equals 'localhost', OR it carries an uppercase letter. Matching this
      // exactly is a security requirement, not a nicety: `checkRegistryAllowList` must classify
      // the image the same way `docker.pull` will resolve it. If we only looked for '.'/':' then
      // `localhost/x` or `MyReg/x` would be treated as Docker Hub and sail past a Hub-only
      // allow-list, yet Docker would pull them from the local/`MyReg` registry instead.
      const isRegistryHost =
        potential.includes('.') ||
        potential.includes(':') ||
        potential === 'localhost' ||
        potential !== potential.toLowerCase()
      if (isRegistryHost) {
        const isLocalhost =
          potential === 'localhost' || potential.startsWith('localhost:')
        registry = isLocalhost ? `http://${potential}` : `https://${potential}`
        name = name.slice(firstSlash + 1)
      }
    }

    if (registry === C2DEngineDocker.DEFAULT_DOCKER_REGISTRY && !name.includes('/')) {
      name = `library/${name}`
    }

    return { registry, name, ref }
  }

  // ON-18: well-known registries serve their bearer-token endpoint on a DIFFERENT host than the
  // registry itself, so a private pull from them needs the operator's credentials sent to that
  // separate realm host. This fixed built-in list maps a registry host to the token-realm
  // host(s) trusted to receive those credentials, so authenticated Docker Hub / GitLab pulls keep
  // working without the operator having to configure anything. Operators add their own via
  // ALLOWED_DOCKER_REGISTRY_REALMS, which is kept SEPARATE from ALLOWED_DOCKER_REGISTRIES so that
  // trusting a token realm never turns on registry allow-list mode.
  private static readonly KNOWN_REGISTRY_REALM_HOSTS: Record<string, string[]> = {
    'registry-1.docker.io': ['auth.docker.io'],
    'index.docker.io': ['auth.docker.io'],
    'docker.io': ['auth.docker.io'],
    'registry.gitlab.com': ['gitlab.com']
  }

  // ON-18: extract the host portion of a parsed registry URL (e.g. "ghcr.io" from
  // "https://ghcr.io"). Falls back to the raw string if it is not a parseable URL.
  // Normalize a host for comparison: lowercase and strip a trailing dot. `URL.host`
  // already lowercases the hostname and drops the scheme's default port (:443/:80), so
  // operator allow-list entries are run through the same normalization.
  private normalizeRegistryHost(host: string): string {
    return (host || '').trim().toLowerCase().replace(/\.$/, '')
  }

  private getRegistryHost(registry: string): string {
    try {
      return this.normalizeRegistryHost(new URL(registry).host)
    } catch {
      return this.normalizeRegistryHost(registry)
    }
  }

  // ON-18: when ALLOWED_DOCKER_REGISTRIES is set (non-empty), reject images whose parsed
  // registry host is not listed, BEFORE any outbound request. Returns a rejection
  // ValidateParams when the registry is not allowed, or null when it is allowed / the
  // allow-list is disabled (empty = current behaviour, non-breaking).
  private checkRegistryAllowList(registry: string): ValidateParams | null {
    const allowedRegistries = (this.getConfig()?.allowedDockerRegistries || []).map(
      (entry) => this.normalizeRegistryHost(entry)
    )
    if (allowedRegistries.length === 0) return null
    const host = this.getRegistryHost(registry)
    if (!allowedRegistries.includes(host)) {
      CORE_LOGGER.warn(
        `Rejecting image from registry host "${host}": not in ALLOWED_DOCKER_REGISTRIES`
      )
      return {
        valid: false,
        status: 400,
        reason: 'Image registry is not in the allowed registries list'
      }
    }
    return null
  }

  public async getDockerManifest(
    image: string,
    encryptedDockerRegistryAuth?: string
  ): Promise<any> {
    const { registry, name, ref } = this.parseImage(image)
    const url = `${registry}/v2/${name}/manifests/${ref}`

    // Use user provided registry auth or get it from the config
    let dockerRegistryAuth: dockerRegistryAuth | null = null
    if (encryptedDockerRegistryAuth) {
      const decryptedDockerRegistryAuth = await this.keyManager.decrypt(
        Uint8Array.from(Buffer.from(encryptedDockerRegistryAuth, 'hex')),
        EncryptMethod.ECIES
      )
      dockerRegistryAuth = JSON.parse(decryptedDockerRegistryAuth.toString())
    } else {
      dockerRegistryAuth = this.getDockerRegistryAuth(registry)
    }

    let headers: Record<string, string> = {
      Accept:
        'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json'
    }

    // If we have auth credentials, add Basic auth header to initial request
    if (dockerRegistryAuth) {
      // Use auth string if available, otherwise encode username:password
      const authString = dockerRegistryAuth.auth
        ? dockerRegistryAuth.auth
        : Buffer.from(
            `${dockerRegistryAuth.username}:${dockerRegistryAuth.password}`
          ).toString('base64')
      headers.Authorization = `Basic ${authString}`
      CORE_LOGGER.debug(
        `Using docker registry auth for ${registry} to get manifest for image ${image}`
      )
    }

    // Synchronous guard: reject IP literals and localhost names in the registry URL
    // up front before any connection is attempted.
    const registryUrlSsrfErr = checkUrlHost(url, this.config)
    if (registryUrlSsrfErr) {
      throw new Error(`Registry URL is not reachable: ${registryUrlSsrfErr}`)
    }
    const safeDispatcher = getSafeDispatcher(this.config)
    let response = await fetchHeadersTimeout(
      url,
      { headers, dispatcher: safeDispatcher },
      30000
    )

    if (response.status === 401) {
      const match = (response.headers.get('www-authenticate') || '').match(
        /Bearer realm="([^"]+)",service="([^"]+)"/
      )
      if (match) {
        // Guard against a malicious registry directing us to fetch an internal URL
        // via the www-authenticate realm field.
        const realmSsrfErr = checkUrlHost(match[1], this.config)
        if (realmSsrfErr) {
          CORE_LOGGER.warn(
            `getDockerManifest: rejecting www-authenticate realm ${match[1]} for ${image}: ${realmSsrfErr}`
          )
          throw new Error(`Registry token endpoint is not reachable: ${realmSsrfErr}`)
        }
        const tokenUrl = new URL(match[1])

        // ON-18: never forward the operator's Basic registry credentials to a token-endpoint
        // (`www-authenticate` realm) host the registry does not own. A malicious/misconfigured
        // registry can point `realm` at an arbitrary host to harvest those credentials.
        // Standard registries legitimately serve the token endpoint on a DIFFERENT host than
        // the registry (Docker Hub: registry-1.docker.io -> auth.docker.io; GitLab:
        // registry.gitlab.com -> gitlab.com). Those well-known realm hosts are trusted via the
        // built-in KNOWN_REGISTRY_REALM_HOSTS map (so authenticated pulls from them work), and an
        // operator can trust additional realm hosts via ALLOWED_DOCKER_REGISTRY_REALMS — kept
        // SEPARATE from ALLOWED_DOCKER_REGISTRIES so trusting a realm does not enable allow-list
        // mode. When the realm host is not trusted the token is fetched ANONYMOUSLY (public pulls
        // keep working, credentials are never leaked). Credentials are sent only over https.
        const registryHost = this.getRegistryHost(registry)
        const realmHost = this.normalizeRegistryHost(tokenUrl.host)
        const allowedRegistries = (this.getConfig()?.allowedDockerRegistries || []).map(
          (entry) => this.normalizeRegistryHost(entry)
        )
        const knownRealmHosts =
          C2DEngineDocker.KNOWN_REGISTRY_REALM_HOSTS[registryHost] || []
        const extraRealmHosts = (this.getConfig()?.allowedDockerRegistryRealms || []).map(
          (entry) => this.normalizeRegistryHost(entry)
        )
        const realmTrusted =
          realmHost === registryHost ||
          knownRealmHosts.includes(realmHost) ||
          extraRealmHosts.includes(realmHost) ||
          allowedRegistries.includes(realmHost)

        tokenUrl.searchParams.set('service', match[2])
        tokenUrl.searchParams.set('scope', `repository:${name}:pull`)

        // Attach Basic auth to the token request only when the realm host is trusted and the
        // realm is https. `redirect: 'error'` prevents the credential header from following a
        // redirect off the vetted host.
        const tokenHeaders: Record<string, string> = {}
        let tokenRedirect: 'follow' | 'error' = 'follow'
        if (dockerRegistryAuth) {
          if (realmTrusted && tokenUrl.protocol === 'https:') {
            const authString = dockerRegistryAuth.auth
              ? dockerRegistryAuth.auth
              : Buffer.from(
                  `${dockerRegistryAuth.username}:${dockerRegistryAuth.password}`
                ).toString('base64')
            tokenHeaders.Authorization = `Basic ${authString}`
            tokenRedirect = 'error'
          } else {
            CORE_LOGGER.warn(
              `Not forwarding registry credentials to token realm host "${realmHost}" (registry host "${registryHost}", scheme "${tokenUrl.protocol}"); fetching token anonymously`
            )
          }
        }

        const tokenResp = await fetchHeadersTimeout(
          tokenUrl.toString(),
          { headers: tokenHeaders, redirect: tokenRedirect, dispatcher: safeDispatcher },
          20000
        )
        const { token } = (await tokenResp.json()) as {
          token: string
        }
        headers = { ...headers, Authorization: `Bearer ${token}` }
        response = await fetchHeadersTimeout(
          url,
          { headers, dispatcher: safeDispatcher },
          30000
        )
      }
    }

    if (!response.ok) {
      const body = await response.text()
      throw new Error(
        `Failed to get manifest: ${response.status} ${response.statusText} - ${body}`
      )
    }
    return await response.json()
  }

  /**
   * Checks the docker image by looking at local images first, then remote manifest
   * @param image name or tag
   * @param encryptedDockerRegistryAuth optional encrypted auth for remote registry
   * @param platform optional platform to validate against
   * @returns ValidateParams with valid flag and platform validation result
   */
  public async checkDockerImage(
    image: string,
    encryptedDockerRegistryAuth?: string,
    platform?: RunningPlatform
  ): Promise<ValidateParams> {
    // ON-18: enforce the opt-in registry allow-list BEFORE any local or remote lookup, so a
    // non-listed registry is rejected without issuing an outbound request.
    const { registry } = this.parseImage(image)
    const allowListError = this.checkRegistryAllowList(registry)
    if (allowListError) {
      return allowListError
    }

    // Step 1: Try to check local image first
    if (this.docker) {
      try {
        const dockerImage = this.docker.getImage(image)
        const imageInfo = await dockerImage.inspect()

        // Extract platform information from local image
        const localPlatform = {
          architecture: imageInfo.Architecture || 'amd64',
          os: imageInfo.Os || 'linux'
        }

        // Normalize architecture (amd64 -> x86_64 for compatibility)
        if (localPlatform.architecture === 'amd64') {
          localPlatform.architecture = 'x86_64'
        }

        // Validate platform if required
        const isValidPlatform = platform
          ? checkManifestPlatform(localPlatform, platform)
          : true

        if (isValidPlatform) {
          CORE_LOGGER.debug(`Image ${image} found locally and platform is valid`)
          return { valid: true }
        } else {
          CORE_LOGGER.debug(
            `Image ${image} found locally but platform mismatch: ` +
              `local=${localPlatform.architecture}/${localPlatform.os}, ` +
              `required=${platform.architecture}/${platform.os}`
          )
          return {
            valid: false,
            status: 400,
            reason:
              `Platform mismatch: image is ${localPlatform.architecture}/${localPlatform.os}, ` +
              `but environment requires ${platform.architecture}/${platform.os}`
          }
        }
      } catch (localErr: any) {
        // Image not found locally or error inspecting - fall through to remote check
        CORE_LOGGER.debug(
          `Image ${image} not found locally (${localErr.message}), checking remote registry`
        )
      }
    }

    // Step 2: Fall back to remote registry check (existing behavior)
    try {
      const manifest = await this.getDockerManifest(image, encryptedDockerRegistryAuth)

      const platforms = Array.isArray(manifest.manifests)
        ? manifest.manifests.map((entry: any) => entry.platform)
        : [manifest.platform]

      const isValidPlatform = platforms.some((entry: any) =>
        checkManifestPlatform(entry, platform)
      )

      return { valid: isValidPlatform }
    } catch (err: any) {
      // ON-18: keep the detailed upstream registry error (err.errors / err.message) in the
      // server log ONLY — never reflect it to the caller. initializeCompute is unauthenticated,
      // so an echoed upstream body would leak registry internals / act as an SSRF oracle.
      CORE_LOGGER.error(
        `Manifest for ${image} unavailable: ${errorSummary(err)}${
          err.errors?.length ? ' ' + safeStringify(err.errors, { maxLength: 500 }) : ''
        }`
      )

      return {
        valid: false,
        status: 404,
        reason: 'Image manifest could not be retrieved'
      }
    }
  }

  public override async startComputeJob(
    assets: ComputeAsset[],
    algorithm: ComputeAlgorithm,
    output: string,
    environment: string,
    owner: string,
    maxJobDuration: number,
    resources: ComputeResourceRequest[],
    payment: DBComputeJobPayment,
    jobId: string,
    metadata?: DBComputeJobMetadata,
    additionalViewers?: string[],
    queueMaxWaitTime?: number,
    encryptedDockerRegistryAuth?: string,
    outputBucketId?: string,
    buckets?: BucketMount[]
  ): Promise<ComputeJob[]> {
    if (!this.docker) return []
    // TO DO - iterate over resources and get default runtime
    const isFree: boolean = !(payment && payment.lockTx)

    validateJobMetadataSize(metadata)

    const envIdWithHash = environment && environment.indexOf('-') > -1
    const env = await this.getComputeEnvironment(
      payment && payment.chainId ? payment.chainId : null,
      envIdWithHash ? environment : null,
      environment
    )
    if (!env) {
      throw new Error(`Invalid environment ${environment}`)
    }
    // C2D - Check image, check arhitecture, etc
    const image = getAlgorithmImage(algorithm, jobId)
    // ex: node@sha256:1155995dda741e93afe4b1c6ced2d01734a6ec69865cc0997daf1f4db7259a36
    if (!image) {
      // send a 500 with the error message
      // the algorithm object carries file URLs, envs and custom data: never echo it
      throw new Error(
        `Unable to extract docker image from algorithm (documentId: ${algorithm?.documentId}, serviceId: ${algorithm?.serviceId})`
      )
    }
    let additionalDockerFiles: { [key: string]: any } = null
    if (
      algorithm.meta &&
      algorithm.meta.container &&
      algorithm.meta.container.additionalDockerFiles
    ) {
      additionalDockerFiles = JSON.parse(
        JSON.stringify(algorithm.meta.container.additionalDockerFiles)
      )
      // make sure that we don't keep them in the db structure
      algorithm.meta.container.additionalDockerFiles = null
      if (queueMaxWaitTime && queueMaxWaitTime > 0) {
        throw new Error(`additionalDockerFiles cannot be used with queued jobs`)
      }
    }
    if (
      isFree &&
      algorithm.meta.container &&
      algorithm.meta.container.dockerfile &&
      !env.free?.allowImageBuild
    ) {
      throw new Error(`Building image is not allowed for free jobs`)
    }

    const job: DBComputeJob = {
      clusterHash: this.getC2DConfig().hash,
      containerImage: image,
      owner,
      jobId,
      jobIdHash: create256Hash(jobId),
      dateCreated: String(Date.now() / 1000),
      dateFinished: null,
      status:
        queueMaxWaitTime && queueMaxWaitTime > 0
          ? C2DStatusNumber.JobQueued
          : C2DStatusNumber.JobStarted,
      statusText:
        queueMaxWaitTime && queueMaxWaitTime > 0
          ? C2DStatusText.JobQueued
          : C2DStatusText.JobStarted,
      results: [],
      algorithm,
      assets,
      maxJobDuration,
      environment,
      configlogURL: null,
      publishlogURL: null,
      algologURL: null,
      outputsURL: null,
      stopRequested: false,
      isRunning: true,
      isStarted: false,
      resources,
      isFree,
      algoStartTimestamp: '0',
      algoStopTimestamp: '0',
      payment,
      metadata,
      additionalViewers,
      terminationDetails: { exitCode: null, OOMKilled: null },
      algoDuration: 0,
      queueMaxWaitTime: queueMaxWaitTime || 0,
      encryptedDockerRegistryAuth, // we store the encrypted docker registry auth in the job
      output,
      outputBucketId,
      ...(buckets && buckets.length > 0 ? { buckets } : {}),
      buildStartTimestamp: '0',
      buildStopTimestamp: '0'
    }

    if (algorithm.meta.container && algorithm.meta.container.dockerfile) {
      // we need to build the image if job is not queued
      if (queueMaxWaitTime === 0) {
        job.status = C2DStatusNumber.BuildImage
        job.statusText = C2DStatusText.BuildImage
      }
    } else {
      // already built, we need to validate it
      const validation = await this.checkDockerImage(
        image,
        job.encryptedDockerRegistryAuth,
        env.platform
      )
      if (!validation.valid)
        throw new Error(
          `Cannot find image ${image} for ${env.platform.architecture}. Maybe it does not exist or it's build for other arhitectures.`
        )
      if (queueMaxWaitTime === 0) {
        job.status = C2DStatusNumber.PullImage
        job.statusText = C2DStatusText.PullImage
      }
    }

    if (!this.makeJobFolders(job)) {
      throw new Error('Storage failure')
    }
    // make sure we actually were able to insert on DB
    const addedId = await this.db.newJob(job)
    if (!addedId) {
      return []
    }
    if (queueMaxWaitTime === 0) {
      if (algorithm.meta.container && algorithm.meta.container.dockerfile) {
        this.buildImage(job, additionalDockerFiles)
      } else {
        this.pullImage(job)
      }
    }
    // only now set the timer
    if (!this.cronTimer) {
      this.setNewTimer()
    }
    const cjob: ComputeJob = omitDBComputeFieldsFromComputeJob(job)
    // we add cluster hash to user output
    cjob.jobId = this.getC2DConfig().hash + '-' + cjob.jobId
    // cjob.jobId = jobId
    return [cjob]
  }

  public override async stopComputeJob(
    jobId: string,
    owner: string,
    agreementId?: string
  ): Promise<ComputeJob[]> {
    const jobs = await this.db.getJob(jobId, agreementId, owner)
    if (jobs.length === 0) {
      return []
    }
    const statusResults = []
    for (const job of jobs) {
      job.stopRequested = true
      await this.db.updateJob(job)
      const res: ComputeJob = omitDBComputeFieldsFromComputeJob(job)
      statusResults.push(res)
    }

    return statusResults
  }

  protected async getResults(jobId: string): Promise<ComputeResult[]> {
    const res: ComputeResult[] = []
    let index = 0
    try {
      const logStat = statSync(
        this.getStoragePath() + '/' + jobId + '/data/logs/image.log'
      )
      if (logStat) {
        res.push({
          filename: 'image.log',
          filesize: logStat.size,
          type: 'imageLog',
          index
        })
        index = index + 1
      }
    } catch (e) {}
    try {
      const logStat = statSync(
        this.getStoragePath() + '/' + jobId + '/data/logs/configuration.log'
      )
      if (logStat) {
        res.push({
          filename: 'configuration.log',
          filesize: logStat.size,
          type: 'configurationLog',
          index
        })
        index = index + 1
      }
    } catch (e) {}
    try {
      const logStat = statSync(
        this.getStoragePath() + '/' + jobId + '/data/logs/algorithm.log'
      )
      if (logStat) {
        res.push({
          filename: 'algorithm.log',
          filesize: logStat.size,
          type: 'algorithmLog',
          index
        })
        index = index + 1
      }
    } catch (e) {}
    try {
      // Buckets have no local archive. Remote storage without upload support can
      // fall back locally, so discover its archive from disk as well.
      const jobDb = await this.db.getJob(jobId)
      if (jobDb.length < 1 || !jobDb[0].outputBucketId) {
        // Prefer new ZIP outputs, while keeping pre-upgrade jobs downloadable.
        for (const filename of ['outputs.zip', 'outputs.tar']) {
          const file = path.join(this.getStoragePath(), jobId, 'data/outputs', filename)
          if (!existsSync(file)) continue
          const outputStat = statSync(file)
          res.push({ filename, filesize: outputStat.size, type: 'output', index })
          index = index + 1
          break
        }
      }
    } catch (e) {}
    try {
      const logStat = statSync(
        this.getStoragePath() + '/' + jobId + '/data/logs/publish.log'
      )
      if (logStat) {
        res.push({
          filename: 'publish.log',
          filesize: logStat.size,
          type: 'publishLog',
          index
        })
        index = index + 1
      }
    } catch (e) {}
    return res
  }

  public override async getComputeJobStatus(
    consumerAddress?: string,
    agreementId?: string,
    jobId?: string,
    includeMetrics: boolean = false
  ): Promise<ComputeJob[]> {
    const jobs = await this.db.getJob(jobId, agreementId, consumerAddress)
    if (jobs.length === 0) {
      return []
    }
    const myHash = this.getC2DConfig().hash
    const statusResults = []
    for (const job of jobs) {
      // Report ONLY the jobs this engine owns. All docker engines share one db and db.getJob is
      // not engine-scoped, so every engine sees every engine's rows. The status handler
      // (getStatus.ts) fans this call out across getAllEngines(), so without this guard a
      // multi-engine node returns one DUPLICATE per engine for each job — and the non-owning
      // copies carry an empty results[] because getResults() below reads from THIS engine's
      // storage dir, not the owner's. Filtering here is the engine-scoping fix. A legacy row with
      // no clusterHash is kept (owner unknown) so it is never silently dropped from status.
      if (job.clusterHash && job.clusterHash !== myHash) continue
      // Runtime metrics are attached ONLY when the caller opted in AND is the verified owner
      // (or an additional viewer) — the same ownership rule getComputeJobResult enforces. The
      // handler verifies the signature for consumerAddress before setting includeMetrics.
      const isOwner =
        sameAddress(job.owner, consumerAddress) ||
        includesAddress(job.additionalViewers, consumerAddress)
      const res: ComputeJob = omitDBComputeFieldsFromComputeJob(job, {
        includeMetrics: includeMetrics && isOwner
      })
      // add results for algoLogs
      res.results = await this.getResults(job.jobId)
      // Hand clients the FULL `${clusterHash}-${jobId}` form — matching startCompute and the
      // single-job status path — so the jobId they get back is exactly the one getComputeResult
      // expects (previously this path returned the bare jobId, which getComputeResult could not
      // resolve → 500). getResults above intentionally used the bare job.jobId (storage-path key),
      // and the GET_STATUS/GET_RESULT handlers strip this prefix again before any db lookup.
      // Prefix with the job's OWN clusterHash. After the ownership filter above this equals
      // myHash for every non-legacy row; the fallback keeps legacy (clusterHash-less) rows
      // addressable under this engine's hash rather than emitting a bare `-${jobId}`.
      res.jobId = `${job.clusterHash || myHash}-${res.jobId}`
      statusResults.push(res)
    }

    return statusResults
  }

  public override async getComputeJobResult(
    consumerAddress: string,
    jobId: string,
    index: number,
    offset: number = 0
  ): Promise<{ stream: Readable; headers: any }> {
    const jobs = await this.db.getJob(jobId, null, null)
    if (jobs.length === 0 || jobs.length > 1) {
      throw new Error(`Cannot find job with id ${jobId}`)
    }
    if (
      !sameAddress(jobs[0].owner, consumerAddress) &&
      !includesAddress(jobs[0].additionalViewers, consumerAddress)
    ) {
      // consumerAddress is not the owner and not in additionalViewers
      throw new Error(
        `${consumerAddress} is not authorized to get results for job with id ${jobId}`
      )
    }
    const results = await this.getResults(jobId)
    for (const i of results) {
      if (i.index === index) {
        if (i.type === 'algorithmLog') {
          return {
            stream: createReadStream(
              this.getStoragePath() + '/' + jobId + '/data/logs/algorithm.log'
            ),
            headers: {
              'Content-Type': 'text/plain'
            }
          }
        }
        if (i.type === 'configurationLog') {
          return {
            stream: createReadStream(
              this.getStoragePath() + '/' + jobId + '/data/logs/configuration.log'
            ),
            headers: {
              'Content-Type': 'text/plain'
            }
          }
        }
        if (i.type === 'publishLog') {
          return {
            stream: createReadStream(
              this.getStoragePath() + '/' + jobId + '/data/logs/publish.log'
            ),
            headers: {
              'Content-Type': 'text/plain'
            }
          }
        }
        if (i.type === 'imageLog') {
          return {
            stream: createReadStream(
              this.getStoragePath() + '/' + jobId + '/data/logs/image.log'
            ),
            headers: {
              'Content-Type': 'text/plain'
            }
          }
        }
        if (i.type === 'output') {
          const file = path.join(this.getStoragePath(), jobId, 'data/outputs', i.filename)
          const { size } = statSync(file)
          // `offset >= size` (for offset > 0) is unsatisfiable per RFC 7233; rejecting it here
          // also prevents a malformed `bytes <offset>-<size-1>/<size>` when offset === size.
          // offset 0 on a 0-byte file stays a valid full (empty) read, matching the persistent
          // storage endpoint.
          if (
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            (offset > 0 && offset >= size)
          ) {
            // A range past the end of the result is a client error (416), not a server fault.
            // `size` travels with it so the handler can emit `Content-Range: bytes */size`.
            throw new ComputeResultError(
              416,
              `Invalid result offset ${offset} for ${i.filename} (${size} bytes)`,
              size
            )
          }
          const headers: Record<string, string> = {
            'Content-Type': i.filename.endsWith('.zip')
              ? 'application/zip'
              : 'application/x-tar',
            'Content-Disposition': `attachment; filename="${jobId}-${i.filename}"`,
            'Content-Length': String(size - offset),
            // Advertise range support so clients know they may resume this result.
            'Accept-Ranges': 'bytes'
          }
          // A real partial read carries a Content-Range; the HTTP route keys the 206
          // status off this header's presence.
          if (offset > 0) {
            headers['Content-Range'] = `bytes ${offset}-${size - 1}/${size}`
          }
          return {
            stream: createReadStream(file, offset > 0 ? { start: offset } : undefined),
            headers
          }
        }
      }
    }
    return null
  }

  public override async getStreamableLogs(
    jobId: string,
    consumerAddress: string
  ): Promise<NodeJS.ReadableStream> {
    if (!consumerAddress) return null
    const jobRes: DBComputeJob[] = await this.db.getJob(jobId)
    if (jobRes.length === 0) return null
    if (!jobRes[0].isRunning) return null
    try {
      const job = jobRes[0]
      if (
        !sameAddress(job.owner, consumerAddress) &&
        !includesAddress(job.additionalViewers, consumerAddress)
      ) {
        return null
      }
      const container = this.docker.getContainer(job.jobId + '-algoritm')
      const details = await container.inspect()
      if (details.State.Running === false) return null
      return await container.logs({
        stdout: true,
        stderr: true,
        follow: true
      })
    } catch (e) {
      CORE_LOGGER.error(`getStreamableLogs failed for job ${jobId}: ${e?.message ?? e}`)
      return null
    }
  }

  private setNewTimer() {
    // never reschedule once stopped (prevents an in-flight loop's finally from resurrecting
    // the timer on a stopped engine)
    if (this.stopped) {
      return
    }
    if (this.cronTimer) {
      return
    }
    // don't set the cron if we don't have compute environments
    if (this.envs.length > 0)
      this.cronTimer = setTimeout(() => {
        // track the running pass so stop() can drain it
        this.internalLoopPromise = this.InternalLoop()
      }, this.cronTime)
  }

  private async InternalLoop() {
    // this is the internal loop of docker engine
    // gets list of all running jobs and process them one by one

    // a queued timer may fire after stop(); a stopped engine must not process anything
    if (this.stopped) {
      return
    }

    // Prevent concurrent execution
    if (this.isInternalLoopRunning) {
      CORE_LOGGER.debug(
        `InternalLoop already running for engine ${this.getC2DConfig().hash}, skipping this execution`
      )
      return
    }

    this.isInternalLoopRunning = true

    if (this.cronTimer) {
      clearTimeout(this.cronTimer)
      this.cronTimer = null
    }
    try {
      // get all running jobs
      const jobs = await this.db.getRunningJobs(this.getC2DConfig().hash)

      if (jobs.length === 0) {
        CORE_LOGGER.debug('No C2D jobs found for engine ' + this.getC2DConfig().hash)
      } else {
        CORE_LOGGER.debug(
          `Got ${jobs.length} jobs for engine ${this.getC2DConfig().hash}`
        )
      }

      if (jobs.length > 0) {
        // allSettled, not all: one throwing job used to abort the rest of this tick —
        // service health check, expiry sweep and GPU snapshot below all stopped running.
        const results = await Promise.allSettled(jobs.map((job) => this.processJob(job)))
        results.forEach((result, i) => {
          if (result.status === 'rejected') {
            CORE_LOGGER.error(
              `processJob ${jobs[i].jobId} failed: ${
                result.reason?.message ?? result.reason
              }`
            )
          }
        })
      }

      // Service-on-Demand health check: catch Running services whose container died on its
      // own (crash, OOM, or Docker daemon down) instead of only noticing at expiresAt.
      const runningServices = await this.checkRunningServices()
      for (const svc of runningServices ?? []) this.launchServiceDiskCheck(svc)

      // C10: stop running services whose bucket was quarantined or whose owner's on-chain ACL was
      // revoked after start. Fire-and-forget + tracked (like the disk check / expiry sweep) so a
      // slow on-chain ACL read never stalls the tick; the ACL read is throttled per service. Only
      // when there are running services — mirrors the pending/expired loops below, so a tick with no
      // services never touches serviceOpPromises.
      if ((runningServices ?? []).length > 0) {
        const policyPass = this.enforceRunningServiceBucketPolicies(
          runningServices as ServiceJob[]
        ).finally(() => this.serviceOpPromises.delete(policyPass))
        this.serviceOpPromises.add(policyPass)
        policyPass.catch((e) =>
          CORE_LOGGER.error(`C10 service bucket-policy pass failed: ${e?.message ?? e}`)
        )
      }

      // Roll this tick's snapshots into one engine-wide line (+ pressure lines) so an admin
      // sees the whole live picture without correlating per-container samples by hand.
      this.logMetricsSummary(jobs, runningServices)

      // Host-wide GPU health (every visible device, idle included) — throttled + best-effort so a
      // hung or absent NVML can never stall the loop.
      await this.refreshHostGpuSnapshot()

      // Service-on-Demand starts: advance pending service jobs through the start pipeline.
      // Fire-and-forget (NOT awaited): an image pull can take minutes and must not block the
      // loop (compute jobs + expiry must keep advancing). The in-progress guard prevents a
      // second pipeline for the same service across overlapping ticks. processServiceStart
      // never throws, so the unawaited promise is safe.
      const pendingStarts = await this.db.getPendingServiceStarts(
        this.getC2DConfig().hash
      )
      for (const svc of pendingStarts) {
        if (!(await this.tryAcquireServiceLifecycleLock(svc.serviceId))) continue
        // Track the promise so stop() can drain it; clean both trackers when it settles.
        const startPromise = this.processServiceStart(svc).finally(() => {
          this.serviceOpPromises.delete(startPromise)
          return this.releaseServiceLifecycleLock(svc.serviceId)
        })
        this.serviceOpPromises.add(startPromise)
        // processServiceStart persists every outcome, but its up-front DB re-read can
        // still reject — consume it so the unawaited promise can't surface as an
        // unhandled rejection (stop()'s allSettled drain never observes rejections).
        startPromise.catch((e) =>
          CORE_LOGGER.error(
            `processServiceStart ${svc.serviceId} failed unexpectedly: ${e.message}`
          )
        )
      }

      // Service-on-Demand expiry: stop services whose paid window has elapsed.
      // Fire-and-forget like the starts above: the teardown zips a bucket-less service's
      // /data/outputs (archiveServiceOutputs), which takes as long as the folder is big, and
      // must not hold up compute jobs, starts, health checks or the other expiries. The
      // lifecycle lock is held for the whole teardown, so an overlapping tick skips the
      // service instead of expiring it twice.
      const expiredServices = await this.db.getExpiredServiceJobs(
        this.getC2DConfig().hash
      )
      for (const svc of expiredServices) {
        // Typically a restart/stop already in flight. Marking Expired without teardown
        // would leak the container/ports, so defer this service to the next tick.
        if (!(await this.tryAcquireServiceLifecycleLock(svc.serviceId))) {
          CORE_LOGGER.debug(
            `Service ${svc.serviceId} expired but has an operation in progress — retrying next tick`
          )
          continue
        }
        // Track the promise so stop() can drain it; clean both trackers when it settles.
        const expiryPromise = this.expireService(svc).finally(() => {
          this.serviceOpPromises.delete(expiryPromise)
          return this.releaseServiceLifecycleLock(svc.serviceId)
        })
        this.serviceOpPromises.add(expiryPromise)
        // expireService logs every expected failure and leaves it to the next tick; only a
        // DB error can reject it — consume that so it can't surface as unhandled.
        expiryPromise.catch((e) =>
          CORE_LOGGER.error(
            `expireService ${svc.serviceId} failed unexpectedly: ${e.message} — retrying next tick`
          )
        )
      }
      // Not awaited: a first sync can pull the Caddy image; at most one loop sync in flight
      if (!this.tlsSyncQueued) {
        this.tlsSyncQueued = true
        this.syncServiceTls().finally(() => (this.tlsSyncQueued = false))
      }
      CORE_LOGGER.resetThrottle(`c2d-internal-loop-${this.getC2DConfig().hash}`)
    } catch (e) {
      // runs every tick: log the first failure, then at most once per interval
      CORE_LOGGER.throttled(
        `c2d-internal-loop-${this.getC2DConfig().hash}`,
        'error',
        `Error in C2D InternalLoop: ${e.message}`,
        600_000
      )
    } finally {
      // Reset the flag before setting the timer
      this.isInternalLoopRunning = false
      // set the cron again
      this.setNewTimer()
    }
  }

  // Returns the created container plus whether the requested HostConfig.StorageOpt survived.
  // storageOptApplied is false both when no StorageOpt was requested and when it was stripped
  // by the overlay/xfs fallback — callers use it to record the REAL hard-cap outcome, never the
  // intent, so the disk monitor is only turned off when the root cap genuinely took.
  private async createDockerContainer(
    containerInfo: ContainerCreateOptions,
    retry: boolean = false
  ): Promise<{ container: Dockerode.Container | null; storageOptApplied: boolean }> {
    const requestedStorageOpt = !!containerInfo.HostConfig?.StorageOpt
    try {
      const container = await this.docker.createContainer(containerInfo)
      return { container, storageOptApplied: requestedStorageOpt }
    } catch (e) {
      const retryable =
        requestedStorageOpt && isStorageOptUnsupportedError(e.message) && retry
      if (retryable) {
        CORE_LOGGER.error(
          `Container ${containerInfo.name}: disk limit not supported by storage driver (${e.message}), retrying without HostConfig.StorageOpt`
        )
      } else {
        CORE_LOGGER.error(
          `Unable to create docker container ${containerInfo.name}: ${e.message}`
        )
      }
      if (retryable) {
        delete containerInfo.HostConfig.StorageOpt
        // Retry without that option because it does not work; the cap did NOT take.
        const { container } = await this.createDockerContainer(containerInfo)
        return { container, storageOptApplied: false }
      }
      return { container: null, storageOptApplied: false }
    }
  }

  private async inspectContainer(container: Dockerode.Container): Promise<any> {
    try {
      const data = await container.inspect()
      return data.State
    } catch (e) {
      CORE_LOGGER.error(
        `Unable to inspect docker container ${container?.id ?? ''}: ${e.message}`
      )
      return null
    }
  }

  // Returns whether the volume was created and whether its size DriverOpt survived. quotaApplied
  // is false both when no size was requested and when the quota was stripped by the "no quota
  // support" fallback — so a caller records the REAL hard-cap outcome, not the intent.
  private async createDockerVolume(
    volume: VolumeCreateOptions,
    retry: boolean = false
  ): Promise<{ created: boolean; quotaApplied: boolean }> {
    const requestedQuota = !!volume.DriverOpts?.size
    try {
      await this.docker.createVolume(volume)
      // Report quotaApplied from the ACTUAL volume, not the request. Docker returns a
      // pre-existing same-named volume (e.g. a crashed compute ConfiguringVolumes retry, whose
      // /data volume the compute path creates by name with no 404/existence guard) WITHOUT
      // applying the newly-requested size option. Trusting the request would mark a reused
      // UNCAPPED volume as capped, and the persisted diskHardCapped flag would then skip the
      // sampling monitor on an uncapped /data. The startup probe separately proves the daemon
      // ENFORCES size options; this confirms THIS volume actually carries one.
      const quotaApplied = requestedQuota
        ? await this.volumeHasSizeOption(volume.Name)
        : false
      return { created: true, quotaApplied }
    } catch (e) {
      const retryable =
        e.message.toLowerCase().includes('quota size requested but no quota support') &&
        retry
      if (retryable) {
        CORE_LOGGER.error(
          `Volume ${volume.Name}: quota not supported by host (${e.message}), retrying without DriverOpts`
        )
      } else {
        CORE_LOGGER.error(`Unable to create docker volume ${volume.Name}: ${e.message}`)
      }
      if (retryable) {
        delete volume.DriverOpts
        try {
          const retried = await this.createDockerVolume(volume)
          // quota was stripped on this retry, so it did NOT take regardless of create success
          return { created: retried.created, quotaApplied: false }
        } catch (e) {
          CORE_LOGGER.error(
            `Unable to create docker volume without DriverOpts: ${e.message}`
          )
          return { created: false, quotaApplied: false }
        }
      }
      return { created: false, quotaApplied: false }
    }
  }

  // Whether a volume actually carries a `size` driver option (the local driver records it under
  // Options). Used to confirm a size cap on the volume Docker returned, since a reused same-named
  // volume comes back without the newly-requested option. Fail-safe: any error ⇒ false (unknown
  // ⇒ keep the sampling monitor).
  private async volumeHasSizeOption(name: string): Promise<boolean> {
    try {
      const info: any = await this.docker.getVolume(name).inspect()
      return !!info?.Options?.size
    } catch {
      return false
    }
  }

  // Daemon key for the shared capability cache — same shape createVolumeSizeCache uses, so
  // engines sharing one Docker socket probe once between them.
  private diskHardCapDaemonKey(): string | undefined {
    const modem = this.docker?.modem as any
    if (typeof modem?.socketPath === 'string' || typeof modem?.host === 'string')
      return JSON.stringify([modem.socketPath, modem.protocol, modem.host, modem.port])
    return undefined
  }

  // True only when BOTH writable areas are confirmed capped. The monitor-skips are ALSO gated on
  // this (not only the persisted flag), so if the daemon loses quotas or the operator forces
  // DISK_HARD_CAP off mid-uptime, the sampling monitor resumes immediately for already-flagged
  // jobs. Never mix a capped area with an uncapped one under no monitor.
  private isDiskHardCapActive(): boolean {
    const cap = this.diskHardCapCapability
    return !!cap && cap.root && cap.volume
  }

  // Operator escape hatch: DISK_HARD_CAP=false/0/off/no (trimmed, case-insensitive) forces
  // monitor-only mode even where quotas would work.
  private diskHardCapForcedOff(): boolean {
    const v = (ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value ?? '').trim().toLowerCase()
    return DISK_HARD_CAP_OFF_VALUES.includes(v)
  }

  // Evict this daemon's cached capability so the next resolveDiskHardCapCapability() re-probes.
  // Called periodically (the cleanup cron) so a host that gains/loses quotas — or a transient
  // boot-time probe failure — is picked up without a node restart.
  private evictDiskHardCapCapability(): void {
    const key = this.diskHardCapDaemonKey()
    if (key) daemonDiskHardCapCaps.delete(key)
  }

  // Re-probe this daemon (evicting the cache) and log a one-line transition if the active state
  // changed since last time. Called from the cleanup cron so capability changes and transient
  // boot-time probe failures are reflected without a node restart. Never throws.
  private async refreshDiskHardCapCapability(): Promise<void> {
    const was = this.isDiskHardCapActive()
    this.evictDiskHardCapCapability()
    try {
      this.diskHardCapCapability = await this.resolveDiskHardCapCapability()
    } catch (e: any) {
      CORE_LOGGER.warn(`[disk] hard-cap re-probe failed: ${e?.message ?? e}`)
      return
    }
    const now = this.isDiskHardCapActive()
    if (now !== was) {
      CORE_LOGGER.info(
        `[disk] hard-cap capability changed: now ${
          now ? 'ENABLED (monitor off for capped jobs)' : 'DISABLED (sampling monitor on)'
        }`
      )
    }
  }

  // Resolve (and cache per daemon) whether filesystem quotas actually enforce. Logs at debug
  // (callers decide what to surface at info). Fail-safe: any uncertainty (operator opt-out, no
  // local probe image, probe error) resolves to UNSUPPORTED so the sampling monitor stays on.
  private async resolveDiskHardCapCapability(): Promise<DiskHardCapCapability> {
    const off = (reason: string): DiskHardCapCapability => {
      CORE_LOGGER.debug(
        `[disk] hard-cap DISABLED (${reason}) — using the du/df disk monitor for this daemon`
      )
      return { root: false, volume: false }
    }
    if (this.diskHardCapForcedOff()) return off('DISK_HARD_CAP forces monitor-only')

    const key = this.diskHardCapDaemonKey()
    const probe = async (): Promise<DiskHardCapCapability> => {
      // Reap any probe volumes a previous crashed/killed probe left behind.
      await this.sweepProbeVolumes()
      const image = await this.pickLocalProbeImage()
      if (!image) {
        return off('no busybox/alpine image present locally to run the enforcement probe')
      }
      let root = false
      let volume = false
      try {
        volume = await this.probeVolumeQuota(image)
        root = await this.probeRootStorageOpt(image)
      } catch (e: any) {
        CORE_LOGGER.warn(`[disk] hard-cap probe error: ${e?.message ?? e}`)
      }
      if (root && volume) {
        CORE_LOGGER.debug(
          `[disk] hard-cap ENABLED (image=${image}) — container root AND volume quotas enforce; ` +
            `du/df disk monitor OFF for capped jobs/services`
        )
        return { root, volume }
      }
      return off(
        `enforcement probe did not confirm both quotas (root=${root}, volume=${volume})`
      )
    }
    if (!key) return await probe()
    if (!daemonDiskHardCapCaps.has(key)) {
      daemonDiskHardCapCaps.set(
        key,
        probe().catch((e) => {
          // A thrown probe must not poison the cache forever; drop it so a later probe retries.
          daemonDiskHardCapCaps.delete(key)
          throw e
        })
      )
    }
    try {
      return await daemonDiskHardCapCaps.get(key)
    } catch {
      return { root: false, volume: false }
    }
  }

  // First of the tiny helper images that is ALREADY local — never pulls (same policy as the
  // cache chmod helper). Both busybox and alpine ship `sh` + `dd`, which the probe needs.
  private async pickLocalProbeImage(): Promise<string | undefined> {
    for (const image of SERVICE_CACHE_CHMOD_FALLBACK_IMAGES) {
      if (await this.imageExistsLocally(image)) return image
    }
    return undefined
  }

  // Remove any leaked ocean-quota-probe-* volumes (best-effort).
  private async sweepProbeVolumes(): Promise<void> {
    try {
      const result = await this.docker.listVolumes({
        filters: { label: [OCEAN_QUOTA_PROBE_LABEL] }
      })
      for (const vol of result?.Volumes ?? []) {
        if (!vol?.Name) continue
        try {
          await this.docker.getVolume(vol.Name).remove({ force: true } as any)
        } catch {
          // best-effort
        }
      }
    } catch {
      // listVolumes unavailable — nothing to sweep
    }
  }

  // Run a throwaway probe container that FIRST writes a small file under the cap (must succeed)
  // then writes past the cap (must be blocked). Returns the enforcement verdict:
  // enforced ⟺ the small write's sentinel is in the logs AND an ENOSPC/EDQUOT string appears
  // AND the container exited non-zero (the overflow dd failed). Locked down + resource-boxed
  // like the chmod helper; AutoRemove is OFF because the logs are read after exit, so the
  // finally force-remove reaps it. `storageOpt`/`mounts` set the area under test.
  private async runDiskQuotaProbe(
    image: string,
    writePath: string,
    opts: {
      storageOpt?: Record<string, string>
      mounts?: NonNullable<HostConfig['Mounts']>
    }
  ): Promise<boolean> {
    const container = await this.docker.createContainer({
      Image: image,
      Cmd: [
        'sh',
        '-c',
        // small write under the cap must succeed and print the sentinel; overflow write must
        // fail. The container's exit status is the overflow dd's, so a blocked overflow → != 0.
        `dd if=/dev/zero of=${writePath}.small bs=1M count=${DISK_QUOTA_PROBE_SMALL_MB} 2>&1 && ` +
          `echo ${DISK_QUOTA_PROBE_SMALL_OK}; ` +
          `dd if=/dev/zero of=${writePath} bs=1M count=${DISK_QUOTA_PROBE_WRITE_MB} 2>&1`
      ],
      User: '0:0',
      HostConfig: {
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        AutoRemove: false,
        Memory: SERVICE_CACHE_CHMOD_MEMORY_BYTES,
        NanoCpus: SERVICE_CACHE_CHMOD_NANO_CPUS,
        PidsLimit: SERVICE_CACHE_CHMOD_PIDS_LIMIT,
        ...(opts.storageOpt ? { StorageOpt: opts.storageOpt } : {}),
        ...(opts.mounts ? { Mounts: opts.mounts } : {})
      }
    })
    let timer: NodeJS.Timeout | undefined
    try {
      await container.start()
      const result: any = await Promise.race([
        container.wait(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('probe timed out')),
            DISK_QUOTA_PROBE_TIMEOUT_MS
          )
        })
      ])
      const raw = (await container.logs({
        stdout: true,
        stderr: true
      })) as unknown as Buffer
      const logs = raw.toString('utf8').toLowerCase()
      const smallOk = logs.includes(DISK_QUOTA_PROBE_SMALL_OK)
      const overflowBlocked = DISK_QUOTA_PROBE_BLOCKED_PATTERNS.some((p) =>
        logs.includes(p)
      )
      const exitNonZero =
        typeof result?.StatusCode === 'number' && result.StatusCode !== 0
      return smallOk && overflowBlocked && exitNonZero
    } finally {
      if (timer) clearTimeout(timer)
      await container.remove({ force: true, v: true }).catch((e) => {
        logDockerCleanupError(e, `[disk] probe container remove: ${e.message}`)
      })
    }
  }

  // Volume quota: create a size-capped local volume, probe it (small OK + overflow blocked).
  private async probeVolumeQuota(image: string): Promise<boolean> {
    const name = `${OCEAN_QUOTA_PROBE_LABEL}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`
    let volumeCreated = false
    try {
      await this.docker.createVolume({
        Name: name,
        DriverOpts: { size: DISK_QUOTA_PROBE_CAP },
        Labels: { [OCEAN_QUOTA_PROBE_LABEL]: '1' }
      })
      volumeCreated = true
      const enforced = await this.runDiskQuotaProbe(
        image,
        `${DISK_QUOTA_PROBE_PATH}/fill`,
        {
          mounts: [
            {
              Type: 'volume',
              Source: name,
              Target: DISK_QUOTA_PROBE_PATH,
              ReadOnly: false
            }
          ]
        }
      )
      CORE_LOGGER.debug(`[disk] volume quota probe: enforced=${enforced}`)
      return enforced
    } catch (e: any) {
      CORE_LOGGER.warn(`[disk] volume quota probe failed: ${e?.message ?? e}`)
      return false
    } finally {
      if (volumeCreated) {
        try {
          await this.docker.getVolume(name).remove({ force: true } as any)
        } catch {
          // best-effort probe cleanup
        }
      }
    }
  }

  // Root quota: run a container with a size-capped writable layer, probe its root fs. A
  // create-time storage-opt rejection ⇒ unsupported.
  private async probeRootStorageOpt(image: string): Promise<boolean> {
    try {
      const enforced = await this.runDiskQuotaProbe(image, '/ocean-quota-probe-fill', {
        storageOpt: { size: DISK_QUOTA_PROBE_CAP }
      })
      CORE_LOGGER.debug(`[disk] root StorageOpt probe: enforced=${enforced}`)
      return enforced
    } catch (e: any) {
      if (isStorageOptUnsupportedError(String(e?.message ?? e)))
        CORE_LOGGER.debug('[disk] root StorageOpt probe: unsupported by storage driver')
      else CORE_LOGGER.warn(`[disk] root StorageOpt probe failed: ${e?.message ?? e}`)
      return false
    }
  }

  // Hard-cap gate against unmetered disk: under hard-cap only the container root (StorageOpt)
  // and the one explicitly size-capped named volume are bounded. If the image declares ANY
  // other VOLUME, that becomes an UNCAPPED anonymous volume while the monitor is off — a tenant
  // could fill the host through it. So an image that declares a volume outside `cappedTargets`
  // is NOT hard-capped (the monitor stays on). Can't-inspect ⇒ fail-safe: do not hard-cap.
  private async imageHasOnlyCappedVolumes(
    image: string,
    cappedTargets: string[]
  ): Promise<boolean> {
    const norm = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
    const capped = new Set(cappedTargets.map(norm))
    try {
      const info: any = await this.docker.getImage(image).inspect()
      const declared = info?.Config?.Volumes ?? info?.ContainerConfig?.Volumes ?? null
      if (!declared) return true
      for (const path of Object.keys(declared)) {
        if (!capped.has(norm(path))) {
          CORE_LOGGER.info(
            `[disk] image ${image} declares VOLUME ${path} outside the capped set ` +
              `[${[...capped].join(', ')}] — keeping the disk monitor (no hard-cap)`
          )
          return false
        }
      }
      return true
    } catch (e: any) {
      CORE_LOGGER.warn(
        `[disk] could not inspect image ${image} for declared volumes (${
          e?.message ?? e
        }) — keeping the disk monitor (no hard-cap)`
      )
      return false
    }
  }

  /**
   * Turn a persistent-storage mount descriptor into a HostConfig.Mounts item. A bind mount (localfs)
   * passes through unchanged, so existing flows are unaffected. A volume mount (S3 via a volume
   * plugin) gets a Docker volume created from its DriverConfig, labelled so cleanup can find it, and
   * is returned mounting that named volume. `ownerId` is the jobId or serviceId; `tag` must be
   * unique per mount within that owner (e.g. the asset index, or `out`) to avoid name collisions.
   * `diskQuotaGB` is the owner's disk reservation (GB); when > 0 it caps the volume-plugin VFS
   * cache for a writable mount (see below).
   */
  private async materializePersistentStorageMount(
    mount: DockerMountObject,
    ownerId: string,
    tag: string | number,
    diskQuotaGB = 0
  ): Promise<MountSettings> {
    if (mount.Type !== 'volume' || !mount.VolumeOptions?.DriverConfig) {
      // bind mount (localfs): pass through unchanged
      return {
        Type: mount.Type,
        Source: mount.Source,
        Target: mount.Target,
        ReadOnly: mount.ReadOnly
      } as MountSettings
    }
    let volName = `${ownerId}-psvol-${tag}`
    const driver = mount.VolumeOptions.DriverConfig
    // Set a SOFT bound on the volume-plugin (rclone) VFS cache for a WRITABLE mount. Even in
    // vfs-cache-mode 'minimal' a file opened read+write is buffered to the plugin's cache dir (and
    // 'writes'/'full' buffer all writes); that cache lives in the plugin container, NOT the job
    // volume, so it is not counted against the C2D disk quota. Setting vfs-cache-max-size to the
    // owner's disk reservation makes rclone evict CLOSED, CLEAN (already-uploaded) items to stay near
    // it — but it is a soft target, NOT a hard host-disk cap: rclone cannot reclaim a file held open
    // read-write or DIRTY data, so a writer can transiently exceed the reservation. Hard isolation of
    // the plugin cache (its own quota'd filesystem) is left to the operator's plugin deployment (see
    // PersistentStorageS3.canBoundRwMounts). The per-job quota takes precedence over any
    // operator-configured `vfsCacheMaxSize` fallback that the backend may have set in the driver
    // options; that fallback is left in place only when there is no reservation (diskQuotaGB <= 0,
    // e.g. a service with no disk resource). Read-only inputs are streamed, so their cache is
    // negligible and left as is.
    const driverOptions: Record<string, string> = { ...(driver.Options ?? {}) }
    if (!mount.ReadOnly && diskQuotaGB > 0) {
      driverOptions['vfs-cache-max-size'] = `${diskQuotaGB}G`
    }
    // The volume name is deterministic, so a re-materialize (service restart without a prior stop,
    // or a job re-entering volume setup) could otherwise reuse a pre-existing volume with STALE
    // driver options (old credentials/endpoint), since `docker volume create` is idempotent on an
    // existing name. Remove any stale volume of this name first so the new options always take.
    try {
      await this.docker.getVolume(volName).remove()
    } catch (e: any) {
      // 404 (no such volume) is the normal case — nothing to remove, fall through and create.
      if (e?.statusCode === 409) {
        // 409 = the volume is still REFERENCED by a container. This happens on a service RESTART that
        // retains the old container for output carry-over (copyServiceOutputs needs both containers
        // alive at once): its mount uses this deterministic name. We can neither remove it (in use)
        // nor reuse it (it carries the OLD container's driver opts). So give the NEW container's
        // volume a DISTINCT name instead of throwing — fresh options are guaranteed, no collision.
        // The old-name volume is labelled PS_VOLUME_LABEL and reclaimed by removePersistentStorageVolumes
        // at stop/expiry once the retained container is gone.
        volName = `${ownerId}-psvol-${tag}-${Math.random().toString(36).slice(2, 10)}`
        CORE_LOGGER.debug(
          `persistent-storage volume for ${ownerId}/${tag} is still in use (restart carry-over); creating replacement volume ${volName}`
        )
      } else if (e?.statusCode !== 404) {
        // Any other failure means we cannot guarantee the volume is re-created with current options
        // (createDockerVolume is idempotent on the name and would silently keep STALE driver opts).
        // Fail loudly — callers turn this into a failed job / start.
        throw new Error(
          `failed to remove stale persistent-storage volume ${volName} before re-create: ${e?.message ?? e}`
        )
      }
    }
    // The volume is pre-created here with its driver + options, so the mount only references it by
    // name (no VolumeOptions on the mount itself). The PS_VOLUME_LABEL lets cleanup find it later.
    // `createDockerVolume` returns `{ created, quotaApplied }` — a truthy object even on failure,
    // so the failure must be read off `created`, not the result object (which would always pass).
    const { created } = await this.createDockerVolume(
      {
        Name: volName,
        Driver: driver.Name,
        DriverOpts: driverOptions,
        Labels: { [PS_VOLUME_LABEL]: ownerId }
      },
      false
    )
    if (!created) {
      throw new Error(
        `failed to create persistent-storage volume ${volName} (plugin ${driver.Name})`
      )
    }
    return {
      Type: 'volume',
      Source: volName,
      Target: mount.Target,
      ReadOnly: mount.ReadOnly
    } as MountSettings
  }

  /** Remove the persistent-storage volumes created for a job/service (matched by label). */
  private async removePersistentStorageVolumes(ownerId: string): Promise<void> {
    try {
      const { Volumes = [] } = await this.docker.listVolumes({
        filters: { label: [`${PS_VOLUME_LABEL}=${ownerId}`] }
      })
      for (const v of Volumes) {
        try {
          await this.docker.getVolume(v.Name).remove()
        } catch (e) {
          logDockerCleanupError(
            e,
            `${ownerId}: failed to remove persistent-storage volume ${v.Name}: ${e.message}`
          )
        }
      }
    } catch (e: any) {
      CORE_LOGGER.error(
        `${ownerId}: failed to list persistent-storage volumes for cleanup: ${e?.message ?? e}`
      )
    }
  }

  private getImagePullTimeoutMs(): number {
    const raw = ENVIRONMENT_VARIABLES.C2D_DOWNLOAD_TIMEOUT.value
    const parsed = raw ? parseInt(raw, 10) : NaN
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed * 1000
    }
    return 15 * 60 * 1000
  }

  private async processJob(job: DBComputeJob) {
    CORE_LOGGER.debug(
      `Process job ${job.jobId} started: [STATUS: ${job.status}: ${job.statusText}]`
    )

    // An env id is a hash of its fees, so editing fees renames the env and strands every
    // job already pointing at the old id. Such a job can never run — fail it once here
    // rather than let each stage below retry or throw on the undefined env.
    const env = this.envs.find((e) => e.id === job.environment)
    if (!env) {
      job.status = C2DStatusNumber.ContainerCreationFailed
      job.statusText = `Environment ${job.environment} no longer exists`
      job.isRunning = false
      job.dateFinished = String(Date.now() / 1000)
      CORE_LOGGER.error(`Job ${job.jobId} failed: ${job.statusText}`)
      this.recordJobFinished(job)
      await this.db.updateJob(job)
      await this.cleanupJob(job)
      return
    }

    // C10: a RUNNING compute job holding a writable bucket mount that has since been QUARANTINED is
    // an unbounded, uncapped writer still attached — stop it (admission-time checks don't cover an
    // already-running container). Quarantine-only here (local, instant): the ACL re-check is left to
    // the services pass, since the InternalLoop AWAITS every processJob and a slow on-chain read
    // would stall the whole tick, and compute jobs are short-lived (bounded by maxJobDuration).
    // Reuse stopRequested so the existing running-branch tears down + settles escrow as usual.
    if (job.isStarted === true && !job.stopRequested) {
      const reason = await bucketPolicyStopReason(
        OceanNode.getInstance().getPersistentStorage(),
        this.bucketPolicyAclCheckedAt,
        job.jobId,
        job.owner,
        jobBucketMounts(job),
        false
      )
      if (reason) {
        CORE_LOGGER.warn(`Job ${job.jobId}: stopping — ${reason} (C10)`)
        job.stopRequested = true
        await this.db.updateJob(job)
      }
    }

    // has to :
    //  - monitor running containers and stop them if over limits
    //  - monitor disc space and clean up
    /* steps:
       - wait until image is ready
       - create volume
       - after image is ready, create the container
       - download assets & algo into temp folder
       - download DDOS
       - tar and upload assets & algo to container
       - start the container
       - check if container is exceeding validUntil
       - if yes, stop it
       - download /data/outputs and store it locally (or upload it somewhere)
       - delete the container
       - delete the volume
       */
    if (
      job.status === C2DStatusNumber.BuildImage ||
      job.status === C2DStatusNumber.PullImage
    ) {
      // In-process build/pull: abort if stop was requested, then let the
      // existing catch handler finalize. Otherwise let it run.
      const activeBuildAbort = this.activeBuildAborts.get(job.jobId)
      if (activeBuildAbort) {
        if (job.stopRequested === true) {
          activeBuildAbort.abort()
        }
        return
      }

      // No active build abort → orphan (the process running build/pull died).
      // The job list comes from a search, which can be older than the last write of
      // pullImage/buildImage. A real-time read tells if the job has already moved on.
      const [current] = await this.db.getJob(job.jobId)
      if (current && current.status !== job.status) {
        return
      }
      const isBuild = job.status === C2DStatusNumber.BuildImage
      const nowSec = Date.now() / 1000
      job.status = isBuild
        ? C2DStatusNumber.BuildImageFailed
        : C2DStatusNumber.PullImageFailed
      job.statusText = isBuild
        ? C2DStatusText.BuildImageFailed
        : C2DStatusText.PullImageFailed
      job.isRunning = false
      if (isBuild) {
        job.buildStopTimestamp = String(nowSec)
      }
      job.dateFinished = String(nowSec)
      this.recordJobFinished(job)

      await this.db.updateJob(job)
      await this.cleanupJob(job)
      return
    }

    if (job.status === C2DStatusNumber.JobQueued) {
      // check if we can start the job now
      const now = String(Date.now() / 1000)
      if (job.queueMaxWaitTime < parseFloat(now) - parseFloat(job.dateCreated)) {
        job.status = C2DStatusNumber.JobQueuedExpired
        job.statusText = C2DStatusText.JobQueuedExpired
        job.isRunning = false
        job.dateFinished = now
        this.recordJobFinished(job)
        await this.db.updateJob(job)
        await this.cleanupJob(job)
        return
      }
      // check if resources are available now
      try {
        const chainId = job.payment && job.payment.chainId ? job.payment.chainId : null
        const allEnvs = await this.getComputeEnvironments(chainId)
        // chain-filtered view of the same env (fees narrowed to job.payment.chainId)
        const env = allEnvs.find((e) => e.id === job.environment)
        if (!env) throw new Error(`Environment ${job.environment} not found`)
        await this.checkIfResourcesAreAvailable(job.resources, env, job.isFree, allEnvs)
      } catch (err) {
        // resources are still not available
        return
      }
      // resources are now available, let's start the job
      const { algorithm } = job
      if (algorithm?.meta.container && algorithm?.meta.container.dockerfile) {
        job.status = C2DStatusNumber.BuildImage
        job.statusText = C2DStatusText.BuildImage
        this.buildImage(job, null)
      } else {
        job.status = C2DStatusNumber.PullImage
        job.statusText = C2DStatusText.PullImage
        this.pullImage(job)
      }
      await this.db.updateJob(job)
    }

    if (job.status === C2DStatusNumber.ConfiguringVolumes) {
      // we have the image (etiher pulled or built)
      // if built, check if build process took all allocated time
      // if yes, stop the job
      const buildDuration = this.getValidBuildDurationSeconds(job)
      if (buildDuration > 0 && buildDuration >= job.maxJobDuration) {
        job.isStarted = false
        job.status = C2DStatusNumber.PublishingResults
        job.statusText = C2DStatusText.PublishingResults
        job.algoStartTimestamp = '0'
        job.algoStopTimestamp = '0'
        job.isRunning = false
        await this.db.updateJob(job)
        return
      }
      // now that we have the image ready, check it for vulnerabilities
      if (this.getC2DConfig().connection?.scanImages) {
        const check = await this.checkImageVulnerability(job.containerImage)
        const imageLogFile =
          this.getStoragePath() + '/' + job.jobId + '/data/logs/image.log'
        const logText =
          `Image scanned for vulnerabilities\nVulnerable:${check.vulnerable}\nSummary:` +
          JSON.stringify(check.summary, null, 2)
        CORE_LOGGER.debug(logText)
        appendFileSync(imageLogFile, logText)
        if (check.vulnerable) {
          job.status = C2DStatusNumber.VulnerableImage
          job.statusText = C2DStatusText.VulnerableImage
          job.isRunning = false
          job.dateFinished = String(Date.now() / 1000)
          this.recordJobFinished(job)
          await this.db.updateJob(job)
          await this.cleanupJob(job)
          return
        }
      }
      // create the volume & create container
      // TO DO C2D:  Choose driver & size
      // get environment-specific resources for Docker device/hardware configuration
      const envResource = env.resources || []
      // Hard-cap decision for this job: only when the daemon's quotas were CONFIRMED to enforce
      // (both root + volume) is the /data volume AND the container root capped at the full rented
      // disk, and the du/df monitor turned off (job.diskHardCapped set below once the caps take).
      // Also refused when the image declares any VOLUME other than /data (the only capped mount):
      // such a volume would be uncapped with the monitor off, so we keep the monitor instead.
      const diskQuotaGb = this.getDiskQuota(job)
      const wantHardCap =
        this.isDiskHardCapActive() &&
        diskQuotaGb > 0 &&
        (await this.imageHasOnlyCappedVolumes(job.containerImage, ['/data']))
      const volume: VolumeCreateOptions = {
        Name: job.jobId + '-volume'
      }
      if (wantHardCap) {
        volume.DriverOpts = diskQuotaDriverOpts(diskQuotaGb)
      }
      const { created: volumeCreated, quotaApplied: volumeQuotaApplied } =
        await this.createDockerVolume(volume, true)
      if (!volumeCreated) {
        job.status = C2DStatusNumber.VolumeCreationFailed
        job.statusText = C2DStatusText.VolumeCreationFailed
        job.isRunning = false
        job.dateFinished = String(Date.now() / 1000)
        this.recordJobFinished(job)
        await this.db.updateJob(job)
        await this.cleanupJob(job)
        return
      }

      // create the container
      const mountVols: any = { '/data': {} }
      const hostConfig: HostConfig = {
        // limit number of Pids container can spawn, to avoid flooding
        PidsLimit: 512,
        Mounts: [
          {
            Type: 'volume',
            Source: volume.Name,
            Target: '/data',
            ReadOnly: false
          }
        ]
      }
      if (!env.enableNetwork) {
        hostConfig.NetworkMode = 'none' // no network inside the container
      }
      // disk: hard-cap the container root fs at the full rented disk (same value as the /data
      // volume above). Only when quotas were confirmed; stripped by createDockerContainer if the
      // daemon rejects it, which clears job.diskHardCapped below.
      if (wantHardCap) {
        hostConfig.StorageOpt = diskQuotaStorageOpt(diskQuotaGb)
      }
      // ram
      const ramSize = this.getResourceRequest(job.resources, 'ram')
      if (ramSize && ramSize > 0) {
        hostConfig.Memory = ramSize * 1024 * 1024 * 1024 // config is in GB, docker wants bytes
        // set swap to same memory value means no swap (otherwise it use like 2X mem)
        hostConfig.MemorySwap = hostConfig.Memory
      }
      const cpus = this.getResourceRequest(job.resources, 'cpu')
      if (cpus && cpus > 0) {
        hostConfig.CpuPeriod = 100000 // 100 miliseconds is usually the default
        hostConfig.CpuQuota = Math.floor(cpus * hostConfig.CpuPeriod)
        // Pin the container to specific physical CPU cores
        const cpusetStr = this.allocateCpus(job.jobId, cpus, job.environment)
        if (cpusetStr) {
          hostConfig.CpusetCpus = cpusetStr
        }
      }
      const containerInfo: ContainerCreateOptions = {
        name: job.jobId + '-algoritm',
        Image: job.containerImage,
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        OpenStdin: false,
        StdinOnce: false,
        User: `${C2D_CONTAINER_UID}:${C2D_CONTAINER_GID}`,
        Volumes: mountVols,
        HostConfig: hostConfig
      }
      // TO DO - iterate over resources and get default runtime
      // TO DO - check resources and pass devices
      const dockerDeviceRequest = this.getDockerDeviceRequest(job.resources, envResource)
      if (dockerDeviceRequest) {
        containerInfo.HostConfig.DeviceRequests = dockerDeviceRequest
      }
      const advancedConfig = this.getDockerAdvancedConfig(job.resources, envResource)
      if (advancedConfig.Devices)
        containerInfo.HostConfig.Devices = advancedConfig.Devices
      if (advancedConfig.GroupAdd)
        containerInfo.HostConfig.GroupAdd = advancedConfig.GroupAdd
      const computeSeccompOpt = this.bucketQuotaSeccompOpt(this.jobHasRwBucketMount(job))
      const operatorSecurityOpt = advancedConfig.SecurityOpt ?? []
      // Only add the bucket-quota seccomp profile when the operator has not supplied their own
      // seccomp= (two seccomp profiles would conflict); theirs is assumed to already be hardened.
      const operatorSuppliedSeccomp = operatorSecurityOpt.some((o) =>
        o.startsWith('seccomp=')
      )
      if (computeSeccompOpt && operatorSuppliedSeccomp) {
        // The guard is wanted (this job has a writable bucket mount AND hard quotas are in effect)
        // but cannot be layered onto the environment's own seccomp= (two profiles conflict). Fail
        // CLOSED (C8): a silently unguarded rw bucket mount can escape its kernel quota. Refuse the
        // job unless the operator explicitly asserts their own profile already denies the project-id
        // ioctls + file_setattr(2).
        if (!isSeccompTruthy(this.getConfig()?.c2dAllowOperatorSeccompRwBucket)) {
          CORE_LOGGER.error(
            `C2D: refusing job ${job.jobId} — it mounts a writable bucket on a compute environment ` +
              `that supplies its own seccomp= SecurityOpt, so the bucket-quota guard cannot be ` +
              `applied and the rw bucket quota could be escaped. Set ` +
              `C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET=true to assert the operator profile denies the ` +
              `project-id ioctls and file_setattr(2), or remove the environment's seccomp=.`
          )
          await this.failJobDataProvisioning(
            job,
            'writable bucket mount not allowed: the compute environment supplies its own seccomp= ' +
              'and the bucket-quota guard cannot be applied (set ' +
              'C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET=true to override)'
          )
          return
        }
        CORE_LOGGER.warn(
          `C2D: bucket-quota seccomp guard SUPPRESSED for job ${job.jobId} — the compute ` +
            `environment supplies its own seccomp= SecurityOpt (allowed by ` +
            `C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET); that profile must deny the project-id ioctls ` +
            `and file_setattr itself or the rw bucket quota can be escaped.`
        )
      } else if (computeSeccompOpt) {
        CORE_LOGGER.debug(
          `C2D: bucket-quota seccomp guard attached for job ${job.jobId} (writable bucket mount).`
        )
      }
      containerInfo.HostConfig.SecurityOpt = [
        'no-new-privileges',
        ...(computeSeccompOpt && !operatorSuppliedSeccomp ? [computeSeccompOpt] : []),
        ...operatorSecurityOpt
      ]
      if (advancedConfig.Binds) containerInfo.HostConfig.Binds = advancedConfig.Binds
      containerInfo.HostConfig.CapDrop = ['ALL']
      for (const cap of advancedConfig.CapDrop ?? []) {
        containerInfo.HostConfig.CapDrop.push(cap)
      }
      if (advancedConfig.CapAdd) containerInfo.HostConfig.CapAdd = advancedConfig.CapAdd
      if (advancedConfig.IpcMode)
        containerInfo.HostConfig.IpcMode = advancedConfig.IpcMode
      if (advancedConfig.ShmSize)
        containerInfo.HostConfig.ShmSize = advancedConfig.ShmSize
      if (advancedConfig.PidsLimit)
        containerInfo.HostConfig.PidsLimit = advancedConfig.PidsLimit
      if (job.algorithm?.meta.container.entrypoint) {
        const newEntrypoint = job.algorithm.meta.container.entrypoint.replace(
          '$ALGO',
          '/data/transformations/algorithm'
        )
        containerInfo.Entrypoint = newEntrypoint.split(' ')
      }
      // Environment variables for the algorithm container. buildAlgoContainerEnv layers:
      // algorithm-provided envs, then the node owner's PASS_CONTAINER_ENVS on top (the owner
      // controls the infrastructure — e.g. HF_ENDPOINT for a local mirror), and finally the
      // authoritative pod-configuration contract (DIDS + TRANSFORMATION_DID) so the algorithm can
      // map each /data/inputs/<index> folder back to its input DID. The contract vars are
      // reserved, so neither the algorithm nor the owner can shadow them.
      // inputDids: one entry per asset, in /data/inputs/<index> order; raw fileObject inputs
      // (free compute) have no DID, so their slot is null.
      const inputDids = (job.assets || []).map((asset) => asset.documentId ?? null)
      const envVars = buildAlgoContainerEnv(
        {
          algoEnvs: job.algorithm.envs,
          inputDids,
          transformationDid: job.algorithm.documentId
        },
        this.getConfig()?.passContainerEnvs ?? {}
      )
      if (envVars.length > 0) {
        containerInfo.Env = envVars
      }
      // persistent Storage: whole-bucket mounts FIRST (user-declared buckets[]), so a
      // per-file mount of the same bucket (below) can be deduped — the per-file target
      // /data/persistentStorage/<bucketId>/<file> nests INSIDE the whole-bucket mount at
      // /data/persistentStorage/<bucketId>/, and two nested bind mounts clobber. Validation
      // (identity + ACL + dup + limit) already ran pre-escrow in validateBucketMounts.
      const mountedBuckets = new Set<string>()
      const ps = OceanNode.getInstance().getPersistentStorage()
      // Re-gate rw bucket mounts, same as serviceBucketMounts: this runs from the PERSISTED
      // job.buckets on restart / node-restart resume, bypassing validateBucketMounts' request-time
      // rw gate. If the node resumed without enforceable quotas (probe down — e.g. no CAP_SYS_ADMIN
      // or a filesystem without project quotas — or the per-bucket quota set to 0) an rw mount
      // would be writable with no hard cap AND excluded from the job disk quota; and on Linux >=
      // 6.17 the file_setattr(2) gate must also hold or the cap is escapable. rwBucketMountRestartError
      // mirrors validateBucketMounts (C2). (ensureRwBucketQuota only verifies a specific bucket WHEN
      // the node can hard-cap.)
      {
        const rwRestartError = this.rwBucketMountRestartError(job)
        if (rwRestartError) {
          CORE_LOGGER.error(`Job ${job.jobId}: ${rwRestartError}`)
          await this.failJobDataProvisioning(job, rwRestartError)
          return
        }
      }
      for (const b of job.buckets ?? []) {
        if (!ps) {
          CORE_LOGGER.info(
            `Job ${job.jobId}: persistent storage is not configured on this node`
          )
          await this.failJobDataProvisioning(
            job,
            'persistent storage is not configured on this node'
          )
          return
        }
        try {
          // Payment gate, matching the request-time rw gate (validateBucketMounts) and the service
          // path (serviceBucketMounts): an rw whole-bucket mount is a write path, so re-check the
          // bucket is currently payable-to-write. This path runs from the PERSISTED job.buckets after
          // the queue/image wait and on restart/resume, so a paid bucket that lapsed to readonly/expired
          // in the meantime would otherwise still get a WRITABLE mount. ro mounts are reads and stay
          // valid through the grace window, so they are not gated. No-op in free mode.
          if ((b.mode ?? 'ro') === 'rw') {
            await ps.assertBucketWritable(b.bucketId)
          }
          // Materialize so the mount is a valid dockerode Mount: a localfs bind passes through
          // unchanged; an S3 whole-bucket mount is turned into a per-job rclone volume (its writable
          // VFS cache capped from the job disk quota). The tag names the per-job volume for the S3 case.
          const bucketMount = await this.materializePersistentStorageMount(
            await ps.getDockerBucketMountObject(b.bucketId, job.owner, b.mode ?? 'ro'),
            job.jobId,
            `bk-${b.bucketId}`,
            this.getDiskQuota(job)
          )
          CORE_LOGGER.debug(
            `Mounting bucket ${b.bucketId} (${b.mode ?? 'ro'}) to folder ${bucketMount.Target}`
          )
          hostConfig.Mounts.push(bucketMount)
          mountVols[bucketMount.Target] = {}
          mountedBuckets.add(b.bucketId)
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e)
          CORE_LOGGER.error(
            `Job ${job.jobId}: failed to mount bucket ${b.bucketId}: ${errMsg}`
          )
          await this.failJobDataProvisioning(
            job,
            `failed to mount bucket ${b.bucketId}: ${errMsg}`
          )
          return
        }
      }

      // persistent Storage: stage per-file bucket assets into the job container (localfs + S3).
      // Files are copied via the O_NOFOLLOW read stream and delivered with putArchive (see the
      // SECURITY note below), never bind/volume-mounted per file, so there is no mount target to
      // de-duplicate here. A per-file asset whose whole bucket is already mounted is skipped.
      for (const i in job.assets) {
        const asset = job.assets[i]
        // resolve the effective file object (plaintext, encrypted, or via documentId/serviceId)
        const resolved = await resolveComputeFileObject(asset)
        if (!resolved || !isPersistentStorageType(resolved.type)) {
          // non persistent-storage assets are downloaded later, during uploadData
          continue
        }
        // keep `resolved` local — do NOT persist the decrypted bucketId/fileName back
        // onto the job record. uploadData independently re-detects encrypted and
        // DDO-derived persistent-storage assets and skips them.
        const fo = resolved as unknown as { bucketId?: string; fileName?: string }
        if (!fo.bucketId || !fo.fileName) {
          CORE_LOGGER.info(
            `Job ${job.jobId} asset ${i}: nodePersistentStorage requires bucketId and fileName`
          )
          await this.failJobDataProvisioning(job)
          return
        }
        if (!ps) {
          CORE_LOGGER.info(
            `Job ${job.jobId} asset ${i}: persistent storage is not configured on this node`
          )
          await this.failJobDataProvisioning(job)
          return
        }
        // A per-file asset whose bucket is already whole-mounted is accepted but its per-file
        // mount is SKIPPED (the file is already present at the same conventional path inside
        // the whole-bucket mount). Silent, not an error (see plan §3.4). Still validate the
        // file exists + ACL so a missing/typo'd filename fails fast, exactly as the per-file
        // mount did before (getFileObject runs ensureFileExists + the bucket ACL).
        if (mountedBuckets.has(fo.bucketId)) {
          try {
            await ps.getFileObject(fo.bucketId, fo.fileName, job.owner)
            CORE_LOGGER.debug(
              `Job ${job.jobId} asset ${i}: bucket ${fo.bucketId} already whole-mounted — skipping per-file mount`
            )
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e)
            CORE_LOGGER.error(
              `Job ${job.jobId} asset ${i}: file ${fo.fileName} in whole-mounted bucket ${fo.bucketId} is missing/denied: ${errMsg}`
            )
            await this.failJobDataProvisioning(
              job,
              `file ${fo.fileName} in bucket ${fo.bucketId} is missing or access denied: ${errMsg}`
            )
            return
          }
          continue
        }
        try {
          // SECURITY (symlink TOCTOU): never bind-mount the bucket file path directly. A bucket
          // the consumer can write (an rw mount; compute runs as uid 1000, services often as
          // root) could replace the leaf with a symlink between our check and container creation,
          // and dockerd resolves bind sources with EvalSymlinks — the container would then receive
          // the symlink's host target (e.g. /var/run/docker.sock), even mounted read-only. Instead
          // copy the file through the O_NOFOLLOW read stream (getReadableStream validates the
          // bucket ACL and refuses a planted symlink race-free at open) into the node-local /data
          // tree, from where uploadData tars it and streams it into the container volume via
          // putArchive — the exact delivery path every other input uses. This needs neither a
          // host-visible bind source (the c2d scratch dir is NOT shared with the Docker daemon, so
          // a bind from it would have no source on the host in the containerized deployment) nor an
          // absolute source path. The file lands at /data/persistentStorage/<bucketId>/<fileName>.
          // Works for both backends: localfs and S3 both implement getReadableStream.
          const srcStream = await ps.getReadableStream(
            fo.bucketId,
            fo.fileName,
            job.owner
          )
          const stageDir = path.join(
            this.getStoragePath(),
            job.jobId,
            'data',
            'persistentStorage',
            fo.bucketId
          )
          mkdirSync(stageDir, { recursive: true })
          const stagePath = path.join(stageDir, path.basename(fo.fileName))
          await pipeline(srcStream, createWriteStream(stagePath, { mode: 0o444 }))
          // match the 0o777 the other job input dirs use so the non-root container user can
          // traverse into the staged input (see uploadData).
          chmodSync(stageDir, 0o777)
          CORE_LOGGER.debug(
            `Staged bucket ${fo.bucketId} file for /data/persistentStorage/${fo.bucketId}/${fo.fileName} (delivered via putArchive)`
          )
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e)
          CORE_LOGGER.error(
            `Job ${job.jobId} asset ${i}: failed to resolve persistent storage bind: ${errMsg}`
          )
          await this.failJobDataProvisioning(job)
          return
        }
      }
      if (job.outputBucketId) {
        try {
          const ps = OceanNode.getInstance().getPersistentStorage()
          if (!ps) {
            throw new Error('Persistent storage is not configured on this node')
          }
          // Output bucket is always mounted rw: re-check payment before creating the writable mount,
          // same as the request-time gate and the service path. No-op in free mode.
          await ps.assertBucketWritable(job.outputBucketId)
          const outputMount = await this.materializePersistentStorageMount(
            await ps.getDockerOutputMountObject(job.outputBucketId, job.owner),
            job.jobId,
            'out',
            this.getDiskQuota(job)
          )
          CORE_LOGGER.debug(
            `Mounting output bucket ${job.outputBucketId} to folder ${outputMount.Target}`
          )
          hostConfig.Mounts.push(outputMount)
          mountVols[outputMount.Target] = {}
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e)
          CORE_LOGGER.error(
            `Job ${job.jobId}: failed to mount output bucket ${job.outputBucketId}: ${errMsg}`
          )
          await this.failJobDataProvisioning(job)
          return
        }
      }

      const { container, storageOptApplied } = await this.createDockerContainer(
        containerInfo,
        true
      )
      if (container) {
        // Turn the disk monitor OFF for this job ONLY when BOTH caps actually took (the volume
        // size and the root StorageOpt were not stripped by a fallback) AND no writable mount
        // escapes those caps. If a quota was stripped despite the probe, or a RW output-bucket /
        // operator bind leaves an uncapped area, leave the flag false so monitorDiskUsage keeps
        // enforcing (du(/) counts those mounts).
        const uncappedWritableMount = this.hasUncappedWritableMount(hostConfig)
        job.diskHardCapped =
          wantHardCap && volumeQuotaApplied && storageOptApplied && !uncappedWritableMount
        if (wantHardCap && !job.diskHardCapped) {
          CORE_LOGGER.warn(
            `Job ${job.jobId}: disk hard-cap requested but not fully applied — keeping the disk ` +
              `monitor (volume=${volumeQuotaApplied}, root=${storageOptApplied}, ` +
              `uncappedWritableMount=${uncappedWritableMount})`
          )
        }
        job.status = C2DStatusNumber.Provisioning
        job.statusText = C2DStatusText.Provisioning
        await this.db.updateJob(job)
      } else {
        job.status = C2DStatusNumber.ContainerCreationFailed
        job.statusText = C2DStatusText.ContainerCreationFailed
        job.isRunning = false
        job.dateFinished = String(Date.now() / 1000)
        this.recordJobFinished(job)
        await this.db.updateJob(job)
        await this.cleanupJob(job)
        return
      }
      return
    }
    if (job.status === C2DStatusNumber.Provisioning) {
      // download algo & assets
      const ret = await this.uploadData(job)
      job.status = ret.status
      job.statusText = ret.statusText
      if (job.status !== C2DStatusNumber.RunningAlgorithm) {
        // failed, let's close it
        job.isRunning = false
        job.dateFinished = String(Date.now() / 1000)
        this.recordJobFinished(job)
        await this.db.updateJob(job)
        await this.cleanupJob(job)
      } else {
        await this.db.updateJob(job)
      }
    }
    if (job.status === C2DStatusNumber.RunningAlgorithm) {
      let container
      let details
      try {
        container = this.docker.getContainer(job.jobId + '-algoritm')
        details = await container.inspect()
      } catch (e) {
        CORE_LOGGER.error(
          `Job ${job.jobId}: could not retrieve container: ${e.message}, back to configuring volumes to create the container`
        )
        job.isStarted = false
        job.status = C2DStatusNumber.ConfiguringVolumes
        job.statusText = C2DStatusText.ConfiguringVolumes
        job.isRunning = false
        await this.db.updateJob(job)
        return
      }

      if (job.isStarted === false) {
        // make sure is not started
        if (details && details.State.Running === false) {
          try {
            await container.start()
            job.isStarted = true
            job.algoStartTimestamp = String(Date.now() / 1000)
            await this.db.updateJob(job)
            CORE_LOGGER.info(`Container started successfully for job ${job.jobId}`)

            await this.measureContainerBaseSize(job, container)
            return
          } catch (e) {
            // container failed to start
            job.algoStartTimestamp = String(Date.now() / 1000)
            job.algoStopTimestamp = String(Date.now() / 1000)
            try {
              const algoLogFile =
                this.getStoragePath() + '/' + job.jobId + '/data/logs/algorithm.log'
              writeFileSync(algoLogFile, String(e.message))
            } catch (e) {
              CORE_LOGGER.error(
                `Job ${job.jobId}: failed to write algorithm log file: ${e.message}`
              )
            }
            CORE_LOGGER.error(`Job ${job.jobId}: could not start container: ${e.message}`)
            job.status = C2DStatusNumber.AlgorithmFailed
            job.statusText = C2DStatusText.AlgorithmFailed

            job.isRunning = false
            job.dateFinished = String(Date.now() / 1000)
            this.recordJobFinished(job)
            await this.db.updateJob(job)
            await this.cleanupJob(job)
            return
          }
        }
      } else {
        const { canContinue, usedBytes } = await this.monitorDiskUsage(job)
        if (!canContinue) {
          // Job was terminated due to disk quota exceeded
          return
        }

        // Sample live runtime metrics (throttled to C2D_METRICS_INTERVAL_SECONDS). Reuses
        // the du(/) bytes just measured; transition paths below persist it via their own
        // db.updateJob(), and the still-running path persists only when a new sample was taken.
        const metricsSampled = await this.collectJobMetrics(job, usedBytes)

        const timeNow = Date.now() / 1000
        let expiry

        const buildDuration = this.getValidBuildDurationSeconds(job)
        // Never measure from the '0' sentinel: parseFloat('0') would place the start at the
        // Unix epoch and make an otherwise healthy container look instantly expired. If the
        // algo start is not recorded yet, treat the clock as starting now — the next sweep
        // will see the real timestamp.
        const algoStart = parseJobTimestamp(job.algoStartTimestamp) || timeNow
        if (buildDuration > 0) {
          // if job has build time, reduce the remaining algorithm runtime budget
          expiry = algoStart + job.maxJobDuration - buildDuration
        } else expiry = algoStart + job.maxJobDuration
        CORE_LOGGER.debug(
          'container running since timeNow: ' + timeNow + ' , Expiry: ' + expiry
        )
        if (timeNow > expiry || job.stopRequested) {
          // we need to stop the container
          // make sure is running
          if (details.State.Running === true) {
            try {
              await container.stop()
            } catch (e) {
              // we should never reach this, unless the container is already stopped or deleted by someone else
              logDockerCleanupError(
                e,
                `Job ${job.jobId}: could not stop container: ${e.message}`
              )
            }
          }
          job.isStarted = false
          job.status = C2DStatusNumber.PublishingResults
          job.statusText = C2DStatusText.PublishingResults
          job.algoStopTimestamp = String(Date.now() / 1000)
          job.isRunning = false
          await this.db.updateJob(job)
          return
        } else {
          if (details.State.Running === false) {
            job.isStarted = false
            job.status = C2DStatusNumber.PublishingResults
            job.statusText = C2DStatusText.PublishingResults
            const containerFinishedAt =
              new Date(details.State.FinishedAt).getTime() / 1000
            job.algoStopTimestamp = String(
              containerFinishedAt > parseFloat(job.algoStartTimestamp)
                ? containerFinishedAt
                : Date.now() / 1000
            )
            job.isRunning = false
            await this.db.updateJob(job)
            return
          }
          // Container still running and not transitioning this tick: persist the fresh
          // metrics snapshot if one was just taken (piggybacks on no other write here).
          if (metricsSampled) await this.db.updateJob(job)
        }
      }
    }
    if (job.status === C2DStatusNumber.PublishingResults) {
      // get output
      job.status = C2DStatusNumber.JobSettle
      job.statusText = C2DStatusText.JobSettle
      let container
      try {
        container = this.docker.getContainer(job.jobId + '-algoritm')
      } catch (e) {
        CORE_LOGGER.error(`Job ${job.jobId}: could not retrieve container: ${e.message}`)
        job.isRunning = false
        job.dateFinished = String(Date.now() / 1000)
        this.recordJobFinished(job)
        try {
          const algoLogFile =
            this.getStoragePath() + '/' + job.jobId + '/data/logs/algorithm.log'
          writeFileSync(algoLogFile, String(e.message))
        } catch (e) {
          CORE_LOGGER.error(
            `Job ${job.jobId}: failed to write algorithm log file: ${e.message}`
          )
        }
        await this.db.updateJob(job)
        await this.cleanupJob(job)
        return
      }
      const state = await this.inspectContainer(container)
      if (state) {
        job.terminationDetails.OOMKilled = state.OOMKilled
        job.terminationDetails.exitCode = state.ExitCode
      } else {
        job.terminationDetails.OOMKilled = null
        job.terminationDetails.exitCode = null
      }
      // Final runtime-metrics snapshot before the container is removed by cleanup: captures
      // last CPU seconds, peak memory, final disk usage and exit/OOM info for postmortems.
      // Reuse the last du(/)-measured disk usage (jobs don't inspect size:true, so buildSnapshot
      // would otherwise fall back to an unset SizeRw and report 0).
      await this.collectJobMetrics(job, job.runtimeMetrics?.disk?.usedBytes, true)
      try {
        if (container) {
          if (job.outputBucketId) {
            CORE_LOGGER.debug(
              `Job ${job.jobId}: results stored in bucket ${job.outputBucketId}`
            )
          } else if (job.output) {
            const decryptedOutput = await this.keyManager.decrypt(
              Uint8Array.from(Buffer.from(job.output, 'hex')),
              EncryptMethod.ECIES
            )
            const output = JSON.parse(decryptedOutput.toString()) as ComputeOutput
            const storage = Storage.getStorageClass(
              output.remoteStorage,
              this.getConfig()
            )

            if (
              storage.hasUpload &&
              'upload' in storage &&
              typeof storage.upload === 'function'
            ) {
              let uploadStream = tarToZip(
                await container.getArchive({ path: '/data/outputs' })
              )
              if (output.encryption && output.encryption?.key) {
                const enc = output.encryption
                const key = Uint8Array.from(Buffer.from(enc.key, 'hex'))
                uploadStream = this.keyManager.encryptStream(
                  uploadStream,
                  enc.encryptMethod,
                  key
                )
              }
              const fname =
                'outputs-' + this.getC2DConfig().hash + '-' + job.jobId + '.zip'
              await (
                storage as unknown as {
                  upload: (name: string, stream: Readable) => Promise<unknown>
                }
              ).upload(fname, uploadStream)
            } else {
              await this.archiveComputeOutputs(container, job.jobId)
            }
          } else {
            await this.archiveComputeOutputs(container, job.jobId)
          }
        }
      } catch (e) {
        CORE_LOGGER.error(
          `Job ${job.jobId}: failed to get outputs archive: ${errorSummary(e)}`
        )
        job.status = C2DStatusNumber.ResultsUploadFailed
        job.statusText = C2DStatusText.ResultsUploadFailed
      }
      job.isRunning = false
      job.dateFinished = String(Date.now() / 1000)
      this.recordJobFinished(job)
      await this.db.updateJob(job)
      await this.cleanupJob(job)
    }
  }

  private async archiveComputeOutputs(
    container: Dockerode.Container,
    jobId: string
  ): Promise<void> {
    const folder = path.join(this.getStoragePath(), jobId, 'data/outputs')
    const file = path.join(folder, 'outputs.zip')
    const partial = file + '.partial'
    try {
      const tar = await container.getArchive({ path: '/data/outputs' })
      mkdirSync(folder, { recursive: true })
      await pipeline(tarToZip(tar), createWriteStream(partial))
      renameSync(partial, file)
    } catch (e) {
      rmSync(partial, { force: true })
      throw e
    }
  }

  private async failJobDataProvisioning(
    job: DBComputeJob,
    detail?: string
  ): Promise<void> {
    job.status = C2DStatusNumber.DataProvisioningFailed
    // Surface the specific reason (e.g. a refused rw bucket mount) in the job's status text, not
    // only in the node log — otherwise the caller sees a bare "Data provisioning failed".
    job.statusText = detail
      ? `${C2DStatusText.DataProvisioningFailed}: ${detail}`
      : C2DStatusText.DataProvisioningFailed
    job.isRunning = false
    job.dateFinished = String(Date.now() / 1000)
    this.recordJobFinished(job)
    await this.db.updateJob(job)
    await this.cleanupJob(job)
  }

  private parseCpusetString(cpuset: string): number[] {
    const cores: number[] = []
    if (!cpuset) return cores
    for (const part of cpuset.split(',')) {
      if (part.includes('-')) {
        const [start, end] = part.split('-').map(Number)
        for (let i = start; i <= end; i++) {
          cores.push(i)
        }
      } else {
        cores.push(Number(part))
      }
    }
    return cores
  }

  /**
   * Expands the cpu resource's cpuList config (format already schema-validated) into
   * `configuredCpuList` and checks it against this host's CPU count. Throws when the
   * list references cores the host doesn't have — a config error; fail fast (abort node
   * startup, or surface the error to the admin on a config push) rather than silently
   * pin elsewhere or leave a half-initialized engine behind.
   */
  private resolveConfiguredCpuList(
    envConfig: { resources?: ComputeResource[] },
    ncpu: number
  ): void {
    this.configuredCpuList = null
    const cpuConfigEntry = (envConfig.resources ?? []).find((r) => r.id === 'cpu')
    if (!cpuConfigEntry?.cpuList) return
    const cores = this.parseCpusetString(cpuConfigEntry.cpuList)
    const outOfRange = cores.filter((c) => c >= ncpu)
    if (outOfRange.length > 0) {
      throw new Error(
        `C2D Engine ${this.getC2DConfig().hash}: invalid cpuList "${cpuConfigEntry.cpuList}" — core IDs [${outOfRange.join(',')}] don't exist on this host (${ncpu} CPUs, valid IDs: 0-${ncpu - 1})`
      )
    }
    this.configuredCpuList = cores
  }

  private allocateCpus(jobId: string, count: number, envId: string): string | null {
    const envCores = this.envCpuCoresMap.get(envId)
    if (!envCores || envCores.length === 0 || count <= 0) return null
    const existing = this.cpuAllocations.get(jobId)
    if (existing && existing.length > 0) {
      const cpusetStr = existing.join(',')
      CORE_LOGGER.debug(
        `CPU affinity: reusing existing cores [${cpusetStr}] for job ${jobId}`
      )
      return cpusetStr
    }

    const usedCores = new Set<number>()
    for (const cores of this.cpuAllocations.values()) {
      for (const core of cores) {
        usedCores.add(core)
      }
    }

    const freeCores: number[] = []
    for (const core of envCores) {
      if (!usedCores.has(core)) {
        freeCores.push(core)
        if (freeCores.length === count) break
      }
    }

    if (freeCores.length < count) {
      CORE_LOGGER.warn(
        `CPU affinity: not enough free cores for job ${jobId} in env ${envId} (requested=${count}, available=${freeCores.length}/${envCores.length})`
      )
      return null
    }

    this.cpuAllocations.set(jobId, freeCores)
    const cpusetStr = freeCores.join(',')
    CORE_LOGGER.debug(`CPU affinity: allocated cores [${cpusetStr}] to job ${jobId}`)
    return cpusetStr
  }

  private releaseCpus(jobId: string): void {
    const cores = this.cpuAllocations.get(jobId)
    if (cores) {
      CORE_LOGGER.debug(
        `CPU affinity: released cores [${cores.join(',')}] from job ${jobId}`
      )
      this.cpuAllocations.delete(jobId)
    }
  }

  /**
   * On startup, inspects running Docker containers to rebuild the CPU allocation map.
   */
  private async rebuildCpuAllocations(): Promise<void> {
    if (this.envCpuCoresMap.size === 0) return
    try {
      const jobs = await this.db.getRunningJobs(this.getC2DConfig().hash)
      for (const job of jobs) {
        try {
          const container = this.docker.getContainer(job.jobId + '-algoritm')
          const info = await container.inspect()
          const cpuset = info.HostConfig?.CpusetCpus
          if (cpuset) {
            const cores = this.parseCpusetString(cpuset)
            if (cores.length > 0) {
              this.cpuAllocations.set(job.jobId, cores)
              CORE_LOGGER.debug(
                `CPU affinity: recovered allocation [${cpuset}] for running job ${job.jobId}`
              )
            }
          }
        } catch (e) {
          // Container may not exist yet (e.g., job is in pull/build phase)
        }
      }
    } catch (e) {
      CORE_LOGGER.error(`CPU affinity: failed to rebuild allocations: ${e.message}`)
    }
  }

  /**
   * On startup, inspects running Docker service containers to rebuild the CPU allocation
   * map. Statuses without a container yet (Starting/Locking/PullImage/BuildImage/Claiming)
   * are skipped; Running/Error services with a still-present (even if exited) container
   * keep their cores reserved, matching the "reserved until explicit restart/stop/expiry"
   * semantics that getRunningServiceJobs already relies on.
   */
  private async rebuildServiceCpuAllocations(): Promise<void> {
    if (this.envCpuCoresMap.size === 0) return
    try {
      const services = await this.db.getRunningServiceJobs(this.getC2DConfig().hash)
      for (const job of services) {
        if (!job.containerId) continue
        try {
          const container = this.docker.getContainer(job.containerId)
          const info = await container.inspect()
          const cpuset = info.HostConfig?.CpusetCpus
          if (cpuset) {
            const cores = this.parseCpusetString(cpuset)
            if (cores.length > 0) {
              this.cpuAllocations.set(job.serviceId, cores)
              CORE_LOGGER.debug(
                `CPU affinity: recovered allocation [${cpuset}] for running service ${job.serviceId}`
              )
            }
          }
        } catch (e) {
          // Container may be gone
        }
      }
    } catch (e) {
      CORE_LOGGER.error(
        `CPU affinity: failed to rebuild service allocations: ${e.message}`
      )
    }
  }

  private async cleanupJob(job: DBComputeJob) {
    // cleaning up
    // - claim payment or release lock
    //  - get algo logs
    //  - delete volume
    //  - delete container

    this.jobImageSizes.delete(job.jobId)
    this.bucketAccountingDisabled.delete(job.jobId)
    this.jobBucketBytes.delete(job.jobId)
    this.releaseCpus(job.jobId)

    try {
      const container = this.docker.getContainer(job.jobId + '-algoritm')
      if (container) {
        if (job.status !== C2DStatusNumber.AlgorithmFailed) {
          writeFileSync(
            this.getStoragePath() + '/' + job.jobId + '/data/logs/algorithm.log',
            await container.logs({
              stdout: true,
              stderr: true,
              follow: false
            })
          )
        }
        await container.remove()
      }
    } catch (e) {
      if (!isBenignDockerError(e)) {
        CORE_LOGGER.error(
          `Job ${job.jobId}: failed to remove container ${job.jobId}-algoritm: ${e.message}`
        )
      }
    }
    try {
      const volume = this.docker.getVolume(job.jobId + '-volume')
      if (volume) {
        try {
          await volume.remove()
        } catch (e) {
          // 404: already removed by an earlier cleanup pass
          logDockerCleanupError(
            e,
            `Job ${job.jobId}: failed to remove volume ${job.jobId}-volume: ${e.message}`
          )
        }
      }
    } catch (e) {
      CORE_LOGGER.error(`Job ${job.jobId}: container volume not found: ${e.message}`)
    }
    // remove any S3 persistent-storage (volume-plugin) volumes created for this job. Ordering is
    // load-bearing: the algorithm container was stopped (PublishingResults) and removed above, and
    // removing the last container referencing an rclone volume makes Docker unmount it, which flushes
    // the plugin's VFS cache to S3. Combined with vfs-write-back=0s on the writable output mount (see
    // PersistentStorageS3.buildVolumeMount), that drains any cached output writes BEFORE the volume is
    // torn down here, so we never remove the volume with uploads still pending.
    await this.removePersistentStorageVolumes(job.jobId)
    try {
      // remove folders
      rmSync(this.getStoragePath() + '/' + job.jobId + '/data/inputs', {
        recursive: true,
        force: true
      })
    } catch (e) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: could not delete inputs from ${this.getStoragePath()}: ${e.message}`
      )
    }
    try {
      rmSync(this.getStoragePath() + '/' + job.jobId + '/data/transformations', {
        recursive: true,
        force: true
      })
    } catch (e) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: could not delete algorithms from ${this.getStoragePath()}: ${e.message}`
      )
    }
    try {
      // Node-local copies of per-file persistent-storage inputs (staged in ConfiguringVolumes,
      // normally already removed by uploadData after putArchive; this covers a job that failed
      // before uploadData ran).
      rmSync(this.getStoragePath() + '/' + job.jobId + '/data/persistentStorage', {
        recursive: true,
        force: true
      })
    } catch (e) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: could not delete staged bucket inputs from ${this.getStoragePath()}: ${e.message}`
      )
    }
  }

  private deleteOutputFolder(job: DBComputeJob) {
    rmSync(this.getStoragePath() + '/' + job.jobId + '/data/outputs/', {
      recursive: true,
      force: true
    })
  }

  // Accepts any job-like with a `resources` list (DBComputeJob and ServiceJob share the shape), so
  // it can size the persistent-storage VFS cache cap for both compute jobs and on-demand services.
  private getDiskQuota(job: {
    resources?: Array<{ id: string; amount: number }>
  }): number {
    if (!job.resources) return 0

    const diskResource = job.resources.find((resource) => resource.id === 'disk')
    return diskResource ? diskResource.amount : 0
  }

  // Inspect the real runtime size of the container
  private async measureContainerBaseSize(
    job: DBComputeJob,
    container: Dockerode.Container
  ): Promise<void> {
    try {
      if (this.jobImageSizes.has(job.jobId)) {
        CORE_LOGGER.debug(`Using cached base size for job ${job.jobId.slice(-8)}`)
        return
      }

      // Wait for container filesystem to stabilize
      await new Promise((resolve) => setTimeout(resolve, 3000))

      // null (unmeasurable) → cache 0 so the quota check counts the whole container, as before.
      // Subtract the whole-bucket mounts (buckets[]): they are bind-mounted under /data and a
      // `du /` descends into them, but their content is billed against the BUCKET's own quota,
      // not the job disk. Excluding them from BOTH the baseline and each runtime tick keeps the
      // subtraction consistent, so only what the algorithm writes to its ephemeral disk counts.
      const rawBaseSize = (await this.getContainerDiskUsage(container.id, '/')) ?? 0
      const bucketBaseBytes = await this.getBucketMountsDiskUsage(job, container.id)
      // If the buckets could not be measured at baseline, mark the job so runtime enforcement is
      // SKIPPED (see monitorDiskUsage): we cannot separate bucket bytes from ephemeral disk, and
      // counting a bucket-inclusive total would charge bucket growth — e.g. an rw bucket being
      // filled — to the job. The bucket's own kernel quota still bounds the bucket. Otherwise
      // exclude the bucket bytes from the baseline.
      let actualBaseSize: number
      if (bucketBaseBytes === null) {
        // Buckets unmeasurable at baseline: baseline keeps the bucket bytes, and runtime will also
        // count the raw (bucket-inclusive) total so the two stay consistent and the job is still
        // ENFORCED (not skipped). A ro bucket's bytes cancel; a growing rw bucket is conservatively
        // charged and bounded by its own quota.
        this.bucketAccountingDisabled.add(job.jobId)
        actualBaseSize = Math.max(0, rawBaseSize)
      } else {
        actualBaseSize = Math.max(0, rawBaseSize - bucketBaseBytes)
        // Seed the last-known bucket size so a tick that cannot re-measure the buckets can fail
        // closed by subtracting this figure rather than skipping enforcement.
        this.jobBucketBytes.set(job.jobId, bucketBaseBytes)
      }
      this.jobImageSizes.set(job.jobId, actualBaseSize)

      CORE_LOGGER.debug(
        `Base container ${job.containerImage} runtime size: ${(
          actualBaseSize /
          1024 /
          1024 /
          1024
        ).toFixed(2)}GB`
      )
    } catch (error) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: failed to measure base container size: ${error.message}`
      )
      this.jobImageSizes.set(job.jobId, 0)
    }
  }

  // Returns the measured bytes, or null when the container cannot be measured (not running,
  // gone, unreadable `du` output). null means "unknown" — distinct from a real 0 — so callers
  // never report an unmeasurable container as "0 bytes used".
  private async getContainerDiskUsage(
    containerName: string,
    path: string = '/data',
    timeoutMs?: number
  ): Promise<number | null> {
    try {
      const container = this.docker.getContainer(containerName)
      const containerInfo = await container.inspect()
      if (!containerInfo.State.Running) {
        CORE_LOGGER.debug(
          `Container ${containerName} is not running, cannot check disk usage`
        )
        return null
      }

      // Without a TTY, Docker's 8-byte stream headers can read as digits prepended to the size.
      const exec = await container.exec({
        Cmd: ['du', '-sb', path],
        AttachStdout: true,
        AttachStderr: true,
        Tty: true
      })

      const stream = await exec.start({ Detach: false, Tty: true })

      let timedOut = false
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true
              stream.destroy()
            }, timeoutMs)
          : undefined
      const chunks: Buffer[] = []
      try {
        for await (const chunk of stream) {
          chunks.push(chunk as Buffer)
        }
      } catch (error) {
        if (!timedOut) {
          throw error
        }
      } finally {
        clearTimeout(timer)
      }
      if (timedOut) {
        CORE_LOGGER.warn(
          `du ${path} in ${containerName} did not finish within ${timeoutMs / 1000}s`
        )
        return null
      }

      const output = Buffer.concat(chunks).toString()

      // The size line follows any "du: cannot access" lines, which the TTY merges in.
      const match = output.match(/^(\d+)\t/m)
      return match ? parseInt(match[1], 10) : null
    } catch (error) {
      CORE_LOGGER.error(
        `Failed to get container disk usage for ${containerName}: ${error.message}`
      )
      return null
    }
  }

  // Total bytes under the job's whole-bucket mounts (buckets[]), measured inside the container
  // at /data/persistentStorage/<bucketId>. Subtracted from the `du /` total (baseline + each
  // tick) so bucket content — which carries the bucket's OWN kernel quota — never counts toward
  // the job's priced ephemeral disk. No buckets ⇒ 0 (no extra `du`).
  //
  // Returns null ("unknown") if ANY bucket cannot be measured: treating an unmeasurable bucket as
  // 0 would leave its bytes in the `du /` total and could push a well-behaved job over quota and
  // mark it DiskQuotaExceeded. A measured 0 is a real value and stays valid. Each scan is bounded
  // by a timeout so one stalled bucket cannot hang the engine loop; the scans run in parallel
  // (after the root scan), so N buckets cost ~one timeout, not N * timeout — a serial loop would
  // stall this tick for up to MAX_BUCKET_MOUNTS * MANIFEST_DU_TIMEOUT_MS. On an unknown sample the
  // caller does NOT skip enforcement (that was A3): it falls back to the last-known bucket size, so
  // a tenant cannot switch off the job's disk limit by forcing this scan to time out.
  private async getBucketMountsDiskUsage(
    job: DBComputeJob,
    containerName: string,
    timeoutMs: number = MANIFEST_DU_TIMEOUT_MS
  ): Promise<number | null> {
    // getContainerDiskUsage catches its own errors and resolves to null (never rejects), so
    // Promise.all cannot produce an unhandled rejection here.
    const usage = await Promise.all(
      (job.buckets ?? []).map((b) =>
        this.getContainerDiskUsage(
          containerName,
          `/data/persistentStorage/${b.bucketId}`,
          timeoutMs
        )
      )
    )
    let total = 0
    for (const bytes of usage) {
      if (bytes === null) return null // unknown: do not treat as empty
      if (bytes > 0) total += bytes
    }
    return total
  }

  // A writable mount the hard caps do NOT bound. The caps cover exactly two areas: the container
  // root (HostConfig.StorageOpt) and the /data volume (DriverOpts size). Any OTHER writable mount
  // escapes both — a RW output-bucket bind at /data/outputs, or a writable operator
  // advancedConfig.Binds entry. Such a mount must keep the du/df monitor ON (which sizes du(/),
  // so it counts these): turning it off would leave that area unbounded under the rented disk.
  // Read-only mounts (e.g. input-bucket binds) and the capped /data volume do not count.
  private hasUncappedWritableMount(hostConfig: HostConfig): boolean {
    const mountUncapped = (hostConfig.Mounts ?? []).some(
      (m) => m.ReadOnly === false && m.Target !== '/data'
    )
    // Bind string: "src:dst[:opts]"; writable unless its comma-separated opts include "ro".
    const bindUncapped = (hostConfig.Binds ?? []).some(
      (b) => !b.split(':').slice(2).join(':').split(',').includes('ro')
    )
    return mountUncapped || bindUncapped
  }

  // Returns whether the job may keep running, plus the measured algorithm disk usage in
  // bytes (undefined when there is no disk quota to measure against). The byte figure is
  // reused by the metrics collector so it does not run a second `du`.
  private async monitorDiskUsage(
    job: DBComputeJob
  ): Promise<{ canContinue: boolean; usedBytes?: number }> {
    // Hard-capped jobs are enforced by the filesystem quota, not this sampler: skip the
    // expensive du(/) AND the quota-stop branch entirely. Disk-full surfaces as an in-container
    // ENOSPC (the workload keeps running / may crash on its own), never a DiskQuotaExceeded stop.
    // Gated on the CURRENT capability too, not just the persisted flag: if the daemon lost
    // quotas (or the operator forced DISK_HARD_CAP off) mid-job, the monitor resumes at once.
    if (job.diskHardCapped && this.isDiskHardCapActive()) return { canContinue: true }
    const diskQuota = this.getDiskQuota(job)
    if (diskQuota <= 0) return { canContinue: true }

    const containerName = job.jobId + '-algoritm'
    const rawTotalUsage = await this.getContainerDiskUsage(containerName, '/')
    if (rawTotalUsage === null) {
      // Unmeasurable this tick (container already exited, or `du` unreadable). Enforcing a
      // quota on a number we do not have would be wrong, and reporting it as 0 would wipe the
      // last known figure off the snapshot — so report "unknown" and let the job continue.
      CORE_LOGGER.debug(
        `[metrics] job ${job.jobId}: disk usage unmeasurable this tick — keeping the last known figure`
      )
      return { canContinue: true }
    }
    // Exclude the whole-bucket mounts, same as the baseline (see measureContainerBaseSize): a
    // bucket's bytes are billed against the bucket's own quota, so an rw bucket the algorithm
    // fills (or one another authorized writer grows) must not be charged to the job's disk.
    let totalUsage: number
    if (!job.buckets?.length) {
      totalUsage = rawTotalUsage // no bucket mounts to separate out
    } else if (this.bucketAccountingDisabled.has(job.jobId)) {
      // Buckets exist but could not be measured at baseline, so their bytes cannot be separated out.
      // We FAIL CLOSED by enforcing against the raw (bucket-inclusive) total rather than skipping —
      // the baseline also included the bucket bytes, so for a read-only bucket they cancel and only
      // the algorithm's ephemeral disk is charged. (Skipping here was A3: a tenant mounting a ro
      // bucket pre-filled with enough files to make `du` time out could switch off enforcement and
      // leave the writable layer unbounded.) A growing rw bucket is conservatively charged and is
      // itself bounded by its own kernel quota.
      totalUsage = rawTotalUsage
    } else {
      let bucketBytes = await this.getBucketMountsDiskUsage(job, containerName)
      if (bucketBytes === null) {
        // Unknown this tick (e.g. a `du` timeout a tenant can force with a bucket full of files).
        // Do NOT skip enforcement — that was the A3 hole. Fail closed: subtract the LAST-KNOWN
        // bucket size (seeded at baseline, refreshed on every measured tick) so the ephemeral disk
        // stays bounded. For a ro bucket the last-known figure is exact; for a growing rw bucket it
        // slightly under-counts growth, which the bucket's own quota bounds anyway.
        bucketBytes = this.jobBucketBytes.get(job.jobId) ?? 0
        CORE_LOGGER.debug(
          `[metrics] job ${job.jobId}: bucket disk usage unmeasurable this tick — enforcing with ` +
            `the last-known bucket size (${bucketBytes} bytes) instead of skipping`
        )
      } else {
        // Remember this measurement for a future tick that cannot measure (fail-closed fallback).
        this.jobBucketBytes.set(job.jobId, bucketBytes)
      }
      totalUsage = Math.max(0, rawTotalUsage - bucketBytes)
    }
    const baseImageSize = this.jobImageSizes.get(job.jobId) || 0
    const algorithmUsage = Math.max(0, totalUsage - baseImageSize)

    const usageGB = (algorithmUsage / 1024 / 1024 / 1024).toFixed(2)
    const quotaGB = diskQuota.toFixed(1)
    const usagePercent = (
      (algorithmUsage / 1024 / 1024 / 1024 / diskQuota) *
      100
    ).toFixed(1)

    CORE_LOGGER.debug(
      `Job ${job.jobId.slice(-8)} disk: ${usageGB}GB / ${quotaGB}GB (${usagePercent}%)`
    )

    if (algorithmUsage / 1024 / 1024 / 1024 > diskQuota) {
      CORE_LOGGER.info(
        `Job ${job.jobId} stopped: disk quota exceeded (${usageGB}GB / ${quotaGB}GB)`
      )

      try {
        const container = this.docker.getContainer(containerName)
        await container.stop()
        CORE_LOGGER.debug(`Container stopped for job ${job.jobId}`)
      } catch (e) {
        logDockerCleanupError(
          e,
          `Job ${job.jobId}: could not stop container after disk quota exceeded: ${e.message}`
        )
      }

      job.status = C2DStatusNumber.DiskQuotaExceeded
      job.statusText = C2DStatusText.DiskQuotaExceeded
      job.isRunning = false
      job.isStarted = false
      job.algoStopTimestamp = String(Date.now() / 1000)
      job.dateFinished = String(Date.now() / 1000)

      // Final metrics snapshot before the container is torn down (records the last CPU
      // seconds, peak memory, final disk usage and exit info for postmortems).
      await this.collectJobMetrics(job, algorithmUsage, true)
      this.recordJobFinished(job)
      await this.db.updateJob(job)
      await this.cleanupJob(job)

      return { canContinue: false, usedBytes: algorithmUsage }
    }

    return { canContinue: true, usedBytes: algorithmUsage }
  }

  // Resolves the container's requested allocation as bytes/cores for the metrics snapshot.
  private getJobMetricsAllocation(job: DBComputeJob): {
    cpu: number
    ramBytes: number
    diskBytes: number
  } {
    const cpu = this.getResourceRequest(job.resources, 'cpu') || 0
    const ramGb = this.getResourceRequest(job.resources, 'ram') || 0
    const diskGb = this.getDiskQuota(job)
    return {
      cpu,
      ramBytes: ramGb * 1024 * 1024 * 1024,
      diskBytes: diskGb * 1024 * 1024 * 1024
    }
  }

  // Increments the `ocean.compute.jobs.finished` counter with a bounded status label (the
  // C2DStatusNumber enum key, not free text). Called at the docker engine's job-finalization
  // sites, right after `job.dateFinished` is set. Guarded so a telemetry failure can never
  // turn a successful finalization into a failed one.
  private recordJobFinished(job: DBComputeJob): void {
    try {
      // disk quota and image build failures already log their cause at info
      if (
        job.status !== C2DStatusNumber.DiskQuotaExceeded &&
        job.status !== C2DStatusNumber.BuildImageFailed
      ) {
        CORE_LOGGER.info(`Job ${job.jobId} finished: ${job.statusText}`)
      }
      cJobsFinished.add(1, {
        engine: this.getC2DConfig().hash,
        status: C2DStatusNumber[job.status] ?? String(job.status)
      })
    } catch (e: any) {
      CORE_LOGGER.throttled(
        'metrics:jobs-finished',
        'warn',
        `[metrics] jobs.finished counter failed: ${e?.message}`
      )
    }
  }

  // Sample the host's GPUs (all of them, not just those held by a running job) so the compute
  // dashboard shows GPU health even while idle. Throttled to the metrics cadence and strictly
  // best-effort: a mid-tick throw never disturbs the loop and leaves the previous snapshot in
  // place, while a completed sample that read no device clears the snapshot — so a GPU that has
  // dropped off the bus (or NVML gone unavailable) surfaces as a gap, not frozen stale readings.
  // No-ops entirely on a node that declares no GPU resources, so pure-CPU nodes never touch NVML.
  private async refreshHostGpuSnapshot(): Promise<void> {
    try {
      if (!isMetricsCollectionEnabled()) return
      const now = Date.now()
      if (now - (this.lastHostGpuSampleAt ?? 0) < getMetricsIntervalSeconds() * 1000) {
        return
      }
      const connection = await this.getC2DConfig().connection
      const gpuResources = (connection?.resources ?? []).filter(
        (r: ComputeResource) => String(r.type).toLowerCase() === 'gpu'
      )
      if (gpuResources.length === 0) return // pure-CPU node: never load NVML
      // Stamp the throttle only once we know there are GPUs worth sampling.
      this.lastHostGpuSampleAt = now
      const snapshot = await this.gpuMetrics.sampleHost(gpuResources)
      this.hostGpuSnapshot = (snapshot ?? []).map((g) => ({
        resourceId: g.resourceId,
        vendor: g.vendor,
        utilizationPercent: g.utilizationPercent ?? undefined,
        memoryUsedBytes: g.memoryUsedBytes ?? undefined,
        memoryTotalBytes: g.memoryTotalBytes ?? undefined,
        temperatureC: g.temperatureC,
        powerWatts: g.powerWatts
      }))
    } catch (e: any) {
      CORE_LOGGER.throttled(
        'metrics:host-gpu',
        'warn',
        `[metrics] host gpu sample failed: ${e?.message}`
      )
    }
  }

  // ONE line per sampling interval with the engine's whole live resource picture, plus a
  // "pressure" line for each workload that is close to a limit. This is the admin's entry
  // point into the metrics: `grep '\[metrics\]'` for everything, `grep '\[metrics\] summary'`
  // for the roll-up, `grep '\[metrics\] pressure'` for what is about to hurt.
  //
  // Reads the snapshots already sampled this tick (no extra Docker or DB calls) and is
  // throttled to C2D_METRICS_INTERVAL_SECONDS — the loop itself ticks every 2s, but snapshots
  // only refresh once per interval, so logging every tick would just repeat numbers.
  // Never throws: a logging failure must not touch the loop.
  private logMetricsSummary(
    jobs: DBComputeJob[] = [],
    services: ServiceJob[] = []
  ): void {
    try {
      if (!isMetricsCollectionEnabled()) return
      const now = Date.now()
      if (now - (this.lastMetricsSummaryAt ?? 0) < getMetricsIntervalSeconds() * 1000) {
        return
      }
      this.lastMetricsSummaryAt = now

      const sampled: Array<{
        kind: string
        id: string
        metrics: ContainerMetricsSnapshot
      }> = []
      for (const job of jobs) {
        if (job.runtimeMetrics) {
          sampled.push({ kind: 'job', id: job.jobId, metrics: job.runtimeMetrics })
        }
      }
      for (const svc of services) {
        if (svc.runtimeMetrics) {
          sampled.push({
            kind: 'service',
            id: svc.serviceId,
            metrics: svc.runtimeMetrics
          })
        }
      }

      if (sampled.length === 0) {
        // Nothing running, or nothing sampled yet — say which, so silence is never ambiguous.
        if (jobs.length + services.length > 0) {
          CORE_LOGGER.debug(
            `[metrics] summary engine ${this.getC2DConfig().hash}: ${jobs.length} job(s) / ` +
              `${services.length} service(s) running, none sampled yet`
          )
        }
        // A well-formed, all-zero aggregate is preferable to leaving the previous tick's
        // (now stale) numbers cached: the gauge callback would otherwise keep reporting a
        // ghost workload after the last job/service finished. hostCores/runningJobs are
        // still real (cheap, in scope) so dashboards don't lose those while idle.
        this.lastAggregate = {
          cpuPercent: 0,
          coresAllocated: 0,
          hostCores: this.physicalLimits.get('cpu') ?? 0,
          throttledCount: 0,
          memUsed: 0,
          memLimit: 0,
          diskUsed: 0,
          rxBytes: 0,
          txBytes: 0,
          sampledCount: 0,
          oldestSampleAgeSeconds: 0,
          runningJobs: jobs.length,
          runningFreeJobs: jobs.filter((j) => j.isFree).length,
          queuedJobs: this.lastQueuedTotals?.queued,
          queuedFreeJobs: this.lastQueuedTotals?.queuedFree,
          gpus: []
        }
        return
      }

      let cpuPercent = 0
      let coresAllocated = 0
      let memUsed = 0
      let memLimit = 0
      let diskUsed = 0
      let rxBytes = 0
      let txBytes = 0
      let gpuDevices = 0
      let throttledCount = 0
      let oldestSampleAgeSeconds = 0
      for (const { metrics } of sampled) {
        cpuPercent += metrics.cpu.usagePercent
        coresAllocated += metrics.cpu.allocated
        memUsed += metrics.memory.usageBytes
        memLimit += metrics.memory.limitBytes
        diskUsed += metrics.disk.usedBytes
        rxBytes += metrics.network?.rxBytes ?? 0
        txBytes += metrics.network?.txBytes ?? 0
        gpuDevices += metrics.gpu?.length ?? 0
        if (metrics.cpu.throttledPeriods > 0) throttledCount++
        const age = (now - new Date(metrics.collectedAt).getTime()) / 1000
        if (Number.isFinite(age) && age > oldestSampleAgeSeconds) {
          oldestSampleAgeSeconds = age
        }
      }
      const hostCores = this.physicalLimits.get('cpu') ?? 0

      CORE_LOGGER.debug(
        `[metrics] summary engine ${this.getC2DConfig().hash}: ` +
          `${jobs.length} job(s) / ${services.length} service(s), ${sampled.length} sampled | ` +
          `cpu ${cpuPercent.toFixed(1)}% of host${hostCores ? ` (${hostCores} core(s))` : ''}, ` +
          `${coresAllocated} core(s) allocated, ${throttledCount} throttled | ` +
          `mem ${formatBytes(memUsed)}/${formatBytes(memLimit)} allocated | ` +
          `disk ${formatBytes(diskUsed)} | net rx ${formatBytes(rxBytes)} tx ${formatBytes(txBytes)} | ` +
          `gpu ${gpuDevices} device(s) | oldest sample ${oldestSampleAgeSeconds.toFixed(0)}s ago`
      )

      for (const { kind, id, metrics } of sampled) {
        const pressure: string[] = []
        if (metrics.memory.limitBytes > 0 && metrics.memory.usagePercent >= 90) {
          pressure.push(
            `mem ${metrics.memory.usagePercent}% of limit (OOM kill risk, peak ` +
              `${formatBytes(metrics.memory.peakUsageBytes)})`
          )
        }
        if (metrics.disk.usagePercent !== undefined && metrics.disk.usagePercent >= 90) {
          pressure.push(`disk ${metrics.disk.usagePercent}% of quota (job stop risk)`)
        }
        if (metrics.pids.limit > 0 && metrics.pids.current / metrics.pids.limit >= 0.8) {
          pressure.push(`pids ${metrics.pids.current}/${metrics.pids.limit}`)
        }
        if (metrics.cpu.throttledPeriods > 0) {
          pressure.push(
            `cpu throttled ${metrics.cpu.throttledPeriods} periods / ` +
              `${metrics.cpu.throttledSeconds}s (undersized cpu request)`
          )
        }
        if (pressure.length > 0) {
          CORE_LOGGER.debug(`[metrics] pressure ${kind} ${id}: ${pressure.join(', ')}`)
        }
      }

      // Dedupe GPUs by resourceId across every sampled job/service: a shareable GPU
      // (`shared: true`) is reported identically by each job holding it, so summing would
      // multiply a single device's utilization/memory by however many jobs share it. The
      // first sample seen for a resourceId is kept — all samples for the same device carry
      // the same device-level reading within one tick.
      const gpuByResourceId = new Map<string, ComputeGpuAggregate>()
      for (const { metrics } of sampled) {
        for (const g of metrics.gpu ?? []) {
          if (!gpuByResourceId.has(g.resourceId)) {
            gpuByResourceId.set(g.resourceId, {
              resourceId: g.resourceId,
              vendor: g.vendor,
              utilizationPercent: g.utilizationPercent ?? undefined,
              memoryUsedBytes: g.memoryUsedBytes ?? undefined,
              memoryTotalBytes: g.memoryTotalBytes ?? undefined,
              temperatureC: g.temperatureC,
              powerWatts: g.powerWatts
            })
          }
        }
      }

      // runningJobs/runningFreeJobs are a free split of the `jobs` param already in scope
      // (no extra DB call). Queued counts need getUsedResources() per env (async,
      // per-environment) which is not cheaply available inside this sync summary, so they
      // are read from the cache getComputeEnvironments() last stamped on this.lastQueuedTotals
      // instead — left undefined only if that cache hasn't been populated yet, in which case
      // the gauge callback simply skips observing them.
      this.lastAggregate = {
        cpuPercent,
        coresAllocated,
        hostCores,
        throttledCount,
        memUsed,
        memLimit,
        diskUsed,
        rxBytes,
        txBytes,
        sampledCount: sampled.length,
        oldestSampleAgeSeconds,
        runningJobs: jobs.length,
        runningFreeJobs: jobs.filter((j) => j.isFree).length,
        queuedJobs: this.lastQueuedTotals?.queued,
        queuedFreeJobs: this.lastQueuedTotals?.queuedFree,
        gpus: Array.from(gpuByResourceId.values())
      }
    } catch (e: any) {
      CORE_LOGGER.throttled(
        'metrics:summary',
        'warn',
        `[metrics] summary failed: ${e?.message}`
      )
    }
  }

  // Best-effort: samples the running algorithm container (+ its GPUs) and stores the snapshot
  // on job.runtimeMetrics. NEVER throws — a metrics failure must not touch the state machine.
  // Does not persist by itself; callers let their existing db.updateJob() write it. Reuses the
  // du(/) result from monitorDiskUsage. `force` writes a final snapshot regardless of staleness.
  private async collectJobMetrics(
    job: DBComputeJob,
    diskUsedBytes?: number,
    force: boolean = false
  ): Promise<boolean> {
    try {
      if (!isMetricsCollectionEnabled()) return false
      if (!force && !isSnapshotStale(job.runtimeMetrics, getMetricsIntervalSeconds())) {
        return false
      }
      const firstSample = !job.runtimeMetrics
      // Hard-capped jobs have the du monitor off and pass no measured usedBytes, which would
      // otherwise snapshot disk as 0. Inspect with size:true (cheap, no du) so buildSnapshot can
      // fall back to SizeRw (the writable layer); the quota'd /data volume is not in SizeRw, so
      // this reports the container's own writes, not the full volume — good enough for metrics.
      const raw = await sampleContainerMetrics(this.docker, job.jobId + '-algoritm', {
        size: !!job.diskHardCapped
      })
      if (!raw) return false
      const snap = buildSnapshot(
        raw,
        job.runtimeMetrics,
        this.getJobMetricsAllocation(job),
        diskUsedBytes
      )
      const env = this.envs.find((e) => e.id === job.environment)
      const gpu = await this.gpuMetrics.collect(job.resources, env?.resources ?? [])
      if (gpu) snap.gpu = gpu
      job.runtimeMetrics = snap
      CORE_LOGGER.debug(
        `[metrics] job ${job.jobId}${force ? ' [final]' : ''}: ${describeSnapshot(snap)}`
      )
      if (firstSample) {
        // One-shot stats carry no previous CPU counters, so the very first sample cannot
        // compute a rate — worth saying out loud, since "cpu 0%" right after a job starts
        // looks like broken collection rather than a missing baseline.
        //
        // Seeing this repeatedly for the SAME job is a different story: the snapshot is not
        // surviving the round-trip to the DB, so CPU % can never be computed and the owner's
        // status response will never carry runtimeMetrics. Call that out explicitly instead of
        // leaving an admin to notice that "first snapshot" keeps reappearing.
        const runtimeSeconds =
          Date.now() / 1000 - parseFloat(job.algoStartTimestamp || '0')
        if (
          Number.isFinite(runtimeSeconds) &&
          runtimeSeconds > getMetricsIntervalSeconds() * 2
        ) {
          // repeats every metrics interval while the condition holds: warn once per job
          CORE_LOGGER.throttled(
            `metrics-no-snapshot-${job.jobId}`,
            'warn',
            `[metrics] job ${job.jobId}: no previous snapshot after ${runtimeSeconds.toFixed(
              0
            )}s of runtime — the snapshot is not being persisted, so cpu usagePercent stays 0 ` +
              'and the owner status response carries no runtimeMetrics. Check that this node runs ' +
              'a build where runtimeMetrics is part of the c2djobs body blob.',
            24 * 3_600_000
          )
        } else {
          CORE_LOGGER.debug(
            `[metrics] job ${job.jobId}: first snapshot — cpu usagePercent stays 0 until the next ` +
              `sample (~${getMetricsIntervalSeconds()}s), it needs two samples to compute a delta`
          )
        }
      }
      return true
    } catch (e: any) {
      CORE_LOGGER.throttled(
        'metrics:job-collection',
        'warn',
        `[metrics] job ${job.jobId}: collection failed: ${e?.message}`
      )
      return false
    }
  }

  private async pullImage(originaljob: DBComputeJob) {
    const job = JSON.parse(JSON.stringify(originaljob)) as DBComputeJob
    const imageLogFile = this.getStoragePath() + '/' + job.jobId + '/data/logs/image.log'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.getImagePullTimeoutMs())
    this.activeBuildAborts.set(job.jobId, controller)
    try {
      // Get registry auth for the image
      const { registry } = this.parseImage(job.containerImage)
      // Use user provided registry auth or get it from the config
      let dockerRegistryAuthForPull: any
      if (originaljob.encryptedDockerRegistryAuth) {
        const decryptedDockerRegistryAuth = await this.keyManager.decrypt(
          Uint8Array.from(Buffer.from(originaljob.encryptedDockerRegistryAuth, 'hex')),
          EncryptMethod.ECIES
        )
        dockerRegistryAuthForPull = JSON.parse(decryptedDockerRegistryAuth.toString())
      } else {
        dockerRegistryAuthForPull = this.getDockerRegistryAuth(registry)
      }

      // Prepare authconfig for Dockerode if credentials are available
      const pullOptions: any = {}
      if (dockerRegistryAuthForPull) {
        // Extract hostname from registry URL (remove protocol)
        const registryUrl = new URL(registry)
        const serveraddress =
          registryUrl.hostname + (registryUrl.port ? `:${registryUrl.port}` : '')

        // Use auth string if available, otherwise encode username:password
        const authString = dockerRegistryAuthForPull.auth
          ? dockerRegistryAuthForPull.auth
          : Buffer.from(
              `${dockerRegistryAuthForPull.username}:${dockerRegistryAuthForPull.password}`
            ).toString('base64')

        pullOptions.authconfig = {
          serveraddress,
          ...(dockerRegistryAuthForPull.auth
            ? { auth: authString }
            : {
                username: dockerRegistryAuthForPull.username,
                password: dockerRegistryAuthForPull.password
              })
        }
        CORE_LOGGER.debug(
          `Using docker registry auth for ${registry} to pull image ${job.containerImage}`
        )
      }

      pullOptions.abortSignal = controller.signal
      const pullStream = await this.docker.pull(job.containerImage, pullOptions)
      await new Promise((resolve, reject) => {
        this.docker.modem.followProgress(
          pullStream,
          (err: any, res: any) => {
            // onFinished
            if (err) {
              appendFileSync(imageLogFile, String(err.message))
              return reject(err)
            }
            const logText = `Successfully pulled image: ${job.containerImage}`
            CORE_LOGGER.debug(logText)
            appendFileSync(imageLogFile, logText + '\n')
            // Track image usage
            this.updateImageUsage(job.containerImage).catch((e) => {
              CORE_LOGGER.error(`Failed to track image usage: ${e.message}`)
            })
            resolve(res)
          },
          (progress: any) => {
            // onProgress
            let logText = ''
            if (progress.id) logText += progress.id + ' : ' + progress.status
            else logText = progress.status
            CORE_LOGGER.debug("Pulling image for jobId '" + job.jobId + "': " + logText)
            appendFileSync(imageLogFile, logText + '\n')
          }
        )
      })
      job.status = C2DStatusNumber.ConfiguringVolumes
      job.statusText = C2DStatusText.ConfiguringVolumes
      this.db.updateJob(job)
    } catch (err) {
      const logText = `Unable to pull docker image: ${job.containerImage}: ${err.message}`
      CORE_LOGGER.error(`Job ${job.jobId}: ${logText}`)
      appendFileSync(imageLogFile, logText)
      job.status = C2DStatusNumber.PullImageFailed
      job.statusText = C2DStatusText.PullImageFailed
      job.isRunning = false
      job.dateFinished = String(Date.now() / 1000)
      this.recordJobFinished(job)
      await this.db.updateJob(job)
      await this.cleanupJob(job)
    } finally {
      clearTimeout(timer)
      this.activeBuildAborts.delete(job.jobId)
    }
  }

  // Validates a user-supplied additionalDockerFiles entry name before it is written into the
  // build-context tar. An untrusted name could otherwise escape the build context (absolute
  // path, `..` traversal, backslash separators, Windows drive), overwrite the Dockerfile /
  // .dockerignore we control, or smuggle control characters. Throws on anything suspicious so
  // the whole build fails rather than silently dropping the file. Returns the normalised,
  // build-context-relative name.
  private sanitizeDockerfileEntryName(name: string): string {
    if (typeof name !== 'string')
      throw new Error('additionalDockerFiles: entry name must be a string')
    const trimmed = name.trim()
    if (!trimmed)
      throw new Error('additionalDockerFiles: empty entry name is not allowed')
    // Reject NUL and other control characters (charCode < 32).
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed.charCodeAt(i) < 32)
        throw new Error(
          `additionalDockerFiles: control character in entry name "${name}" is not allowed`
        )
    }
    if (trimmed.includes('\\'))
      throw new Error(
        `additionalDockerFiles: backslash in entry name "${name}" is not allowed`
      )
    // Normalise posix-style, then strip a single leading "./".
    let norm = path.posix.normalize(trimmed)
    if (norm.startsWith('./')) norm = norm.slice(2)
    // After normalising/stripping, a bare "." or an empty string names no file (it refers to
    // the build-context root itself), so reject it rather than returning a useless tar entry.
    if (norm === '' || norm === '.')
      throw new Error(
        `additionalDockerFiles: entry name "${name}" does not name a file in the build context`
      )
    if (norm.startsWith('/'))
      throw new Error(
        `additionalDockerFiles: absolute path "${name}" is not allowed in the build context`
      )
    if (norm === '..' || norm.startsWith('../'))
      throw new Error(
        `additionalDockerFiles: path traversal ("..") in entry name "${name}" is not allowed`
      )
    if (/^[A-Za-z]:/.test(norm))
      throw new Error(
        `additionalDockerFiles: Windows drive path "${name}" is not allowed`
      )
    if (norm.endsWith('/'))
      throw new Error(`additionalDockerFiles: directory entry "${name}" is not allowed`)
    const lower = norm.toLowerCase()
    if (lower === 'dockerfile' || lower === '.dockerignore')
      throw new Error(
        `additionalDockerFiles: entry name "${name}" would overwrite a reserved build file`
      )
    return norm
  }

  // Resolves the image-build abort budget: the configured value (or the shared default), never
  // exceeding the job/service runtime duration. Guards against a non-finite OR non-positive
  // duration (NaN, Infinity, 0, negative) so the AbortController timer can never be fed NaN or a
  // value that would abort the build instantly.
  private resolveBuildTimeoutSeconds(
    configured: number | undefined,
    jobDurationSeconds: number
  ): number {
    const base = configured ?? DEFAULT_BUILD_TIMEOUT_SECONDS
    if (!Number.isFinite(jobDurationSeconds) || jobDurationSeconds <= 0) return base
    return Math.min(base, jobDurationSeconds)
  }

  // Rejects as soon as `signal` aborts, so an await that does not itself observe the signal
  // (docker inspect, the Trivy scan) cannot hang a job past its build budget or ignore a stop
  // request. The underlying docker/Trivy call is not truly cancelled and keeps running in the
  // background, but the job settles (→ BuildImageFailed) and cleanup proceeds.
  private withAbortSignal<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
    const abortError = () => {
      const err = new Error('Image build aborted') as NodeJS.ErrnoException
      err.code = 'ABORT_ERR'
      err.name = 'AbortError'
      return err
    }
    if (signal.aborted) {
      // Attach a no-op handler so a later rejection of the already-running promise does not
      // surface as an unhandled rejection (which can crash the process). The underlying
      // docker/Trivy call keeps running in the background; we just stop observing it.
      promise.catch(() => {})
      return Promise.reject(abortError())
    }
    let onAbort: () => void
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError())
      signal.addEventListener('abort', onAbort, { once: true })
    })
    return Promise.race([promise, abortPromise]).finally(() => {
      signal.removeEventListener('abort', onAbort)
    }) as Promise<T>
  }

  // Shared Trivy gate for freshly-built images. When image scanning is on, scan the image and,
  // if vulnerable, remove it (swallowing removal errors) and throw so the build fails. A no-op
  // when scanning is disabled. An optional abort signal bounds the scan so a hung Trivy run
  // cannot stall the job past its build budget or a stop request.
  private async scanAndRemoveIfVulnerable(
    imageRef: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.scanImages) return
    const scan = this.checkImageVulnerability(imageRef)
    const scanResult = signal ? await this.withAbortSignal(signal, scan) : await scan
    if (scanResult.vulnerable) {
      await this.docker
        .getImage(imageRef)
        .remove({ force: true })
        .catch(() => {})
      // Drop any usage record so cleanupOldImages does not later chase a now-removed image.
      await this.db.deleteImage(imageRef).catch(() => {})
      throw new Error(
        `Image "${imageRef}" failed security scan: ${JSON.stringify(scanResult.summary)}`
      )
    }
  }

  private async buildImage(
    originaljob: DBComputeJob,
    additionalDockerFiles: { [key: string]: any }
  ) {
    const job = JSON.parse(JSON.stringify(originaljob)) as DBComputeJob
    const imageLogFile = this.getStoragePath() + '/' + job.jobId + '/data/logs/image.log'
    const controller = new AbortController()
    // Image build gets its own short budget, SEPARATE from the job's full runtime duration: a
    // build should take minutes, so a short cap limits how long an untrusted Dockerfile can keep
    // the daemon busy. Free and paid jobs read DIFFERENT per-env knobs (a free-tier setting must
    // not govern paid builds): free → env.free.buildTimeoutSeconds, paid → env.buildTimeoutSeconds.
    // Both fall back to the daemon-wide serviceOnDemand value, then the default, and neither may
    // exceed the job's own maxJobDuration.
    const env = this.envs.find((e) => e.id === job.environment)
    const configuredBuildTimeout =
      (job.isFree ? env?.free?.buildTimeoutSeconds : env?.buildTimeoutSeconds) ??
      this.getC2DConfig().connection?.serviceOnDemand?.buildTimeoutSeconds
    const buildTimeoutSeconds = this.resolveBuildTimeoutSeconds(
      configuredBuildTimeout,
      job.maxJobDuration
    )
    const timeoutMs = buildTimeoutSeconds * 1000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    this.activeBuildAborts.set(job.jobId, controller)
    try {
      const pack = tarStream.pack()

      // Append the Dockerfile to the tar archive
      pack.entry({ name: 'Dockerfile' }, job.algorithm.meta.container.dockerfile)
      // Append any additional files to the tar archive
      if (additionalDockerFiles) {
        const seenNames = new Set<string>()
        for (const filePath of Object.keys(additionalDockerFiles)) {
          const safeName = this.sanitizeDockerfileEntryName(filePath)
          if (seenNames.has(safeName))
            throw new Error(
              `additionalDockerFiles: duplicate entry name "${safeName}" in build context`
            )
          seenNames.add(safeName)
          pack.entry({ name: safeName }, additionalDockerFiles[filePath])
        }
      }
      pack.finalize()
      job.buildStartTimestamp = String(Date.now() / 1000)
      await this.db.updateJob(job)

      const cpuperiod = 100000
      const ramGb = this.getResourceRequest(job.resources, 'ram')
      const ramBytes =
        ramGb && ramGb > 0 ? ramGb * 1024 * 1024 * 1024 : 1024 * 1024 * 1024

      const cpus = this.getResourceRequest(job.resources, 'cpu')
      const cpuquota = cpus && cpus > 0 ? Math.floor(cpus * cpuperiod) : 50000

      const buildOptions: Dockerode.ImageBuildOptions = {
        t: job.containerImage,
        memory: ramBytes,
        memswap: ramBytes, // same as memory => no swap
        cpushares: 1024, // CPU Shares (default is 1024)
        cpuquota, // 100000 = 1 CPU with cpuperiod=100000
        cpuperiod,
        nocache: true, // prevent cache poison
        abortSignal: controller.signal
      }
      // Build the image using the tar stream as context (Node IncomingMessage extends stream.Readable)
      const buildStream = (await this.docker.buildImage(
        pack as unknown as Readable,
        buildOptions
      )) as Readable

      const onBuildData = (data: Buffer) => {
        try {
          const text = JSON.parse(data.toString('utf8'))
          if (text && text.stream && typeof text.stream === 'string') {
            CORE_LOGGER.debug(
              "Building image for jobId '" + job.jobId + "': " + text.stream.trim()
            )
            appendFileSync(imageLogFile, String(text.stream))
          }
        } catch (e) {
          // console.log('non json build data: ', data.toString('utf8'))
        }
      }
      buildStream.on('data', onBuildData)

      await new Promise<void>((resolve, reject) => {
        let settled = false
        const detachBuildLog = () => {
          buildStream.removeListener('data', onBuildData)
        }
        const finish = (action: () => void) => {
          if (settled) return
          settled = true
          action()
        }
        const onAbort = () => {
          finish(() => {
            detachBuildLog()
            buildStream.destroy()
            const err = new Error('Image build aborted') as NodeJS.ErrnoException
            err.code = 'ABORT_ERR'
            err.name = 'AbortError'
            reject(err)
          })
        }
        controller.signal.addEventListener('abort', onAbort, { once: true })
        const onSuccess = () => {
          finish(() => {
            detachBuildLog()
            controller.signal.removeEventListener('abort', onAbort)
            resolve()
          })
        }
        // Some HTTP responses emit `close` without a reliable `end`; handle both (settled ensures once).
        buildStream.on('end', onSuccess)
        buildStream.on('close', onSuccess)
        buildStream.on('error', (err) => {
          CORE_LOGGER.debug(`Error building image '${job.containerImage}':` + err.message)
          appendFileSync(imageLogFile, String(err.message))
          finish(() => {
            detachBuildLog()
            controller.signal.removeEventListener('abort', onAbort)
            reject(err)
          })
        })
      })

      // The build stream completed. Run the existence check and the vulnerability scan OUTSIDE
      // the stream callback. Neither call observes the abort signal on its own, so wrap them in
      // controller.signal: without this a hung inspect/scan would NOT be bounded by the outer
      // try/catch (which only catches a *throwing* scan, not a hung one) and the job would stall,
      // unresponsive to the build timer and to stop requests. On abort/timeout they reject →
      // outer catch → BuildImageFailed → cleanup.
      try {
        await this.withAbortSignal(
          controller.signal,
          this.docker.getImage(job.containerImage).inspect()
        )
      } catch (e) {
        // Preserve the abort classification so the outer catch reports a timeout, not a missing image.
        if ((e as NodeJS.ErrnoException)?.code === 'ABORT_ERR') throw e
        throw new Error(
          `Cannot find image '${job.containerImage}' after building. Most likely it failed: ${
            (e as Error)?.message || String(e)
          }`
        )
      }

      // Record image usage as soon as the build is confirmed on disk (inspect succeeded),
      // BEFORE the vulnerability scan. A scan that throws for any reason other than "vulnerable"
      // (Trivy error, abort/timeout) must not leave the built image on disk untracked —
      // otherwise cleanupOldImages never reclaims it and it lingers indefinitely. Awaited so
      // the record is persisted before a vulnerable image can be removed (and un-recorded) below.
      // updateImageUsage swallows its own errors, so this never throws.
      await this.updateImageUsage(job.containerImage)

      // Image scanning — same Trivy gate used by the service build path, bounded by the same
      // abort signal. On a vulnerable image this removes it (and its usage record) and throws,
      // so the job fails like any other build failure.
      await this.scanAndRemoveIfVulnerable(job.containerImage, controller.signal)

      CORE_LOGGER.debug(`Image '${job.containerImage}' built successfully.`)

      job.status = C2DStatusNumber.ConfiguringVolumes
      job.statusText = C2DStatusText.ConfiguringVolumes
      job.buildStopTimestamp = String(Date.now() / 1000)
      await this.db.updateJob(job)
    } catch (err) {
      const aborted =
        (err as NodeJS.ErrnoException)?.code === 'ABORT_ERR' ||
        (err as Error)?.name === 'AbortError'
      if (aborted) {
        // timeout-specific handling
        const msg = `Image build timed out after ${timeoutMs / 1000}s`
        CORE_LOGGER.error(
          `Job ${job.jobId}: image build timed out after ${timeoutMs / 1000}s`
        )
        appendFileSync(imageLogFile, msg)
      } else {
        CORE_LOGGER.error(`Job ${job.jobId}: image build failed: ${err.message}`)
        appendFileSync(imageLogFile, String(err.message))
      }
      job.status = C2DStatusNumber.BuildImageFailed
      job.statusText = C2DStatusText.BuildImageFailed
      job.buildStopTimestamp = String(Date.now() / 1000)
      job.isRunning = false
      job.dateFinished = String(Date.now() / 1000)
      this.recordJobFinished(job)
      await this.db.updateJob(job)
      await this.cleanupJob(job)
    } finally {
      clearTimeout(timer)
      this.activeBuildAborts.delete(job.jobId)
    }
  }

  // ── Service on Demand ─────────────────────────────────────────────────

  // Pulls a plain image reference with the same registry-auth + Trivy scan
  // guarantees as pullImage(). Service code MUST go through this — never docker.pull() raw.
  private async pullImageRef(
    imageRef: string,
    encryptedDockerRegistryAuth?: string,
    logFile?: string,
    onProgress?: (progress: ServiceImagePullProgress) => void
  ): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.getImagePullTimeoutMs())
    try {
      const { registry } = this.parseImage(imageRef)
      // ON-18: enforce ALLOWED_DOCKER_REGISTRIES on the service-on-demand pull path too
      // (the image ref here is caller-supplied via SERVICE_START). Without this the allow-list
      // would only constrain compute-algorithm images, leaving service pulls unconstrained.
      const allowListError = this.checkRegistryAllowList(registry)
      if (allowListError) {
        throw new Error(allowListError.reason)
      }
      let dockerRegistryAuthForPull: any
      if (encryptedDockerRegistryAuth) {
        const decryptedDockerRegistryAuth = await this.keyManager.decrypt(
          Uint8Array.from(Buffer.from(encryptedDockerRegistryAuth, 'hex')),
          EncryptMethod.ECIES
        )
        dockerRegistryAuthForPull = JSON.parse(decryptedDockerRegistryAuth.toString())
      } else {
        dockerRegistryAuthForPull = this.getDockerRegistryAuth(registry)
      }

      const pullOptions: any = { abortSignal: controller.signal }
      if (dockerRegistryAuthForPull) {
        const registryUrl = new URL(registry)
        const serveraddress =
          registryUrl.hostname + (registryUrl.port ? `:${registryUrl.port}` : '')
        const authString = dockerRegistryAuthForPull.auth
          ? dockerRegistryAuthForPull.auth
          : Buffer.from(
              `${dockerRegistryAuthForPull.username}:${dockerRegistryAuthForPull.password}`
            ).toString('base64')
        pullOptions.authconfig = {
          serveraddress,
          ...(dockerRegistryAuthForPull.auth
            ? { auth: authString }
            : {
                username: dockerRegistryAuthForPull.username,
                password: dockerRegistryAuthForPull.password
              })
        }
      }

      const pullStream = await this.docker.pull(imageRef, pullOptions)
      // Per-layer byte accounting, aggregated from the daemon's own progress events. Only built
      // when someone is listening (service starts) — the compute path passes no callback and so
      // keeps its previous, allocation-free behaviour.
      const tracker = onProgress ? new ImagePullTracker(onProgress) : null
      await new Promise<void>((resolve, reject) => {
        this.docker.modem.followProgress(
          pullStream,
          (err: any) => {
            if (err) {
              if (logFile) appendFileSync(logFile, String(err.message))
              return reject(err)
            }
            tracker?.finish()
            resolve()
          },
          (progress: any) => {
            if (logFile) appendFileSync(logFile, (progress.status ?? '') + '\n')
            tracker?.onEvent(progress)
          }
        )
      })
      this.updateImageUsage(imageRef).catch((e) => {
        CORE_LOGGER.error(`Failed to track image usage: ${e.message}`)
      })

      // Image scanning — same Trivy check used by the compute path.
      if (this.scanImages) {
        const scanResult = await this.checkImageVulnerability(imageRef)
        if (scanResult.vulnerable) {
          await this.docker
            .getImage(imageRef)
            .remove({ force: true })
            .catch(() => {})
          throw new Error(
            `Image "${imageRef}" failed security scan: ${JSON.stringify(scanResult.summary)}`
          )
        }
      }
    } finally {
      clearTimeout(timer)
    }
  }

  // Builds an image from a plain Dockerfile string with the same build mechanics as
  // buildImage(). Service code MUST go through this — never docker.buildImage() raw.
  private async buildImageFromSpec(
    imageRef: string,
    dockerfile: string,
    additionalDockerFiles: Record<string, string>,
    maxDurationSeconds: number,
    memoryGB?: number,
    cpuCount?: number
  ): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), maxDurationSeconds * 1000)
    try {
      const pack = tarStream.pack()
      pack.entry({ name: 'Dockerfile' }, dockerfile)
      const seenNames = new Set<string>()
      for (const [name, content] of Object.entries(additionalDockerFiles)) {
        const safeName = this.sanitizeDockerfileEntryName(name)
        if (seenNames.has(safeName))
          throw new Error(
            `additionalDockerFiles: duplicate entry name "${safeName}" in build context`
          )
        seenNames.add(safeName)
        pack.entry({ name: safeName }, content)
      }
      pack.finalize()

      const buildOptions: Dockerode.ImageBuildOptions = {
        t: imageRef,
        nocache: true,
        abortSignal: controller.signal
      }
      if (memoryGB) {
        buildOptions.memory = memoryGB * 1024 ** 3
        buildOptions.memswap = memoryGB * 1024 ** 3
      }
      if (cpuCount) {
        buildOptions.cpuquota = cpuCount * 100000
        buildOptions.cpuperiod = 100000
      }

      const buildStream = (await this.docker.buildImage(
        pack as unknown as Readable,
        buildOptions
      )) as Readable
      await new Promise<void>((resolve, reject) => {
        this.docker.modem.followProgress(buildStream, (err: any) =>
          err ? reject(err) : resolve()
        )
      })
      // Verify image exists after build. Bound by the same abort signal so a hung inspect/scan
      // cannot stall the service build past its timeout (the plain awaits do not observe it).
      await this.withAbortSignal(
        controller.signal,
        this.docker.getImage(imageRef).inspect()
      )

      // Image scanning — same Trivy gate used by pullImageRef(). A built image must clear
      // it too; on failure the built image is removed so it cannot be used to start a service.
      await this.scanAndRemoveIfVulnerable(imageRef, controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  // Builds Docker HostConfig resource constraints (memory, cpu, GPU device requests)
  // from a service resource request, resolved against the connection-level resource pool.
  private buildServiceResourceConstraints(
    resources: ComputeResourceRequest[],
    serviceId: string,
    environment: string
  ): {
    Memory?: number
    NanoCpus?: number
    DeviceRequests?: any[]
    CpusetCpus?: string
    IpcMode?: string
    ShmSize?: number
    PidsLimit?: number
  } {
    const connResources: ComputeResource[] =
      this.getC2DConfig().connection?.resources ?? []
    const ram = resources.find((r) => r.id === 'ram')?.amount
    const cpu = resources.find((r) => r.id === 'cpu')?.amount
    const deviceRequests = this.getDockerDeviceRequest(resources, connResources) ?? []
    const cpusetStr =
      cpu && cpu > 0 ? this.allocateCpus(serviceId, cpu, environment) : null
    const advanced = this.getDockerAdvancedConfig(resources, connResources)
    if (advanced.IpcMode || advanced.ShmSize || advanced.PidsLimit) {
      CORE_LOGGER.debug(
        `service ${serviceId}: advanced docker config from node resources — ` +
          `IpcMode=${advanced.IpcMode ?? 'default'} ` +
          `ShmSize=${advanced.ShmSize || 'default'} ` +
          `PidsLimit=${advanced.PidsLimit || SERVICE_DEFAULT_PIDS_LIMIT}`
      )
    }
    return {
      Memory: ram ? ram * 1024 ** 3 : undefined,
      NanoCpus: cpu ? cpu * 1e9 : undefined,
      DeviceRequests: deviceRequests.length ? deviceRequests : undefined,
      CpusetCpus: cpusetStr ?? undefined,
      // Deliberately NOT forwarded to services: Devices, Binds, CapAdd, GroupAdd,
      // SecurityOpt. Those widen the sandbox in ways a long-lived, publicly-port-bound
      // service does not need, and the compute-job path is a different threat model
      // (short-lived, no published ports). Add them only with a concrete reason.
      IpcMode: advanced.IpcMode ?? undefined,
      ShmSize: advanced.ShmSize > 0 ? advanced.ShmSize : undefined,
      PidsLimit: advanced.PidsLimit > 0 ? advanced.PidsLimit : undefined
    }
  }

  // Bind-mounts for a service: its output bucket (at /data/outputs) plus any user-declared
  // whole buckets[] (at /data/persistentStorage/<bucketId>/, RO or RW). Throws instead of
  // returning a partial list: an unmounted container silently re-downloads its models and
  // writes results nowhere, so a mount failure must fail the start/restart. Whole-bucket
  // mounts are appended after the output mount; services have no per-file PS mounts today, so
  // no dedup is needed (see plan §3.5). Carried over unchanged on restart (both call sites
  // read the persisted job).
  // Re-gate for WRITABLE bucket mounts rebuilt from a PERSISTED job on restart / node-restart
  // resume, where validateBucketMounts' request-time checks no longer run. Returns an error string
  // to fail the (re)start with, or null when the rw mounts may be recreated. Mirrors
  // compute/utils.ts validateBucketMounts so a restart cannot admit an rw mount the request path
  // would have refused:
  //   (1) buckets[] rw mounts are EXCLUDED from the job's disk accounting, so they require a
  //       kernel-enforced per-bucket quota (the output bucket is counted against the job disk and so
  //       does not); and
  //   (2) ANY rw mount (a buckets[] rw entry OR the output bucket, always rw) needs the
  //       file_setattr(2) re-tag to be blockable on Linux >= 6.17 when per-bucket quotas are in
  //       effect and the guard is relied upon — otherwise its quota is not a real hard cap. This is
  //       the C2 gap: the restart paths used to check only (1) and silently recreated an rw mount
  //       that the request-time gate (which also checks C2D_SECCOMP_FILE_SETATTR_SUPPORTED) refuses.
  private rwBucketMountRestartError(job: {
    buckets?: { mode?: string }[]
    outputBucketId?: string
  }): string | null {
    const ps = OceanNode.getInstance().getPersistentStorage()
    const bucketsWantRw = (job.buckets ?? []).some((b) => (b?.mode ?? 'ro') === 'rw')
    const hasOutputBucket = !!job.outputBucketId
    if (!bucketsWantRw && !hasOutputBucket) return null
    if (!ps) return 'persistent storage is not configured on this node'
    if (bucketsWantRw) {
      if (!ps.canBoundRwMounts()) {
        return (
          'read-write bucket mounts cannot be bounded on this node (localfs needs a kernel-enforced ' +
          'per-bucket disk quota); refusing to recreate the writable mount'
        )
      }
    }
    const cfg = this.getConfig()
    // Kernel-quota state only (localfs): the file_setattr guard below protects a kernel project-id
    // re-tag, which does not exist on S3 — so this stays keyed on the kernel quota, not canBoundRwMounts.
    const quotaInEffect =
      !!getQuotaRuntimeSupport()?.ok && (ps.hasPerBucketQuota?.() ?? false)
    if (quotaInEffect) {
      const guardRelied = isBucketQuotaSeccompEnabled(cfg?.c2dBucketSeccompGuard, true)
      if (
        guardRelied &&
        !fileSetattrGuardEffective(cfg?.c2dSeccompFileSetattrSupported)
      ) {
        return (
          'read-write bucket mounts are refused on this Linux >= 6.17 host: the per-bucket quota ' +
          'guard cannot confirm the container runtime blocks file_setattr(2) (needs libseccomp ' +
          '>= 2.6.1); set C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true after confirming `runc --version`'
        )
      }
    }
    return null
  }

  // C10 services pass: fire-and-forget (so a slow on-chain ACL read never stalls the tick). Stops a
  // running service whose bucket was quarantined or whose owner's ACL was revoked, reusing
  // doStopService so escrow settles via the normal stop path. release=true frees ports (terminal).
  // The decision itself is the pure bucketPolicyStopReason (see components/c2d/bucketPolicy.ts).
  private async enforceRunningServiceBucketPolicies(
    services: ServiceJob[]
  ): Promise<void> {
    for (const svc of services) {
      const mounts = jobBucketMounts(svc)
      if (mounts.length === 0) continue
      let reason: string | null = null
      try {
        reason = await bucketPolicyStopReason(
          OceanNode.getInstance().getPersistentStorage(),
          this.bucketPolicyAclCheckedAt,
          svc.serviceId,
          svc.owner,
          mounts,
          true
        )
      } catch {
        continue // never let one service's check abort the pass
      }
      if (!reason) continue
      if (!(await this.tryAcquireServiceLifecycleLock(svc.serviceId))) continue
      try {
        // Re-read under the lock: the verdict was computed BEFORE acquiring the lifecycle lock, and in
        // that window the owner could have regained access and completed a restart. Only stop if the
        // service is still Running with the SAME container we evaluated — otherwise doStopService would
        // stop a fresh replacement, end its paid window and release its ports. Mirrors the disk-stop
        // guard (fresh.containerId !== job.containerId).
        const [fresh] = await this.db.getServiceJob(svc.serviceId, svc.owner)
        if (
          !fresh ||
          fresh.status !== ServiceStatusNumber.Running ||
          fresh.containerId !== svc.containerId
        ) {
          CORE_LOGGER.debug(
            `Service ${svc.serviceId}: skipping C10 stop, the record moved on under the lock ` +
              `(status ${fresh?.status ?? 'gone'}, container ${
                fresh?.containerId ?? 'gone'
              } vs evaluated ${svc.containerId})`
          )
          continue
        }
        CORE_LOGGER.warn(`Service ${svc.serviceId}: stopping — ${reason} (C10)`)
        await this.doStopService(svc.serviceId, svc.owner, false, true)
      } catch (e: any) {
        CORE_LOGGER.error(`C10 stop ${svc.serviceId} failed: ${e?.message ?? e}`)
      } finally {
        await this.releaseServiceLifecycleLock(svc.serviceId)
      }
    }
  }

  private async serviceBucketMounts(job: ServiceJob): Promise<DockerMountObject[]> {
    const mounts: DockerMountObject[] = []
    if (!job.outputBucketId && !(job.buckets && job.buckets.length > 0)) return mounts
    const ps = OceanNode.getInstance().getPersistentStorage()
    if (!ps) throw new Error('Persistent storage is not configured on this node')
    if (job.outputBucketId) {
      // Payment gate, matching the request-time rw gate in validateBucketMounts (compute/utils.ts).
      // getDockerOutputMountObject checks existence + ACL + quota, but NOT payment state. This path
      // also runs on the pre-claim refresh (after a possibly-minutes-long image step) and on restart,
      // so a paid bucket that lapsed to readonly/expired in the meantime would otherwise still get a
      // WRITABLE mount and the consumer would be charged at the claim to write into an unpaid bucket.
      // No-op in free mode (nonbilled buckets are always writable); throws PaymentRequired otherwise.
      await ps.assertBucketWritable(job.outputBucketId)
      mounts.push(await ps.getDockerOutputMountObject(job.outputBucketId, job.owner))
    }
    // This path reads the PERSISTED job.buckets and runs on restart (and node-restart resume),
    // bypassing the request-time rw gate in validateBucketMounts. If the node restarted on
    // quota-incapable storage (kernel quotas unavailable, or the per-bucket quota turned off)
    // an rw mount would be writable with no hard cap — exactly the host-disk-exhaustion DoS the
    // start-time gate prevents — and on Linux >= 6.17 the file_setattr(2) gate must also hold.
    // rwBucketMountRestartError mirrors validateBucketMounts (C2); refuse to recreate otherwise.
    const rwRestartError = this.rwBucketMountRestartError(job)
    if (rwRestartError) {
      throw new Error(rwRestartError)
    }
    for (const b of job.buckets ?? []) {
      const mode = b.mode ?? 'ro'
      // Same payment gate as the output bucket: an rw whole-bucket mount is a write path, so the
      // bucket must be currently payable-to-write. ro mounts are reads and stay valid through the
      // grace window, so they are NOT gated here (mirrors validateBucketMounts, which only gates rw).
      if (mode === 'rw') {
        await ps.assertBucketWritable(b.bucketId)
      }
      mounts.push(await ps.getDockerBucketMountObject(b.bucketId, job.owner, mode))
    }
    return mounts
  }

  // Docker named volume backing a service's persistent cache (SERVICE_CACHE_PATH). One per
  // service, stable across restarts; the prefix lets the backstop sweep find orphans by name.
  private serviceCacheVolumeName(serviceId: string): string {
    return SERVICE_CACHE_VOLUME_PREFIX + serviceId
  }

  // Whether the given environment offers the persistent cache. Enabled unless the operator set
  // features.serviceCache to false (undefined/true both mean enabled). Callers already holding
  // the resolved env pass it in to avoid re-finding it.
  private serviceCacheEnabled(env?: ComputeEnvironment): boolean {
    return env?.features?.serviceCache !== false
  }

  // This node's identity, stamped on every cache volume so a shared-daemon sweep can tell its
  // own volumes from another node's. Uses the same instanceId the node metrics use; falls back
  // to the C2D cluster hash when the OceanNode singleton is not available (e.g. unit tests).
  private serviceCacheNodeId(): string {
    try {
      const id = OceanNode.getInstance()?.getInstanceId?.()
      if (id) return id
    } catch {}
    return this.getC2DConfig().hash
  }

  // RW mount of the cache volume at SERVICE_CACHE_PATH, or [] when disabled for the env. Pure:
  // it does not create the volume (ensureServiceCacheVolume does). The volume is an RW,
  // disk-backed mount, so serviceDiskMounts/fetchVolumeSizes already count it against the
  // rented `disk` resource — there is no separate accounting.
  private serviceCacheMount(
    job: ServiceJob,
    env?: ComputeEnvironment
  ): NonNullable<HostConfig['Mounts']> {
    if (!this.serviceCacheEnabled(env)) return []
    return [
      {
        Type: 'volume',
        Source: this.serviceCacheVolumeName(job.serviceId),
        Target: SERVICE_CACHE_PATH,
        ReadOnly: false
      }
    ]
  }

  // Creates the labeled cache volume if it does not yet exist, then chmods it 777 on EVERY
  // start. chmod is idempotent (harmless on an existing dir) and must run every time: gating
  // it on "volume is new" would permanently lose a chmod that failed, timed out, or was
  // interrupted by a crash on an earlier start, leaving a non-root workload unable to write.
  // Best-effort throughout: a create or chmod failure is logged, never fatal.
  // Returns whether the cache volume is quota-capped, so the caller can decide job.diskHardCapped
  // truthfully. When quotaGb > 0 a newly created volume is given a size DriverOpt; an EXISTING
  // volume cannot be re-quota'd (volume opts are immutable), so its cap state is taken from the
  // persisted job.diskHardCapped (the outcome recorded when it was first created).
  // `ready` tells the caller whether a LABELED cache volume now exists and may be mounted. When
  // false the caller must NOT mount the cache: attaching a name Docker does not know would make
  // Docker auto-create an UNLABELED volume, which the node-scoped sweep (shared-daemon safety)
  // can never reclaim — a leak after the service expires. Starting without the (best-effort)
  // persistent cache is the safe degradation; the workload just writes to the container root.
  private async ensureServiceCacheVolume(
    job: ServiceJob,
    env?: ComputeEnvironment,
    quotaGb?: number
  ): Promise<{ quotaApplied: boolean; ready: boolean }> {
    if (!this.serviceCacheEnabled(env)) return { quotaApplied: false, ready: false }
    const name = this.serviceCacheVolumeName(job.serviceId)
    let info: any = null
    try {
      info = await this.docker.getVolume(name).inspect()
    } catch (e: any) {
      if (e?.statusCode !== 404) {
        // Inspect failed for a non-404 reason: we cannot confirm a labeled volume, so do NOT
        // mount (avoid adopting / auto-creating an unsweeepable volume).
        CORE_LOGGER.warn(
          `service ${job.serviceId}: could not inspect cache volume ${name}: ${
            e?.message ?? e
          } — starting without the persistent cache`
        )
        return { quotaApplied: false, ready: false }
      }
      info = null // 404 ⇒ absent
    }
    let quotaApplied = false
    if (!info) {
      const spec: VolumeCreateOptions = {
        Name: name,
        Labels: {
          [SERVICE_CACHE_VOLUME_LABEL]: job.serviceId,
          [SERVICE_CACHE_NODE_LABEL]: this.serviceCacheNodeId()
        }
      }
      if (quotaGb && quotaGb > 0) spec.DriverOpts = diskQuotaDriverOpts(quotaGb)
      const { created, quotaApplied: applied } = await this.createDockerVolume(spec, true)
      if (!created) {
        // Could not create the LABELED volume. Report not-ready so the caller skips the mount:
        // mounting the name would have Docker auto-create an UNLABELED volume the sweep cannot
        // reclaim. The service starts without the persistent cache (a root workload is fine).
        CORE_LOGGER.warn(
          `service ${job.serviceId}: could not create cache volume ${name} — starting without the persistent cache (not mounting an unlabeled volume)`
        )
        return { quotaApplied: false, ready: false }
      }
      quotaApplied = applied
      // Re-inspect the created volume: `docker volume create` on a pre-existing name (a
      // shared-daemon race between our 404 and this create) returns that volume WITHOUT applying
      // our label spec, so we must confirm the labels rather than trust `created`.
      try {
        info = await this.docker.getVolume(name).inspect()
      } catch {
        info = null
      }
    } else {
      // Existing volume: its quota was fixed at creation and is recorded on the prior flag.
      quotaApplied = !!job.diskHardCapped
    }
    // Mount only a volume that carries THIS node's labels. An unlabeled or foreign-node volume
    // (left by older code, or owned by another node on a shared daemon) is NOT reclaimable by
    // this node's label-scoped sweep, so mounting it would leak after the service expires.
    if (!this.cacheVolumeHasOwnLabels(info, job.serviceId)) {
      CORE_LOGGER.warn(
        `service ${job.serviceId}: cache volume ${name} is missing this node's labels — starting without the persistent cache (would not be reclaimable by the sweep)`
      )
      return { quotaApplied: false, ready: false }
    }
    await this.chmodServiceCacheVolume(job, name)
    return { quotaApplied, ready: true }
  }

  // A cache volume is "ours" (and so reclaimable by the node-scoped sweep, which filters on
  // SERVICE_CACHE_NODE_LABEL) only when it carries BOTH this service's id and this node's id.
  private cacheVolumeHasOwnLabels(info: any, serviceId: string): boolean {
    const labels = info?.Labels ?? {}
    return (
      labels[SERVICE_CACHE_VOLUME_LABEL] === serviceId &&
      labels[SERVICE_CACHE_NODE_LABEL] === this.serviceCacheNodeId()
    )
  }

  // chmod 777 the cache volume via a short-lived one-shot container. A named volume's
  // mountpoint is root-owned and (node-in-Docker) not reachable on the host, so it cannot be
  // chmod'ed the way the output bucket's host path is. Runs as root (User 0:0) so chmod on the
  // root-owned volume root succeeds regardless of the image's default USER — which is why the
  // service's own image is almost always enough. Falls back to a tiny helper image only if one
  // is ALREADY local (never pulls).
  private async chmodServiceCacheVolume(
    job: ServiceJob,
    volumeName: string
  ): Promise<void> {
    const [mount] = [
      {
        Type: 'volume' as const,
        Source: volumeName,
        Target: SERVICE_CACHE_PATH,
        ReadOnly: false
      }
    ]
    for (const image of [job.containerImage, ...SERVICE_CACHE_CHMOD_FALLBACK_IMAGES]) {
      if (!image) continue
      // Never pull anything just to chmod: a fallback image is used only when already local.
      if (image !== job.containerImage && !(await this.imageExistsLocally(image)))
        continue
      try {
        await this.runOneShotCacheChmod(image, mount, job.serviceId)
        return
      } catch (e: any) {
        CORE_LOGGER.warn(
          `service ${job.serviceId}: chmod 777 ${SERVICE_CACHE_PATH} via image ${image} failed: ${
            e?.message ?? e
          }`
        )
      }
    }
    CORE_LOGGER.warn(
      `service ${job.serviceId}: could not chmod ${SERVICE_CACHE_PATH} on the cache volume — ` +
        `a non-root workload may be unable to write to it (a root workload is unaffected)`
    )
  }

  private async imageExistsLocally(image: string): Promise<boolean> {
    try {
      await this.docker.getImage(image).inspect()
      return true
    } catch {
      return false
    }
  }

  // Runs `chmod 777 <path>` as root in a throwaway container with the volume attached, then
  // removes it. Resource-boxed (memory/cpu/pids) and locked down (no network, all caps
  // dropped, no-new-privileges) so a tenant image whose `chmod` is a trojan cannot do harm in
  // its short life. Throws on a non-zero exit so chmodServiceCacheVolume falls through to the
  // next image. AutoRemove reaps the container even if the node dies before the finally block.
  private async runOneShotCacheChmod(
    image: string,
    mount: NonNullable<HostConfig['Mounts']>[number],
    serviceId: string
  ): Promise<void> {
    const container = await this.docker.createContainer({
      Image: image,
      Entrypoint: ['chmod', '777', SERVICE_CACHE_PATH],
      Cmd: [],
      User: '0:0',
      Labels: { [SERVICE_CACHE_VOLUME_LABEL]: serviceId },
      HostConfig: {
        Mounts: [mount],
        NetworkMode: 'none',
        AutoRemove: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        // The image is TENANT-controlled, so its `chmod` could be a trojan. The resource caps below
        // bound cpu/memory/pids but NOT disk, so without this a malicious chmod could fill the
        // container's writable layer (shared host disk) within the timeout. ReadonlyRootfs makes the
        // root filesystem read-only: the only writable path is the mounted cache volume (the chmod
        // target), so there is no writable layer to fill. `chmod` writes only inode metadata on that
        // volume and needs no rootfs writes; an image whose chmod somehow does will just fail and fall
        // through to the next candidate image.
        ReadonlyRootfs: true,
        Memory: SERVICE_CACHE_CHMOD_MEMORY_BYTES,
        NanoCpus: SERVICE_CACHE_CHMOD_NANO_CPUS,
        PidsLimit: SERVICE_CACHE_CHMOD_PIDS_LIMIT
      }
    })
    let timer: NodeJS.Timeout | undefined
    try {
      await container.start()
      const result: any = await Promise.race([
        container.wait(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('chmod helper timed out')),
            SERVICE_CACHE_CHMOD_TIMEOUT_MS
          )
        })
      ])
      const code = result?.StatusCode
      if (typeof code === 'number' && code !== 0) {
        throw new Error(`chmod helper exited with status ${code}`)
      }
    } finally {
      if (timer) clearTimeout(timer)
      // AutoRemove usually reaps it already, so a 404 here is the expected path (benign).
      await container.remove({ force: true }).catch((e) => {
        logDockerCleanupError(
          e,
          `service ${serviceId}: chmod helper container remove: ${e.message}`
        )
      })
    }
  }

  // Removes a service's cache volume. Best-effort: never throws. Returns true only when a
  // volume was actually removed (a 404/already-gone is not a removal). The caller MUST have
  // removed the container first — Docker refuses to remove a volume still attached to one.
  // Returns true if it removed the volume, false if the volume was already absent (404). On any
  // OTHER error the volume may still EXIST: with throwOnError=true that throws (the caller must not
  // treat the cache as wiped — e.g. a wipeCache restart must not reuse it), otherwise it logs and
  // returns false for the best-effort cleanup callers. A false return therefore means "gone" ONLY
  // when throwOnError is set; without it, false conflates absent with failed-to-remove.
  private async removeServiceCacheVolume(
    serviceId: string,
    throwOnError = false
  ): Promise<boolean> {
    const name = this.serviceCacheVolumeName(serviceId)
    try {
      await this.docker.getVolume(name).remove()
      CORE_LOGGER.debug(`service ${serviceId}: removed cache volume ${name}`)
      return true
    } catch (e: any) {
      if (e?.statusCode === 404) {
        CORE_LOGGER.debug(`service ${serviceId}: cache volume ${name} already gone`)
        return false
      }
      CORE_LOGGER.error(
        `service ${serviceId}: failed to remove cache volume ${name}: ${e?.message ?? e}`
      )
      if (throwOnError) {
        throw new Error(
          `service ${serviceId}: cache volume ${name} could not be removed: ${e?.message ?? e}`
        )
      }
      return false
    }
  }

  // Backstop: remove any of THIS node's ocean-svc-cache-* volumes whose service row is Expired
  // or gone. Guards against a failed expiry delete or a crash between container and volume
  // removal. Scoped to this node's instance label (SERVICE_CACHE_NODE_LABEL): on a daemon
  // shared by several nodes, a volume without this node's label is NEVER touched — another
  // node's stopped-but-paid cache must not be wiped.
  private async sweepOrphanedServiceCacheVolumes(): Promise<number> {
    let removed = 0
    const nodeId = this.serviceCacheNodeId()
    let list: Dockerode.VolumeInspectInfo[]
    try {
      const result = await this.docker.listVolumes({
        filters: { label: [`${SERVICE_CACHE_NODE_LABEL}=${nodeId}`] }
      })
      list = result?.Volumes ?? []
    } catch (e: any) {
      CORE_LOGGER.warn(`service cache sweep: listVolumes failed: ${e?.message ?? e}`)
      return 0
    }
    for (const vol of list) {
      const name = vol?.Name
      if (!name || !name.startsWith(SERVICE_CACHE_VOLUME_PREFIX)) continue
      // Defensive: only this node's own volumes, even if the daemon ignored the filter.
      if (vol.Labels?.[SERVICE_CACHE_NODE_LABEL] !== nodeId) continue
      const serviceId =
        vol.Labels?.[SERVICE_CACHE_VOLUME_LABEL] ||
        name.slice(SERVICE_CACHE_VOLUME_PREFIX.length)
      if (!serviceId) continue
      try {
        const [job] = await this.db.getServiceJob(serviceId)
        // A live reservation (any non-Expired status) keeps its cache: only expiry or a row
        // that no longer exists frees it.
        if (job && job.status !== ServiceStatusNumber.Expired) continue
        if (await this.removeServiceCacheVolume(serviceId)) removed++
      } catch (e: any) {
        CORE_LOGGER.warn(
          `service cache sweep: could not reconcile volume ${name}: ${e?.message ?? e}`
        )
      }
    }
    if (removed > 0) {
      CORE_LOGGER.info(`service cache sweep: removed ${removed} orphaned cache volume(s)`)
    }
    return removed
  }

  private getServiceOutputsFolder(serviceId: string): string {
    return path.join(this.getStoragePath(), 'services', serviceId)
  }

  // Makes sure a service without an output bucket has a writable /data/outputs to write its
  // results to (and that the archive step can read), without touching an existing /data.
  // Runs on the created, not yet started container. Best-effort: a service that doesn't
  // write results must not fail to start over it.
  private async ensureServiceOutputsFolder(
    job: ServiceJob,
    container: Dockerode.Container
  ): Promise<void> {
    if (job.outputBucketId) return
    const exists = async (p: string): Promise<boolean> => {
      try {
        await container.infoArchive({ path: p })
        return true
      } catch (e: any) {
        if (e?.statusCode === 404) return false
        throw e
      }
    }
    try {
      if (await exists(SERVICE_OUTPUTS_PATH)) return
      const root = (await exists('/data')) ? '/data' : '/'
      await container.putArchive(await emptyOutputsDirTar(root), { path: root })
    } catch (e: any) {
      CORE_LOGGER.error(
        `service ${job.serviceId}: could not create ${SERVICE_OUTPUTS_PATH}: ${e?.message ?? e}`
      )
    }
  }

  // Zips the container's /data/outputs into <storage>/services/<serviceId>/outputs-<n>.zip and
  // records it on job.outputArchives, like a compute job's outputs.zip. Must run right before
  // the container is removed (after it was stopped, so the service flushed its files): the
  // folder lives in the container's writable layer and is gone with it. Skipped for services
  // with an output bucket (their results are already in the bucket). Best-effort — never
  // throws, a failure is only logged; the caller persists the job.
  private async archiveServiceOutputs(
    job: ServiceJob,
    container: Dockerode.Container
  ): Promise<void> {
    if (job.outputBucketId) return
    const archives = job.outputArchives ?? []
    // A teardown that failed after archiving is retried (e.g. by the expiry sweep every
    // tick) — the same container must not be archived again.
    if (archives.some((a) => a.containerId === container.id)) return
    const index = archives.reduce((next, a) => Math.max(next, a.index + 1), 0)
    const filename = `outputs-${index}.zip`
    let partialPath: string | undefined
    try {
      const folder = this.getServiceOutputsFolder(job.serviceId)
      const finalPath = path.join(folder, filename)
      partialPath = finalPath + '.partial'
      let tar: NodeJS.ReadableStream
      try {
        tar = await container.getArchive({ path: SERVICE_OUTPUTS_PATH })
      } catch (e: any) {
        // no /data/outputs in the container, or the container is already gone
        if (e?.statusCode === 404) {
          CORE_LOGGER.debug(`service ${job.serviceId}: nothing to archive: ${e.message}`)
          return
        }
        throw e
      }
      mkdirSync(folder, { recursive: true })
      let skipped = 0
      let empty = false
      await pipeline(
        tarToZip(tar, ({ skipped: skippedEntries, files, directories }) => {
          skipped = skippedEntries
          empty = files === 0 && directories === 0
        }),
        createWriteStream(partialPath)
      )
      // Nothing written: an entry that downloads as an empty zip would only be noise.
      if (empty) {
        rmSync(partialPath, { force: true })
        CORE_LOGGER.debug(`service ${job.serviceId}: ${SERVICE_OUTPUTS_PATH} empty`)
        return
      }
      renameSync(partialPath, finalPath)
      const { size } = statSync(finalPath)
      job.outputArchives = [
        ...archives,
        {
          index,
          filename,
          filesize: size,
          createdAt: Date.now(),
          containerId: container.id
        }
      ]
      CORE_LOGGER.info(
        `service ${job.serviceId}: archived ${SERVICE_OUTPUTS_PATH} to ${filename}, ` +
          `${size} bytes` +
          (skipped ? `, ${skipped} symlink/special/unsafe entries skipped` : '')
      )
    } catch (e: any) {
      if (partialPath) rmSync(partialPath, { force: true })
      CORE_LOGGER.error(
        `service ${job.serviceId}: failed to archive ${SERVICE_OUTPUTS_PATH}: ${
          e?.message ?? e
        }`
      )
    }
  }

  // Docker deletes a container's logs together with the container, so they are saved to the
  // service's folder first, for SERVICE_GET_STREAMABLE_LOGS to serve after a stop or expiry.
  // Call it after stopping the container, so its log is final and the follow read ends on its
  // own, and before removing it. Bucket services need it too: the bucket holds only
  // /data/outputs. Never throws, because losing the logs must not block a teardown. The caller
  // persists the job before removing the container: from then on the file is the only copy, and
  // a crash before the record is written would leave it on disk with nothing pointing to it.
  private async saveServiceLogs(
    job: ServiceJob,
    container: Dockerode.Container
  ): Promise<void> {
    const saved = job.logArchives ?? []
    // A teardown retried after a failure must not save the same container twice.
    if (saved.some((a) => a.containerId === container.id)) return
    const index = saved.reduce((next, a) => Math.max(next, a.index + 1), 0)
    const filename = `logs-${index}.log`
    let partialPath: string | undefined
    try {
      let source: NodeJS.ReadableStream
      try {
        // Timestamped, so a `since` filter still works on the saved file.
        source = (await container.logs({
          stdout: true,
          stderr: true,
          follow: true,
          timestamps: true,
          tail: SERVICE_LOGS_TAIL_ENTRIES
        })) as unknown as NodeJS.ReadableStream
      } catch (e: any) {
        if (e?.statusCode === 404) {
          CORE_LOGGER.debug(`service ${job.serviceId}: no logs to save: ${e.message}`)
          return
        }
        throw e
      }
      const { data, droppedBytes, cutShort } = await collectServiceLogs(source, {
        tail: SERVICE_LOGS_TAIL_ENTRIES
      })
      if (cutShort) {
        CORE_LOGGER.warn(
          `service ${job.serviceId}: reading the logs of container ${container.id} timed out — saving what was read`
        )
      }
      if (!data.length) {
        CORE_LOGGER.debug(
          `service ${job.serviceId}: container ${container.id} logged nothing`
        )
        return
      }
      const folder = this.getServiceOutputsFolder(job.serviceId)
      const finalPath = path.join(folder, filename)
      partialPath = finalPath + '.partial'
      mkdirSync(folder, { recursive: true })
      writeFileSync(partialPath, data)
      renameSync(partialPath, finalPath)
      const listed = [
        ...saved,
        {
          index,
          filename,
          filesize: data.length,
          createdAt: Date.now(),
          containerId: container.id,
          ...(droppedBytes ? { droppedBytes } : {}),
          ...(cutShort ? { cutShort } : {})
        }
      ].sort((a, b) => a.index - b.index)
      // Only the newest SERVICE_LOGS_MAX_FILES are kept, so restarting in a loop can't fill the
      // disk. The oldest go only after the new file is written, so a failed save loses nothing.
      const excess = listed.length - SERVICE_LOGS_MAX_FILES
      const kept: typeof listed = []
      listed.forEach((archive, i) => {
        if (i >= excess) {
          kept.push(archive)
          return
        }
        try {
          rmSync(path.join(folder, archive.filename), { force: true })
        } catch (rmError: any) {
          // Stays listed, so the next save tries again and nothing is left on disk unaccounted for.
          kept.push(archive)
          CORE_LOGGER.error(
            `service ${job.serviceId}: could not delete the old log ${archive.filename}: ${
              rmError?.message ?? rmError
            }`
          )
        }
      })
      job.logArchives = kept
      const deleted = listed.length - kept.length
      CORE_LOGGER.info(
        `service ${job.serviceId}: saved the logs of container ${container.id} to ${filename}, ` +
          `${data.length} bytes` +
          (droppedBytes ? `, ${droppedBytes} older bytes dropped` : '') +
          (deleted ? `, ${deleted} older container log(s) deleted` : '')
      )
    } catch (e: any) {
      // Guarded on its own: rmSync throws on more than a missing file (a permission error, or a
      // directory in the way), and escaping from here would stop the teardown this must not block.
      if (partialPath) {
        try {
          rmSync(partialPath, { force: true })
        } catch (cleanupError: any) {
          CORE_LOGGER.error(
            `service ${job.serviceId}: could not remove ${partialPath}: ${
              cleanupError?.message ?? cleanupError
            }`
          )
        }
      }
      CORE_LOGGER.error(
        `service ${job.serviceId}: failed to save the logs of container ${container.id}: ${
          e?.message ?? e
        }`
      )
    }
  }

  // Streams a container's /data/outputs into another one — created, not yet started — as a
  // tar straight between the two, so a restart keeps what the service wrote. The source may be
  // stopped and off its (already removed) network: Docker reads a stopped container's
  // filesystem all the same. The target's /data must exist (ensureServiceOutputsFolder).
  // Returns false when the source has no /data/outputs.
  private async copyServiceOutputs(
    from: Dockerode.Container,
    to: Dockerode.Container
  ): Promise<boolean> {
    let tar: NodeJS.ReadableStream
    try {
      tar = await from.getArchive({ path: SERVICE_OUTPUTS_PATH })
    } catch (e: any) {
      if (e?.statusCode === 404) return false
      throw e
    }
    await to.putArchive(tar, { path: path.posix.dirname(SERVICE_OUTPUTS_PATH) })
    return true
  }

  // HF mirror env + client-patch archive for a service container (serviceHfMirror.ts). A
  // no-op plan when the node has no HF mirror config.
  private serviceHfPlan(
    image: string,
    env: Record<string, string>,
    serviceId: string
  ): Promise<ServiceHfPlan> {
    return buildServiceHfPlan(
      getServiceHfMirrorSettings(this.getConfig()),
      env,
      async () => (await this.docker.getImage(image).inspect())?.Config?.Env,
      serviceId
    )
  }

  // Creates a service container from `build(spec)`, not yet started, with the HF client
  // patch copied in. When the copy fails (read-only rootfs, a file at /ocean in the image,
  // …) the never-started container is replaced by one created without the patch, before
  // anything else is copied into it.
  // Returns the created container plus whether the requested HostConfig.StorageOpt (the root
  // disk hard-cap) survived. It is stripped and retried on a storage-driver that does not
  // support it, so the caller records the REAL cap outcome. Non-storage-opt create errors still
  // throw, exactly as before, so the start/restart flow surfaces the real failure.
  private async createServiceContainer(
    serviceId: string,
    plan: ServiceHfPlan,
    build: (spec: ServiceHfContainerSpec) => ContainerCreateOptions
  ): Promise<{ container: Dockerode.Container; storageOptApplied: boolean }> {
    const create = async (
      opts: ContainerCreateOptions
    ): Promise<{ container: Dockerode.Container; storageOptApplied: boolean }> => {
      const requested = !!opts.HostConfig?.StorageOpt
      try {
        return {
          container: await this.docker.createContainer(opts),
          storageOptApplied: requested
        }
      } catch (e: any) {
        if (requested && isStorageOptUnsupportedError(String(e?.message))) {
          CORE_LOGGER.error(
            `service ${serviceId}: root disk limit not supported by storage driver ` +
              `(${e.message}), retrying without HostConfig.StorageOpt`
          )
          delete opts.HostConfig.StorageOpt
          return {
            container: await this.docker.createContainer(opts),
            storageOptApplied: false
          }
        }
        throw e
      }
    }
    const first = await create(build(plan))
    if (!plan.patch) return first
    try {
      await injectHfPatch(first.container, plan.patch)
      return first
    } catch (e) {
      CORE_LOGGER.error(
        `service ${serviceId}: cannot copy the HF client patch in (${e?.message}) — ` +
          `creating the container without it`
      )
    }
    try {
      await first.container.remove({ force: true, v: true })
    } catch (e) {
      // Keep it rather than leak it: its only extra is a PYTHONPATH entry for a dir that
      // does not exist, which Python ignores.
      CORE_LOGGER.error(
        `service ${serviceId}: cannot remove container ${first.container.id} (${e?.message}) — ` +
          `starting it without the patch file`
      )
      return first
    }
    return await create(build(plan.withoutPatch))
  }

  // Handler-facing: persist the initial Starting record and return immediately so the HTTP
  // response carries the serviceId without waiting for escrow/image/container. The background
  // loop then calls processServiceStart() to advance it. Persisting Starting also reserves the
  // service's resources (getRunningServiceJobs counts Starting), preventing oversubscription.
  public override async createServiceJob(
    environment: string,
    image: string,
    tag: string | undefined,
    checksum: string | undefined,
    dockerfile: string | undefined,
    additionalDockerFiles: Record<string, string> | undefined,
    dockerCmd: string[] | undefined,
    dockerEntrypoint: string[] | undefined,
    exposedPorts: number[],
    resources: ComputeResourceRequest[],
    duration: number,
    owner: string,
    payment: DBComputeJobPayment,
    serviceId: string,
    userData?: string,
    metadata?: DBComputeJobMetadata,
    outputBucketId?: string,
    requestedHostPorts?: Record<string, number>,
    secureTls?: number[],
    buckets?: BucketMount[]
  ): Promise<ServiceJob | null> {
    validateJobMetadataSize(metadata)
    const containerImage = resolveServiceImage(
      image,
      tag,
      checksum,
      dockerfile,
      serviceId
    )
    const job: ServiceJob = {
      serviceId,
      clusterHash: this.getC2DConfig().hash,
      environment,
      owner,
      image,
      tag,
      checksum,
      dockerfile,
      additionalDockerFiles,
      dockerCmd,
      dockerEntrypoint,
      containerImage,
      containerId: '',
      networkId: '',
      status: ServiceStatusNumber.Starting,
      statusText: ServiceStatusText[ServiceStatusNumber.Starting],
      dateCreated: new Date().toISOString(),
      expiresAt: Date.now() + duration * 1000,
      duration,
      exposedPorts,
      ...(requestedHostPorts ? { requestedHostPorts } : {}),
      endpoints: [],
      secureTls,
      userData, // stored as received (ECIES-encrypted); decrypted transiently at container start
      metadata,
      outputBucketId,
      ...(buckets && buckets.length > 0 ? { buckets } : {}),
      resources: resources.map((r) => ({ id: r.id, amount: r.amount })),
      payment
    }
    // Stated up front, so a client polling a service that has not reached Running yet can already
    // tell "this node will report readiness for this workload" from "it never will".
    const engine = resolveServiceEngine(job)
    if (engine) {
      job.readiness = { state: 'waiting', engine: engine.id }
    }
    await this.db.newServiceJob(job)
    return job
  }

  // Background pipeline (driven by InternalLoop): Starting → Locking → (Pull|Build)Image →
  // Claiming → Running. Escrow is reordered vs. the old sync flow: createLock first, claimLock
  // only AFTER the image succeeds, cancelLock (refund) if the image step fails. Never throws —
  // every terminal outcome is persisted as the job status so clients see it via serviceStatus.
  public override async processServiceStart(snapshot: ServiceJob): Promise<void> {
    // Re-read the job under the lifecycle lock: the loop's pendingStarts snapshot was
    // queried BEFORE the lock was acquired, so it can be stale — e.g. captured while a
    // restart was mid-pull and processed after that restart completed and released the
    // lock. Acting on the stale row would tear down the freshly created container +
    // network (and redo escrow ops) of a service that is actually fine.
    const [job] = await this.db.getServiceJob(snapshot.serviceId, snapshot.owner)
    if (!job || !SERVICE_START_PENDING_STATUSES.includes(job.status)) {
      CORE_LOGGER.debug(
        `processServiceStart ${snapshot.serviceId}: stale snapshot ` +
          `(snapshot status "${snapshot.statusText}", fresh status ` +
          `"${job?.statusText ?? 'row gone'}") — nothing to do`
      )
      return
    }

    const { serviceId } = job
    const { chainId, token } = job.payment
    CORE_LOGGER.debug(
      `processServiceStart ${serviceId}: picked up in status "${job.statusText}" ` +
        `(image=${job.containerImage}, owner=${job.owner})`
    )

    // Orphan recovery: a previous process died mid-start/mid-restart (after a node
    // restart the in-memory loop guard is empty, so an intermediate-state record reaches
    // here). Refund any unclaimed lock, tear down partial docker, and mark Error — never
    // resume on-chain ops. A PAID (claimed) job keeps its host ports reserved: it stays
    // restartable on the same endpoints until expiresAt (the expiry sweep releases them,
    // and seedAllocatedPorts re-seeds them at boot). An unpaid one frees them.
    if (job.status !== ServiceStatusNumber.Starting) {
      CORE_LOGGER.warn(
        `processServiceStart: orphaned service ${serviceId} in state "${job.statusText}" — cleaning up`
      )
      await this.logServiceDockerState(
        `orphan recovery ${serviceId} (state "${job.statusText}")`,
        serviceId
      )
      if (job.payment.lockTx && !job.payment.claimTx && !job.payment.cancelTx) {
        job.payment.cancelTx = await this.safeCancelLock(
          chainId,
          serviceId,
          token,
          job.owner,
          job.payment.lockTx
        )
      }
      const { previousContainerId } = job
      if (job.containerId || previousContainerId) {
        // Only a claimed service ever ran — archive what it wrote, and save what it logged,
        // before its containers go. A restart that died before switching to the new
        // container (containerId still empty) left the results in the previous one it was
        // carrying them over from.
        if (job.payment.claimTx) {
          const holder = this.docker.getContainer(job.containerId || previousContainerId)
          await holder.stop({ t: 10 }).catch(() => {})
          await this.saveServiceLogs(job, holder)
          await this.archiveServiceOutputs(job, holder)
          // Recorded before the containers go: a crash after that would otherwise lose the files.
          await this.db.updateServiceJob(job)
        }
        if (job.containerId)
          await this.cleanupServiceDocker(
            this.docker.getContainer(job.containerId),
            null,
            serviceId
          )
        if (previousContainerId)
          await this.docker
            .getContainer(previousContainerId)
            .remove({ force: true, v: true })
            .catch(() => {})
        delete job.previousContainerId
      }
      await this.removeServiceNetwork(serviceId, job.networkId).catch((e) => {
        CORE_LOGGER.error(`orphan recovery ${serviceId}: network removal: ${e.message}`)
      })
      if (!job.payment.claimTx) {
        for (const ep of job.endpoints) releaseHostPort(ep.hostPort)
      }
      job.status = ServiceStatusNumber.Error
      job.statusText = 'Service start aborted (node restarted mid-start)'
      await this.db.updateServiceJob(job)
      return
    }

    const sod = this.getC2DConfig().connection?.serviceOnDemand

    // Reserve any PINNED host ports BEFORE escrow Locking. Host ports are only otherwise
    // allocated at CONTINUE (after the lock is claimed), so detecting a pinned-port conflict
    // there would charge the consumer for a service that can never start. Reserving up front
    // makes a conflict a no-charge Error. `reservedPinned` is released on every pre-commit
    // failure (image-failure return + outer catch) and cleared once job.endpoints is committed.
    const reservedPinned: number[] = []
    if (job.requestedHostPorts && Object.keys(job.requestedHostPorts).length) {
      const [rs, re] = sod?.hostPortRange ?? DEFAULT_SERVICE_HOST_PORT_RANGE
      try {
        for (const hp of Object.values(job.requestedHostPorts)) {
          await reserveSpecificHostPort(hp, rs, re)
          reservedPinned.push(hp)
        }
      } catch (e: any) {
        for (const p of reservedPinned) releaseHostPort(p)
        job.status = ServiceStatusNumber.Error
        job.statusText = String(e.message)
        await this.db.updateServiceJob(job)
        CORE_LOGGER.warn(
          `startService ${serviceId} rejected before escrow (pinned port): ${e.message}`
        )
        return
      }
    }

    // Live docker handles, tracked so the catch can tear down a half-created service.
    let network: Dockerode.Network | null = null
    let container: Dockerode.Container | null = null
    try {
      // Prepare the bucket mounts (existence + ACL + rw-quota + chmod) BEFORE any escrow
      // operation. serviceBucketMounts can fail — a bucket dir missing after a storage move, or
      // an rw bucket that cannot be hard-capped — and the catch below can only refund a lock that
      // was never claimed; a failure AFTER claimLock would strand the consumer's payment. Running
      // it pre-lock means such a failure costs the consumer nothing. The returned descriptors are
      // re-authorized after the image step (see below) and then reused at container build.
      let bucketMounts = await this.serviceBucketMounts(job)

      // 1. LOCKING — lock the consumer's funds in escrow (refundable until claimed).
      job.status = ServiceStatusNumber.Locking
      job.statusText = ServiceStatusText[ServiceStatusNumber.Locking]
      await this.db.updateServiceJob(job)
      const lockTx = await this.escrow.createLock(
        chainId,
        serviceId,
        token,
        job.owner,
        job.payment.cost,
        this.escrow.getMinLockTime(job.duration),
        JobType.SERVICE,
        // Same subsidy-provider list the matching claimLock uses (see below) — lock & claim
        // must agree, so the sponsored lock can be settled from the same providers.
        job.payment.subsidyProviders ?? null
      )
      if (!lockTx) throw new Error('Escrow lock failed')
      await this.escrow.waitForTransaction(chainId, lockTx)
      job.payment.lockTx = lockTx
      await this.db.updateServiceJob(job)

      // 2. IMAGE — pull or build the image (vulnerability scan runs inside these helpers).
      let imageError: Error | null = null
      try {
        if (job.dockerfile) {
          if (!sod?.allowImageBuild)
            throw new Error(
              'Dockerfile-based services are not allowed on this environment (allowImageBuild=false)'
            )
          job.status = ServiceStatusNumber.BuildImage
          job.statusText = ServiceStatusText[ServiceStatusNumber.BuildImage]
          await this.db.updateServiceJob(job)
          const ram = job.resources.find((r) => r.id === 'ram')?.amount
          const cpu = job.resources.find((r) => r.id === 'cpu')?.amount
          // Image build gets its own short budget, not the service's full runtime duration, and
          // is capped so it can never exceed that duration.
          const buildTimeoutSeconds = this.resolveBuildTimeoutSeconds(
            sod?.buildTimeoutSeconds,
            job.duration
          )
          await this.buildImageFromSpec(
            job.containerImage,
            job.dockerfile,
            job.additionalDockerFiles ?? {},
            buildTimeoutSeconds,
            ram,
            cpu
          )
        } else {
          job.status = ServiceStatusNumber.PullImage
          job.statusText = ServiceStatusText[ServiceStatusNumber.PullImage]
          await this.db.updateServiceJob(job)
          // Persist the daemon's own byte counts as the pull runs, so a client polling status can
          // show real progress on what is usually the longest visible wait (multi-GB engine
          // images). Writes are chained rather than fired in parallel, and drained BEFORE the
          // status moves on — an in-flight write still carrying status=PullImage must never land
          // after the Claiming transition and resurrect the old status.
          // At most one write waits behind the running one: each write persists the shared `job`,
          // which already carries the latest progress, so queuing more would only replay it. A
          // slow DB then drops intermediate updates instead of growing the chain.
          let pullWrites: Promise<unknown> = Promise.resolve()
          let pullWriteQueued = false
          await this.pullImageRef(
            job.containerImage,
            undefined,
            undefined,
            (progress) => {
              job.imagePull = progress
              if (pullWriteQueued) {
                return
              }
              pullWriteQueued = true
              pullWrites = pullWrites
                .then(() => {
                  pullWriteQueued = false
                  return this.db.updateServiceJob(job)
                })
                .catch((e: any) =>
                  CORE_LOGGER.error(
                    `service ${serviceId}: pull progress write failed: ${e.message}`
                  )
                )
            }
          )
          await pullWrites
        }
      } catch (e: any) {
        imageError = e
      }

      // Refresh bucket authorization AFTER the (possibly minutes-long) image step and BEFORE the
      // claim. The preflight above ran before the lock; a consumer can lose access to a shared
      // (output) bucket during the image pull/build — sharing turned off, removed from an access
      // list, or the bucket deleted. Re-assert it on FRESH descriptors so the container is never
      // built on a now-unauthorized mount. The lock is still unclaimed here, so a refusal cancels
      // it and refunds the consumer — never a charge-without-service. (start/extend/restart all
      // re-check access to the mounted buckets.)
      if (!imageError) {
        try {
          bucketMounts = await this.serviceBucketMounts(job)
        } catch (e: any) {
          job.payment.cancelTx = await this.safeCancelLock(
            chainId,
            serviceId,
            token,
            job.owner,
            job.payment.lockTx
          )
          job.status = ServiceStatusNumber.Error
          job.statusText = `Bucket access revoked before service start: ${e.message}`
          await this.db.updateServiceJob(job)
          for (const p of reservedPinned) releaseHostPort(p)
          CORE_LOGGER.warn(
            `startService ${serviceId} bucket re-authorization failed after image step (lock refunded): ${e.message}`
          )
          return
        }
      }

      // 3. PAYMENT — claim the lock on success, or cancel it (refund the consumer) if the
      //    image step failed.
      job.status = ServiceStatusNumber.Claiming
      job.statusText = ServiceStatusText[ServiceStatusNumber.Claiming]
      await this.db.updateServiceJob(job)

      if (imageError) {
        job.payment.cancelTx = await this.safeCancelLock(
          chainId,
          serviceId,
          token,
          job.owner,
          job.payment.lockTx
        )
        job.status = job.dockerfile
          ? ServiceStatusNumber.BuildImageFailed
          : ServiceStatusNumber.PullImageFailed
        job.statusText = String(imageError.message)
        await this.db.updateServiceJob(job)
        // Pre-commit exit (claim never reached, endpoints not built): free any pinned ports.
        for (const p of reservedPinned) releaseHostPort(p)
        CORE_LOGGER.warn(
          `startService ${serviceId} image step failed (lock refunded): ${imageError.message}`
        )
        return
      }

      const claimTx = await this.escrow.claimLock(
        chainId,
        serviceId,
        token,
        job.owner,
        job.payment.cost,
        `service-start:${serviceId}`,
        JobType.SERVICE,
        job.payment.subsidyProviders ?? null,
        job.payment.lockTx
      )
      if (!claimTx) {
        job.payment.cancelTx = await this.safeCancelLock(
          chainId,
          serviceId,
          token,
          job.owner,
          job.payment.lockTx
        )
        throw new Error('Escrow claim failed — lock cancelled')
      }
      job.payment.claimTx = claimTx
      await this.db.updateServiceJob(job)

      // 4. CONTINUE — allocate host ports → network → create + start container → Running.
      // Pinned ports were already reserved pre-lock (reservedPinned); auto ports are allocated
      // here. Sequential allocation with rollback: job.endpoints isn't populated yet, so a
      // mid-way failure must release BOTH the auto ports allocated here AND the pre-lock pinned
      // ones — otherwise they leak (the outer catch only releases on !claimTx, and the claim has
      // already succeeded by this point, so it would never free them).
      const [rangeStart, rangeEnd] = sod?.hostPortRange ?? DEFAULT_SERVICE_HOST_PORT_RANGE
      const hostPorts: number[] = []
      const autoAllocated: number[] = []
      try {
        for (const cp of job.exposedPorts) {
          const pinned = job.requestedHostPorts?.[String(cp)]
          if (pinned !== undefined) {
            hostPorts.push(pinned)
          } else {
            const p = await allocateHostPort(rangeStart, rangeEnd)
            autoAllocated.push(p)
            hostPorts.push(p)
          }
        }
      } catch (e) {
        for (const port of autoAllocated) releaseHostPort(port)
        for (const port of reservedPinned) releaseHostPort(port)
        reservedPinned.length = 0
        throw e
      }

      job.endpoints = buildServiceEndpoints(
        job.exposedPorts,
        hostPorts,
        sod?.nodeHost ?? 'localhost',
        job.secureTls
      )
      // Ports are now tracked via job.endpoints; the pre-lock pinned reservations are subsumed
      // (a later failure follows the claimTx-based keep/release logic in the catch below).
      reservedPinned.length = 0

      network = await this.createServiceNetwork(serviceId)

      // Container env from the decrypted (in-memory) userData; command/entrypoint from the request.
      // Node-owner PASS_CONTAINER_ENVS is merged on top (owner wins) before the HF plan, so an
      // owner-set HF_ENDPOINT also takes precedence over the HF mirror default.
      const decryptedUserData = await decryptUserData(job.userData, this.keyManager)
      const env = mergeOwnerEnvs(
        userDataToEnv(decryptedUserData),
        this.getConfig()?.passContainerEnvs ?? {}
      )
      const cmd = job.dockerCmd?.length ? job.dockerCmd : undefined
      const entrypoint = job.dockerEntrypoint?.length ? job.dockerEntrypoint : undefined

      const { PortBindings, ExposedPorts } = servicePortBindings(job.endpoints)

      const {
        Memory,
        NanoCpus,
        DeviceRequests,
        CpusetCpus,
        IpcMode,
        ShmSize,
        PidsLimit
      } = this.buildServiceResourceConstraints(
        job.resources.map((r) => ({ id: r.id, amount: r.amount })),
        job.serviceId,
        job.environment
      )

      // Materialize the bucket mounts (output bucket + user buckets[], from serviceBucketMounts):
      // a localfs mount is a bind and passes through unchanged; an S3 mount becomes a real
      // per-service Docker volume (rclone). Done here, before the sync `build`, because
      // materialize is async. serviceBucketMounts already covers the output bucket, so there is no
      // separate serviceOutputMounts step.
      const materializedBucketMounts = await Promise.all(
        bucketMounts.map((m, idx) =>
          this.materializePersistentStorageMount(
            m,
            serviceId,
            `bk${idx}`,
            this.getDiskQuota(job)
          )
        )
      )
      // Persistent per-service cache at SERVICE_CACHE_PATH. Created (+ chmod 777) here on
      // first start; a restart re-attaches the same volume with its data intact. Counts
      // against the rented disk.
      const cacheEnv = this.envs?.find((e) => e.id === job.environment)
      // Disk hard-cap: when the daemon's quotas were confirmed, cap the cache volume AND the
      // container root at the full rented disk, and (once both caps take) turn the monitor off.
      // Refused when the image declares any VOLUME other than /tmp/cache_bucket (the only capped
      // mount): that volume would be uncapped with the monitor off, so we keep the monitor.
      const diskGb = job.resources?.find((r) => r.id === 'disk')?.amount ?? 0
      // Only hard-cap when the cache is enabled: the ~2x cap design caps BOTH the container root
      // and the cache volume. With the cache off there is no cache volume, so requesting a root
      // StorageOpt while the monitor stays on (cacheQuotaApplied is false) would mix a capped area
      // with the sampling monitor. Keep the historical monitor-only behaviour instead.
      const wantHardCap =
        this.isDiskHardCapActive() &&
        this.serviceCacheEnabled(cacheEnv) &&
        diskGb > 0 &&
        (await this.imageHasOnlyCappedVolumes(job.containerImage, [SERVICE_CACHE_PATH]))
      const { quotaApplied: cacheQuotaApplied, ready: cacheReady } =
        await this.ensureServiceCacheVolume(
          job,
          cacheEnv,
          wantHardCap ? diskGb : undefined
        )
      // Only mount when a LABELED volume is ready — otherwise Docker would auto-create an
      // unlabeled, unsweepable one (see ensureServiceCacheVolume).
      const cacheMounts = cacheReady ? this.serviceCacheMount(job, cacheEnv) : []
      const hfPlan = await this.serviceHfPlan(job.containerImage, env, serviceId)
      const svcSeccompOpt = this.bucketQuotaSeccompOpt(this.jobHasRwBucketMount(job))
      if (svcSeccompOpt)
        CORE_LOGGER.debug(
          `C2D: bucket-quota seccomp guard attached for service ${job.serviceId} (writable bucket mount).`
        )
      const build = (spec: ServiceHfContainerSpec): ContainerCreateOptions => ({
        Image: job.containerImage,
        Cmd: cmd,
        Entrypoint: entrypoint,
        Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
        ExposedPorts,
        HostConfig: {
          Memory,
          NanoCpus,
          DeviceRequests,
          CpusetCpus,
          PortBindings,
          NetworkMode: network.id,
          // security plan #5; seccomp guard denies the project-id ioctls on rw bucket mounts
          SecurityOpt: ['no-new-privileges', ...(svcSeccompOpt ? [svcSeccompOpt] : [])],
          CapDrop: ['ALL'],
          // Operator-configured (init.advanced) or Docker's defaults. Omitting IpcMode and
          // ShmSize leaves the container with a private 64 MB /dev/shm, which multi-GPU
          // model servers cannot start in — see buildServiceResourceConstraints().
          ...(IpcMode ? { IpcMode } : {}),
          ...(ShmSize ? { ShmSize } : {}),
          ...(wantHardCap ? { StorageOpt: diskQuotaStorageOpt(diskGb) } : {}),
          PidsLimit: PidsLimit ?? SERVICE_DEFAULT_PIDS_LIMIT,
          Mounts: [...materializedBucketMounts, ...cacheMounts]
        }
      })
      const createdService = await this.createServiceContainer(serviceId, hfPlan, build)
      container = createdService.container
      // Monitor OFF only when BOTH caps actually took; otherwise keep the sampling monitor.
      job.diskHardCapped =
        wantHardCap && cacheQuotaApplied && createdService.storageOptApplied
      if (wantHardCap && !job.diskHardCapped) {
        CORE_LOGGER.warn(
          `service ${serviceId}: disk hard-cap requested but a quota was stripped at create ` +
            `(volume=${cacheQuotaApplied}, root=${createdService.storageOptApplied}) — keeping the disk monitor`
        )
      }
      CORE_LOGGER.debug(
        `start ${serviceId}: created container ${container.id} on network ${network.id} — starting`
      )
      await this.ensureServiceOutputsFolder(job, container)
      await container.start()

      job.containerId = container.id
      job.networkId = network.id
      job.status = ServiceStatusNumber.Running
      job.statusText = ServiceStatusText[ServiceStatusNumber.Running]
      await this.db.updateServiceJob(job)
      CORE_LOGGER.info(
        `Service ${serviceId} running on ports [${job.endpoints
          .map((ep) => ep.hostPort)
          .join(',')}]`
      )
      CORE_LOGGER.debug(`start ${serviceId}: container ${container.id} running`)
    } catch (err: any) {
      await this.logServiceDockerState(
        `start ${serviceId}: FAILED (${err.message}) — docker state at failure`,
        serviceId
      )
      await this.cleanupServiceDocker(container, network, serviceId)
      // Refund if funds were locked but never claimed (e.g. container creation failed).
      if (job.payment.lockTx && !job.payment.claimTx && !job.payment.cancelTx) {
        job.payment.cancelTx = await this.safeCancelLock(
          chainId,
          serviceId,
          token,
          job.owner,
          job.payment.lockTx
        )
      }
      // Pre-lock pinned reservations must be freed on ANY pre-commit failure, independent of
      // claimTx: they are cleared (reservedPinned.length = 0) the moment job.endpoints is
      // committed and in the CONTINUE catch, so here they are non-empty ONLY when we failed
      // before endpoints existed (e.g. updateServiceJob threw right after the claim). Releasing
      // them unconditionally closes that leak without touching committed endpoints.
      for (const p of reservedPinned) releaseHostPort(p)
      if (!job.payment.claimTx) {
        // Never paid (lock refunded): the job is not restartable, so free its ports.
        for (const ep of job.endpoints) releaseHostPort(ep.hostPort)
      }
      // Paid (claimed) failures keep their host ports reserved: the consumer paid until
      // expiresAt and may SERVICE_RESTART on the same endpoints anytime — the expiry
      // sweep releases them once the window elapses.
      job.status = ServiceStatusNumber.Error
      job.statusText = String(err.message)
      await this.db.updateServiceJob(job)
      CORE_LOGGER.error(`startService ${serviceId} failed: ${err.message}`)
    }
  }

  // Best-effort escrow refund used by the start pipeline's failure paths. Returns the cancel
  // tx hash, or '' if there was nothing to cancel / the cancel itself failed (never throws).
  private async safeCancelLock(
    chainId: number,
    serviceId: string,
    token: string,
    owner: string,
    lockTx?: string
  ): Promise<string> {
    // A zero-amount lock was never created on-chain (lockTx is the 0xempty sentinel) — there is
    // no lock to cancel, so skip the RPC entirely.
    if (isZeroPaymentTx(lockTx)) return ''
    try {
      return (await this.escrow.cancelExpiredLock(chainId, serviceId, token, owner)) ?? ''
    } catch (e: any) {
      CORE_LOGGER.error(`cancelExpiredLock failed for ${serviceId}: ${e.message}`)
      return ''
    }
  }

  // DEBUG-level dump of the Docker daemon state relevant to services: every container
  // (docker ps -a, compacted) and every ocean-svc-* network. Pure diagnostics so a
  // lifecycle failure on a remote node can be reconstructed from its logs — never throws.
  private async logServiceDockerState(context: string, serviceId?: string) {
    try {
      const [containers, networks] = await Promise.all([
        this.docker.listContainers({ all: true }),
        this.docker.listNetworks()
      ])
      const cs = containers.map((c: any) => ({
        id: c.Id?.slice(0, 12),
        names: c.Names,
        state: c.State,
        status: c.Status,
        networks: Object.keys(c.NetworkSettings?.Networks ?? {})
      }))
      const ns = networks
        .filter(
          (n: any) =>
            n.Name?.startsWith('ocean-svc-') || (serviceId && n.Name?.includes(serviceId))
        )
        .map((n: any) => ({ id: n.Id?.slice(0, 12), name: n.Name }))
      CORE_LOGGER.debug(
        `[docker state] ${context}: ocean-svc networks=${JSON.stringify(ns)} ` +
          `containers=${JSON.stringify(cs)}`
      )
    } catch (e: any) {
      CORE_LOGGER.error(`[docker state] ${context}: unavailable (${e.message})`)
    }
  }

  // Best-effort teardown of a half-created service container + network. Used by the
  // startService / restartService failure paths to avoid leaking Docker networks
  // (which would exhaust the daemon's IPAM CIDR pool over repeated failures). The network
  // is removed by deterministic name too, so it is cleaned even when createNetwork itself
  // threw and no live handle exists.
  private async cleanupServiceDocker(
    container: Dockerode.Container | null,
    network: Dockerode.Network | null,
    serviceId: string
  ): Promise<void> {
    this.releaseCpus(serviceId)
    if (container) {
      await container.stop({ t: 5 }).catch(() => {})
      await container.remove({ force: true, v: true }).catch(() => {})
    }
    await this.removeServiceNetwork(serviceId, network?.id).catch(() => {})
    // remove any S3 persistent-storage (volume-plugin) volumes created for this service
    await this.removePersistentStorageVolumes(serviceId)
  }

  private isTlsEngine(): boolean {
    const cluster = this.getC2DConfig()
    if (!cluster?.connection?.socketPath) return false
    const first = this.getConfig()?.c2dClusters?.find(
      (c) => c.type === C2DClusterType.DOCKER && c.connection?.socketPath
    )
    return first?.hash === cluster.hash
  }

  // Only the first local engine: Caddy runs on its host and dials container IPs
  private tlsNodeHost(): string | null {
    if (!this.caddy) return null
    return tlsNameFor(this.getC2DConfig().connection.serviceOnDemand?.nodeHost)
  }

  // Config, not Caddy's state: a short Caddy failure must not drop a stored list
  public override serviceTlsConfigured(): boolean {
    return !!this.tlsNodeHost()
  }

  // Chained: a restart's sync must run after a loop sync that read older state. Reads the DB,
  // not the loop's list, which skips services with an op in flight (an extend keeps TLS).
  private syncServiceTls(): Promise<boolean> {
    const { caddy } = this
    if (!caddy) return Promise.resolve(true)
    const cluster = this.getC2DConfig()
    this.tlsSync = this.tlsSync
      .then(() =>
        caddy.sync(
          this.tlsNodeHost(),
          () => this.db.getRunningServiceJobs(cluster.hash),
          cluster.connection.serviceOnDemand
        )
      )
      .catch((e) => {
        CORE_LOGGER.throttled(
          `service-tls-sync-${cluster.hash}`,
          'error',
          `Service TLS: sync failed: ${e.message}`
        )
        return false
      })
    return this.tlsSync
  }

  // Caddy must let go of TLS host ports (except `stillTls`) before anything else publishes them
  private freeTlsPorts(endpoints: ServiceEndpoint[], stillTls: number[] = []) {
    const leaving = endpoints.some((ep) => ep.tls && !stillTls.includes(ep.containerPort))
    return leaving ? this.syncServiceTls() : Promise.resolve(true)
  }

  // Removes a service's Docker network by BOTH the persisted id (when set) and the
  // deterministic name `ocean-svc-<serviceId>`: job.networkId is only persisted after the
  // container starts, so a node crash mid-start leaves networkId='' in the DB while the
  // named network still exists — removal must never depend solely on the persisted field.
  // Any container still attached at this point is a stale leftover of the same service
  // (every caller tears down the known container first), so it is force-removed to
  // unblock network.remove(). Benign "already gone" errors resolve silently; anything
  // else propagates so callers can decide whether teardown failure matters.
  private async removeServiceNetwork(
    serviceId: string,
    networkId?: string
  ): Promise<void> {
    const refs = new Set<string>([`ocean-svc-${serviceId}`])
    if (networkId) refs.add(networkId)
    for (const ref of refs) {
      const network = this.docker.getNetwork(ref) // dockerode accepts a name or an id
      let info: any
      try {
        info = await network.inspect()
      } catch (e: any) {
        if (isBenignDockerError(e)) {
          CORE_LOGGER.debug(`removeServiceNetwork ${serviceId}: "${ref}" already gone`)
          continue
        }
        throw e
      }
      const attached = Object.keys(info?.Containers ?? {})
      CORE_LOGGER.debug(
        `removeServiceNetwork ${serviceId}: removing "${ref}" (id=${info?.Id?.slice(0, 12)}, ` +
          `attached containers=[${attached.map((c) => c.slice(0, 12)).join(',')}])`
      )
      for (const containerId of attached) {
        await this.docker
          .getContainer(containerId)
          .remove({ force: true })
          .catch((e) => {
            if (!isBenignDockerError(e)) throw e
          })
      }
      await network.remove().catch((e) => {
        if (!isBenignDockerError(e)) throw e
      })
      CORE_LOGGER.debug(`removeServiceNetwork ${serviceId}: "${ref}" removed`)
    }
  }

  // createNetwork with self-healing on a 409 name conflict: a conflict means a previous
  // incarnation of this service leaked its network (e.g. the node died before networkId
  // was persisted) — remove the stale one and retry once instead of failing the
  // start/restart forever.
  private async createServiceNetwork(serviceId: string): Promise<Dockerode.Network> {
    const Name = `ocean-svc-${serviceId}`
    try {
      const network = await this.docker.createNetwork({ Name })
      CORE_LOGGER.debug(`createServiceNetwork ${serviceId}: created "${Name}"`)
      return network
    } catch (e: any) {
      if (e?.statusCode !== 409) throw e
      CORE_LOGGER.error(
        `createNetwork conflict for ${Name} — removing stale network and retrying`
      )
      await this.logServiceDockerState(
        `createServiceNetwork ${serviceId}: 409 conflict`,
        serviceId
      )
      await this.removeServiceNetwork(serviceId)
      return await this.docker.createNetwork({ Name })
    }
  }

  // Checked every InternalLoop tick (same cadence as compute jobs) so a service whose
  // container died on its own (crash, OOM, or the whole Docker daemon going down) is
  // detected within ~cronTime instead of only at expiresAt.
  // Returns the services it checked (health + metrics sampled), so the caller can roll their
  // snapshots into the engine-wide metrics summary without re-querying.
  private async checkRunningServices(): Promise<ServiceJob[]> {
    const services = await this.db.getRunningServiceJobs(this.getC2DConfig().hash)
    // Retry failed/interrupted disk teardown without shortening the paid window.
    // The pending reason lives in the DB so a node restart cannot lose it.
    for (const svc of services) {
      if (!svc.terminationReason || Date.now() >= svc.expiresAt) continue
      if (!(await this.tryAcquireServiceLifecycleLock(svc.serviceId))) continue
      // Archiving can be slow. Match the expiry sweep: hold the lease in a tracked
      // background operation so retries never block compute jobs or service health.
      const retry = (async () => {
        const [fresh] = await this.db.getServiceJob(svc.serviceId, svc.owner)
        if (fresh?.terminationReason && Date.now() < fresh.expiresAt) {
          await this.doStopService(fresh.serviceId, fresh.owner)
        }
      })().finally(() => {
        this.serviceOpPromises.delete(retry)
        return this.releaseServiceLifecycleLock(svc.serviceId)
      })
      this.serviceOpPromises.add(retry)
      retry.catch((e: any) =>
        CORE_LOGGER.error(`Disk stop retry ${svc.serviceId} failed: ${e.message}`)
      )
    }
    // Skip services with a lifecycle op in flight: a restart intentionally kills the
    // container mid-way, which must not be reported as an unexpected death.
    const runningOnly = services.filter(
      (svc) =>
        svc.status === ServiceStatusNumber.Running &&
        !this.serviceOpsInFlight.has(svc.serviceId)
    )
    await Promise.all(runningOnly.map((svc) => this.checkServiceContainerHealth(svc)))
    // Forget per-service probe state for services that are no longer running (stopped, failed,
    // expired), whichever path ended them.
    const running = new Set(services.map((svc) => svc.serviceId))
    this.modelDownloadSampler.retain(running)
    for (const state of [
      this.serviceProbeUrls,
      this.serviceDiskCheckedAt,
      this.serviceDiskSamples,
      this.serviceDiskUnmeasured,
      this.manifestCheckedAt,
      this.readinessWarned,
      this.downloadProgress,
      this.manifestDirSizes,
      // C10 ACL re-check throttle (only ever keyed by serviceId — compute passes checkAcl=false)
      this.bucketPolicyAclCheckedAt
    ]) {
      for (const serviceId of state?.keys() ?? []) {
        if (!running.has(serviceId)) {
          state.delete(serviceId)
        }
      }
    }
    return runningOnly
  }

  // Fire-and-forget, independently of optional runtime metrics. Reserves the check slot
  // synchronously; checkServiceDiskUsage takes the lifecycle lease only to stop.
  private launchServiceDiskCheck(snapshot: ServiceJob): void {
    const { serviceId } = snapshot
    this.serviceDiskSamples ??= new Map()
    // Hard-capped services are enforced by the filesystem quota — never inspect/du/df them, and
    // drop any tracking so a formerly-monitored service that became hard-capped stops being
    // sized. Disk-full surfaces as an in-container ENOSPC, not a DiskQuotaExceeded stop. Gated
    // on the CURRENT capability too: if the daemon lost quotas mid-uptime, the monitor resumes.
    if (snapshot.diskHardCapped && this.isDiskHardCapActive()) {
      this.serviceDiskSamples.delete(serviceId)
      this.serviceDiskCheckedAt?.delete(serviceId)
      return
    }
    const quota = snapshot.resources.find((resource) => resource.id === 'disk')?.amount
    const previous = this.serviceDiskSamples.get(serviceId)
    if (previous && previous.containerId !== snapshot.containerId) {
      this.serviceDiskSamples.delete(serviceId)
      this.serviceDiskCheckedAt.delete(serviceId)
    }
    const interval =
      this.serviceDiskSamples.get(serviceId)?.intervalMs ?? SERVICE_DISK_CHECK_INTERVAL_MS
    // Negative after the wall clock stepped back: check now rather than wait it out.
    const sinceChecked =
      Date.now() - (this.serviceDiskCheckedAt.get(serviceId) ?? -Infinity)
    if (
      this.stopped ||
      snapshot.status !== ServiceStatusNumber.Running ||
      !snapshot.containerId ||
      !Number.isFinite(quota) ||
      !(quota > 0) ||
      this.serviceOpsInFlight.has(serviceId) ||
      this.serviceDiskChecksInFlight.has(serviceId) ||
      (sinceChecked >= 0 && sinceChecked < interval)
    )
      return
    const check = this.checkServiceDiskUsage(snapshot, quota)
      .catch((e: any) =>
        CORE_LOGGER.warn(`service ${serviceId}: disk check unmeasurable: ${e?.message}`)
      )
      .finally(() => this.serviceDiskChecksInFlight.delete(serviceId))
    this.serviceDiskChecksInFlight.set(serviceId, check)
  }

  // Measures OUTSIDE the lifecycle lease: sizing a big writable layer or volume can take
  // seconds, and holding the lease that long would reject the owner's STOP / RESTART /
  // EXTEND with "retry shortly" once a minute. The lease is taken only to stop, and the
  // row is re-read under it, so a sample of a container a restart has since replaced (or
  // a service stopped meanwhile) never stops anything.
  private async checkServiceDiskUsage(
    snapshot: ServiceJob,
    quota: number
  ): Promise<void> {
    const { serviceId } = snapshot
    const quotaBytes = quota * 1024 ** 3
    const previous = this.serviceDiskSamples.get(serviceId)
    // Any df requested after this check fell due is fresh enough for it, so services
    // checked in the same tick share one daemon scan instead of one each.
    const dueAt = Date.now()
    let at: number | undefined
    let usage: ServiceDiskUsage
    try {
      const local = await scheduleServiceDiskMeasurement(
        previous ? previous.usedBytes / quotaBytes : 0,
        async () => {
          // Queued work can outlive a tick, restart or shutdown. Do not launch a
          // stale scan, and never retain a limiter slot during stop/archive work.
          if (
            this.stopped ||
            this.serviceOpsInFlight.has(serviceId) ||
            this.serviceDiskSamples.get(serviceId) !== previous
          )
            return undefined
          at = Date.now()
          this.serviceDiskCheckedAt.set(serviceId, at)
          return await measureServiceLocalDiskUsage(
            this.docker.getContainer(snapshot.containerId),
            snapshot
          )
        }
      )
      if (!local) return
      const interval = previous?.intervalMs ?? SERVICE_DISK_CHECK_INTERVAL_MS
      const predicted = previous
        ? serviceDiskTimeToQuotaMs(
            previous.usedBytes,
            quotaBytes,
            previous.growthBytesPerSecond
          ) - Math.max(0, at - previous.at)
        : 0
      this.serviceVolumeSizes ??= createVolumeSizeCache(this.docker)
      // Outside the measurement slot: df is serialized node-wide on its own.
      usage = await addServiceVolumeUsage(local, snapshot, this.serviceVolumeSizes, {
        maxAgeMs: interval,
        forceFresh:
          !previous ||
          previous.usedBytes / quotaBytes >= SERVICE_DISK_NEAR_RATIO ||
          predicted <= interval,
        freshAfter: dueAt
      })
    } catch (e) {
      if (
        previous &&
        at !== undefined &&
        this.serviceDiskCheckedAt.get(serviceId) === at &&
        this.serviceDiskSamples.get(serviceId) === previous
      )
        this.serviceDiskSamples.set(serviceId, {
          ...previous,
          intervalMs: serviceDiskBackoffIntervalMs(previous.intervalMs)
        })
      throw e
    }
    // Restart clears checkedAt while an old measurement may still complete.
    if (
      this.serviceDiskCheckedAt.get(serviceId) !== at ||
      this.serviceDiskSamples.get(serviceId) !== previous
    )
      return
    if (
      previous &&
      previous.intervalMs < SERVICE_DISK_CHECK_INTERVAL_MS &&
      usage.unmeasured.some((mount) => !previous.unmeasured?.includes(mount))
    ) {
      // A mount that was sized before failed (e.g. a df timeout): the lower bound is not
      // a real drop, so keep the last usage and growth rather than relax the cadence.
      // Once backed off to the coarse interval, a lasting failure becomes the baseline.
      this.serviceDiskSamples.set(serviceId, {
        ...previous,
        intervalMs: serviceDiskBackoffIntervalMs(previous.intervalMs)
      })
    } else {
      const growth =
        previous && at > previous.at
          ? Math.max(
              0,
              ((usage.usedBytes - previous.usedBytes) * 1000) / (at - previous.at)
            )
          : 0
      this.serviceDiskSamples.set(serviceId, {
        containerId: snapshot.containerId,
        usedBytes: usage.usedBytes,
        at,
        growthBytesPerSecond: growth,
        intervalMs: serviceDiskCheckIntervalMs(usage.usedBytes, quotaBytes, growth),
        unmeasured: usage.unmeasured
      })
    }
    if (!usage) return
    const { usedBytes, unmeasured } = usage
    const unmeasuredKey = unmeasured.join(', ')
    if (unmeasuredKey && this.serviceDiskUnmeasured.get(serviceId) !== unmeasuredKey)
      CORE_LOGGER.warn(
        `service ${serviceId}: disk quota counts only what it can measure — ` +
          `could not size ${unmeasuredKey}`
      )
    this.serviceDiskUnmeasured.set(serviceId, unmeasuredKey)
    CORE_LOGGER.debug(
      `service ${serviceId} disk: ${(usedBytes / 1024 ** 3).toFixed(2)}GB / ` +
        `${quota.toFixed(1)}GB`
    )
    if (this.stopped || usedBytes <= quota * 1024 ** 3) return
    if (!(await this.tryAcquireServiceLifecycleLock(serviceId))) {
      // Another operation owns the service: re-measure on the next tick, not in a minute.
      this.serviceDiskCheckedAt.delete(serviceId)
      return
    }
    try {
      const [job] = await this.db.getServiceJob(serviceId, snapshot.owner)
      if (
        this.stopped ||
        !job ||
        job.status !== ServiceStatusNumber.Running ||
        job.containerId !== snapshot.containerId
      )
        return
      CORE_LOGGER.warn(
        `DISK QUOTA EXCEEDED - Stopping service ${serviceId}: ` +
          `${(usedBytes / 1024 ** 3).toFixed(2)}GB used, ${quota.toFixed(1)}GB allowed`
      )
      await this.doStopService(
        serviceId,
        job.owner,
        false,
        false,
        ServiceStatusNumber.DiskQuotaExceeded
      )
    } finally {
      await this.releaseServiceLifecycleLock(serviceId)
    }
  }

  private async checkServiceContainerHealth(job: ServiceJob): Promise<void> {
    let details
    try {
      const container = this.docker.getContainer(job.containerId)
      details = await container.inspect()
    } catch (e: any) {
      await this.markServiceFailed(job, `container lost: ${e.message}`)
      return
    }
    if (details.State.Running === false) {
      const reason = details.State.OOMKilled
        ? 'OOM killed'
        : details.State.Error
          ? `error: ${details.State.Error}`
          : `exited with code ${details.State.ExitCode}`
      await this.markServiceFailed(job, reason, details.State)
      return
    }
    // Container up: ask the workload itself whether it can serve requests yet (throttled,
    // best-effort, lease-free), then sample live runtime metrics on the same terms.
    this.launchServiceReadinessProbe(job, details)
    await this.sampleAndPersistServiceMetrics(job)
  }

  /**
   * Runs probeServiceReadiness without holding up the loop. The probe can walk several addresses
   * with a timeout each, and its model-download sample waits on the Docker daemon and the Hub —
   * seconds, on a bad day, that would otherwise delay every compute job and service start on the
   * node. At most one probe per service runs at a time; a tick that finds one in flight skips it.
   */
  private launchServiceReadinessProbe(
    job: ServiceJob,
    details: Dockerode.ContainerInspectInfo
  ): void {
    if (this.stopped || this.serviceProbesInFlight.has(job.serviceId)) {
      return
    }
    // probeServiceReadiness never throws; the catch only keeps a surprise from surfacing as an
    // unhandled rejection.
    const probe = this.probeServiceReadiness(job, details)
      .catch((e: any) =>
        CORE_LOGGER.throttled(
          `readiness:${job.serviceId}`,
          'warn',
          `[readiness] service ${job.serviceId}: ${e?.message}`
        )
      )
      .finally(() => this.serviceProbesInFlight.delete(job.serviceId))
    this.serviceProbesInFlight.set(job.serviceId, probe)
  }

  /**
   * Asks a recognized workload whether it can serve requests yet, and persists the answer.
   *
   * "Running" only means the container process started. An inference engine then spends minutes
   * downloading weights and warming up, during which its forwarded port either refuses connections
   * or answers 503 — so a consumer handed the URL at Running gets nothing but errors. The engine is
   * the only thing that knows when that ends, and this is the node asking it, from outside the
   * container, on the consumer's behalf.
   *
   * Which request to make comes from the node's own table (components/c2d/serviceEngines): an
   * engine-specific one for an image it recognizes, a generic one on the first exposed port for
   * any other. Only a service that publishes no port is left alone: `readiness` stays absent.
   *
   * Same discipline as the metrics sampler: no lifecycle lease, skipped while a lifecycle op is in
   * flight, persisted through a guarded readiness-ONLY write, and it never throws.
   */
  private async probeServiceReadiness(
    job: ServiceJob,
    details: Dockerode.ContainerInspectInfo
  ): Promise<void> {
    try {
      const engine = resolveServiceEngine(job)
      if (!engine) {
        await this.sampleUnprobedServiceDownload(job, details)
        return
      }
      if (this.serviceOpsInFlight.has(job.serviceId)) return

      const now = Date.now()
      const wasReady = job.readiness?.state === 'ready'
      // Has this container EVER answered? `wasReady` only covers the last sample, so a service
      // that fails twice running would fall back to "waiting" on the second — reading as "still
      // starting up" for something that already served and then stopped. readySince is set on the
      // first success and kept through failures, so it is the durable answer.
      const everReady = wasReady || job.readiness?.readySince !== undefined
      // A generic answer only proves the port is open, not that the model is downloaded.
      if (everReady && !engine.probe) {
        await this.sampleUnprobedServiceDownload(job, details)
      }
      // Hold off until the container has had a moment to bind its port — probing a process that
      // has not called listen() yet only produces noise in the node's own logs.
      const startedAt = Date.parse(details.State?.StartedAt ?? '')
      if (
        !wasReady &&
        Number.isFinite(startedAt) &&
        now - startedAt < PROBE_INITIAL_DELAY_SECONDS * 1000
      ) {
        return
      }
      // The loop ticks every couple of seconds; the probe runs on its own, slower period. Once
      // ready it slows right down — from then on it is a liveness check, not a wait.
      const isSettled = wasReady || job.readiness?.state === 'unknown'
      const periodMs =
        (isSettled ? READY_PROBE_PERIOD_SECONDS : PROBE_PERIOD_SECONDS) * 1000
      if (job.readiness?.lastCheckedAt && now - job.readiness.lastCheckedAt < periodMs) {
        return
      }

      const port = engine.probe?.port ?? job.exposedPorts[0]
      if (!port) return
      const containerIps = Object.values(details.NetworkSettings?.Networks ?? {})
        .map((net: any) => net?.IPAddress)
        .filter((ip: string) => !!ip)
      const candidates = probeCandidates(job, containerIps, port, '')
      // The address that answered last time, tried first — but never exclusively: a container
      // restart can change its IP, so a cached candidate that stops connecting falls back to the
      // full list on the same tick.
      const cached = this.serviceProbeUrls.get(job.serviceId)
      const ordered = cached
        ? [cached, ...candidates.filter((url) => url !== cached)]
        : candidates

      let result = null
      for (const url of ordered) {
        const attempt = await runServiceProbe(url, engine.probe)
        if (attempt.ok) {
          result = attempt
          this.serviceProbeUrls.set(job.serviceId, url)
          break
        }
        // A real HTTP answer means we reached the workload — it simply is not ready. That is a
        // conclusive result, so stop here rather than reporting a later candidate's connection
        // error, which would read as "unreachable" instead of "still warming up".
        if (attempt.httpStatus !== undefined) {
          result = attempt
          this.serviceProbeUrls.set(job.serviceId, url)
          break
        }
        result = result ?? attempt
      }
      if (!result) return

      // While the engine is still warming up, sample how far its model download has got. Skipped
      // once the service has EVER been ready: the files are on disk from that point on, so the walk
      // would only re-measure a finished download — including while a ready service is failing,
      // when it says nothing about why.
      const modelDownload = everReady
        ? undefined
        : await this.sampleModelDownload(job, engine)
      const isDownloadPending =
        result.ok &&
        !everReady &&
        !engine.probe &&
        this.isGenericDownloadPending(job, modelDownload, now)

      const readiness: ServiceReadiness = isDownloadPending
        ? {
            state: 'waiting',
            engine: engine.id,
            lastCheckedAt: now,
            consecutiveFailures: (job.readiness?.consecutiveFailures ?? 0) + 1,
            httpStatus: result.httpStatus,
            lastError: 'model download in progress',
            probedUrl: result.url
          }
        : result.ok
          ? {
              state: 'ready',
              engine: engine.id,
              readySince: job.readiness?.readySince ?? now,
              lastCheckedAt: now,
              consecutiveFailures: 0,
              httpStatus: result.httpStatus,
              probedUrl: result.url
            }
          : {
              // Only a service that HAD answered can be "failing"; one that never has is still
              // warming up, which is the normal state for the first minutes of a model server.
              state: result.inconclusive ? 'unknown' : everReady ? 'failing' : 'waiting',
              engine: engine.id,
              readySince: job.readiness?.readySince,
              lastCheckedAt: now,
              consecutiveFailures: (job.readiness?.consecutiveFailures ?? 0) + 1,
              httpStatus: result.httpStatus,
              lastError: result.error,
              probedUrl: result.url
            }

      if (readiness.state !== job.readiness?.state) {
        CORE_LOGGER.info(
          `[readiness] service ${job.serviceId} (${engine.id}): ${
            job.readiness?.state ?? 'none'
          } -> ${readiness.state} via ${result.url}${
            readiness.lastError ? ` (${readiness.lastError})` : ''
          }`
        )
      }

      // Usually a node that cannot reach its container: tell the operator once per container.
      if (
        readiness.state === 'waiting' &&
        !isDownloadPending &&
        Number.isFinite(startedAt) &&
        now - startedAt >= READINESS_WARN_AFTER_SECONDS * 1000 &&
        this.readinessWarned.get(job.serviceId) !== job.containerId
      ) {
        this.readinessWarned.set(job.serviceId, job.containerId)
        const download = modelDownload ?? job.modelDownload
        CORE_LOGGER.warn(
          `[readiness] service ${job.serviceId} (${engine.id}) not ready ` +
            `${Math.round((now - startedAt) / 60_000)} min after its container started: ` +
            `${readiness.lastError ?? `HTTP ${readiness.httpStatus}`} via ${readiness.probedUrl}` +
            (download ? `; model download at ${download.percent ?? '?'}%` : '')
        )
      }

      await this.persistServiceReadiness(job, readiness, modelDownload)
    } catch (e: any) {
      CORE_LOGGER.throttled(
        `readiness:probe:${job.serviceId}`,
        'warn',
        `[readiness] service ${job.serviceId}: probe failed: ${e?.message}`
      )
    }
  }

  // Same cross-process guard as the metrics write: a lifecycle transition must win.
  private async persistServiceReadiness(
    job: ServiceJob,
    readiness: ServiceReadiness | undefined,
    modelDownload: ServiceModelDownload | undefined
  ): Promise<void> {
    if (
      this.serviceOpsInFlight.has(job.serviceId) ||
      (await this.db.isServiceLocked(job.serviceId, SERVICE_LOCK_STALE_MS))
    ) {
      return
    }
    await this.db.updateServiceJobReadiness(
      job.serviceId,
      {
        owner: job.owner,
        clusterHash: job.clusterHash,
        status: ServiceStatusNumber.Running,
        containerId: job.containerId
      },
      readiness,
      modelDownload
    )
  }

  /**
   * An open port is all the generic probe sees, so a service whose launch script lists an
   * unfinished download is not ready yet — unless that download has stopped moving.
   */
  private isGenericDownloadPending(
    job: ServiceJob,
    download: ServiceModelDownload | undefined,
    now: number
  ): boolean {
    if (!download || isModelDownloadComplete(download)) {
      return false
    }
    const last = this.downloadProgress.get(job.serviceId)
    if (
      last?.containerId === job.containerId &&
      last.downloadedBytes === download.downloadedBytes &&
      last.filesComplete === download.filesComplete
    ) {
      return now - last.at < DOWNLOAD_STALL_SECONDS * 1000
    }
    this.downloadProgress.set(job.serviceId, {
      containerId: job.containerId,
      downloadedBytes: download.downloadedBytes,
      filesComplete: download.filesComplete,
      at: now
    })
    return true
  }

  /**
   * Manifest download progress for a service with no published port to probe, or a generic one
   * that has already answered; readiness is left as it is. With no readiness to end it, sampling is
   * bounded by MANIFEST_DISCOVERY_MS / MANIFEST_SAMPLING_MS and stops once the listed download is
   * complete.
   */
  private async sampleUnprobedServiceDownload(
    job: ServiceJob,
    details: Dockerode.ContainerInspectInfo
  ): Promise<void> {
    if (
      this.serviceOpsInFlight.has(job.serviceId) ||
      isModelDownloadComplete(job.modelDownload)
    ) {
      return
    }
    const now = Date.now()
    const startedAt = Date.parse(details.State?.StartedAt ?? '')
    if (
      Number.isFinite(startedAt) &&
      now - startedAt > (job.modelDownload ? MANIFEST_SAMPLING_MS : MANIFEST_DISCOVERY_MS)
    ) {
      return
    }
    if (
      now - (this.manifestCheckedAt.get(job.serviceId) ?? 0) <
      PROBE_PERIOD_SECONDS * 1000
    ) {
      return
    }
    this.manifestCheckedAt.set(job.serviceId, now)
    const modelDownload = await sampleDownloadManifest(
      this.docker.getContainer(job.containerId),
      (path) => this.manifestDirectoryBytes(job, path)
    )
    if (modelDownload) {
      await this.persistServiceReadiness(job, undefined, modelDownload)
    }
  }

  private async manifestDirectoryBytes(
    job: ServiceJob,
    path: string
  ): Promise<number | null> {
    let sizes = this.manifestDirSizes.get(job.serviceId)
    if (!sizes) {
      sizes = new Map()
      this.manifestDirSizes.set(job.serviceId, sizes)
    }
    const last = sizes.get(path)
    if (
      last?.containerId === job.containerId &&
      Date.now() - last.at <
        (last.bytes === null ? MANIFEST_DIR_RETRY_MS : MANIFEST_DIR_MEASURE_MS)
    ) {
      return last.bytes
    }
    const bytes = await this.getContainerDiskUsage(
      job.containerId,
      path,
      MANIFEST_DU_TIMEOUT_MS
    )
    // Stamped once measured: a `du` near its timeout would otherwise be stale on arrival.
    sizes.set(path, { containerId: job.containerId, bytes, at: Date.now() })
    return bytes
  }

  /**
   * How much of its model the container has pulled down: from the launch script's download
   * manifest when it writes one, otherwise from the engine's own cache.
   *
   * This is the wait the image pull does not cover: the image is fetched once per node and cached
   * forever after, while the weights are fetched by the engine on EVERY container start, after it
   * reports Running. Nothing serves that number over HTTP at the time (there is no server yet), so
   * it is read from the cache files themselves — see components/c2d/modelDownload — raised to the
   * bytes the container has received, which a Xet download reaches long before its files do.
   *
   * Best-effort throughout: an unreadable cache, an engine with no known cache path, or a model
   * whose size the Hub cannot tell us all degrade to less information, never to an error.
   */
  private async sampleModelDownload(
    job: ServiceJob,
    engine: ServiceEngineProfile
  ): Promise<ServiceModelDownload | undefined> {
    try {
      const container = this.docker.getContainer(job.containerId)
      // Before the completion check: a script can append to its manifest after earlier downloads.
      const fromManifest = await sampleDownloadManifest(container, (path) =>
        this.manifestDirectoryBytes(job, path)
      )
      if (fromManifest) {
        return fromManifest
      }
      if (!engine.modelCachePath) {
        return undefined
      }
      // Downloaded: what remains is the engine loading weights, which the cache says nothing about.
      // Returning nothing keeps the stored 100% record as it is.
      if (isModelDownloadComplete(job.modelDownload)) {
        return undefined
      }
      const downloaded = await this.modelDownloadSampler.sample(job.serviceId, container)
      if (!downloaded) return undefined
      // Only a Hugging Face repo has a size the node can look up; a local path or an object-store
      // URI reports bytes with no total, which clients render as an indeterminate bar.
      const modelId = engine.modelIdFromCommand?.(job.dockerCmd) ?? null
      // A GGUF engine names the exact file it pulls; asking for that instead of the whole repo is
      // the difference between a real denominator and one covering every quantization on offer.
      const quant = engine.modelQuantFromCommand?.(job.dockerCmd) ?? undefined
      const totalBytes = modelId ? await fetchModelTotalBytes(modelId, quant) : null
      // The cache lags a Xet download by most of its length; the bytes received do not.
      const received = await readContainerRxBytes(container)
      return buildModelDownload(
        withReceivedBytes(downloaded, received, totalBytes),
        totalBytes,
        modelId
      )
    } catch (e: any) {
      CORE_LOGGER.error(
        `[model-download] service ${job.serviceId}: sample failed: ${e?.message}`
      )
      return undefined
    }
  }

  // Resolves a service's requested allocation as bytes/cores for the metrics snapshot.
  // Services have no /data volume, so disk usage comes from the container writable layer
  // (SizeRw) rather than a quota — diskBytes is left 0 (no quota to report a % against).
  private getServiceMetricsAllocation(job: ServiceJob): {
    cpu: number
    ramBytes: number
    diskBytes: number
  } {
    const cpu = job.resources?.find((r) => r.id === 'cpu')?.amount || 0
    const ramGb = job.resources?.find((r) => r.id === 'ram')?.amount || 0
    return { cpu, ramBytes: ramGb * 1024 * 1024 * 1024, diskBytes: 0 }
  }

  // Samples a running service container (+ its GPUs) and persists the snapshot. Throttled to
  // C2D_METRICS_INTERVAL_SECONDS and strictly best-effort.
  //
  // Deliberately does NOT take the service lifecycle lease: that lease is user-facing (stop /
  // restart / extend throw "operation in progress" when it is held), so acquiring it for a
  // metrics sample could make a real lifecycle operation fail. Instead it: (1) skips when a
  // lifecycle op is in flight locally or cross-process (the shared DB lease), and (2) persists
  // via a guarded, metrics-ONLY write that leaves lifecycle fields untouched and no-ops unless the
  // row still matches the sampled owner/clusterHash/status/containerId. So a metrics write can
  // never block, fail, or clobber a lifecycle transition — even across processes sharing the DB.
  private async sampleAndPersistServiceMetrics(job: ServiceJob): Promise<void> {
    try {
      if (!isMetricsCollectionEnabled()) return
      if (!isSnapshotStale(job.runtimeMetrics, getMetricsIntervalSeconds())) return
      if (this.serviceOpsInFlight.has(job.serviceId)) return
      const raw = await sampleContainerMetrics(this.docker, job.containerId, {
        size: true
      })
      if (!raw) return
      const [fresh] = await this.db.getServiceJob(job.serviceId, job.owner)
      if (
        !fresh ||
        fresh.status !== ServiceStatusNumber.Running ||
        fresh.containerId !== job.containerId
      ) {
        CORE_LOGGER.debug(
          `[metrics] service ${job.serviceId}: dropping sample, the record moved on ` +
            `(status ${fresh?.status ?? 'gone'}, container ${
              fresh?.containerId ?? 'gone'
            } vs sampled ${job.containerId})`
        )
        return
      }
      const snap = buildSnapshot(
        raw,
        fresh.runtimeMetrics,
        this.getServiceMetricsAllocation(fresh),
        undefined
      )
      const connResources: ComputeResource[] =
        this.getC2DConfig().connection?.resources ?? []
      const gpu = await this.gpuMetrics.collect(fresh.resources, connResources)
      if (gpu) snap.gpu = gpu
      // Skip if a lifecycle op is in flight — locally (this process) or cross-process (the shared
      // DB lease). A metrics sample must never race a stop/restart/extend.
      if (
        this.serviceOpsInFlight.has(job.serviceId) ||
        (await this.db.isServiceLocked(job.serviceId, SERVICE_LOCK_STALE_MS))
      ) {
        CORE_LOGGER.debug(
          `[metrics] service ${job.serviceId}: dropping sample, a lifecycle operation is in flight`
        )
        return
      }
      // Persist ONLY runtimeMetrics, guarded on the unchanged serviceId + owner/clusterHash/
      // status/containerId, so we never overwrite a lifecycle transition made by another process.
      const written = await this.db.updateServiceJobMetrics(
        job.serviceId,
        {
          owner: fresh.owner,
          clusterHash: fresh.clusterHash,
          status: ServiceStatusNumber.Running,
          containerId: fresh.containerId
        },
        snap
      )
      CORE_LOGGER.debug(
        `[metrics] service ${job.serviceId} (${written ? 'persisted' : 'guarded write no-op'}): ` +
          describeSnapshot(snap)
      )
    } catch (e: any) {
      CORE_LOGGER.throttled(
        `metrics:service:${job.serviceId}`,
        'warn',
        `[metrics] service ${job.serviceId}: collection failed: ${e?.message}`
      )
    }
  }

  // Stamps a dead container's exit info (status / exitCode / OOM / restart count) onto the
  // job's LAST snapshot without overwriting the live cpu/memory/peak figures already captured
  // while it ran. Used by markServiceFailed so the structured containerState survives (today
  // the reason lives only in free-text statusText). Returns the previous snapshot unchanged
  // when no state is available.
  private stampServiceExitInfo(
    prev: ContainerMetricsSnapshot | undefined,
    state: any
  ): ContainerMetricsSnapshot | undefined {
    if (!state) return prev
    const base: ContainerMetricsSnapshot =
      prev ??
      ({
        collectedAt: new Date().toISOString(),
        containerState: { status: 'exited', oomKilled: false, restartCount: 0 },
        cpu: {
          usagePercent: 0,
          allocated: 0,
          usagePercentOfAllocated: 0,
          cumulativeSeconds: 0,
          throttledPeriods: 0,
          throttledSeconds: 0
        },
        memory: { usageBytes: 0, limitBytes: 0, usagePercent: 0, peakUsageBytes: 0 },
        disk: { usedBytes: 0 },
        blockIO: { readBytes: 0, writeBytes: 0 },
        pids: { current: 0, limit: 512 }
      } as ContainerMetricsSnapshot)
    return {
      ...base,
      collectedAt: new Date().toISOString(),
      containerState: {
        status: String(state.Status ?? 'exited'),
        startedAt: state.StartedAt ?? base.containerState.startedAt,
        finishedAt:
          state.FinishedAt && !String(state.FinishedAt).startsWith('0001-01-01')
            ? state.FinishedAt
            : base.containerState.finishedAt,
        exitCode: state.ExitCode,
        oomKilled: Boolean(state.OOMKilled),
        error: state.Error || undefined,
        restartCount:
          typeof state.RestartCount === 'number'
            ? state.RestartCount
            : base.containerState.restartCount,
        health: state.Health?.Status ?? base.containerState.health
      }
    }
  }

  // Flips a service to Error after its container died unexpectedly. Deliberately does not
  // touch Docker or release host ports/network — the consumer already paid for those and
  // restartService() reuses them (and does its own best-effort teardown of the dead
  // container/network first).
  private async markServiceFailed(
    job: ServiceJob,
    reason: string,
    exitState?: any
  ): Promise<void> {
    // Take the SAME lifecycle lease every start/stop/restart holds, so the Error write
    // is serialized with them — a check-then-write here could otherwise overwrite a
    // Restarting state persisted between our lease check and our update. Failing to
    // acquire (op in flight locally or in another process) fails CLOSED: skip this
    // tick; a genuinely dead container is re-detected on the next one.
    if (!(await this.tryAcquireServiceLifecycleLock(job.serviceId))) {
      CORE_LOGGER.debug(
        `markServiceFailed ${job.serviceId}: skipped — could not take the lifecycle lease`
      )
      return
    }
    try {
      // Re-read UNDER the lease: this snapshot cannot go stale before our write.
      const [fresh] = await this.db.getServiceJob(job.serviceId, job.owner)
      if (!fresh || fresh.status !== ServiceStatusNumber.Running) {
        // already moved on (stopped/restarted/expired) by another path — don't clobber it
        return
      }
      if (fresh.containerId !== job.containerId) {
        // the container we observed dead is no longer the job's container (a restart
        // replaced it since our snapshot) — the current one is not known to be dead
        return
      }
      fresh.status = ServiceStatusNumber.Error
      fresh.statusText = `service container exited unexpectedly: ${reason}`
      // Preserve the last live metrics and stamp the structured exit info onto them.
      if (isMetricsCollectionEnabled()) {
        fresh.runtimeMetrics = this.stampServiceExitInfo(fresh.runtimeMetrics, exitState)
      }
      await this.db.updateServiceJob(fresh)
      const msg = `Service ${job.serviceId} container died — ${reason}`
      // 'container lost' is node-side (daemon unreachable / container removed externally)
      if (reason.startsWith('container lost')) CORE_LOGGER.error(msg)
      else CORE_LOGGER.warn(msg)
    } finally {
      await this.releaseServiceLifecycleLock(job.serviceId)
    }
  }

  // Best-effort final metrics snapshot of a still-running service container, taken before a
  // stop tears it down. Must be called while holding the service lifecycle lock; does not
  // persist — the caller's own updateServiceJob() writes job.runtimeMetrics. Never throws.
  private async captureFinalServiceSnapshot(job: ServiceJob): Promise<void> {
    try {
      if (!isMetricsCollectionEnabled() || !job.containerId) return
      const raw = await sampleContainerMetrics(this.docker, job.containerId, {
        size: true
      })
      if (!raw) return
      const snap = buildSnapshot(
        raw,
        job.runtimeMetrics,
        this.getServiceMetricsAllocation(job),
        undefined
      )
      const connResources: ComputeResource[] =
        this.getC2DConfig().connection?.resources ?? []
      const gpu = await this.gpuMetrics.collect(job.resources, connResources)
      if (gpu) snap.gpu = gpu
      job.runtimeMetrics = snap
    } catch (e: any) {
      CORE_LOGGER.error(
        `captureFinalServiceSnapshot failed for ${job.serviceId}: ${e?.message}`
      )
    }
  }

  // Tries to take the per-service lifecycle lock: the in-memory set serializes callers
  // inside this process, the service_locks DB lease serializes across processes sharing
  // the DB + Docker daemon. Returns false when someone else owns the service.
  private async tryAcquireServiceLifecycleLock(serviceId: string): Promise<boolean> {
    // A stopped engine must not begin new lifecycle work: a replacement engine (config
    // push, restart) may already be running against the same DB and daemon.
    if (this.stopped) return false
    if (this.serviceOpsInFlight.has(serviceId)) return false
    // Reserve in-memory first — the synchronous has()→add() pair keeps concurrent local
    // callers out while the async DB acquire below is in flight.
    this.serviceOpsInFlight.add(serviceId)
    let acquired = false
    try {
      acquired = await this.db.acquireServiceLock(
        serviceId,
        this.serviceLockHolderId,
        SERVICE_LOCK_STALE_MS
      )
    } catch (e: any) {
      // Fail CLOSED: proceeding without the DB lease would disable cross-process
      // exclusion exactly when it matters most. Deferring costs little: every
      // lifecycle operation writes to the same database moments later anyway, so it
      // could not complete with a broken DB regardless. Callers reject with "retry
      // shortly" (handlers) or retry on the next tick (the loop).
      CORE_LOGGER.error(
        `service lock DB acquire failed for ${serviceId} — deferring the operation (fail closed): ${e.message}`
      )
      this.serviceOpsInFlight.delete(serviceId)
      return false
    }
    if (!acquired) {
      this.serviceOpsInFlight.delete(serviceId)
      CORE_LOGGER.debug(
        `service lock ${serviceId}: DB lease held by another process — not acquired`
      )
      return false
    }
    // Re-check stopped: the engine may have been stopped (and drained) while the async
    // DB acquire was in flight — beginning work now would race the replacement engine.
    if (this.stopped) {
      CORE_LOGGER.debug(
        `service lock ${serviceId}: engine stopped during acquire — releasing`
      )
      await this.releaseServiceLifecycleLock(serviceId)
      return false
    }
    CORE_LOGGER.debug(
      `service lock ${serviceId}: acquired by ${this.serviceLockHolderId}`
    )
    return true
  }

  // Takes the per-service lifecycle lock or throws: a stop must not run while the loop's
  // start pipeline or a restart owns the service — its by-name network removal would tear
  // down the docker resources the other operation is creating (and vice versa).
  private async acquireServiceLifecycleLock(serviceId: string): Promise<void> {
    if (this.stopped) {
      throw new Error(
        `C2D engine is stopped — cannot run a service operation for ${serviceId}, retry shortly`
      )
    }
    if (!(await this.tryAcquireServiceLifecycleLock(serviceId))) {
      throw new Error(
        `Service ${serviceId} has a start/stop/restart operation in progress — retry shortly`
      )
    }
  }

  // Releases both lock layers. Never throws: a failed DB delete only leaves a row that
  // expires via SERVICE_LOCK_STALE_MS. The in-memory layer goes last: while the DB release
  // runs, this engine must not take the same lock again, or the release (which matches
  // the holder, not one acquisition) could delete the new lock.
  private async releaseServiceLifecycleLock(serviceId: string): Promise<void> {
    try {
      await this.db.releaseServiceLock(serviceId, this.serviceLockHolderId)
      CORE_LOGGER.debug(
        `service lock ${serviceId}: released by ${this.serviceLockHolderId}`
      )
    } catch (e: any) {
      CORE_LOGGER.error(`service lock DB release failed for ${serviceId}: ${e.message}`)
    } finally {
      this.serviceOpsInFlight.delete(serviceId)
    }
  }

  // Expiry teardown releases the reservation only once Docker cleanup completes.
  // Caller holds the lifecycle lease across teardown and the terminal transition.
  private async expireService(svc: ServiceJob): Promise<void> {
    const finalStatus = ServiceStatusNumber.Expired
    CORE_LOGGER.debug(`Service ${svc.serviceId} expired — stopping`)
    let stopped: ServiceJob | null
    try {
      // onlyIfExpired: doStopService re-checks expiresAt on the FRESH row — a
      // SERVICE_EXTEND that landed after the loop's expiredServices snapshot must not
      // have its service torn down.
      stopped = await this.doStopService(svc.serviceId, svc.owner, true)
    } catch (e: any) {
      const msg = `Failed to stop expired service ${svc.serviceId}: ${e.message} — retrying next tick`
      // retried every tick: throttled so a persistent failure cannot flood the log
      CORE_LOGGER.throttled(`svc-expiry-stop-${svc.serviceId}`, 'error', msg)
      return
    }
    // Extended mid-sweep (expiresAt is in the future again on the fresh row) — not
    // expired anymore, regardless of status. Leave it alone.
    if (stopped && Date.now() < stopped.expiresAt) {
      CORE_LOGGER.debug(
        `Service ${svc.serviceId} was extended after the expiry snapshot — skipping expiry`
      )
      return
    }
    // Flip to Expired ONLY once teardown actually completed. Expired is terminal —
    // it is never swept again — so marking it while the stop failed mid-way (the
    // job comes back as Error "stop failed: …" with its container possibly still
    // running and its ports still reserved) would leak those resources forever.
    // Left as Error, the job stays in the expirable set and is retried next tick.
    if (
      !stopped ||
      (!isStoppedLike(stopped.status) && stopped.status !== ServiceStatusNumber.Expired)
    ) {
      CORE_LOGGER.throttled(
        `svc-expiry-teardown-${svc.serviceId}`,
        'warn',
        `Expired service ${svc.serviceId} teardown did not complete ` +
          `(status "${stopped?.statusText ?? 'gone'}") — retrying next tick`
      )
      return
    }
    // Only expiry ends the reservation; disk-stopped services remain reserved until now.
    const [stoppedJob] = await this.db.getServiceJob(svc.serviceId, svc.owner)
    if (stoppedJob) {
      // Not Expired until Caddy frees the TLS ports: the next tick retries
      if (!(await this.freeTlsPorts(stoppedJob.endpoints ?? []))) return
      delete stoppedJob.terminationReason
      stoppedJob.status = finalStatus
      stoppedJob.statusText = ServiceStatusText[finalStatus]
      await this.db.updateServiceJob(stoppedJob)
      // Expiry is the only point the persistent cache is deleted. doStopService already
      // removed the container above, so the volume is detached and removable. Best-effort:
      // if it fails, the backstop sweep (cleanupExpiredServiceOutputs) removes it later.
      await this.removeServiceCacheVolume(svc.serviceId)
      // Expiry releases the reservation: amounts stop counting and host ports are freed
      // here. Everywhere else — including an explicit user stop — the paid-for
      // reservation survives so the service can be restarted on the same endpoints.
      for (const ep of stoppedJob.endpoints ?? []) releaseHostPort(ep.hostPort)
      CORE_LOGGER.resetThrottle(`svc-expiry-stop-${svc.serviceId}`)
      CORE_LOGGER.resetThrottle(`svc-expiry-teardown-${svc.serviceId}`)
      CORE_LOGGER.info(
        `Service ${svc.serviceId} expired; ports [${(stoppedJob.endpoints ?? [])
          .map((ep) => ep.hostPort)
          .join(',')}] released`
      )
    }
  }

  public override async stopService(
    serviceId: string,
    owner: string,
    onlyIfExpired: boolean = false,
    release: boolean = false
  ): Promise<ServiceJob | null> {
    return await this.runExclusive(serviceId, () =>
      this.doStopService(serviceId, owner, onlyIfExpired, release)
    )
  }

  // Runs fn under the per-service lifecycle lock (in-memory + cross-process DB lease),
  // serializing it with the start pipeline, restart, stop and the expiry sweep. Used by
  // handlers whose read-mutate-write flows (e.g. SERVICE_EXTEND) must not interleave
  // with a concurrent teardown — throws "operation in progress" when the lock is busy.
  public override async runExclusive<T>(
    serviceId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    await this.acquireServiceLifecycleLock(serviceId)
    const op = fn().finally(() => {
      this.serviceOpPromises.delete(op)
      return this.releaseServiceLifecycleLock(serviceId)
    })
    this.serviceOpPromises.add(op)
    return await op
  }

  // The actual stop. Must only run while holding the service lifecycle lock (see
  // stopService above).
  private async doStopService(
    serviceId: string,
    owner: string,
    onlyIfExpired: boolean = false,
    release: boolean = false,
    terminationReason?: ServiceStatusNumber.DiskQuotaExceeded
  ): Promise<ServiceJob | null> {
    const [job] = await this.db.getServiceJob(serviceId, owner)
    if (!job) {
      CORE_LOGGER.debug(`stopService ${serviceId}: no job found for owner ${owner}`)
      return null
    }
    // Expiry-sweep mode: re-validate expiry on the FRESH row now that we hold the lock.
    // The sweep's expiredServices snapshot predates the lock, so a SERVICE_EXTEND may
    // have pushed expiresAt into the future since — tearing down then would destroy a
    // service the consumer just paid to prolong. The caller sees the untouched job and
    // skips (its own expiresAt check).
    if (onlyIfExpired && Date.now() < job.expiresAt) {
      CORE_LOGGER.debug(
        `stopService ${serviceId}: expiry teardown requested but the job was extended (expiresAt in the future) — skipping`
      )
      return job
    }
    // Early release: end the paid window so the expiry sweep frees the reservation
    // (→ Expired, ports released, resources stop counting) on its next tick.
    const released = release && job.status !== ServiceStatusNumber.Expired
    if (released) job.expiresAt = Date.now()

    if (isStoppedLike(job.status) || job.status === ServiceStatusNumber.Expired) {
      CORE_LOGGER.debug(
        `stopService ${serviceId}: already "${job.statusText}" — nothing to tear down`
      )
      if (released) await this.db.updateServiceJob(job)
      return job
    }
    // Persisted with Stopping below, so a failed or interrupted teardown keeps the reason.
    if (terminationReason) job.terminationReason = terminationReason

    CORE_LOGGER.debug(
      `stopService ${serviceId}: stopping (status=${job.statusText}, ` +
        `containerId=${job.containerId || '-'}, networkId=${job.networkId || '-'})`
    )
    await this.logServiceDockerState(`stop ${serviceId}: before teardown`, serviceId)
    // Final runtime-metrics snapshot while the container is still up (best-effort).
    await this.captureFinalServiceSnapshot(job)
    job.status = ServiceStatusNumber.Stopping
    job.statusText = ServiceStatusText[ServiceStatusNumber.Stopping]
    await this.db.updateServiceJob(job)

    // Benign "already gone" errors count as success. Any other error means teardown
    // genuinely failed — record it and keep the job OUT of Stopped so the persisted
    // state stays accurate.
    let cleanupError: Error | null = null
    try {
      if (job.containerId) {
        const c = this.docker.getContainer(job.containerId)
        await c.stop({ t: 10 }).catch((e) => {
          if (!isBenignDockerError(e)) throw e
        })
        await this.saveServiceLogs(job, c)
        await this.archiveServiceOutputs(job, c)
        // Recorded before the container goes, which takes the only other copy with it.
        await this.db.updateServiceJob(job)
        // v: also drop the anonymous volumes the image declared (e.g. comfyui-boot's
        // VOLUME /root, where it keeps its models): no later container can attach them,
        // so without it every stop/restart leaves that data on node disk forever.
        await c.remove({ force: true, v: true }).catch((e) => {
          if (!isBenignDockerError(e)) throw e
        })
      }
      await this.removeServiceNetwork(serviceId, job.networkId)
      // Remove the S3 persistent-storage volume(s) for this service. They carry the rclone driver
      // options (including the S3 access/secret keys, visible via `docker volume inspect`) and must
      // not linger after a normal stop or expiry. A later restart re-creates them from current
      // config. No-op when there is no output bucket or on the localfs backend.
      await this.removePersistentStorageVolumes(serviceId)
      // Host ports deliberately NOT released: the consumer paid for the reservation
      // until expiresAt and a Stopped service must be restartable anytime on the SAME
      // endpoints. Only the expiry sweep releases them (after marking Expired).
    } catch (err: any) {
      cleanupError = err
      CORE_LOGGER.error(`stopService ${serviceId} cleanup error: ${err.message}`)
    }

    if (cleanupError) {
      await this.logServiceDockerState(
        `stop ${serviceId}: FAILED (${cleanupError.message}) — docker state at failure`,
        serviceId
      )
      job.status = ServiceStatusNumber.Error
      job.statusText = `${job.terminationReason ? ServiceStatusText[job.terminationReason] + ': ' : ''}stop failed: ${cleanupError.message}`
    } else {
      job.status = job.terminationReason ?? ServiceStatusNumber.Stopped
      job.statusText = ServiceStatusText[job.status]
      delete job.terminationReason
      // The docker objects are confirmed gone — drop the stale ids so nothing later
      // mistakes them for live resources (a restart re-creates and re-persists both).
      job.containerId = ''
      job.networkId = ''
      // Release the CPU pinning only now that the container is confirmed gone: on a
      // failed teardown the old container may still be running on those cores, and
      // handing them to another job would double-pin them.
      this.releaseCpus(serviceId)
      CORE_LOGGER.info(`Service ${serviceId} stopped`)
    }
    await this.db.updateServiceJob(job)
    return job
  }

  public override async restartService(
    serviceId: string,
    owner: string,
    newImage?: string,
    newTag?: string,
    newChecksum?: string,
    newDockerfile?: string,
    newAdditionalDockerFiles?: Record<string, string>,
    newUserData?: string,
    newDockerCmd?: string[],
    newDockerEntrypoint?: string[],
    newMetadata?: DBComputeJobMetadata,
    newExposedPorts?: number[],
    newRequestedHostPorts?: Record<string, number>,
    newSecureTls?: number[],
    requestWipeCache?: boolean
  ): Promise<ServiceJob | null> {
    // Metadata is independent of the container-param REUSE/RESPEC grouping: validate it up
    // front so a bad request is rejected before any teardown. Applied to the job below.
    validateJobMetadataSize(newMetadata)
    // Lifecycle lock: without it the InternalLoop's orphan-recovery (which sees the
    // intermediate Restarting/PullImage/BuildImage status this method persists) tears
    // down the network created here mid-restart → container.start() fails with
    // "network ocean-svc-<id> not found".
    await this.acquireServiceLifecycleLock(serviceId)

    // Validate + persist Restarting synchronously so the caller gets immediate errors
    // (not found / expired / refunded), then continue in the background: the image
    // pull/build can take minutes and must not block the HTTP/P2P response. Clients
    // poll SERVICE_GET_STATUS and watch Restarting → … → Running (or Error).
    let job: ServiceJob
    // Set when a port change is applied below; carries the OUTGOING endpoints so the background
    // op can release the dropped host ports after teardown. Undefined ⇒ ports unchanged.
    let portChangeOldEndpoints: ServiceEndpoint[] | undefined
    // Host ports NEWLY reserved for a port change (excludes ports the service already owned).
    // Released by the catch below if anything throws before the background op takes over.
    const portChangeReserved: number[] = []
    // Set from the prior status inside the try (before it is flipped to Restarting); handed to
    // the background op so a disk-quota restart starts with a fresh, empty cache.
    let wipeCacheOnRestart = false
    try {
      ;[job] = await this.db.getServiceJob(serviceId, owner)
      if (!job) {
        CORE_LOGGER.debug(`restartService ${serviceId}: no job found for owner ${owner}`)
        // early return bypasses both the catch below and the background op's finally —
        // the lock must be handed back explicitly or it leaks forever
        await this.releaseServiceLifecycleLock(serviceId)
        return null
      }
      CORE_LOGGER.debug(
        `restartService ${serviceId}: accepted (status=${job.statusText}, ` +
          `containerId=${job.containerId || '-'}, networkId=${job.networkId || '-'}, ` +
          `expiresAt=${new Date(job.expiresAt).toISOString()})`
      )
      // Reject on the expiry timestamp too, not just the status: the expiry cron flips the
      // status asynchronously, so a service can be past its paid window before it reads
      // Expired. Restarting then would silently extend the service beyond what was paid for.
      if (job.status === ServiceStatusNumber.Expired || Date.now() >= job.expiresAt)
        throw new Error('Cannot restart an expired service')
      // Only a CLAIMED payment makes a job restartable. Every legitimately restartable
      // job (Running, container-died Error, Stopped) has claimTx set — claiming happens
      // before the first container start. A job without it was never paid for: either
      // the escrow lock failed outright (e.g. insufficient funds — all payment fields
      // empty) or the lock was refunded (cancelTx set). Restarting either would run the
      // service for free. The consumer must start a new service instead.
      if (!job.payment?.claimTx)
        throw new Error(
          'Cannot restart a service whose payment was never claimed (unpaid or refunded) — start a new service'
        )
      // Subsidy image gate (SUBSIDY_PROVIDER_ALLOWED_IMAGES) — AUTHORITATIVE backstop. The handler
      // fast-fails this on its pre-lock read, but a concurrent serviceExtend (which holds this same
      // lifecycle lock) can subsidize the job AFTER that read and before we re-read here. Re-run the
      // gate on the FRESH row, under the lock, so a RESPEC into a non-allowed image can never run on
      // subsidized funds via that race. REUSE restarts (no newImage) and unsubsidized jobs are
      // unaffected; gate off (no/empty config) drops nothing.
      if (
        newImage !== undefined &&
        restartSubsidyDropped(
          job,
          {
            image: newImage,
            tag: newTag,
            checksum: newChecksum,
            dockerfile: newDockerfile
          },
          isNonEmpty(newDockerEntrypoint) || isNonEmpty(newDockerCmd),
          this.getConfig()?.subsidyProviderAllowedImages
        ).length > 0
      )
        throw new SubsidyGateError(
          'Cannot restart a subsidized service into a non-allowed image or with a custom ' +
            'entrypoint/command — start a new service instead'
        )
      // Resolve the output-bucket mount now, while the old container is still up: the
      // background op tears it down before it creates the new one, so a bucket the owner
      // lost access to (bucket sharing disabled, removed from its access list, bucket
      // deleted) would otherwise leave the service without a container until expiresAt.
      // serviceBucketMounts validates the output bucket AND the user buckets[] (ACL + existence),
      // a superset of the old serviceOutputMounts preflight.
      await this.serviceBucketMounts(job)
      // A disk-quota restart must start with a FRESH, empty cache: if the cache volume alone
      // is ≥ the rented disk, re-attaching it would trip DiskQuotaExceeded again on every
      // restart, leaving the paid reservation dead until expiry. Captured BEFORE the status is
      // flipped to Restarting and terminationReason is cleared. Covers both a clean
      // DiskQuotaExceeded stop and an Error whose teardown failed after a disk stop
      // (terminationReason retained). Any other prior status keeps the cache.
      // An explicit wipeCache request always wins (the recovery path for a full cache under a
      // hard cap, where no DiskQuotaExceeded stop ever occurs); the automatic disk-quota wipe
      // still covers the monitor path.
      wipeCacheOnRestart =
        !!requestWipeCache ||
        job.status === ServiceStatusNumber.DiskQuotaExceeded ||
        job.terminationReason === ServiceStatusNumber.DiskQuotaExceeded
      // Persist Restarting BEFORE returning: status polls flip immediately, and a crash
      // from here on leaves a pending-status record the boot loop orphan-recovers
      // (Restarting is in SERVICE_START_PENDING_STATUSES) instead of a bare Starting
      // record that would be double-started with a second escrow lock.
      delete job.terminationReason
      this.serviceDiskCheckedAt?.delete(serviceId)
      this.serviceDiskUnmeasured?.delete(serviceId)
      this.serviceDiskSamples?.delete(serviceId)
      // Port change (independent of REUSE/RESPEC). Validate + reserve the NEW host ports here,
      // while the old container is still up, so a conflict throws and leaves the running service
      // untouched (nothing persisted yet). Reserve in TWO passes so an auto-allocation can never
      // take a host port that another entry explicitly pins: a single pass in request order would
      // let allocateHostPort grab (at random) a port that a LATER pinned entry needs, spuriously
      // rejecting a satisfiable request. Pass 1 reserves every explicit pin; pass 2 then keeps a
      // still-free CURRENT host port or auto-allocates — both now avoid the pins (which are in
      // allocatedPorts). A pin on one of this job's own current ports is `ownedBusyOk` (freed at
      // teardown, re-bound by the new container). Only NEWLY reserved ports go in
      // portChangeReserved (released on failure); owned ports are never rolled back. Dropped old
      // host ports are released later, after teardown, by doRestartService.
      if (newExposedPorts !== undefined) {
        const sodPorts = this.getC2DConfig().connection?.serviceOnDemand
        const [rs, re] = sodPorts?.hostPortRange ?? DEFAULT_SERVICE_HOST_PORT_RANGE
        const nodeHost = sodPorts?.nodeHost ?? 'localhost'
        const ownHostPorts = new Set(job.endpoints.map((e) => e.hostPort))
        // Current containerPort → hostPort map, so an unpinned container port that already exists
        // keeps its host port — unless another entry in THIS request pins it, in which case the
        // pin wins and the unpinned port moves to a fresh one.
        const currentByContainer = new Map(
          job.endpoints.map((e) => [e.containerPort, e.hostPort])
        )
        try {
          const resolvedHost = new Map<number, number>() // containerPort → hostPort
          const assignedHost = new Set<number>() // host ports claimed within THIS request
          // Pass 1 — reserve every EXPLICIT pin first.
          for (const cp of newExposedPorts) {
            const pin = newRequestedHostPorts?.[String(cp)]
            if (pin === undefined) continue
            // Two entries pinning the same host port is already a 400 in validatePortSpecStructure;
            // this is a defensive backstop for any non-HTTP/P2P caller that skipped it.
            if (assignedHost.has(pin))
              throw new HostPortUnavailableError(
                `host port ${pin} is requested for more than one container port`
              )
            const owned = ownHostPorts.has(pin)
            await reserveSpecificHostPort(pin, rs, re, { ownedBusyOk: owned })
            if (!owned) portChangeReserved.push(pin)
            assignedHost.add(pin)
            resolvedHost.set(cp, pin)
          }
          // Pass 2 — unpinned entries: keep the current host port if it is still free (not claimed
          // by a pin above), else auto-allocate. allocateHostPort skips allocatedPorts (which now
          // holds every reserved pin), so an auto port never lands on a pinned one.
          for (const cp of newExposedPorts) {
            if (resolvedHost.has(cp)) continue
            const current = currentByContainer.get(cp)
            let hp: number
            if (current !== undefined && !assignedHost.has(current)) {
              hp = current
              reserveHostPort(hp) // idempotent; keep the service's own port
            } else {
              hp = await allocateHostPort(rs, re)
              portChangeReserved.push(hp)
            }
            assignedHost.add(hp)
            resolvedHost.set(cp, hp)
          }
          const newEndpoints = buildServiceEndpoints(
            newExposedPorts,
            newExposedPorts.map((cp) => resolvedHost.get(cp) as number),
            nodeHost,
            newSecureTls ?? job.secureTls
          )
          portChangeOldEndpoints = job.endpoints
          job.exposedPorts = newExposedPorts
          if (newRequestedHostPorts && Object.keys(newRequestedHostPorts).length)
            job.requestedHostPorts = newRequestedHostPorts
          else delete job.requestedHostPorts
          job.endpoints = newEndpoints
        } catch (e) {
          for (const p of portChangeReserved) releaseHostPort(p)
          portChangeReserved.length = 0
          throw e
        }
      }
      job.status = ServiceStatusNumber.Restarting
      job.statusText = ServiceStatusText[ServiceStatusNumber.Restarting]
      // Replace the stored metadata only when the request carries a new bag; otherwise the
      // original labels are kept untouched (independent of the container-param REUSE/RESPEC).
      if (newMetadata !== undefined) job.metadata = newMetadata
      if (newSecureTls !== undefined) job.secureTls = newSecureTls
      await this.db.updateServiceJob(job)
    } catch (e) {
      // Release any host ports newly reserved for a port change that was never handed to the
      // background op (e.g. updateServiceJob threw after the port block). Owned/old ports are
      // NOT in this list, so the still-running service keeps the ports it is using.
      for (const p of portChangeReserved) releaseHostPort(p)
      await this.releaseServiceLifecycleLock(serviceId)
      throw e
    }

    // Tracked like loop-launched starts so engine stop() drains an in-flight restart too.
    const op = this.doRestartService(
      job,
      newImage,
      newTag,
      newChecksum,
      newDockerfile,
      newAdditionalDockerFiles,
      newUserData,
      newDockerCmd,
      newDockerEntrypoint,
      portChangeOldEndpoints,
      wipeCacheOnRestart
    ).finally(() => {
      this.serviceOpPromises.delete(op)
      return this.releaseServiceLifecycleLock(serviceId)
    })
    this.serviceOpPromises.add(op)
    // The outcome is persisted on the job status (Running or Error + statusText); nobody
    // awaits the background op, so swallow its rejection to avoid an unhandled rejection.
    op.catch((e) =>
      CORE_LOGGER.error(`restartService ${serviceId}: background op failed: ${e.message}`)
    )
    // Snapshot for the immediate response — the DB record already says Restarting.
    return job
  }

  // The actual restart (teardown onwards). Runs in the background after restartService
  // returned; must only run while holding the service lifecycle lock, with the job
  // already validated and persisted as Restarting (see restartService above).
  private async doRestartService(
    job: ServiceJob,
    newImage?: string,
    newTag?: string,
    newChecksum?: string,
    newDockerfile?: string,
    newAdditionalDockerFiles?: Record<string, string>,
    newUserData?: string,
    newDockerCmd?: string[],
    newDockerEntrypoint?: string[],
    // When a port change was applied, the OUTGOING endpoints — released here after teardown.
    oldEndpoints?: ServiceEndpoint[],
    // True only when restarting a disk-quota-stopped service: the persistent cache is wiped
    // so the new container starts with an empty one (see restartService).
    wipeCache: boolean = false
  ): Promise<ServiceJob | null> {
    const { serviceId } = job

    // Re-reserve the job's host ports in the in-memory allocator after node restart:
    // stopped-like services retain their endpoints, so concurrent starts must not reuse
    // ports this restart will re-bind. On a port change job.endpoints already holds the NEW
    // (pre-reserved) endpoints, so these adds are no-ops. Already reserved ports make these
    // adds no-ops.
    for (const ep of job.endpoints) reserveHostPort(ep.hostPort)

    await this.logServiceDockerState(`restart ${serviceId}: before teardown`, serviceId)

    // 1. Tear down existing container + network (best-effort). The job is already
    // persisted as Restarting, so a crash anywhere in this method leaves a pending-status
    // record that the boot loop orphan-recovers (refund-safe: the original payment's
    // claimTx is set, so recovery never touches escrow for a restart).
    //
    // A service without an output bucket keeps its /data/outputs across the restart: the old
    // container is only stopped here, and removed once its folder has been copied into the
    // new one (step 8). A stopped container is not an endpoint of the network, so removing
    // the network below leaves it alone. With a bucket the results are in the bucket already.
    let previous: Dockerode.Container | null = null
    try {
      if (job.containerId) {
        CORE_LOGGER.debug(
          `restart ${serviceId}: stopping old container ${job.containerId}`
        )
        // Final snapshot of the outgoing container before it is torn down (best-effort).
        await this.captureFinalServiceSnapshot(job)
        const c = this.docker.getContainer(job.containerId)
        // Already stopped (304) or already gone (404) counts as stopped.
        let stopped = true
        await c.stop({ t: 10 }).catch((e) => {
          if (!isBenignDockerError(e)) stopped = false
          logDockerCleanupError(
            e,
            `restart ${serviceId}: old container stop: ${e.message}`
          )
        })
        // Saved here rather than in each branch below: every branch ends with this container
        // removed, and the new one starts with an empty log. Recorded before any branch removes it.
        await this.saveServiceLogs(job, c)
        await this.db.updateServiceJob(job)
        if (job.outputBucketId) {
          await c.remove({ force: true, v: true }).catch((e) => {
            logDockerCleanupError(
              e,
              `restart ${serviceId}: old container remove: ${e.message}`
            )
          })
        } else if (!stopped) {
          // It can't be kept for the carry-over: it may still be running, and
          // removeServiceNetwork below force-removes a container still attached to the
          // network, folder and all. Archive the folder now instead; the new container
          // starts with an empty one.
          CORE_LOGGER.error(
            `restart ${serviceId}: could not stop old container ${job.containerId} — archiving ${SERVICE_OUTPUTS_PATH} instead of carrying it over`
          )
          await this.archiveServiceOutputs(job, c)
          await c.remove({ force: true, v: true }).catch((e) => {
            logDockerCleanupError(
              e,
              `restart ${serviceId}: old container remove: ${e.message}`
            )
          })
        } else {
          previous = c
          job.previousContainerId = job.containerId
        }
      }
      await this.removeServiceNetwork(serviceId, job.networkId).catch((e) => {
        CORE_LOGGER.error(`restart ${serviceId}: old network removal: ${e.message}`)
      })
      await this.logServiceDockerState(`restart ${serviceId}: after teardown`, serviceId)
    } finally {
      // Port change: release the dropped host ports — those on the OUTGOING endpoints the new
      // endpoints no longer use. In a `finally` so an unguarded teardown throw (e.g.
      // captureFinalServiceSnapshot / archiveServiceOutputs) can't strand them in the in-memory
      // allocatedPorts set. releaseHostPort is a pure Set.delete, so it is safe regardless of
      // whether the OS has freed the port yet (a concurrent allocateHostPort still checks
      // isPortFree before reusing it). The NEW ports stay reserved (re-reserved at the top).
      if (oldEndpoints) {
        const keep = new Set(job.endpoints.map((e) => e.hostPort))
        for (const ep of oldEndpoints)
          if (!keep.has(ep.hostPort)) releaseHostPort(ep.hostPort)
      }
    }

    job.containerId = ''
    job.networkId = ''
    // Reset the metrics accumulators: the new container is a fresh process, so peak memory
    // and CPU deltas must not carry over from the outgoing one.
    job.runtimeMetrics = undefined
    // Same for readiness: the replacement container has to earn "ready" again (an Edit relaunch
    // re-downloads the model), and reporting the outgoing container's ready state would hand the
    // user a live endpoint minutes before there is one.
    //
    // Resolved defensively: this runs OUTSIDE the try below that turns a failure into a persisted
    // Error status, so anything thrown here would abandon the restart with the job stuck reading
    // Restarting forever. Readiness is best-effort reporting — it must never be the reason a
    // lifecycle operation fails.
    let restartEngineId: string | undefined
    try {
      restartEngineId = resolveServiceEngine(job)?.id
    } catch (e: any) {
      CORE_LOGGER.error(`restart ${serviceId}: engine detection failed: ${e?.message}`)
    }
    job.readiness = restartEngineId
      ? { state: 'waiting', engine: restartEngineId }
      : undefined
    job.imagePull = undefined
    job.modelDownload = undefined
    // Optional-chained deliberately: this cache is best-effort bookkeeping for the next probe, and
    // a restart must not fail because of it. (It is also absent on an engine built without running
    // field initializers, which is how the unit tests construct one.)
    this.serviceProbeUrls?.delete(serviceId)
    await this.db.updateServiceJob(job)
    // Live Docker handles for the newly-created container/network, tracked so the
    // catch block can tear them down on failure (otherwise the network leaks).
    let network: Dockerode.Network | null = null
    let container: Dockerode.Container | null = null
    try {
      const tlsFreed = oldEndpoints
        ? await this.freeTlsPorts(oldEndpoints)
        : await this.freeTlsPorts(job.endpoints, job.secureTls)
      if (!tlsFreed)
        throw new Error('Caddy did not release the TLS ports; try again later')
      const sod = this.getC2DConfig().connection?.serviceOnDemand

      // Atomic restart. An image spec on the request (RESPEC mode) rebuilds the whole
      // container from these params; without one (REUSE mode) EVERY container param falls
      // back to the stored job as a group — the two are never mixed. `newImage` presence is
      // the discriminator (the handler makes `image` mandatory whenever any container param
      // is sent), so a new userData/cmd can never ride on top of the stored image.
      const respec = newImage !== undefined
      const effImage = respec ? newImage : job.image
      const effTag = respec ? newTag : job.tag
      const effChecksum = respec ? newChecksum : job.checksum
      const effDockerfile = respec ? newDockerfile : job.dockerfile
      const effAdditionalDockerFiles = respec
        ? newAdditionalDockerFiles
        : job.additionalDockerFiles
      const effContainerImage = respec
        ? resolveServiceImage(effImage, effTag, effChecksum, effDockerfile, serviceId)
        : job.containerImage
      const effUserData = respec ? newUserData : job.userData
      const effDockerCmd = respec ? newDockerCmd : job.dockerCmd
      const effDockerEntrypoint = respec ? newDockerEntrypoint : job.dockerEntrypoint

      // 2. Pull or rebuild the effective image. In REUSE mode this is the original spec; in
      //    RESPEC mode it is whatever the caller re-supplied (e.g. a freshly-pushed tag).
      if (effDockerfile) {
        // Authoritative build gate (the handler fast-fails too). A REUSE-mode dockerfile
        // service was already allowed at start, but re-checking is cheap and correct if the
        // daemon config changed in the meantime.
        if (!sod?.allowImageBuild)
          throw new Error(
            'Dockerfile-based services are not allowed on this environment (allowImageBuild=false)'
          )
        job.status = ServiceStatusNumber.BuildImage
        job.statusText = ServiceStatusText[ServiceStatusNumber.BuildImage]
        await this.db.updateServiceJob(job)
        const ram = job.resources.find((r) => r.id === 'ram')?.amount
        const cpu = job.resources.find((r) => r.id === 'cpu')?.amount
        // Image build gets its own short budget, not the service's full runtime duration, and
        // is capped so it can never exceed that duration.
        const buildTimeoutSeconds = this.resolveBuildTimeoutSeconds(
          sod?.buildTimeoutSeconds,
          job.duration
        )
        await this.buildImageFromSpec(
          effContainerImage,
          effDockerfile,
          effAdditionalDockerFiles ?? {},
          buildTimeoutSeconds,
          ram,
          cpu
        )
      } else {
        job.status = ServiceStatusNumber.PullImage
        job.statusText = ServiceStatusText[ServiceStatusNumber.PullImage]
        await this.db.updateServiceJob(job)
        await this.pullImageRef(effContainerImage)
      }

      // 3. Decrypt the effective userData (empty in RESPEC mode when the caller omitted it).
      const decryptedUserData = await decryptUserData(effUserData, this.keyManager)

      // 4. Rebuild env (from userData) + command/entrypoint. Node-owner PASS_CONTAINER_ENVS is
      //    merged on top (owner wins), matching the start path above.
      const env = mergeOwnerEnvs(
        userDataToEnv(decryptedUserData),
        this.getConfig()?.passContainerEnvs ?? {}
      )
      const cmd = effDockerCmd?.length ? effDockerCmd : undefined
      const entrypoint = effDockerEntrypoint?.length ? effDockerEntrypoint : undefined

      // 5. Rebuild endpoints + port bindings — same host ports
      job.endpoints = buildServiceEndpoints(
        job.endpoints.map((ep) => ep.containerPort),
        job.endpoints.map((ep) => ep.hostPort),
        sod?.nodeHost ?? 'localhost',
        job.secureTls
      )
      const { PortBindings, ExposedPorts } = servicePortBindings(job.endpoints)

      // 6. New per-service network
      network = await this.createServiceNetwork(serviceId)
      CORE_LOGGER.debug(`restart ${serviceId}: created network ${network.id}`)

      // 7. Resource constraints. Must resolve identically to the start path: a restart
      //    creates a NEW container, so anything missed here silently downgrades a running
      //    service — e.g. a multi-GPU model server that started fine would come back with
      //    a 64 MB /dev/shm and fail to boot, inside an already-paid window.
      const {
        Memory,
        NanoCpus,
        DeviceRequests,
        CpusetCpus,
        IpcMode,
        ShmSize,
        PidsLimit
      } = this.buildServiceResourceConstraints(
        job.resources.map((r) => ({ id: r.id, amount: r.amount })),
        serviceId,
        job.environment
      )

      // 8. Create and start new container
      // serviceBucketMounts covers the output bucket + user buckets[]. Materialize so an S3 mount
      // becomes a real per-service Docker volume (rclone); a localfs bind passes through unchanged.
      const materializedBucketMounts = await Promise.all(
        (await this.serviceBucketMounts(job)).map((m, idx) =>
          this.materializePersistentStorageMount(
            m,
            serviceId,
            `bk${idx}`,
            this.getDiskQuota(job)
          )
        )
      )
      // Cache volume. A normal restart re-attaches the SAME volume (data intact, no copy). A
      // disk-quota restart (wipeCache) deletes it first so the new container starts empty —
      // otherwise a cache already at/over the rented disk would re-trip the quota immediately.
      const cacheEnv = this.envs?.find((e) => e.id === job.environment)
      if (wipeCache && this.serviceCacheEnabled(cacheEnv)) {
        // The cache volume may still be attached to the kept-for-carry-over old container
        // (only when the disk stop left one behind — a clean DiskQuotaExceeded stop already
        // removed it). Let that container go first (archiving its outputs) so the volume can
        // be removed; the new container then starts from a fresh, empty cache.
        if (previous) {
          await this.archiveServiceOutputs(job, previous)
          try {
            await previous.remove({ force: true, v: true })
          } catch (e: any) {
            // A 404 means it is already gone — fine. Any OTHER failure leaves the stopped old
            // container still REFERENCING the cache volume, so the volume cannot be wiped. Do NOT
            // clear the reference or fall through: a replacement would reuse the un-wiped cache and
            // the now-untracked container would block later wipes. Keep job.previousContainerId and
            // fail the restart so cleanup can retry.
            if (e?.statusCode !== 404) {
              throw new Error(
                `restart ${serviceId}: cannot wipe cache — old container removal failed: ${
                  e?.message ?? e
                }`
              )
            }
            logDockerCleanupError(
              e,
              `restart ${serviceId}: disk-quota wipe old container remove: ${e.message}`
            )
          }
          previous = null
          delete job.previousContainerId
        }
        // Require the cache volume to be gone (removed, or confirmed absent) BEFORE provisioning the
        // replacement; a non-404 removal failure throws so the new container never starts on a cache
        // that should have been wiped.
        await this.removeServiceCacheVolume(serviceId, true)
        // Clear the flag BEFORE ensureServiceCacheVolume runs: the volume was just removed, so it
        // is re-created fresh below and its cap comes from the create result — not the (now
        // stale) prior flag that ensureServiceCacheVolume would otherwise trust for an existing
        // volume.
        job.diskHardCapped = false
      }
      // Re-derive the hard-cap for the new container (capability is re-validated each restart).
      // A wiped cache is re-created fresh (so the quota is re-applied and re-reported); an
      // untouched cache keeps its original quota, trusted via the prior flag inside
      // ensureServiceCacheVolume. Refused if the image declares a VOLUME outside the cache path.
      const diskGb = job.resources?.find((r) => r.id === 'disk')?.amount ?? 0
      // Cache disabled ⇒ monitor-only (see the matching note on the start path): no cache volume
      // means the ~2x both-areas cap cannot hold, so do not request the root StorageOpt either.
      const wantHardCap =
        this.isDiskHardCapActive() &&
        this.serviceCacheEnabled(cacheEnv) &&
        diskGb > 0 &&
        (await this.imageHasOnlyCappedVolumes(effContainerImage, [SERVICE_CACHE_PATH]))
      const { quotaApplied: cacheQuotaApplied, ready: cacheReady } =
        await this.ensureServiceCacheVolume(
          job,
          cacheEnv,
          wantHardCap ? diskGb : undefined
        )
      // Only mount when a LABELED volume is ready — otherwise Docker would auto-create an
      // unlabeled, unsweepable one (see ensureServiceCacheVolume).
      const cacheMounts = cacheReady ? this.serviceCacheMount(job, cacheEnv) : []
      const hfPlan = await this.serviceHfPlan(effContainerImage, env, serviceId)
      const svcSeccompOpt = this.bucketQuotaSeccompOpt(this.jobHasRwBucketMount(job))
      if (svcSeccompOpt)
        CORE_LOGGER.debug(
          `C2D: bucket-quota seccomp guard attached for service ${job.serviceId} (writable bucket mount).`
        )
      const build = (spec: ServiceHfContainerSpec): ContainerCreateOptions => ({
        Image: effContainerImage,
        Cmd: cmd,
        Entrypoint: entrypoint,
        Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
        ExposedPorts,
        HostConfig: {
          Memory,
          NanoCpus,
          DeviceRequests,
          CpusetCpus,
          PortBindings,
          NetworkMode: network.id,
          // seccomp guard denies the project-id ioctls on rw bucket mounts
          SecurityOpt: ['no-new-privileges', ...(svcSeccompOpt ? [svcSeccompOpt] : [])],
          CapDrop: ['ALL'],
          ...(IpcMode ? { IpcMode } : {}),
          ...(ShmSize ? { ShmSize } : {}),
          ...(wantHardCap ? { StorageOpt: diskQuotaStorageOpt(diskGb) } : {}),
          PidsLimit: PidsLimit ?? SERVICE_DEFAULT_PIDS_LIMIT,
          Mounts: [...materializedBucketMounts, ...cacheMounts]
        }
      })
      const createdService = await this.createServiceContainer(serviceId, hfPlan, build)
      container = createdService.container
      // Re-evaluate on restart too: if a cap got stripped since first start, the flag drops and
      // the monitor resumes; if it took, the monitor stays off.
      job.diskHardCapped =
        wantHardCap && cacheQuotaApplied && createdService.storageOptApplied
      CORE_LOGGER.debug(
        `restart ${serviceId}: created container ${container.id} on network ${network.id} — starting`
      )
      await this.ensureServiceOutputsFolder(job, container)

      // Carry /data/outputs over from the old container, then let it go. If the copy fails
      // the old folder is archived instead, so nothing is lost. The new container is
      // persisted before the old one is removed: a crash from here on recovers (and
      // archives) the new container, which now holds the results.
      if (previous) {
        try {
          await this.copyServiceOutputs(previous, container)
        } catch (e: any) {
          CORE_LOGGER.error(
            `restart ${serviceId}: could not carry ${SERVICE_OUTPUTS_PATH} over (${e.message}) — archiving it instead`
          )
          await this.archiveServiceOutputs(job, previous)
        }
        job.containerId = container.id
        await this.db.updateServiceJob(job)
        await previous.remove({ force: true, v: true }).catch((e) => {
          logDockerCleanupError(
            e,
            `restart ${serviceId}: old container remove: ${e.message}`
          )
        })
        previous = null
        delete job.previousContainerId
      } else {
        // Recorded before it starts, as the branch above does: once running it logs, and a crash
        // before step 9 would leave orphan recovery without the id it needs to save that log
        // before removing the container.
        job.containerId = container.id
        await this.db.updateServiceJob(job)
      }

      await container.start()
      CORE_LOGGER.debug(`restart ${serviceId}: container ${container.id} started`)

      // 9. Update record — same expiresAt, same payment, new container/network. In RESPEC
      //    mode the persisted image spec is overwritten too, so the row reflects what is
      //    actually running and a later restart's orphan-recovery sees the current image.
      job.image = effImage
      job.tag = effTag
      job.checksum = effChecksum
      job.dockerfile = effDockerfile
      job.additionalDockerFiles = effAdditionalDockerFiles
      job.containerImage = effContainerImage
      job.containerId = container.id
      job.networkId = network.id
      job.userData = effUserData
      job.dockerCmd = effDockerCmd
      job.dockerEntrypoint = effDockerEntrypoint
      job.status = ServiceStatusNumber.Running
      job.statusText = ServiceStatusText[ServiceStatusNumber.Running]
      await this.db.updateServiceJob(job)
      CORE_LOGGER.info(
        `Service ${serviceId} restarted on ports [${job.endpoints
          .map((ep) => ep.hostPort)
          .join(',')}]`
      )
      CORE_LOGGER.debug(`restart ${serviceId}: container ${container.id} running`)
      return job
    } catch (err: any) {
      // Dump the daemon state BEFORE cleanup, so the log shows what the failure saw
      // (e.g. whether ocean-svc-<id> actually existed when container.start() ran).
      await this.logServiceDockerState(
        `restart ${serviceId}: FAILED (${err.message}) — docker state at failure`,
        serviceId
      )
      // The failed restart must not take /data/outputs with it: archive whichever container
      // holds it — the old one if the carry-over didn't happen yet, else the new one.
      if (!job.outputBucketId) {
        const holder = previous ?? (job.containerId ? container : null)
        if (holder) await this.archiveServiceOutputs(job, holder)
      }
      if (previous) {
        // Only drop the retained-container reference when removal actually succeeds (or the container
        // is already gone, 404). A non-404 failure means the old container still EXISTS — and still
        // references the cache volume, blocking later wipes — so KEEP job.previousContainerId (it is
        // persisted with the Error status below) for the next cleanup/restart to retry, instead of
        // orphaning an untracked container.
        try {
          await previous.remove({ force: true, v: true })
          delete job.previousContainerId
        } catch (e: any) {
          if (e?.statusCode === 404) {
            delete job.previousContainerId
          } else {
            logDockerCleanupError(
              e,
              `restart ${serviceId}: failed-path old container remove (retained for retry): ${
                e?.message ?? e
              }`
            )
          }
        }
      }
      await this.cleanupServiceDocker(container, network, serviceId)
      // Set once the new container was recorded (before it started), and it is gone now too.
      job.containerId = ''
      // Ports deliberately stay reserved: the consumer paid until expiresAt and may
      // restart again — the expiry sweep releases them when the window elapses.
      job.status = ServiceStatusNumber.Error
      job.statusText = String(err.message)
      await this.db.updateServiceJob(job)
      CORE_LOGGER.error(`restartService ${serviceId} failed: ${err.message}`)
      throw err
    }
  }

  public override async getServiceStatus(
    consumerAddress?: string,
    serviceId?: string
  ): Promise<ServiceJob[]> {
    const jobs = await this.db.getServiceJob(serviceId, consumerAddress)
    return jobs.filter((j) => j.clusterHash === this.getC2DConfig().hash)
  }

  public override async getServiceStreamableLogs(
    serviceId: string,
    owner: string,
    since?: number
  ): Promise<NodeJS.ReadableStream | null> {
    let [job] = await this.db.getServiceJob(serviceId, owner)
    if (!job) return null
    // The live log wins while a container exists (Running, Error before teardown, or Stopping
    // until the teardown removes it): it holds everything that container logged and keeps
    // following it, while the saved files only cover containers already removed.
    if (
      job.containerId &&
      (job.status === ServiceStatusNumber.Running ||
        job.status === ServiceStatusNumber.Error ||
        job.status === ServiceStatusNumber.Stopping)
    ) {
      try {
        const container = this.docker.getContainer(job.containerId)
        await container.inspect() // throws if the container no longer exists
        return (await container.logs({
          stdout: true,
          stderr: true,
          follow: true,
          ...(since !== undefined ? { since } : {})
        })) as unknown as NodeJS.ReadableStream
      } catch (e: any) {
        // Only a 404 (container gone) falls back to the saved logs. Anything else is a Docker
        // failure: answering it with older saved logs, or with "no logs", would hide it. The
        // details stay in the node's log rather than going to the client.
        if (e?.statusCode !== 404) {
          CORE_LOGGER.error(
            `getServiceStreamableLogs failed for ${serviceId}: ${e?.message ?? e}`
          )
          throw new Error(`Could not read the logs of service ${serviceId}`)
        }
        // A teardown can save the container's log and remove it after the job was read above,
        // so the job is read again for the file it recorded.
        const [fresh] = await this.db.getServiceJob(serviceId, owner)
        if (fresh) job = fresh
      }
    }
    return this.openSavedServiceLogs(job, since)
  }

  // Sorted by index so the log reads in the order the containers ran. A file missing on disk is
  // skipped rather than failing the stream: if a cleanup deleted the folder but could not persist
  // the job, logArchives still lists it. savedServiceLogsStream skips one deleted after this check
  // the same way.
  private openSavedServiceLogs(
    job: ServiceJob,
    since?: number
  ): NodeJS.ReadableStream | null {
    const folder = this.getServiceOutputsFolder(job.serviceId)
    const files = [...(job.logArchives ?? [])]
      .sort((a, b) => a.index - b.index)
      .map((a) => path.join(folder, a.filename))
      .filter((file) => existsSync(file))
    if (!files.length) return null
    return savedServiceLogsStream(files, since)
  }

  public override async getServiceResult(
    serviceId: string,
    owner: string,
    index: number | 'live',
    offset: number = 0
  ): Promise<ServiceResult | null> {
    const [job] = await this.db.getServiceJob(serviceId, owner)
    if (!job) return null
    const zipHeaders = (filename: string) => ({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`
    })

    if (index === 'live') {
      if (job.outputBucketId)
        throw new ServiceResultError(
          400,
          `Service ${serviceId} writes its outputs to bucket ${job.outputBucketId}; download them from the bucket`
        )
      if (
        !job.containerId ||
        (job.status !== ServiceStatusNumber.Running &&
          job.status !== ServiceStatusNumber.Error)
      )
        throw new ServiceResultError(
          409,
          `Service ${serviceId} has no container right now (status "${job.statusText}"); download one of its output archives instead`
        )
      let tar: NodeJS.ReadableStream
      try {
        tar = await this.docker
          .getContainer(job.containerId)
          .getArchive({ path: SERVICE_OUTPUTS_PATH })
      } catch (e: any) {
        if (e?.statusCode === 404)
          throw new ServiceResultError(
            404,
            `Service ${serviceId} has no ${SERVICE_OUTPUTS_PATH} to download`
          )
        throw e
      }
      return {
        stream: tarToZip(tar),
        headers: zipHeaders(`${serviceId}-outputs-live.zip`)
      }
    }

    const archive = (job.outputArchives ?? []).find((a) => a.index === index)
    if (!archive)
      throw new ServiceResultError(
        404,
        `Service ${serviceId} has no output archive with index ${index}`
      )
    const file = path.join(this.getServiceOutputsFolder(serviceId), archive.filename)
    let size: number
    try {
      ;({ size } = statSync(file))
    } catch {
      throw new ServiceResultError(
        404,
        `Output archive ${archive.filename} of service ${serviceId} is no longer available`
      )
    }
    if (offset > size)
      throw new ServiceResultError(
        416,
        `Offset ${offset} is past the end of ${archive.filename} (${size} bytes)`
      )
    return {
      stream: createReadStream(file, offset > 0 ? { start: offset } : undefined),
      headers: {
        ...zipHeaders(`${serviceId}-${archive.filename}`),
        'Content-Length': String(size - offset)
      }
    }
  }

  public override async cleanupExpiredServiceOutputs(): Promise<number> {
    // Periodic disk hard-cap re-probe: reflects a host that gained/lost project quotas, an
    // operator toggling DISK_HARD_CAP, and retries a transient boot-time probe failure — without
    // a node restart. Best-effort; never blocks the cleanup below.
    try {
      await this.refreshDiskHardCapCapability()
    } catch (e: any) {
      CORE_LOGGER.warn(`disk hard-cap re-probe failed: ${e?.message ?? e}`)
    }
    // Backstop for the cache volumes: catches any orphan left by a failed expiry delete or a
    // crash between container and volume removal. Independent of, and must not block, the
    // archive cleanup below — so its failure is swallowed.
    try {
      await this.sweepOrphanedServiceCacheVolumes()
    } catch (e: any) {
      CORE_LOGGER.warn(`service cache sweep failed: ${e?.message ?? e}`)
    }
    const envs = await this.getComputeEnvironments()
    // Seconds. The schema defaults every environment's storageExpiry; the fallback only
    // covers services whose environment was removed from the config since.
    const defaultStorageExpiry = 604800
    const storageExpiry = new Map(
      envs.map((env) => [env.id, env.storageExpiry ?? defaultStorageExpiry])
    )
    const now = Date.now()
    const shortest = Math.min(defaultStorageExpiry, ...storageExpiry.values())
    const candidates = await this.db.getExpiredServiceJobsBefore(
      now - shortest * 1000,
      this.getC2DConfig().hash
    )
    // Either kind of file keeps a service a candidate: both live in the service's folder, which
    // is deleted as a whole.
    const holdsFiles = (job?: ServiceJob) =>
      !!(job?.outputArchives?.length || job?.logArchives?.length)
    let cleaned = 0
    for (const candidate of candidates) {
      if (!holdsFiles(candidate)) continue
      const expiry = storageExpiry.get(candidate.environment) ?? defaultStorageExpiry
      if (now < candidate.expiresAt + expiry * 1000) continue
      try {
        await this.runExclusive(candidate.serviceId, async () => {
          const [job] = await this.db.getServiceJob(candidate.serviceId, candidate.owner)
          if (!holdsFiles(job)) return
          rmSync(this.getServiceOutputsFolder(job.serviceId), {
            recursive: true,
            force: true
          })
          job.outputArchives = []
          job.logArchives = []
          await this.db.updateServiceJob(job)
          cleaned++
          CORE_LOGGER.info(
            `service ${job.serviceId}: output archives and saved logs deleted (storage expiry elapsed)`
          )
        })
      } catch (e: any) {
        CORE_LOGGER.error(
          `service ${candidate.serviceId}: failed to delete output archives and saved logs: ${e.message} — retrying next run`
        )
      }
    }
    return cleaned
  }

  private addUserDataToFilesObject(
    filesObject: any,
    userData: { [key: string]: any }
  ): any {
    if (filesObject?.url && userData) {
      const url = new URL(filesObject.url)
      const userDataObj = typeof userData === 'string' ? JSON.parse(userData) : userData
      for (const [key, value] of Object.entries(userDataObj)) {
        url.searchParams.append(key, String(value))
      }
      filesObject.url = url.toString()
    }
    return filesObject
  }

  private async uploadData(
    job: DBComputeJob
  ): Promise<{ status: C2DStatusNumber; statusText: C2DStatusText }> {
    const config = this.getConfig()
    const ret = {
      status: C2DStatusNumber.RunningAlgorithm,
      statusText: C2DStatusText.RunningAlgorithm
    }
    const jobFolderPath = this.getStoragePath() + '/' + job.jobId
    const fullAlgoPath = jobFolderPath + '/data/transformations/algorithm'
    const configLogPath = jobFolderPath + '/data/logs/configuration.log'

    try {
      appendFileSync(
        configLogPath,
        "Writing algocustom data to '/data/inputs/algoCustomData.json'\n"
      )
      const customdataPath =
        this.getStoragePath() + '/' + job.jobId + '/data/inputs/algoCustomData.json'
      writeFileSync(customdataPath, JSON.stringify(job.algorithm.algocustomdata ?? {}))

      let storage = null

      if (job.algorithm.meta.rawcode && job.algorithm.meta.rawcode.length > 0) {
        // we have the code, just write it (rawcode is plaintext in the algorithm DDO)
        appendFileSync(configLogPath, `Writing raw algo code to ${fullAlgoPath}\n`)
        writeFileSync(fullAlgoPath, job.algorithm.meta.rawcode)
      } else {
        // resolve the effective algorithm file object (plaintext, encrypted, or via
        // documentId/serviceId). All types — including nodePersistentStorage — are
        // streamed uniformly through the Storage class (job.owner enforces the bucket
        // ACL for persistent storage).
        const resolved = await resolveComputeFileObject(job.algorithm)
        if (!resolved) {
          if (isSpecifiedAlgorithmUnresolvable(job.algorithm, resolved)) {
            // A file source WAS specified (inline fileObject, or documentId+serviceId) but could
            // not be resolved/decrypted/bound. Letting the container start without the requested
            // algorithm file would run the wrong code (or none), so fail provisioning instead of
            // silently continuing. Image-only jobs (no source) still fall through below and run
            // the container's own entrypoint.
            CORE_LOGGER.error(
              `Job ${job.jobId}: the specified compute algorithm files object could not be resolved; failing provisioning`
            )
            appendFileSync(
              configLogPath,
              'Could not resolve the specified algorithm files object; failing provisioning...\n'
            )
            return {
              status: C2DStatusNumber.AlgorithmProvisioningFailed,
              statusText: C2DStatusText.AlgorithmProvisioningFailed
            }
          }
          CORE_LOGGER.debug(
            `Job ${job.jobId}: no algorithm files object (image-only job), skipping algorithm file provisioning`
          )
          appendFileSync(
            configLogPath,
            'No algorithm files object (image-only job), skipping algorithm file provisioning...\n'
          )
        } else {
          try {
            storage = Storage.getStorageClass(resolved, config, job.owner)
          } catch (e) {
            CORE_LOGGER.error(
              `Job ${job.jobId}: unable to get storage class for algorithm: ${errorSummary(e)}`
            )
            appendFileSync(
              configLogPath,
              `Unable to get storage class for algorithm: ${e.message}\n`
            )
            return {
              status: C2DStatusNumber.AlgorithmProvisioningFailed,
              statusText: C2DStatusText.AlgorithmProvisioningFailed
            }
          }
          await pipeline(
            (await storage.getReadableStream()).stream,
            createWriteStream(fullAlgoPath)
          )
        }
      }
    } catch (e) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: unable to write algorithm to ${fullAlgoPath}: ${errorSummary(e)}`
      )
      appendFileSync(
        configLogPath,
        'Unable to write algorithm to path: ' + fullAlgoPath + ': ' + e.message + '\n'
      )
      return {
        status: C2DStatusNumber.AlgorithmProvisioningFailed,
        statusText: C2DStatusText.AlgorithmProvisioningFailed
      }
    }

    // now for the assets
    for (const i in job.assets) {
      const asset = job.assets[i]
      let storage = null
      let fileInfo = null
      appendFileSync(configLogPath, `Downloading asset ${i} to /data/inputs/${i}/\n`)
      // Fill /data/ddos/<did> with this input's DDO (pod-configuration contract), so the
      // algorithm can read the dataset metadata. Raw fileObject inputs have no DDO to write.
      if (asset.documentId) {
        try {
          const ddo = await new FindDdoHandler(OceanNode.getInstance()).findAndFormatDdo(
            asset.documentId
          )
          if (ddo) {
            // basename strips any directory components so a crafted documentId cannot
            // escape /data/ddos; a well-formed DID has no '/', so it is left intact
            const ddoPath = path.join(
              jobFolderPath,
              'data/ddos',
              path.basename(asset.documentId)
            )
            writeFileSync(ddoPath, JSON.stringify(ddo))
            appendFileSync(
              configLogPath,
              `Wrote DDO for ${asset.documentId} to /data/ddos/\n`
            )
          }
        } catch (e) {
          appendFileSync(
            configLogPath,
            `Could not write DDO for ${asset.documentId}: ${e.message}\n`
          )
        }
      }
      // without this check it would break if no fileObject is present
      if (asset.fileObject) {
        try {
          // The object storage/getStorageType must see: the plaintext one. For an encrypted
          // caller-supplied fileObject this is the DECRYPTED object, not asset.fileObject (which
          // carries no `type`, so getStorageType(asset.fileObject) would throw "Storage type is
          // not provided" and fail an otherwise-legitimate non-persistent encrypted input).
          let resolvedFileObject: any = asset.fileObject
          if (asset.fileObject.type) {
            if (isPersistentStorageType(asset.fileObject.type)) {
              // persistent storage is handled during ConfiguringVolumes via bind mounts
              continue
            }
            storage = Storage.getStorageClass(asset.fileObject, config)
          } else {
            CORE_LOGGER.debug(
              `Job ${job.jobId} asset ${i}: file object seems to be encrypted, checking it`
            )
            // Decrypt the caller-supplied encrypted file object. decryptFilesObject self-guards:
            // a blob carrying asset identifiers (a replayed published asset's files) is refused
            // and returns null — only a consumer's own file reference is served.
            let filesObject: any = await decryptFilesObject(asset.fileObject)
            // persistent storage assets are bind-mounted during ConfiguringVolumes;
            // skip download here even if the resolved object wasn't written back
            if (isPersistentStorageType(filesObject?.type)) {
              continue
            }
            filesObject = await this.addUserDataToFilesObject(filesObject, asset.userdata)
            storage = Storage.getStorageClass(filesObject, config)
            resolvedFileObject = filesObject
          }

          // we need the file info for the name (but could be something else here)
          fileInfo = await storage.getFileInfo({
            type: storage.getStorageType(resolvedFileObject)
          })
        } catch (e) {
          CORE_LOGGER.error(
            `Job ${job.jobId} asset ${i}: unable to get storage class: ${errorSummary(e)}`
          )
          appendFileSync(
            configLogPath,
            `Unable to get storage class for asset: ${e.message}\n`
          )
          return {
            status: C2DStatusNumber.DataProvisioningFailed,
            statusText: C2DStatusText.DataProvisioningFailed
          }
        }
      } else {
        // we need to go the hard way
        const { serviceId, documentId } = asset
        appendFileSync(
          configLogPath,
          `Using ${documentId} and serviceId ${serviceId} for this asset.\n`
        )
        if (serviceId && documentId) {
          // need to get the file
          try {
            const ddo = await new FindDdoHandler(
              OceanNode.getInstance()
            ).findAndFormatDdo(documentId)
            // 2. Get the service
            const service = DDOManager.getDDOClass(ddo).getService(serviceId) as Service
            // 3. Decrypt the url — bound to THIS ddo+service so a foreign/replayed files
            // blob (one belonging to another asset) is refused, not served.
            let decryptedFileObject = await decryptFilesObject(
              service.files,
              ddo,
              service
            )
            // persistent storage assets are bind-mounted during ConfiguringVolumes
            if (isPersistentStorageType(decryptedFileObject?.type)) {
              continue
            }
            decryptedFileObject = await this.addUserDataToFilesObject(
              decryptedFileObject,
              asset.userdata
            )
            storage = Storage.getStorageClass(decryptedFileObject, config)
            fileInfo = await storage.getFileInfo({
              type: storage.getStorageType(decryptedFileObject)
            })
          } catch (e) {
            CORE_LOGGER.error(
              `Job ${job.jobId} asset ${i}: unable to get storage class (DDO lookup): ${errorSummary(e)}`
            )
            appendFileSync(
              configLogPath,
              `Unable to get storage class for asset: ${e.message}\n`
            )
            return {
              status: C2DStatusNumber.DataProvisioningFailed,
              statusText: C2DStatusText.DataProvisioningFailed
            }
          }
        }
      }

      if (storage && fileInfo) {
        // Each input gets its own folder keyed by its position in job.assets, so two
        // inputs can never collide on a shared file name (and a dataset can no longer
        // overwrite the consumer's /data/inputs/algoCustomData.json). The DIDS env var
        // maps the folder index back to the input DID.
        const inputFolder = path.join(jobFolderPath, 'data/inputs', i)
        try {
          if (!existsSync(inputFolder)) {
            mkdirSync(inputFolder, { recursive: true })
          }
          // match the 0o777 used for the job's top-level data dirs so the (non-root)
          // container user can read the inputs
          chmodSync(inputFolder, 0o777)
        } catch (e) {
          CORE_LOGGER.error(
            'Unable to create input folder: ' + inputFolder + ': ' + e.message
          )
          appendFileSync(
            configLogPath,
            'Unable to create input folder: ' + inputFolder + ': ' + e.message + '\n'
          )
          return {
            status: C2DStatusNumber.DataProvisioningFailed,
            statusText: C2DStatusText.DataProvisioningFailed
          }
        }
        // basename strips any directory components a storage driver might return, keeping
        // the file inside its index folder; fall back to the index when there is no name
        const inputName = path.basename(fileInfo[0].name || '') || i
        const fullPath = path.join(inputFolder, inputName)
        appendFileSync(configLogPath, `Downloading asset to ${fullPath}\n`)
        try {
          await pipeline(
            (await storage.getReadableStream()).stream,
            createWriteStream(fullPath)
          )
        } catch (e) {
          CORE_LOGGER.error(
            `Job ${job.jobId}: unable to write input data to ${fullPath}: ${errorSummary(e)}`
          )
          appendFileSync(
            configLogPath,
            'Unable to write input data to path: ' + fullPath + ': ' + e.message + '\n'
          )
          return {
            status: C2DStatusNumber.DataProvisioningFailed,
            statusText: C2DStatusText.DataProvisioningFailed
          }
        }
      } else {
        const msg = `Job ${job.jobId} asset ${i}: could not extract any files object from the compute asset, skipping`
        if (asset.fileObject || asset.documentId) CORE_LOGGER.warn(msg)
        else CORE_LOGGER.debug(msg)
        appendFileSync(
          configLogPath,
          'Could not extract any files object from the compute asset, skipping...\n'
        )
      }
    }
    CORE_LOGGER.debug(
      `Job ${job.jobId}: data provisioning done, starting upload to container`
    )
    appendFileSync(
      configLogPath,
      'All good with data provisioning, will start uploading it...\n'
    )
    // now, we have to create a tar arhive
    const folderToTar = jobFolderPath + '/data'
    const destination = jobFolderPath + '/tarData/upload.tar.gz'
    try {
      tar.createSync(
        {
          gzip: true,
          file: destination,
          C: folderToTar
        },
        ['./']
      )
      // check if tar.gz actually exists

      if (existsSync(destination)) {
        // now, upload it to the container
        const container = this.docker.getContainer(job.jobId + '-algoritm')

        try {
          // await container2.putArchive(destination, {
          await container.putArchive(destination, {
            path: '/data'
          })
        } catch (e) {
          CORE_LOGGER.error(
            `Job ${job.jobId}: data upload to container failed: ${e.message}`
          )
          appendFileSync(
            configLogPath,
            'Data upload to container failed: ' + e.message + '\n'
          )
          return {
            status: C2DStatusNumber.DataUploadFailed,
            statusText: C2DStatusText.DataUploadFailed
          }
        }
      } else {
        CORE_LOGGER.debug('No data to upload, empty tar.gz')
        appendFileSync(configLogPath, `No data to upload, empty tar.gz\n`)
      }
    } catch (e) {
      CORE_LOGGER.error(`Job ${job.jobId}: failed to create data archive: ${e.message}`)
      appendFileSync(configLogPath, `Error creating data archive: ${e.message}\n`)
      return {
        status: C2DStatusNumber.DataProvisioningFailed,
        statusText: C2DStatusText.DataProvisioningFailed
      }
    }

    rmSync(jobFolderPath + '/data/inputs', {
      recursive: true,
      force: true
    })
    rmSync(jobFolderPath + '/data/transformations', {
      recursive: true,
      force: true
    })
    // node-local copies of per-file persistent-storage inputs (staged in ConfiguringVolumes):
    // already streamed into the container volume by the putArchive above, so free the scratch now.
    rmSync(jobFolderPath + '/data/persistentStorage', {
      recursive: true,
      force: true
    })
    rmSync(jobFolderPath + '/tarData', {
      recursive: true,
      force: true
    })
    return ret
  }

  private makeJobFolders(job: DBComputeJob): boolean {
    try {
      const baseFolder = this.getStoragePath() + '/' + job.jobId
      const dirs = [
        baseFolder,
        baseFolder + '/data',
        baseFolder + '/data/inputs',
        baseFolder + '/data/transformations',
        baseFolder + '/data/ddos',
        baseFolder + '/data/outputs',
        baseFolder + '/data/logs',
        baseFolder + '/tarData'
      ]
      for (const dir of dirs) {
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true })
        }
        // update directory permissions to allow read/write from job containers
        chmodSync(dir, 0o777)
      }
      return true
    } catch (e) {
      CORE_LOGGER.error(
        `Job ${job.jobId}: failed to create folders needed for the job: ${e.message}`
      )
      return false
    }
  }

  // clean up temporary files
  public override async cleanupExpiredStorage(
    job: DBComputeJob,
    isCleanAfterDownload: boolean = false
  ): Promise<boolean> {
    if (!job) return false
    CORE_LOGGER.debug(`Job ${job.jobId}: cleaning up C2D storage`)
    try {
      // delete the storage
      // for free env, the container is deleted as soon as we download the results
      // so we avoid trying to do it again
      if (!isCleanAfterDownload) {
        await this.cleanupJob(job)
      }

      // delete output folders
      this.deleteOutputFolder(job)
      // delete the job
      await this.db.deleteJob(job.jobId)
      return true
    } catch (e) {
      CORE_LOGGER.error(`Job ${job.jobId}: error cleaning up C2D storage: ${e.message}`)
    }
    return false
  }

  private getValidBuildDurationSeconds(job: DBComputeJob): number {
    // parseJobTimestamp returns 0 for the '0' sentinel, empty/missing values and anything
    // non-finite, so a job that never built an image reports no build duration.
    const start = parseJobTimestamp(job.buildStartTimestamp)
    const stop = parseJobTimestamp(job.buildStopTimestamp)
    if (start === 0 || stop === 0) return 0
    if (stop < start) return 0
    return stop - start
  }

  private async checkscanDBImage(): Promise<boolean> {
    // 1. Pull the image if it's missing locally
    try {
      await this.docker.getImage(trivyImage).inspect()
      return true
    } catch (error) {
      if (error.statusCode !== 404) {
        CORE_LOGGER.error(`Unable to inspect Trivy image ${trivyImage}: ${error.message}`)
        return true
      }
    }
    // 404: not pulled yet
    CORE_LOGGER.info(`Trivy not found. Pulling ${trivyImage}...`)
    const stream = await this.docker.pull(trivyImage)

    // We must wrap the pull stream in a promise to wait for completion
    await new Promise((resolve, reject) => {
      this.docker.modem.followProgress(stream, (err, res) =>
        err ? reject(err) : resolve(res)
      )
    })

    CORE_LOGGER.info(`Trivy image ${trivyImage} pulled`)
    return true
  }

  private async scanDBUpdate(): Promise<void> {
    CORE_LOGGER.debug('Starting Trivy database refresh cron')
    const hasImage = await this.checkscanDBImage()
    if (!hasImage) {
      // we cannot update without image
      return
    }
    const updater = await this.docker.createContainer({
      Image: trivyImage,
      Cmd: ['image', '--download-db-only'], // Only refreshes the cache
      HostConfig: {
        Binds: [`${this.trivyCachePath}:/root/.cache/trivy`]
      }
    })

    await updater.start()
    await updater.wait()
    await updater.remove()
    CORE_LOGGER.debug('Trivy database refreshed')
  }

  private async scanImage(imageName: string) {
    if (!imageName || !imageName.trim()) return null
    const hasImage = await this.checkscanDBImage()
    if (!hasImage) {
      // we cannot update without image
      return
    }
    CORE_LOGGER.debug(`Starting vulnerability check for ${imageName}`)
    const container = await this.docker.createContainer({
      Image: trivyImage,
      Cmd: [
        'image',
        '--format',
        'json',
        '--quiet',
        '--no-progress',
        '--skip-db-update',
        '--severity',
        'CRITICAL,HIGH',
        imageName
      ],
      HostConfig: {
        Binds: [
          '/var/run/docker.sock:/var/run/docker.sock', // To see local images
          `${this.trivyCachePath}:/root/.cache/trivy` // THE CACHE BIND
        ]
      }
    })

    await container.start()

    // Wait for completion, then parse from *demuxed stdout* to avoid corrupt JSON
    // due to Docker multiplexed log framing.
    const logsStream = await container.logs({
      follow: true,
      stdout: true,
      stderr: true
    })

    const outStream = new PassThrough()
    const errStream = new PassThrough()
    outStream.resume()
    errStream.resume()

    const rawChunks: Buffer[] = []
    outStream.on('data', (chunk) => {
      rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })

    container.modem.demuxStream(logsStream, outStream, errStream)

    const logsDrained = new Promise<void>((resolve, reject) => {
      const done = () => resolve()
      logsStream.once('end', done)
      logsStream.once('close', done)
      logsStream.once('error', reject)
    })

    await container.wait()
    // Wait for the docker log stream to finish producing data.
    await logsDrained

    await container.remove()
    CORE_LOGGER.debug(`Vulnerability check for ${imageName} finished`)

    try {
      const rawData = Buffer.concat(rawChunks).toString('utf8')
      // Trivy's `--format json` output is a JSON object (it includes `SchemaVersion`).
      // Prefer extracting the JSON object only; do not attempt array parsing since
      // Trivy help/usage output may include `[` tokens (e.g. "[flags]") that are not JSON.
      const firstBrace = rawData.indexOf('{')
      const lastBrace = rawData.lastIndexOf('}')

      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        const jsonText = rawData.slice(firstBrace, lastBrace + 1).trim()
        if (!jsonText.includes('"SchemaVersion"')) {
          CORE_LOGGER.error(
            `Trivy scan of ${imageName} returned unparseable output (no SchemaVersion)`
          )
          CORE_LOGGER.debug(`Trivy raw output (truncated): ${rawData.slice(0, 500)}`)
          return null
        }
        return JSON.parse(jsonText)
      }

      CORE_LOGGER.error(`Trivy scan of ${imageName} returned unparseable output`)
      CORE_LOGGER.debug(`Trivy raw output (truncated): ${rawData.slice(0, 1000)}`)
      return null
    } catch (e) {
      CORE_LOGGER.error(`Failed to parse Trivy output for ${imageName}: ${e.message}`)
      return null
    }
  }

  private async checkImageVulnerability(imageName: string) {
    const report = await this.scanImage(imageName)
    if (!report) {
      //
      return { vulnerable: false, summary: 'failed to scan' }
    }
    // Results is an array (one entry per OS package manager / language)
    const allVulnerabilities = report.Results.flatMap((r: any) => r.Vulnerabilities || [])

    const severityRank = (sev: string) => {
      switch (sev) {
        case 'CRITICAL':
          return 3
        case 'HIGH':
          return 2
        default:
          return 1
      }
    }

    const summary = {
      total: allVulnerabilities.length,
      critical: allVulnerabilities.filter((v: any) => v.Severity === 'CRITICAL').length,
      high: allVulnerabilities.filter((v: any) => v.Severity === 'HIGH').length,
      list: (() => {
        // Present the most important vulnerabilities first.
        const sorted = [...allVulnerabilities].sort((a: any, b: any) => {
          const diff = severityRank(b.Severity) - severityRank(a.Severity)
          if (diff !== 0) return diff
          return String(a.VulnerabilityID || '').localeCompare(
            String(b.VulnerabilityID || '')
          )
        })

        const list: Array<{
          severity: string
          id: string
          package: string
          title: string
        }> = []

        for (const v of sorted) {
          list.push({
            severity: v.Severity,
            id: v.VulnerabilityID,
            package: v.PkgName,
            title: v.Title || 'No description'
          })
        }

        return list
      })()
    }

    if (summary.critical > 0) {
      return {
        vulnerable: true,
        summary
      }
    }

    return { vulnerable: false, summary }
  }
}

// this uses the docker engine, but exposes only one env, the free one

/**
 * Resolves the effective (decrypted) file object for a compute asset or algorithm.
 * Handles the three ways a file object can arrive:
 *  1. plaintext file object (already has a `type`)
 *  2. encrypted file object (no `type`) -> decrypt it
 *  3. no file object, only `documentId` + `serviceId` -> resolve the DDO and decrypt `service.files`
 * Returns null if nothing could be resolved. Shared by the Docker provisioning path
 * and the compute pre-checks (initialize/start) so persistent-storage ACL validation
 * sees the same resolved object.
 */
export async function resolveComputeFileObject(
  item: ComputeAsset | ComputeAlgorithm
): Promise<BaseFileObject | null> {
  try {
    if (item.fileObject) {
      // plaintext: type is directly available and usable as-is (the caller's own declared file)
      if ((item.fileObject as BaseFileObject).type) {
        return item.fileObject as BaseFileObject
      }
      // encrypted, caller-supplied blob: decryptFilesObject self-guards - a replayed published
      // asset's files (carrying nftAddress/datatokenAddress) returns null, while a consumer's
      // own encrypted file reference is resolved.
      return await decryptFilesObject(item.fileObject)
    }
    // no file object: try documentId + serviceId (the only bindable path)
    const { documentId, serviceId } = item
    if (documentId && serviceId) {
      const ddo = await new FindDdoHandler(OceanNode.getInstance()).findAndFormatDdo(
        documentId
      )
      if (!ddo) {
        return null
      }
      const service = DDOManager.getDDOClass(ddo).getService(serviceId) as Service
      if (!service) {
        return null
      }
      // bound to this ddo+service: a blob belonging to another asset is refused.
      return await decryptFilesObject(service.files, ddo, service)
    }
    return null
  } catch (e) {
    CORE_LOGGER.error(`Unable to resolve compute file object: ${errorSummary(e)}`)
    return null
  }
}

/**
 * True when an algorithm names a code source (an inline `fileObject` or a `documentId`) that
 * `resolveComputeFileObject` could not resolve/decrypt/bind. Such a job can never run the
 * requested algorithm, so it must be rejected - at provisioning, and (to avoid locking escrow
 * for a job that cannot start) during initialize and the paid start pre-checks. Returns false
 * for rawcode algorithms (the code is inline) and image-only jobs (no source), which legitimately
 * have nothing to resolve.
 */
export function isSpecifiedAlgorithmUnresolvable(
  algorithm: ComputeAlgorithm,
  resolved: BaseFileObject | null
): boolean {
  if (algorithm?.meta?.rawcode && algorithm.meta.rawcode.length > 0) return false
  const hasSource = !!(algorithm?.fileObject || algorithm?.documentId)
  return hasSource && !resolved
}

export function getAlgorithmImage(algorithm: ComputeAlgorithm, jobId: string): string {
  if (!algorithm.meta || !algorithm.meta.container) {
    return null
  }
  if (algorithm.meta.container.dockerfile) {
    return jobId.toLowerCase() + '-image:latest'
  }
  let { image } = algorithm.meta.container
  if (algorithm.meta.container.checksum)
    image = image + '@' + algorithm.meta.container.checksum
  else if (algorithm.meta.container.tag)
    image = image + ':' + algorithm.meta.container.tag
  else image = image + ':latest'
  // console.log('Using image: ' + image)
  return image
}

export function checkManifestPlatform(
  manifestPlatform: any,
  envPlatform?: RunningPlatform
): boolean {
  if (!manifestPlatform || !envPlatform) return true // skips if not present
  if (envPlatform.architecture === 'amd64') envPlatform.architecture = 'x86_64' // x86_64 is compatible with amd64
  if (manifestPlatform.architecture === 'amd64') manifestPlatform.architecture = 'x86_64' // x86_64 is compatible with amd64

  if (
    envPlatform.architecture !== manifestPlatform.architecture ||
    envPlatform.os !== manifestPlatform.os
  )
    return false
  return true
}
