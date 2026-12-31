import { Readable } from 'stream'
import { ValidateParams } from '../components/httpRoutes/validateCommands.js'
import { P2PCommandResponse } from './OceanNode'
import { DDO } from '@oceanprotocol/ddo-js'
import type {
  ComputeAsset,
  ComputeAlgorithm,
  ComputeResourceRequest,
  DBComputeJobMetadata
} from './C2D/C2D.js'
import { FileObjectType, StorageObject, EncryptMethod } from './fileObject'
import type { AccessList } from './AccessList.js'
import type { BucketMount } from './PersistentStorage.js'
export interface Command {
  command: string // command name
  node?: string // if not present it means current node
  authorization?: string
  caller?: string | string[] // added by our node for rate limiting
  stream?: Readable | null // commands may have an extra stream, after body. IE: Encrypt file
}

export interface GetP2PPeerCommand extends Command {
  peerId: string
}
export interface FindPeerCommand extends Command {
  peerId: string
  timeout?: string
}

export interface GetP2PPeersCommand extends Command {}
export interface GetP2PNetworkStatsCommand extends Command {}

// Live per-node resource snapshot. No params.
export interface GetNodeMetricsCommand extends Command {}

// Hourly per-node resource history. Both bounds optional; accept epoch ms (number/string) or an
// ISO-8601 date string. Default range is the last retention window (~6 months) up to now.
export interface GetNodeMetricsHistoryCommand extends Command {
  startTime?: number | string
  stopTime?: number | string
}

export interface GetAccessListCommand extends Command {
  chainId: number
  contractAddress: string
}

export interface SearchAccessListCommand extends Command {
  wallet: string
  chainId?: number
}

export interface SignedCommand extends Command {
  nonce: string
  signature: string
  address: string
}

export interface AdminCollectFeesHandlerResponse {
  tx: string
  message: string
}

export interface DownloadURLCommand extends Command {
  fileObject: any
  aes_encrypted_key?: string // if not present it means download without encryption
}

export interface DownloadCommand extends Command {
  fileIndex: number
  documentId: string
  serviceId: string
  transferTxId: string
  nonce: string
  consumerAddress: string
  signature: string
  aes_encrypted_key?: string // if not present it means download without encryption
  policyServer?: any // object to pass to policy server
  userData?: Record<string, any>
}

export interface FileInfoCommand extends Command {
  type?: FileObjectType
  did?: string
  serviceId?: string
  fileIndex?: number
  file?: StorageObject
  checksum?: boolean
  // required only for nodePersistentStorage files, to gate on the bucket ACL
  consumerAddress?: string
}
// group these 2
export interface DDOCommand extends Command {
  id: string
}
export interface GetDdoCommand extends DDOCommand {}
export interface FindDDOCommand extends DDOCommand {
  force?: boolean
}
// this one gets the raw ddo
// https://github.com/oceanprotocol/ocean-node/issues/47
export interface ValidateDDOCommand extends Command {
  ddo: DDO
  publisherAddress?: string
  nonce?: string
  signature?: string
  message?: string
  policyServer?: any // object to pass to policy server
}

export interface StatusCommand extends Command {
  detailed?: boolean
  // OJ-03 (plan §14.1): optional client-chosen random challenge. When present, the node answers
  // with `signedChallenge` (its libp2p-identity-key signature over the domain-separated digest),
  // proving it controls the key the peerId commits to. Backward compatible: omitted ⇒ no change.
  clientChallenge?: string
}
export interface DetailedStatusCommand extends StatusCommand {}
export interface EchoCommand extends Command {}

export interface QueryCommand extends Command {
  query: Record<string, any>
  maxResultsPerPage?: number
  pageNumber?: number
}

// A numeric range filter. Bounds are given as strings or numbers so uint256 values
// (which overflow JS `number`) can be passed losslessly; they are compared with BigInt.
export interface RangeFilter {
  min?: string | number // inclusive lower bound (>=)
  max?: string | number // inclusive upper bound (<=)
  gt?: string | number // exclusive lower bound (>)
  lt?: string | number // exclusive upper bound (<)
}

