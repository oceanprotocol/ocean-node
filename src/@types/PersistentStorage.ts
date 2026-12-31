import type { AccessList } from './AccessList'
export type { PersistentStorageObject } from './fileObject.js'
export type PersistentStorageType = 'localfs' | 's3'

export interface PersistentStorageLocalFSOptions {
  folder: string
}

/** Mount mode for a user-declared bucket mount. */
export type BucketMountMode = 'ro' | 'rw'

/**
 * A whole-bucket mount a caller declares on compute-start / service-start.
 * The mount target is NOT user-supplied: it is always derived server-side to
 * `/data/persistentStorage/<bucketId>/`. See docs/persistentStorage.md.
 */
export interface BucketMount {
  bucketId: string
  mode?: BucketMountMode // defaults to 'ro' when omitted
}

export interface PersistentStorageS3Options {
  endpoint: string
  region?: string
  /** The real S3 bucket all persistent-storage buckets live in. Each logical bucketId is a key prefix inside it. */
  bucket: string
  /**
   * Optional key prefix inside `bucket`. All objects for a logical bucket are stored under
   * `<objectKey>/buckets/<bucketId>/<fileName>` (the prefix is trimmed of surrounding slashes;
   * empty/omitted means the keys start at `buckets/<bucketId>/<fileName>`).
   */
  objectKey?: string
  accessKeyId: string
  secretAccessKey: string
  /** If true, use path-style addressing (e.g. endpoint/bucket/key). Required for some S3-compatible services (e.g. MinIO). Default false (virtual-host style, e.g. bucket.endpoint/key). */
  forcePathStyle?: boolean
  /**
   * Docker volume-plugin driver name used to mount S3 buckets into compute jobs/services (Phase 3),
   * i.e. the name `docker volume create -d <name>` uses — the install `--alias`. Defaults to
   * `rclone` (we document installing `rclone/docker-volume-rclone` with `--alias rclone`). At startup
   * the node requires this plugin to be installed+enabled, else it refuses to enable S3 persistent
   * storage. Detection is an exact name match tolerating only the arch `:tag` suffix, so a non-alias
   * install must set this to the exact name `docker plugin ls` reports (the default `rclone` matches
   * only an `--alias rclone` install).
   */
  volumePlugin?: string
  /**
   * Fallback cap for the volume-plugin (rclone) read+write VFS cache on writable compute mounts,
   * as an rclone size string (e.g. `"2G"`, `"500M"`). Used only when a job/service has no disk
   * reservation to size the cap from; when a reservation exists the C2D engine overrides this with
   * that per-job quota. Omitted means no fallback cap (the cache is then bounded only by host disk).
   */
  vfsCacheMaxSize?: string
  /**
   * Backend layout.
   * - `'prefix'` (default): every logical bucket shares the one real `bucket`, keyed by a
   *   `<objectKey>/buckets/<bucketId>/` prefix. Per-bucket size is NOT hard-enforced by the node
   *   (a remote-side quota, if any, applies to the whole shared bucket).
   * - `'realBucket'` (**Ceph RGW only**): one real S3 bucket per logical bucket, named
   *   `<realBucketPrefix><bucketId>`, with a hard per-bucket quota set through the RGW Admin Ops API.
   *   Requires `adminAccessKeyId`, `adminSecretAccessKey` and `bucketOwnerUid`. On AWS/MinIO/etc. the
   *   quota call will not work, so this mode is unsupported there — keep `'prefix'`.
   */
  mode?: 'prefix' | 'realBucket'
  /** RGW Admin Ops base endpoint. Defaults to `endpoint`. Only used in `'realBucket'` mode. */
  adminEndpoint?: string
  /** URL path segment of the RGW Admin Ops API. Defaults to `'admin'`. */
  adminPath?: string
  /** RGW admin user access key (caps `buckets=write`). Required for `'realBucket'` mode. */
  adminAccessKeyId?: string
  /** RGW admin user secret key. Required for `'realBucket'` mode. */
  adminSecretAccessKey?: string
  /**
   * RGW user id (uid) that owns the data buckets (the `accessKeyId` user's uid). Required for
   * `'realBucket'` mode: the Admin Ops quota call is scoped to this uid + bucket.
   */
  bucketOwnerUid?: string
  /**
   * Name prefix for the per-logical-bucket real buckets in `'realBucket'` mode. Default `'on-ps-'`.
   * Must keep the full name (`<prefix><bucketId>`, bucketId is a 36-char UUID) DNS-compliant and
   * ≤ 63 chars, i.e. the prefix must be lowercase, ≤ 26 chars.
   */
  realBucketPrefix?: string
}

// Paid-bucket PACKS. When `pricing` is absent (or lists no packs) the node runs in FREE mode and
// every bucket is free and permanent (the pre-payment behaviour, unchanged). When packs are
// configured the node runs in PAID mode: a bucket must be paid for at creation (escrow STORAGE lock,
// claimed), renewals/upgrades extend its validity, and the expiry sweep deletes it after
// `deleteGraceDays` past expiry.

