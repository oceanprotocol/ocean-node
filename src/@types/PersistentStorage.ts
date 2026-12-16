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
