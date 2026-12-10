import type { AccessList } from './AccessList'
export type { PersistentStorageObject } from './fileObject.js'
export type PersistentStorageType = 'localfs' | 's3'

export interface PersistentStorageLocalFSOptions {
  folder: string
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
}

export interface PersistentStorageConfig {
  enabled: boolean
  type: PersistentStorageType
  accessLists: AccessList[]
  /** Unless true, bucket access lists are ignored: only the bucket owner can use a bucket. Default false. */
  allowBucketSharing?: boolean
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