export interface GetEscrowEventsCommand extends Command {
  chainId?: number
  eventType?: string
  payer?: string
  payee?: string
  token?: string
  jobId?: string
  txId?: string
  // additional equality filters
  provider?: string
  contract?: string
  reclaimable?: boolean
  // range filters keyed by record field, e.g. { block: { min, max }, subsidyAmount: { min } }
  ranges?: Record<string, RangeFilter>
  offset?: number
  size?: number
}

export interface GetSubsidyEventsCommand extends Command {
  chainId?: number
  eventType?: string
  // the subsidy-provider contract address that emitted the event
  provider?: string
  payer?: string
  // filter on the event's `node` field (node/payee address). NOT named `node`: the base
  // `Command.node` is the destination peerId used for P2P/directCommand routing, so a `node`
  // filter here would be consumed as a routing target instead of reaching the handler.
  nodeAddress?: string
  token?: string
  lockId?: string
  txId?: string
  // range filters keyed by record field, e.g. { block: { min, max }, amount: { min } }
  ranges?: Record<string, RangeFilter>
  offset?: number
  size?: number
}

export interface GetSubsidyProvidersCommand extends Command {
  chainId?: number
  // the subsidy-provider contract address
  address?: string
  // 'both' | 'refund' | 'prepaid'
  mode?: string
  // 'rolling-window' | 'one-time'
  kind?: string
  offset?: number
  size?: number
}

export interface ReindexCommand extends Command {
  txId: string
  chainId: number
  eventIndex?: number
}

export interface DecryptDDOCommand extends Command {
  decrypterAddress: string
  chainId: number
  transactionId?: string
  dataNftAddress?: string
  encryptedDocument?: string
  flags?: number
  documentHash?: string
  nonce: string
  signature: string
}

export interface EncryptCommand extends Command {
  nonce: string
  consumerAddress: string
  signature: string
  blob: string
  encoding?: string
  encryptionType?: EncryptMethod.AES | EncryptMethod.ECIES
  policyServer?: any // object to pass to policy server
}

export interface EncryptFileCommand extends Command {
  nonce: string
  consumerAddress: string
  signature: string
  encryptionType?: EncryptMethod.AES | EncryptMethod.ECIES
  files?: StorageObject
  rawData?: Buffer
  policyServer?: any // object to pass to policy server
}

export interface NonceCommand extends Command {
  address: string // consumer address
}

export interface GetFeesCommand extends Command {
  ddoId: string
  serviceId: string
  consumerAddress?: string
  validUntil?: number // this allows a user to request a fee that is valid only for a limited period of time, less than service.timeout
  policyServer?: any // object to pass to policyServer
}
// admin commands
export interface AdminStopNodeCommand extends SignedCommand {}
export interface AdminSetMaintenanceCommand extends SignedCommand {
  enabled: boolean
}
export interface AdminStopJobCommand extends SignedCommand {
  jobId: string // composite format: "<clusterHash>-<actualJobId>"
}
export interface AdminReindexTxCommand extends SignedCommand {
  chainId: number
  txId: string
}

export interface AdminCollectFeesCommand extends SignedCommand {
  tokenAddress: string
  chainId: number
  tokenAmount?: number
  destinationAddress: string
}

export interface AdminReindexChainCommand extends SignedCommand {
  chainId: number
  block?: number
}

export interface AdminFetchConfigCommand extends SignedCommand {}

export interface AdminPushConfigCommand extends SignedCommand {
  config: Record<string, any>
}

export interface AdminGetLogsCommand extends SignedCommand {
  logId?: string
  startTime?: string
  endTime?: string
  maxLogs?: number
  moduleName?: string
  level?: string
  page?: number
}
/* eslint-disable no-unused-vars */
export enum IndexingCommand {
  STOP_THREAD = 'STOP_THREAD',
  START_THREAD = 'START_THREAD'
}
export interface StartStopIndexingCommand extends SignedCommand {
  chainId?: number
  action: IndexingCommand
}

