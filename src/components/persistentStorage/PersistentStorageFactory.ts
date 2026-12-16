import { P2PCommandResponse } from '../../@types/index.js'
import { isPersistentStorageType } from '../../@types/fileObject.js'
import type { AccessList } from '../../@types/AccessList.js'
import type {
  BucketMountMode,
  DockerMountObject,
  PersistentStorageObject
} from '../../@types/PersistentStorage.js'

import type { BucketRegistry, BucketRow } from '../database/BucketRegistry.js'
import { getAddress } from 'ethers'
import { OceanNode } from '../../OceanNode.js'
import { checkAddressOnAccessList } from '../../utils/accessList.js'

export class PersistentStorageAccessDeniedError extends Error {
  constructor(message = 'You are not allowed to access this bucket') {
    super(message)
    this.name = 'PersistentStorageAccessDeniedError'
  }
}

/**
 * Thrown when a write is refused because the bucket's kernel disk quota (or the host disk)
 * is full. The handler maps it to HTTP 507 (Insufficient Storage), never a 500.
 */
export class PersistentStorageQuotaExceededError extends Error {
  constructor(message = 'Bucket quota exceeded') {
    super(message)
    this.name = 'PersistentStorageQuotaExceededError'
  }
}

function normalizeWeb3Address(addr: string): string {
  try {
    return getAddress(addr)
  } catch {
    return (addr ?? '').toLowerCase()
  }
}

function parseBucketAccessListsJson(accessListJson: string): AccessList[] {
  try {
    const parsed = JSON.parse(accessListJson || '[]')
    return Array.isArray(parsed) ? (parsed as AccessList[]) : []
  } catch {
    return []
  }
}

export interface PersistentStorageFileInfo {
  bucketId: string
  name: string
  size: number
  lastModified: number
}

export type CreateBucketResult = {
  bucketId: string
  owner: string
  accessList: AccessList[]
  writeAccessList?: AccessList[]
  label?: string | null
}

/** Bucket metadata from registry (list APIs and internal filtering). */
export type PersistentStorageBucketRecord = {
  bucketId: string
  owner: string
  createdAt: number
  accessLists: AccessList[]
  writeAccessLists?: AccessList[]
  label?: string | null
}

export abstract class PersistentStorageFactory {
  private node: OceanNode
  private buckets: BucketRegistry

  constructor(node: OceanNode, buckets: BucketRegistry) {
    this.node = node
    this.buckets = buckets
  }

  /**
   * Validate a bucket id. Today localfs uses UUIDs, so enforce UUIDv4.
   * This is a security boundary because bucketId participates in filesystem paths.
   */
  public validateBucket(bucketId: string): void {
    // UUID v4: xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx
    const uuidV4 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    if (typeof bucketId !== 'string' || !uuidV4.test(bucketId)) {
      throw new Error('Invalid bucketId')
    }
  }

  /**
   * Eagerly initialize and validate the backend (e.g. verify S3 credentials + bucket reachability).
   * Called when the backend is (re)loaded so a bad configuration surfaces immediately instead of on
   * the first bucket operation. Backends that need no async setup (localfs validates in its
   * constructor) keep this no-op default; S3 overrides it with a HeadBucket probe.
   */
  public init(): Promise<void> {
    return Promise.resolve()
  }

  public abstract createNewBucket(
    accessList: AccessList[],
    owner: string,
    label?: string,
    writeAccessList?: AccessList[]
  ): Promise<CreateBucketResult>

