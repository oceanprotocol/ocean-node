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
  objectKey: string
  accessKeyId: string
  secretAccessKey: string
  /** If true, use path-style addressing (e.g. endpoint/bucket/key). Required for some S3-compatible services (e.g. MinIO). Default false (virtual-host style, e.g. bucket.endpoint/key). */
  forcePathStyle?: boolean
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
 * Docker mount descriptor used by the Docker C2D engine.
 * Mirrors Dockerode `HostConfig.Mounts[]` item shape.
 */
export interface DockerMountObject {
  Type: 'bind'
  Source: string
  Target: string
  ReadOnly: boolean
}