export interface ICommandHandler {
  handle(command: Command): Promise<P2PCommandResponse>
  verifyParamsAndRateLimits(task: Command): Promise<P2PCommandResponse>
}

export interface IValidateCommandHandler extends ICommandHandler {
  validate(command: Command): ValidateParams
}

export interface IValidateAdminCommandHandler extends ICommandHandler {
  validate(command: SignedCommand): Promise<ValidateParams>
}

export interface ComputeGetEnvironmentsCommand extends Command {
  chainId?: number
}

export interface ComputePayment {
  chainId: number
  token: string
  resources?: ComputeResourceRequest[] // only used in initializeCompute
}
export interface ComputeInitializeCommand extends Command {
  datasets: ComputeAsset[]
  algorithm: ComputeAlgorithm
  environment: string
  payment: ComputePayment
  consumerAddress: string
  signature?: string
  maxJobDuration: number
  policyServer?: any // object to pass to policy server
  queueMaxWaitTime?: number // max time in seconds a job can wait in the queue before being started
  encryptedDockerRegistryAuth?: string
  output?: string // this is always an ECIES encrypted string, that decodes to ComputeOutput interface
}

export interface FreeComputeStartCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  environment: string
  algorithm: ComputeAlgorithm
  datasets?: ComputeAsset[]
  output?: string // this is always an ECIES encrypted string, that decodes to ComputeOutput interface
  outputBucketId?: string
  // Whole persistent-storage buckets to bind-mount into the job container, each at the
  // server-derived path /data/persistentStorage/<bucketId>/ in the chosen mode (default 'ro').
  buckets?: BucketMount[]
  resources?: ComputeResourceRequest[]
  maxJobDuration?: number
  policyServer?: any // object to pass to policy server
  metadata?: DBComputeJobMetadata
  additionalViewers?: string[] // addresses of additional addresses that can get results
  queueMaxWaitTime?: number // max time in seconds a job can wait in the queue before being started
  encryptedDockerRegistryAuth?: string
  // Optional user-supplied Subsidy Provider contract addresses for the request chain. undefined =
  // use the node config; [] = no providers; non-empty = use ONLY these (ignoring node config).
  // Ignored for free compute (no escrow claim). See resolveUserSubsidyProviders.
  subsidyProviders?: string[]
}
export interface PaidComputeStartCommand extends FreeComputeStartCommand {
  payment: ComputePayment
}

export interface ComputeStopCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  jobId: string
  agreementId?: string
}

export interface ComputeGetResultCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  jobId: string
  index: number
  offset?: number
}
export interface ComputeGetStreamableLogsCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  jobId: string
}

export interface ComputeGetStatusCommand extends Command {
  consumerAddress?: string
  jobId?: string
  agreementId?: string
  // Runtime metrics (runtimeMetrics) on the returned jobs, honored ONLY for the authenticated
  // owner (consumerAddress + signature/nonce, or an authorization token).
  // undefined (default) ⇒ attached when the caller carries owner credentials, silently omitted
  // otherwise (an unauthenticated status call behaves exactly as it always did);
  // true ⇒ explicitly required: missing/invalid credentials answer 400/401 instead;
  // false ⇒ never attached.
  includeMetrics?: boolean
  nonce?: string
  signature?: string
}

export interface ValidateChainId {
  validation: boolean
  networkRpc: string
}
/* eslint-disable no-unused-vars */
export enum CommandStatus {
  DELIVERED = 'DELIVERED', // command was delivered successfully
  PENDING = 'PENDING', // command is pending excution or still running
  FAILURE = 'FAILURE', // command execution failed
  SUCCESS = 'SUCCESS' // command execution succeeded
}
export interface JobStatus {
  command: string
  timestamp: string
  jobId: string
  status: CommandStatus
  hash: string
}

export interface PolicyServerPassthroughCommand extends Command {
  policyServerPassthrough?: any
}