  public abstract listFiles(
    bucketId: string,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo[]>

  public abstract uploadFile(
    bucketId: string,
    fileName: string,
    content: NodeJS.ReadableStream,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo>

  public abstract deleteFile(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<void>

  /**
   * Returns a file object that can be attached to compute jobs.
   * The concrete shape depends on the backend implementation.
   */
  public abstract getFileObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<PersistentStorageObject>

  /**
   * Returns a Docker mount descriptor for a specific bucket file.
   * This is used by the Docker C2D engine to mount the file into the job container.
   */
  public abstract getDockerMountObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<DockerMountObject>

  public abstract getDockerOutputMountObject(
    bucketId: string,
    consumerAddress: string
  ): Promise<DockerMountObject>

  /**
   * Returns a Docker mount descriptor for a WHOLE user-declared bucket. The target is derived
   * server-side to `/data/persistentStorage/<bucketId>/` (never caller-supplied); `mode`
   * selects read-only vs read-write. Used by the Docker engine for compute `buckets[]` and
   * service `buckets[]` mounts.
   */
  public abstract getDockerBucketMountObject(
    bucketId: string,
    consumerAddress: string,
    mode: BucketMountMode
  ): Promise<DockerMountObject>

  /**
   * Re-apply every bucket's node-defined kernel quota limit at startup / after a baseFolder
   * move (the DB row records the applied value + project id). No-op for backends without quota
   * support. The quota is node-defined (PERSISTENT_STORAGE_MAX_BUCKET_SIZE) in this phase —
   * bucket owners cannot set or change it.
   */
  public reconcileQuotas(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Returns a sha256 checksum of a bucket file's contents.
   * Used to compute algorithm file checksums for compute jobs that reference
   * persistent storage.
   */
  public abstract getFileChecksum(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<string>

  /**
   * Stat-like metadata for a bucket file. ACL is enforced only when
   * `consumerAddress` is provided (mirrors `getDockerMountObject`).
   */
  public abstract getFileInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<{ size: number; lastModified: number }>

  /**
   * Returns a readable stream of a bucket file's contents. ACL is enforced only
   * when `consumerAddress` is provided. Backs the NodePersistentStorage class.
   *
   * `offset` (default 0) starts the stream at that byte for partial/resume reads. The
   * download handler validates it against the file size (416 past EOF) before calling;
   * LocalFS does not re-check, so a future backend (e.g. S3) must map `offset` to its own
   * range request and reject an out-of-range value itself.
   */
  public abstract getReadableStream(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset?: number
  ): Promise<NodeJS.ReadableStream>

  /**
   * Returns a readable stream of a bucket file TOGETHER WITH the size and lastModified read from the
   * SAME open handle, so the download handler's Content-Length / Content-Range / Last-Modified
   * headers describe exactly the bytes streamed. Calling getFileInfo (a path stat) and
   * getReadableStream (an open fd) separately is a TOCTOU on a writable bucket: a concurrent
   * rw-mount writer can swap the file between the two, so the headers would describe a different
   * file than the body (C9). ACL is enforced when consumerAddress is provided; `offset` behaves as
   * in getReadableStream.
   *
   * Default implementation composes getFileInfo + getReadableStream — adequate for a backend with no
   * local descriptor to pin (e.g. S3). LocalFS overrides it to read size/mtime from the open fd so
   * the guarantee actually holds for the swap-prone localfs path.
   */
  async getReadableStreamWithInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<{ stream: NodeJS.ReadableStream; size: number; lastModified: number }> {
    const info = await this.getFileInfo(bucketId, fileName, consumerAddress)
    const stream = await this.getReadableStream(
      bucketId,
      fileName,
      consumerAddress,
      offset
    )
    return { stream, size: info.size, lastModified: info.lastModified }
  }

  // common functions
  async getBucketAccessList(bucketId: string): Promise<AccessList[]> {
    try {
      const row = await this.getBucket(bucketId)
      if (!row) {
        return []
      }
      return parseBucketAccessListsJson(row.accessListJson)
    } catch {
      return []
    }
  }

  async getBucket(bucketId: string): Promise<BucketRow | null> {
    try {
      const row = await this.dbGetBucket(bucketId)
      return row
    } catch {
      return null
    }
  }

  /**
   * Lists buckets for a given owner from the bucket registry (metadata only).
   * `owner` must already be normalized (e.g. checksummed `getAddress`).
   * Backends that need setup (e.g. localfs init) should override and call `super.listBuckets(owner)`.
   */
  async listBuckets(owner: string): Promise<PersistentStorageBucketRecord[]> {
    const rows = await this.dbListBucketsByOwner(owner)
    return rows.map((row) => ({
      bucketId: row.bucketId,
      owner: row.owner,
      createdAt: row.createdAt,
      accessLists: parseBucketAccessListsJson(row.accessListJson),
      writeAccessLists: parseBucketAccessListsJson(row.writeAccessListJson ?? '[]'),
      label: row.label ?? null
    }))
  }

  /**
   * Lists the owner's buckets that `consumer` may use: all of them for the owner, otherwise
   * only those whose read OR write access list includes the consumer (none when sharing is
   * disabled). Write implies read, so a write-only member still sees the bucket. Both
   * addresses must already be normalized (checksummed `getAddress`).
   */
  async listBucketsForConsumer(
    owner: string,
    consumer: string
  ): Promise<PersistentStorageBucketRecord[]> {
    const buckets = await this.listBuckets(owner)
    if (consumer === owner) {
      return buckets
    }
    if (!this.isBucketSharingAllowed()) {
      return []
    }
    // Buckets often share an access list; check each distinct (read+write) list only once.
    const checks = new Map<string, Promise<boolean>>()
    const allowed = await Promise.all(
      buckets.map((bucket) => {
        const lists = [...bucket.accessLists, ...(bucket.writeAccessLists ?? [])]
        const key = JSON.stringify(lists)
        if (!checks.has(key)) {
          checks.set(key, this.isAllowed(consumer, lists))
        }
        return checks.get(key)
      })
    )
    return buckets.filter((_, i) => allowed[i])
  }

  dbUpsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes: number | null = null,
    projectId: number | null = null,
    realBucketName: string | null = null
  ): Promise<void> {
    return this.buckets.upsertBucket(
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson,
      createdAt,
      label,
      maxSizeBytes,
      projectId,
      realBucketName
    )
  }

  dbGetBucket(bucketId: string): Promise<BucketRow | null> {
    return this.buckets.getBucket(bucketId)
  }

  dbListBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return this.buckets.listBucketsByOwner(owner)
  }

  dbListAllBuckets(): Promise<BucketRow[]> {
    return this.buckets.listAllBuckets()
  }

  dbGetMaxProjectId(): Promise<number> {
    return this.buckets.getMaxProjectId()
  }

  dbUpdateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    return this.buckets.updateBucketQuota(bucketId, owner, maxSizeBytes, projectId)
  }

  dbDeleteBucket(bucketId: string): Promise<boolean> {
    return this.buckets.deleteBucket(bucketId)
  }

  /**
   * Set (and enable) a hard per-bucket size quota, in bytes, on the backing store. Default: no-op —
   * localfs enforces the per-bucket size with a kernel project quota at create time, and the S3
   * `prefix` layout has no per-logical-bucket object to attach a quota to. The S3 `realBucket` layout
   * (Ceph RGW) overrides this to set the quota via the Admin Ops API. This is the seam a paid-storage
   * layer calls to apply a bucket's paid sizeGB.
   */
  public setBucketQuota(bucketId: string, maxSizeBytes: number): Promise<void> {
    return Promise.resolve()
  }

  /**
   * The node-defined per-bucket disk quota in bytes (PERSISTENT_STORAGE_MAX_BUCKET_SIZE).
   * Applied to every bucket at create time; bucket owners cannot set or change it in this
   * phase. 0 (or unset) = no quota applied.
   */
  public getPerBucketQuotaBytes(): number {
    const cfg = this.node.getConfig().persistentStorage as
      { maxBucketSizeBytes?: number } | undefined
    const max = cfg?.maxBucketSizeBytes
    return typeof max === 'number' && max > 0 ? Math.floor(max) : 0
  }

  /** Whether the node refuses to operate without hard quotas (PERSISTENT_STORAGE_QUOTA_ENFORCED). */
  public isQuotaEnforced(): boolean {
    const cfg = this.node.getConfig().persistentStorage as
      { quotaEnforced?: boolean } | undefined
    return cfg?.quotaEnforced === true
  }

  /**
   * Whether this backend can bound the host-disk footprint of a READ-WRITE whole-bucket mount — the
   * precondition for admitting an `rw` `buckets[]` mount into a compute job/service. An rw mount lets
   * the workload write bytes straight into the bucket, bypassing the upload API and the job's disk
   * accounting, so the node must have some mechanism to cap those bytes:
   *  - localfs bounds them with a kernel per-bucket disk quota (overridden there);
   *  - s3 bounds them with rclone streaming + a `vfs-cache-max-size` cap sized from the job disk
   *    quota (overridden there to `true`), so no kernel quota is needed.
   * The base default is `false` (fail-safe: an unknown backend cannot prove it bounds rw writes).
   */
  public canBoundRwMounts(): boolean {
    return false
  }

  /**
   * bucketIds the node could not bring under their kernel disk cap (quarantined): writes are
   * refused until they can be capped. Read by the compute engine's tick (C10) so it can stop a
   * RUNNING container still holding an rw mount of a now-quarantined bucket. Backends that do not
   * hard-cap (S3 stub) have none. Overridden by the localfs backend.
   */
  public getQuarantinedBuckets(): string[] {
    return []
  }

  dbUpdateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean> {
    return this.buckets.updateBucketLabel(bucketId, owner, label)
  }

  dbUpdateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean> {
    return this.buckets.updateBucketAccessLists(
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson
    )
  }

  isAllowed(
    consumerAddress: string,
    accessLists: AccessList[],
    throwOnError = false
  ): Promise<boolean> {
    return checkAddressOnAccessList(consumerAddress, accessLists, this.node, throwOnError)
  }

  /** Whether bucket access lists are honoured (off by default). When off, only the bucket owner can use a bucket. */
  public isBucketSharingAllowed(): boolean {
    return this.node.getConfig().persistentStorage?.allowBucketSharing === true
  }

  /**
   * Throws {@link PersistentStorageAccessDeniedError} unless the consumer may access the bucket
   * in the requested `mode`:
   *  - the **owner** may always read and write;
   *  - with sharing enabled, a consumer on the **write** access list may read AND write (rw);
   *  - a consumer on the **read** access list may read only (`mode: 'ro'`, the default), and is
   *    denied a write/`rw` request;
   *  - with sharing disabled, only the owner may access the bucket.
   * Read paths (list/download/checksum/info, ro mounts, input file mounts) pass `'ro'`; write
   * paths (upload/delete, output bucket, rw mounts) pass `'rw'`.
   */
  public async assertConsumerAllowedForBucket(
    consumerAddress: string,
    bucketId: string,
    mode: BucketMountMode = 'ro',
    // When true, a transient on-chain ACL lookup failure propagates (as a non-AccessDenied error)
    // rather than being collapsed into access-denied. The running-time bucket re-check (C10) passes
    // true so an RPC blip does not look like a revocation and stop a healthy workload; admission
    // callers keep the default false (fail-closed: deny on error).
    throwOnError = false
  ): Promise<void> {
    const bucket = await this.getBucket(bucketId)
    if (!bucket) {
      throw new PersistentStorageAccessDeniedError()
    }
    if (normalizeWeb3Address(consumerAddress) === normalizeWeb3Address(bucket.owner)) {
      return // owner: full read + write
    }
    if (!this.isBucketSharingAllowed()) {
      throw new PersistentStorageAccessDeniedError()
    }
    const readLists = parseBucketAccessListsJson(bucket.accessListJson)
    const writeLists = parseBucketAccessListsJson(bucket.writeAccessListJson ?? '[]')
    if (mode === 'rw') {
      // write access only — a read-only member cannot write/mount rw
      if (!(await this.isAllowed(consumerAddress, writeLists, throwOnError))) {
        throw new PersistentStorageAccessDeniedError(
          'You are not allowed to write to this bucket'
        )
      }
      return
    }
    // read access: a member of EITHER list may read (write implies read)
    if (
      (await this.isAllowed(consumerAddress, readLists, throwOnError)) ||
      (await this.isAllowed(consumerAddress, writeLists, throwOnError))
    ) {
      return
    }
    throw new PersistentStorageAccessDeniedError()
  }

  public async updateBucketLabel(
    bucketId: string,
    label: string | null | undefined,
    owner: string
  ): Promise<string | null> {
    this.validateBucket(bucketId)
    const bucket = await this.getBucket(bucketId)
    if (!bucket) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
    if (normalizeWeb3Address(owner) !== normalizeWeb3Address(bucket.owner)) {
      throw new PersistentStorageAccessDeniedError()
    }
    // Omitted label leaves the name unchanged (PATCH semantics); null/'' clears it.
    if (label === undefined) {
      return bucket.label ?? null
    }
    const normalized = label && label.trim() ? label.trim() : null
    const updated = await this.dbUpdateBucketLabel(
      bucketId,
      normalizeWeb3Address(bucket.owner),
      normalized
    )
    if (!updated) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
    return normalized
  }

  /**
   * Owner-only: replace a bucket's read and/or write access lists after creation. PATCH semantics —
   * an omitted list is left unchanged; an empty array clears it. A non-empty resulting list requires
   * bucket sharing to be enabled (same rule as creation), evaluated on the MERGED lists so you cannot
   * keep a non-empty list while leaving sharing off. Throws PersistentStorageAccessDeniedError when
   * the caller is not the owner; throws with 'sharing is disabled' when a non-empty list is set while
   * sharing is off. Returns the resulting lists.
   */
  public async updateBucketAccessLists(
    bucketId: string,
    accessLists: AccessList[] | undefined,
    writeAccessLists: AccessList[] | undefined,
    owner: string
  ): Promise<{ accessLists: AccessList[]; writeAccessLists: AccessList[] }> {
    this.validateBucket(bucketId)
    const bucket = await this.getBucket(bucketId)
    if (!bucket) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
    if (normalizeWeb3Address(owner) !== normalizeWeb3Address(bucket.owner)) {
      throw new PersistentStorageAccessDeniedError()
    }
    const nextRead = accessLists ?? parseBucketAccessListsJson(bucket.accessListJson)
    const nextWrite =
      writeAccessLists ?? parseBucketAccessListsJson(bucket.writeAccessListJson ?? '[]')
    if ((nextRead.length > 0 || nextWrite.length > 0) && !this.isBucketSharingAllowed()) {
      throw new Error(
        'Bucket sharing is disabled on this node: "accessLists" and "writeAccessLists" must be empty'
      )
    }
    const updated = await this.dbUpdateBucketAccessLists(
      bucketId,
      normalizeWeb3Address(bucket.owner),
      JSON.stringify(nextRead),
      JSON.stringify(nextWrite)
    )
    if (!updated) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
    return { accessLists: nextRead, writeAccessLists: nextWrite }
  }
}

/**
 * When a compute dataset or algorithm uses a node persistent-storage file (localfs backend),
 * ensure the consumer is on the bucket ACL before proceeding.
 */
export async function ensureConsumerAllowedForPersistentStorageLocalfsFileObject(
  node: OceanNode,
  consumerAddress: string,
  fileObject: unknown
): Promise<P2PCommandResponse | null> {
  if (fileObject === null || fileObject === undefined || typeof fileObject !== 'object') {
    return null
  }
  const fo = fileObject as { type?: string; bucketId?: unknown }
  if (!isPersistentStorageType(fo.type)) {
    return null
  }
  if (typeof fo.bucketId !== 'string' || fo.bucketId.length === 0) {
    return {
      stream: null,
      status: {
        httpStatus: 400,
        error: 'Persistent storage file object is missing a valid bucketId'
      }
    }
  }
  const cfg = node.getConfig().persistentStorage
  if (!cfg?.enabled || cfg.type !== 'localfs') {
    return {
      stream: null,
      status: {
        httpStatus: 400,
        error:
          'This compute job references node persistent storage (localfs), which is not enabled or not configured as localfs on this node'
      }
    }
  }
  const storage = node.getPersistentStorage()
  if (!storage) {
    return {
      stream: null,
      status: {
        httpStatus: 400,
        error:
          'This compute job references node persistent storage but persistent storage is not available on this node'
      }
    }
  }
  try {
    await storage.assertConsumerAllowedForBucket(consumerAddress, fo.bucketId)
  } catch (e) {
    if (e instanceof PersistentStorageAccessDeniedError) {
      return {
        stream: null,
        status: { httpStatus: 403, error: e.message }
      }
    }
    throw e
  }
  return null
}
