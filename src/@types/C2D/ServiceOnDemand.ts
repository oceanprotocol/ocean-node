import type {
  DBComputeJobPayment,
  DBComputeJobMetadata,
  ComputeResourceRequestWithPrice,
  ContainerMetricsSnapshot
} from './C2D.js'
import type { BucketMount } from '../PersistentStorage.js'
/**
 * One allowed way to spread the recommended VRAM over identical GPUs of ONE type on ONE host.
 * `gpuCount` is exactly what gets booked and used (TP width, TEP width, or one-model-per-card placement).
 */
export interface GpuLayout {
  gpuCount: number // integer >= 1; layouts strictly ascending by gpuCount
  // VRAM each GPU must have for this layout, decimal GB, including headroom (compile peaks, replicated KV).
  // REQUIRED when gpuCount > 1. FORBIDDEN when gpuCount === 1: that one GPU must hold `recommended`.
  vramPerGpu?: number
}

// A template's resource recommendation. Advisory only: the node does NOT gate SERVICE_START
// on it — choosing an environment (and the exact resources to request) is the client's job.
// There is no `min`: environment minima, granularity and constraints are what the node enforces.
export type TemplateResourceRequirement =
  | { id: 'cpu'; recommended: number; unit: 'cores'; description?: string } // recommended >= 0
  | { id: 'ram' | 'disk'; recommended: number; unit: 'GB'; description?: string } // decimal GB, >= 0
  | {
      kind: 'discrete'
      type: 'gpu'
      recommended: number // > 0. TOTAL VRAM, decimal GB: the headline. normally the smallest layout total (authoring convention).
      unit: 'GB'
      gpuCountEnv?: string // userConfigurableEnvVars key forcing exact GPU width; never an envVars key
      layouts: GpuLayout[] // mandatory; runtime schema requires nonempty
      description?: string // human prose, never parsed
    }
export interface UserConfigurableEnvVar {
  key: string // env var name, passed in userData
  validation?: string // optional regex; validated at SERVICE_START time
  sensitive?: boolean // advisory hint for clients/UI (e.g. mask on input). The node receives ALL userData ECIES-encrypted, so this does not change node-side storage.
  required?: boolean // advisory hint: the app cannot do its job without it (e.g. HF_TOKEN for a gated model). Not enforced node-side.
}

// How an entry presents itself. Absent means 'service' — every template published before this field.
// 'bundle' and 'curated' are both built on a parent `service`; 'curated' is a hand-picked model
// template (fixed model + fixed serve args, no user command/model override, e.g. a vLLM-served model).
export type ServiceTemplateKind = 'service' | 'bundle' | 'curated'

// Closed set so catalogue buckets stay consistent across nodes.
// Pinned: prettier 2 collapses this union onto one line, prettier 3 keeps the leading pipes,
// and CI resolves a different one than a local install does — so the two never agree on it.
// prettier-ignore
export type ServiceTemplateCategory =
  | 'image'
  | 'video'
  | 'llm'
  | 'serving'
  | 'notebook'
  | 'embeddings'
  | 'app'
  | 'other'

// One thing a bundle pre-downloads. Display metadata only: the template's own
// `command`/`commandFile` does the fetching, and nothing here is verified node-side.
export interface TemplateIncludedItem {
  name: string
  kind: 'model' | 'workflow' | 'customnode' | 'other'
  sizeGb?: number // download size — drives the "N models, X GB" line and setup-time hints
  repoId?: string // Hugging Face repo id, when the item is a plain HF repo
  url?: string // direct download URL for anything that isn't a plain HF repo
}

export interface ServiceTemplateWorkflow {
  id: string // [A-Za-z0-9_.-]+ — becomes a filename and a ?template= value
  name: string
  description?: string
  file?: string // path relative to the templates dir; inlined into `graph` at load time
  graph?: unknown // the workflow JSON itself
}