export interface PolicyServerInitializeCommand extends Command {
  documentId?: string
  serviceId?: string
  consumerAddress?: string
  policyServer?: any
  nonce?: string
  signature?: string
}

export interface CreateAuthTokenCommand extends Command {
  address: string
  signature: string
  validUntil?: number | null
}

export interface GetJobsCommand extends Command {
  environments?: string[]
  fromTimestamp?: string
  consumerAddrs?: string[]
  runningJobs?: boolean
}

export interface PersistentStorageCreateBucketCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  accessLists: AccessList[]
  // Optional WRITE access list. Members here may mount the bucket rw and upload/delete; members
  // of `accessLists` only get read/ro. The owner always has full access. Requires bucket sharing
  // to be enabled. Set at create time (like `accessLists`).
  writeAccessLists?: AccessList[]
  label?: string
  // Paid mode (packs configured): the pack to purchase at creation. REQUIRED in paid mode — a bucket
  // cannot be created without a valid escrow payment. `packId` identifies the pack within the
  // (chainId, feeToken) group. Ignored in free mode. The caller must first authorize the escrow
  // amount from persistentStorageInitializePayment.
  chainId?: number
  feeToken?: string
  packId?: string
  // Resolved subsidy-provider addresses for this chain (see DBComputeJobPayment).
  subsidyProviders?: string[]
  // Optional client-generated idempotency key (a UUIDv4), used as the bucketId. Makes create safe to
  // retry after a lost response: a second create with the same key returns the existing bucket's
  // state instead of creating a new bucket and charging again. Because the client chose the id, it
  // knows the bucketId even if the first response never arrived, and can also finish a half-paid
  // bucket via `.../:bucketId/pay`. Omitted ⇒ the node generates a random bucketId (not retry-safe).
  idempotencyKey?: string
}

// Returns the escrow authorization the caller must set up (and the amount) to buy a pack — for a NEW
// bucket (omit bucketId) or to renew/upgrade an existing one (give bucketId). Read-only; charges nothing.
export interface PersistentStorageInitializePaymentCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  // Omit for a create-time quote; give the existing bucket to quote a renewal/upgrade.
  bucketId?: string
  // The pack to quote.
  chainId: number
  feeToken: string
  packId: string
}

// Renew or upgrade an existing paid bucket: escrow createLock -> claim -> extend expiresAt. The pack
// may be the same or LARGER than the bucket's current size (downgrades are rejected).
export interface PersistentStoragePayBucketCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  // The pack to renew/upgrade with.
  chainId: number
  feeToken: string
  packId: string
  // Resolved subsidy-provider addresses for this bucket's chain (see DBComputeJobPayment).
  subsidyProviders?: string[]
}

// Lists the storage packs this node offers (per chain + token). No payment; public read.
export interface PersistentStorageListPacksCommand extends Command {
  // Optional filter: only packs on this chain.
  chainId?: number
}

export interface PersistentStorageUpdateBucketCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  label?: string
  // Owner-only: replace the bucket's READ access lists (members may read / mount ro). Omitted =
  // unchanged; [] clears sharing. A non-empty list requires bucket sharing to be enabled.
  accessLists?: AccessList[]
  // Owner-only: replace the bucket's WRITE access lists (members may upload/delete / mount rw; write
  // implies read). Omitted = unchanged; [] clears it. A non-empty list requires sharing enabled.
  writeAccessLists?: AccessList[]
}

export interface PersistentStorageGetBucketsCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  owner: string
}

export interface PersistentStorageListFilesCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
}

export interface PersistentStorageUploadFileCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  fileName: string
}

export interface PersistentStorageGetFileObjectCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  fileName: string
}

export interface PersistentStorageDeleteFileCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  fileName: string
}

export interface PersistentStorageDownloadFileCommand extends Command {
  consumerAddress: string
  signature: string
  nonce: string
  bucketId: string
  fileName: string
  // Optional start offset for partial/resume downloads. When > 0 the node streams the file
  // from this byte and answers 206 (HTTP) / partial headers (P2P). Omitted or 0 ⇒ full body.
  offset?: number
}