/**
 * One purchasable storage pack: a fixed bundle of size + duration + price. The pack's `sizeGB`
 * becomes the bucket's hard size limit; `durationDays` is added to the bucket's validity on each
 * purchase/renewal; `price` is the whole amount charged in the owning group's `feeToken` (operator
 * set — not necessarily linear in size).
 */
export interface StoragePack {
  /** Stable id a client references to purchase/renew (unique within its chain+token group). */
  id: string
  /** Hard size limit of the bucket, in GB. */
  sizeGB: number
  /** Validity added per purchase/renewal, in days. */
  durationDays: number
  /**
   * Whole pack price in `feeToken` human units (fractional allowed). `0` means a FREE pack:
   * the bucket is created/renewed with no escrow payment (useful on its own for a free tier, or
   * combined with `accessList` to give free storage to a specific group).
   */
  price: number
  /**
   * Optional access gate. When set (non-empty), only an address holding a token in one of these
   * on-chain access-list contracts may purchase/renew this pack — the same {@link AccessList}
   * model used for bucket sharing, compute environments and authorized decrypters. Omitted/empty
   * means the pack is public. Lets an operator offer, e.g., a cheaper (or free) pack to internal
   * employees alongside a public pack of the same size. Enforced authoritatively by the node on
   * create/pay; clients may also preflight it (advisory). Membership is resolved on-chain.
   */
  accessList?: AccessList[]
}

/** The packs offered for one payment token on one chain. */
export interface StoragePackGroup {
  /** Payment token address on the chain (e.g. OCEAN/USDC). */
  feeToken: string
  packs: StoragePack[]
}

/**
 * Paid-bucket pricing as operator-defined **packs**, configured the same way as compute env `fees`:
 * keyed by chainId -> a list of per-token pack groups. Absent (or no packs) => free mode.
 */
export interface PersistentStoragePricing {
  /** Per-chain pack groups: `{ [chainId]: [{ feeToken, packs: [...] }] }`. */
  packs: { [chainId: string]: StoragePackGroup[] }
  /** Grace period (days) after expiry during which the bucket is read-only before deletion. Default 7. */
  deleteGraceDays?: number
  /** Max total validity (days) a bucket's expiry may be extended to ahead of now. Default 365. */
  maxValidityDays?: number
}

export interface PersistentStorageConfig {
  enabled: boolean
  type: PersistentStorageType
  accessLists: AccessList[]
  /** Unless true, bucket access lists are ignored: only the bucket owner can use a bucket. Default false. */
  allowBucketSharing?: boolean
  /**
   * When true, the node refuses to start unless kernel-enforced per-bucket disk quotas
   * (XFS/ext4 project quotas) are available on the localfs backend folder. When false
   * (default), the node warns and falls back to soft `du` accounting if quotas are
   * unavailable. See PERSISTENT_STORAGE_QUOTA_ENFORCED.
   */
  quotaEnforced?: boolean
  /**
   * Node-defined per-bucket disk quota in bytes, applied to EVERY bucket at create time
   * (and reconciled at startup). Bucket owners cannot set or change it in this phase.
   * 0/undefined means no quota is applied. See PERSISTENT_STORAGE_MAX_BUCKET_SIZE.
   */
  maxBucketSizeBytes?: number
  /**
   * Maximum buckets a single owner may hold. 0 (default) = unlimited. Bounds row/inode growth from
   * repeated createBucket calls (notably unpaid buckets in paid mode, which are only reclaimed
   * after the grace window). Applies in both free and paid mode.
   */
  maxBucketsPerOwner?: number
  /** Optional paid-bucket billing. Absent/zero price => free mode. See {@link PersistentStoragePricing}. */
  pricing?: PersistentStoragePricing
  options: PersistentStorageLocalFSOptions | PersistentStorageS3Options
}

/**
 * Volume-driver config for a `Type: 'volume'` {@link DockerMountObject}. Mirrors the Dockerode
 * `Mount.VolumeOptions.DriverConfig` shape: `Name` is the Docker volume plugin (e.g. the rclone
 * plugin / its alias) and `Options` are the driver options (for rclone, the `-o` key/values).
 */
export interface DockerVolumeDriverConfig {
  Name: string
  Options?: Record<string, string>
}

/**
 * Docker mount descriptor used by the Docker C2D engine.
 * Mirrors a Dockerode `HostConfig.Mounts[]` item.
 *
 * - `Type: 'bind'` — a host path (`Source`) bind-mounted in (localfs backend).
 * - `Type: 'volume'` — a Docker named volume backed by a volume plugin. `VolumeOptions.DriverConfig`
 *   carries the plugin + its options; the C2D engine creates a per-job/service volume from it
 *   (assigning the actual `Source` name) and removes it on cleanup (S3 backend).
 */
export interface DockerMountObject {
  Type: 'bind' | 'volume'
  Source: string
  Target: string
  ReadOnly: boolean
  VolumeOptions?: { DriverConfig: DockerVolumeDriverConfig }
}