export interface ServiceTemplate {
  id: string // [a-z0-9][a-z0-9_-]{0,63}
  name?: string
  description?: string
  // ── Catalogue metadata — advisory, never affects how the container runs ──
  kind?: ServiceTemplateKind // default 'service'
  service?: string // bundle/curated only: id of the service template this is a variant of
  outcome?: string // bundle/curated only: the one concrete thing this gets done
  category?: ServiceTemplateCategory
  includes?: TemplateIncludedItem[] // bundles only: manifest of what the command downloads
  unlisted?: boolean // true: left out of the catalogue listing, still reachable by a direct link
  order?: number // catalogue position, lowest first; entries without one follow, in node order
  // Image specification — exactly one of (tag | checksum | dockerfile) must be set:
  image: string // base image name
  tag?: string // e.g. "latest" — mutually exclusive with checksum/dockerfile
  checksum?: string // digest: "sha256:<64 hex>" — mutually exclusive with tag/dockerfile
  dockerfile?: string // inline Dockerfile content — triggers build; mutually exclusive with tag/checksum
  additionalDockerFiles?: Record<string, string> // filename → content; only valid with dockerfile
  exposedPorts: number[]
  secureTls?: number[] // HTTP ports clients should request over HTTPS; a subset of exposedPorts
  envVars?: Record<string, string> // fixed env vars — operator-set, never returned to callers
  userConfigurableEnvVars?: UserConfigurableEnvVar[]
  command?: string[] // Docker CMD override; ${KEY} expanded from userData
  // path relative to the templates dir; inlined into command[0] at load time and dropped
  // (mutually exclusive with `command`)
  commandFile?: string
  entrypoint?: string[] // Docker ENTRYPOINT override
  // The ONLY resource declaration (at most one entry per cpu/ram/disk/gpu). Absent GPU entry =
  // no template GPU demand. Never checked at SERVICE_START; clients use it to pick an env.
  recommendedResources?: TemplateResourceRequirement[]
  workflows?: ServiceTemplateWorkflow[] // client-selectable graphs; no operator secrets, so public
}

// ── Public / sanitized types ──────────────────────────────────────────

// Safe to return in API responses: envVars values are stripped (keys only). Choosing a
// matching compute environment is the client's responsibility (see GET_COMPUTE_ENVIRONMENTS).
export interface ServiceTemplatePublic extends Omit<ServiceTemplate, 'envVars'> {
  envVarKeys?: string[] // keys of envVars only, never values
}

// ── Operational config (per Docker daemon, not global) ────────────────

// Service duration cap applied when a daemon carries no `serviceOnDemand` block, or one
// that omits `maxDurationSeconds`. Single source of truth for the config schema's default,
// the SERVICE_START / SERVICE_EXTEND checks and the `maxServiceDuration` every compute
// environment advertises — those three must never disagree.
export const DEFAULT_SERVICE_MAX_DURATION_SECONDS = 86400 // 24 h

// Daemon-level service floor when `serviceOnDemand` omits `minDurationSeconds`. Zero means
// "no daemon floor", so an environment's own minServiceDuration (which itself falls back to
// minJobDuration) is what applies — keeping an unconfigured node billing exactly as before.
export const DEFAULT_SERVICE_MIN_DURATION_SECONDS = 0

// Hard ceiling on how long a Dockerfile image build may run before it is aborted. This is a
// SEPARATE budget from a job/service's full runtime duration: a build is only meant to take a
// few minutes, so a short cap limits how long an untrusted, user-supplied Dockerfile can keep
// the daemon busy. Always capped by the job/service maxDuration so it can never exceed it.
export const DEFAULT_BUILD_TIMEOUT_SECONDS = 300 // 5 min

// Max number of ports a single SERVICE_START / SERVICE_RESTART may declare (via `ports` or the
// legacy `exposedPorts`). Bounds the host-port range a single request can consume and the size
// of the validation work. Advertised to clients as `maxPortsPerService` on each environment's
// serviceOnDemand block. Single source of truth for the request validators and that field.
export const MAX_SERVICE_PORTS = 64

// Default host-port range used when a daemon's `serviceOnDemand` block omits `hostPortRange`.
// MUST be the single source of truth: the range the start/restart handlers reserve a pinned
// port within, the range they auto-allocate from, AND the range advertised by
// getComputeEnvironments must all agree — otherwise the discovery block would advertise a range
// the handler does not actually enforce. `[30000, 32767]` is the IANA ephemeral/dynamic range
// and is clear of the ports the node itself binds (HTTP 8000, P2P 9000-9005, DB 5432/9200).
export const DEFAULT_SERVICE_HOST_PORT_RANGE: [number, number] = [30000, 32767]