// ── Service On Demand ─────────────────────────────────────────────────

export interface ServiceGetTemplatesCommand extends Command {
  chainId?: number
}

// A port the service exposes. `hostPort` omitted ⇒ the node auto-allocates one from the
// daemon's hostPortRange (legacy behaviour). `hostPort` set ⇒ pin that specific host port;
// it must fall inside hostPortRange and be free, else the command is rejected.
export interface ServicePortRequest {
  containerPort: number // 1..65535
  hostPort?: number // 1..65535; omitted = auto-allocate
}

export interface ServiceStartCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  environment: string // required: the envId to run the service on (from GET_COMPUTE_ENVIRONMENTS)
  // Image spec — exactly one of tag/checksum/dockerfile. `image` is always required.
  image: string // base image name (or build label when dockerfile is set)
  tag?: string // pull by name:tag
  checksum?: string // pull by digest: "sha256:<64 hex>"
  dockerfile?: string // build from inline Dockerfile; requires allowImageBuild on the env
  additionalDockerFiles?: Record<string, string> // extra files in the build context
  dockerCmd?: string[] // exact container command (Docker exec-form CMD override; no shell)
  dockerEntrypoint?: string[] // container ENTRYPOINT override
  exposedPorts?: number[] // container ports to forward (auto host ports) — legacy; prefer `ports`
  // Preferred port spec: container→host pairs with optional pinned host port. When present it
  // supersedes `exposedPorts` (a warning is logged if both are sent).
  ports?: ServicePortRequest[]
  secureTls?: number[] // container ports served over HTTPS
  resources?: ComputeResourceRequest[]
  duration: number // seconds; capped by serviceOnDemand.maxDurationSeconds
  userData?: string // ECIES-encrypted (to the node's public key) JSON object → the container's env-var map
  metadata?: DBComputeJobMetadata // optional user-defined labels for the service; node-opaque, ≤1 KB
  outputBucketId?: string // persistent-storage bucket bind-mounted at /data/outputs
  // Whole persistent-storage buckets to bind-mount into the service container, each at the
  // server-derived path /data/persistentStorage/<bucketId>/ in the chosen mode (default 'ro').
  // Carried over unchanged across SERVICE_RESTART.
  buckets?: BucketMount[]
  payment: { chainId: number; token: string }
  // Optional user-supplied Subsidy Provider contract addresses for payment.chainId. undefined =
  // use the node config; [] = no providers; non-empty = use ONLY these. See
  // resolveUserSubsidyProviders.
  subsidyProviders?: string[]
}

export interface ServiceStopCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId: string
  // give up the rest of the paid window so the reservation is freed (no refund, no restart)
  release?: boolean
}

export interface ServiceGetStreamableLogsCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId: string
  // Optional lower time bound for the returned logs: either a Unix timestamp in seconds
  // (e.g. "1735689600"), or a relative duration counted back from now (e.g. "30s", "45m",
  // "2h", "7d"). Omit to get the full history since container start, then follow live.
  since?: string
}

export interface ServiceGetResultCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId: string
  // One of the service's outputArchives (see SERVICE_GET_STATUS) ...
  index?: number
  offset?: number // resume a download of that archive from this byte
  // ... or a zip of the running container's /data/outputs, streamed as it is read (not
  // resumable; files the service is writing at that moment may come out partial).
  live?: boolean
}

export interface ServiceGetStatusCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId?: string
  // Runtime metrics (runtimeMetrics) on the returned services. Included BY DEFAULT — safe
  // because this command is already authenticated + owner-scoped. Pass false to opt out.
  includeMetrics?: boolean
}

