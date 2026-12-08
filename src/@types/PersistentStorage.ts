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
 * Docker mount descriptor used by the Docker C2D engine.
 * Mirrors Dockerode `HostConfig.Mounts[]` item shape.
 */
export interface DockerMountObject {
  Type: 'bind'
  Source: string
  Target: string
  ReadOnly: boolean
}