// Container path of the per-service persistent cache. Backed by a Docker named volume
// (ocean-svc-cache-<serviceId>) that survives container recreation across restarts, so a
// service (e.g. a model server) does not re-download its weights every restart. Counted
// against the rented `disk` resource (it is an RW volume, already sized by the disk-quota
// code) and deleted only when the reservation expires. Mounted RW. Operators can disable
// it per environment via the `serviceCache` feature flag.
export const SERVICE_CACHE_PATH = '/tmp/cache_bucket'

export interface ServiceOnDemandConfig {
  enabled: boolean
  nodeHost: string // host (or IP) clients use to reach forwarded service ports; e.g. 'localhost'
  letsEncryptAcmePath?: string // host path of an acme.json (Traefik format) with a cert for nodeHost
  hostPortRange?: [number, number] // e.g. [30000, 32767]; specific to this daemon's host
  minDurationSeconds?: number // default: DEFAULT_SERVICE_MIN_DURATION_SECONDS (no daemon floor)
  maxDurationSeconds?: number // default: DEFAULT_SERVICE_MAX_DURATION_SECONDS (24 h)
  allowImageBuild?: boolean // default: false — gates Dockerfile-based services per daemon
  buildTimeoutSeconds?: number // max image-build runtime; unset → runtime default (DEFAULT_BUILD_TIMEOUT_SECONDS)
}

/**
 * Whether a service can actually serve requests, as opposed to merely having a running container.
 */
export type ServiceReadinessState =
  | 'waiting' // not answering as expected yet — the normal warm-up window
  | 'ready' // answered the engine's readiness request
  | 'failing' // it WAS ready and stopped answering
  | 'unknown' // answered only with an auth challenge, which says nothing about the workload behind it

export interface ServiceReadiness {
  state: ServiceReadinessState
  engine: string // which profile decided this ('vllm'), so a client can say what was checked
  readySince?: number // Unix ms of the first successful check of THIS container
  lastCheckedAt?: number // Unix ms
  consecutiveFailures?: number
  httpStatus?: number // last response status (absent when the connection itself failed)
  lastError?: string // owner-only: stripped from SERVICE_LIST
  probedUrl?: string // owner-only: which candidate address answered (diagnostics)
}

/**
 * Live progress of the image pull, aggregated from the Docker daemon's own per-layer byte
 * counts.
 */
export interface ServiceImagePullProgress {
  phase: 'downloading' | 'extracting' | 'complete'
  downloadedBytes: number
  totalBytes: number
  percent: number
  layersTotal: number
  layersDone: number
  updatedAt: number // Unix ms
}

/**
 * How much of its model a recognized engine has downloaded, read from the container's own cache.
 */
export interface ServiceModelDownload {
  modelId?: string // the repo being fetched, when it is a Hub id
  downloadedBytes: number
  totalBytes?: number
  percent?: number
  filesComplete: number
  filesInFlight: number // the hub fetches files in parallel, so only the aggregate is meaningful
  filesTotal?: number // from the download manifest
  updatedAt: number // Unix ms
}

// One zip of /data/outputs, taken right before a container of the service was removed. A
// service without an output bucket gets one per container it ran, downloadable through
// SERVICE_GET_RESULT until expiresAt + the environment's storageExpiry.
export interface ServiceOutputArchive {
  index: number
  filename: string // e.g. outputs-0.zip, under <storage>/services/<serviceId>/
  filesize: number // bytes
  createdAt: number // Unix ms timestamp
  containerId: string // container it was taken from — a retried teardown must not archive it twice
}