// Node-wide service listing (SERVICE_LIST), shaped like GetJobsCommand. Authenticated
// like every other service command (consumerAddress + signature/token), but NOT
// owner-scoped: it returns every consumer's services. Default (no filters): only the
// services currently holding a resource reservation.
export interface GetServicesCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  // filter to ONE specific status (any ServiceStatusNumber, incl. Expired); takes
  // precedence over includeAllStatuses
  status?: number
  // return services in EVERY status instead of only the resource-holding set
  includeAllStatuses?: boolean
  // only services created at/after this moment: ISO date string, or a Unix timestamp
  // (seconds or milliseconds) as a string
  fromTimestamp?: string
  updatedSince?: string
}

// Restart is ATOMIC — all-old or all-new, never a mix of new params over the stored job:
//
//  • REUSE mode  — the request carries NONE of the container params below. The service
//    restarts on exactly its stored spec (image, userData, dockerCmd, dockerEntrypoint).
//  • RESPEC mode — the request carries ANY container param. The container is rebuilt
//    entirely from the request: `image` becomes REQUIRED and exactly one of
//    tag/checksum/dockerfile applies (validated like SERVICE_START). userData/dockerCmd/
//    dockerEntrypoint are taken as-sent; any omitted here is empty/unset — it is NOT
//    pulled from the stored job. This is what makes mixing impossible: a request that
//    changes only userData still has to re-supply the full image spec.
//
// Requiring `image` whenever any container param is present is the discriminator between
// the two modes, so there is no way to ride a new userData/cmd on top of the old image.
export interface ServiceRestartCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId: string
  // NOTE: there is intentionally no `buckets` / `outputBucketId` here. Persistent-storage
  // mounts are fixed at SERVICE_START and cannot be changed on restart; the stored
  // ServiceJob.buckets/outputBucketId are carried over to the new container unchanged.
  // Image spec (RESPEC mode). `image` is required as soon as any container param is sent;
  // provide at most one of tag/checksum/dockerfile.
  image?: string // base image name (or build label when dockerfile is set)
  tag?: string // pull by name:tag
  checksum?: string // pull by digest: "sha256:<64 hex>"
  dockerfile?: string // build from inline Dockerfile; requires allowImageBuild on the env
  additionalDockerFiles?: Record<string, string> // extra files in the build context
  userData?: string // ECIES-encrypted (to the node's public key) JSON → container env-var map
  dockerCmd?: string[] // exact container command (Docker exec-form CMD override; no shell)
  dockerEntrypoint?: string[] // container ENTRYPOINT override
  secureTls?: number[] // not a container param; replaces the stored list when present
  // NOT a container param — independent of the REUSE/RESPEC discriminator above and never
  // triggers RESPEC mode. When present it REPLACES the stored metadata; when omitted the
  // original metadata is kept untouched.
  metadata?: DBComputeJobMetadata
  // Port spec. Like `metadata`, independent of REUSE/RESPEC: present ⇒ change the service's
  // ports (validated + reserved up front; rejected without touching the running service if a
  // requested host port is unavailable); omitted ⇒ keep the current ports. Only `ports` is
  // accepted here — restart intentionally does NOT read the legacy `exposedPorts` field (it was
  // ignored before this feature, so honouring it now would be a breaking change for clients that
  // echo a start body into a restart).
  ports?: ServicePortRequest[]
  // When true, the persistent /tmp/cache_bucket cache volume is DELETED before the new
  // container is created, so the service comes back with a fresh, empty cache. Default false
  // (the cache is re-attached with its data intact). This is the recovery path for a service
  // whose cache filled up — under a disk hard-cap a full cache surfaces as an in-container
  // ENOSPC with no DiskQuotaExceeded stop, so the automatic disk-quota wipe never fires.
  // Independent of REUSE/RESPEC and of hard-cap state.
  wipeCache?: boolean
}

export interface ServiceExtendCommand extends Command {
  consumerAddress: string
  nonce: string
  signature: string
  serviceId: string
  additionalDuration: number
  payment: { chainId: number; token: string }
  // Optional user-supplied Subsidy Provider contract addresses for payment.chainId. undefined =
  // use the node config; [] = no providers; non-empty = use ONLY these. See
  // resolveUserSubsidyProviders.
  subsidyProviders?: string[]
}