// Docker deletes a container's logs together with the container, so each service container's
// stdout/stderr is saved before it is removed. That keeps the logs readable through
// SERVICE_GET_STREAMABLE_LOGS after a stop or expiry, until expiresAt + storageExpiry.
export interface ServiceLogArchive {
  index: number
  filename: string // e.g. logs-0.log, under <storage>/services/<serviceId>/
  filesize: number // bytes
  createdAt: number // Unix ms timestamp
  containerId: string // container it was taken from — a retried teardown must not save it twice
  // Recorded so the owner can tell a trimmed log from a complete one. A lower bound for a log
  // longer than SERVICE_LOGS_TAIL_ENTRIES entries, since Docker sends no more than that.
  droppedBytes?: number
  // The read timed out before the log ended, so the newest output may be missing.
  cutShort?: boolean
}

export interface ServiceEndpoint {
  containerPort: number
  hostPort: number
  url: string // e.g. "http://<nodeHost>:31042"; "https://…" when `tls`
  tls?: boolean
}

/* eslint-disable no-unused-vars */
export enum ServiceStatusNumber {
  Starting = 10, // DB record created by the start handler; awaits background processing
  PullImage = 11, // pulling pre-built image from registry
  PullImageFailed = 12,
  BuildImage = 13, // building from Dockerfile
  BuildImageFailed = 14,
  VulnerableImage = 15, // Trivy scan found critical vulnerabilities
  Locking = 20, // escrow createLock in progress (funds locked, not yet claimed)
  Claiming = 30, // payment phase: claimLock on success, or cancelLock if the image step failed
  Running = 40,
  Restarting = 45, // SERVICE_RESTART accepted; teardown + re-pull/build + new container in progress
  Stopping = 50,
  Stopped = 70,
  Expired = 75,
  DiskQuotaExceeded = 76, // stopped after exceeding disk; reservation remains restartable
  Error = 99
}
/* eslint-enable no-unused-vars */

export const ServiceStatusText: Record<ServiceStatusNumber, string> = {
  [ServiceStatusNumber.Starting]: 'Starting',
  [ServiceStatusNumber.PullImage]: 'PullImage',
  [ServiceStatusNumber.PullImageFailed]: 'PullImageFailed',
  [ServiceStatusNumber.BuildImage]: 'BuildImage',
  [ServiceStatusNumber.BuildImageFailed]: 'BuildImageFailed',
  [ServiceStatusNumber.VulnerableImage]: 'VulnerableImage',
  [ServiceStatusNumber.Locking]: 'Locking',
  [ServiceStatusNumber.Claiming]: 'Claiming',
  [ServiceStatusNumber.Running]: 'Running',
  [ServiceStatusNumber.Restarting]: 'Restarting',
  [ServiceStatusNumber.Stopping]: 'Stopping',
  [ServiceStatusNumber.Stopped]: 'Stopped',
  [ServiceStatusNumber.Expired]: 'Expired',
  [ServiceStatusNumber.DiskQuotaExceeded]: 'DiskQuotaExceeded',
  [ServiceStatusNumber.Error]: 'Error'
}

// Both states keep the paid reservation and allow restart/edit until expiresAt.
export const SERVICE_STOPPED_STATUSES: readonly ServiceStatusNumber[] = [
  ServiceStatusNumber.Stopped,
  ServiceStatusNumber.DiskQuotaExceeded
]

export function isStoppedLike(status: ServiceStatusNumber): boolean {
  return SERVICE_STOPPED_STATUSES.includes(status)
}

// Statuses of a service job that is mid-start/restart and owned by an exclusive
// lifecycle operation. Single source of truth for getPendingServiceStarts (DB query) and
// the pipeline's staleness guard — the two MUST agree or a job can be picked up and then
// ignored (or vice versa). Restarting is included so a job orphaned by a crash
// mid-restart is recovered at boot exactly like a crash mid-start.
export const SERVICE_START_PENDING_STATUSES: readonly ServiceStatusNumber[] = [
  ServiceStatusNumber.Starting,
  ServiceStatusNumber.Locking,
  ServiceStatusNumber.PullImage,
  ServiceStatusNumber.BuildImage,
  ServiceStatusNumber.Claiming,
  ServiceStatusNumber.Restarting
]

export interface ServiceJob {
  serviceId: string // unique id for a running service — distinct from a compute jobId
  clusterHash: string
  environment: string // envId the service runs on — used for shared resource accounting + pricing
  owner: string // consumerAddress
  image: string
  tag?: string
  checksum?: string
  dockerfile?: string // inline Dockerfile (when built); kept so restart can rebuild
  additionalDockerFiles?: Record<string, string> // extra build-context files (only with dockerfile)
  dockerCmd?: string[] // container CMD override
  dockerEntrypoint?: string[] // container ENTRYPOINT override
  containerImage: string // resolved final reference used by Docker (image:tag, image@digest, or built name)
  containerId: string
  networkId: string // per-service Docker network id
  status: ServiceStatusNumber
  statusText: string
  // Internal pending disk-stop reason: retry failed teardown without ending the reservation.
  terminationReason?: ServiceStatusNumber.DiskQuotaExceeded
  dateCreated: string // ISO timestamp
  updatedAt?: number
  expiresAt: number // Unix ms timestamp
  duration: number // requested seconds
  exposedPorts: number[]
  // Pinned host ports the caller requested, keyed by containerPort (string). Only the entries
  // the caller pinned appear here; auto-allocated ports are absent. Absent/undefined ⇒ fully
  // auto (pre-feature shape). Drives host-port reservation at start/restart.
  requestedHostPorts?: Record<string, number>
  endpoints: ServiceEndpoint[]
  secureTls?: number[] // container ports served over HTTPS
  userData?: string // ECIES(node key) string sent by the client; stored as-is, decrypted only at start/restart; never returned
  // Arbitrary, node-opaque user labels (≤1 KB when JSON-stringified). Set at SERVICE_START,
  // optionally replaced at SERVICE_RESTART. Returned only to the owner via toPublicServiceJob
  // (SERVICE_GET_STATUS is authenticated + owner-scoped) and stripped from the node-wide
  // SERVICE_LIST (toListedServiceJob). Shares the DBComputeJob.metadata type; note the
  // compute equivalent is readable by anyone holding the jobId, whereas this is owner-only.
  metadata?: DBComputeJobMetadata
  outputBucketId?: string // persistent-storage bucket bind-mounted at /data/outputs
  // User-declared whole-bucket mounts (RO or RW) at /data/persistentStorage/<bucketId>/.
  // Set once at SERVICE_START and IMMUTABLE thereafter: SERVICE_RESTART has no buckets field and
  // carries this set over to the new container unchanged (no add/remove/mode change).
  buckets?: BucketMount[]
  // Archives of /data/outputs, only for services without an outputBucketId.
  outputArchives?: ServiceOutputArchive[]
  // Kept for services with an outputBucketId too: the bucket holds only /data/outputs. Only the
  // newest SERVICE_LOGS_MAX_FILES, so restarts can't pile them up.
  logArchives?: ServiceLogArchive[]
  // Internal, only while a restart is in flight: the stopped old container, kept until its
  // /data/outputs has been carried over into the new one (orphan recovery archives and
  // removes it if the node dies before that). Never returned to clients.
  previousContainerId?: string
  // True when the service's writable areas are hard-capped by filesystem quota (container root
  // via HostConfig.StorageOpt AND the /tmp/cache_bucket volume via DriverOpts size), so the
  // du/df disk monitor is turned OFF for it. Set only after the container + capped cache volume
  // were created and the caps actually took (not stripped by a fallback). Persisted so the
  // monitor re-reads it after a restart/reboot. Absent/false ⇒ the sampling monitor enforces.
  diskHardCapped?: boolean
  resources: ComputeResourceRequestWithPrice[]
  payment: DBComputeJobPayment // initial start payment
  extendPayments?: DBComputeJobPayment[] // one entry per successful SERVICE_EXTEND
  // Best-effort Docker/NVML runtime metrics sampled while the service container runs.
  // DB-only: stripped from every public response by toPublicServiceJob / toListedServiceJob.
  runtimeMetrics?: ContainerMetricsSnapshot
  // Whether the workload can serve requests yet, for engines the node recognizes. Absent otherwise,
  // which clients read as "not reported" and fall back to treating Running as usable.
  readiness?: ServiceReadiness
  // Image pull byte progress, written while the job is in PullImage.
  imagePull?: ServiceImagePullProgress
  // Model-weight download progress, sampled from the container's cache while it warms up.
  modelDownload?: ServiceModelDownload
}
