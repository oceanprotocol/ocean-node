import { P2PCommandResponse } from '../../@types/index.js'
import { isPersistentStorageType } from '../../@types/fileObject.js'
import type { AccessList } from '../../@types/AccessList.js'
import type {
  BucketMountMode,
  DockerMountObject,
  PersistentStorageObject,
  PersistentStoragePricing,
  StoragePack
} from '../../@types/PersistentStorage.js'

import type { BucketRegistry, BucketRow } from '../database/BucketRegistry.js'
import { getAddress } from 'ethers'
import { OceanNode } from '../../OceanNode.js'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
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

/**
 * Thrown by createNewBucket when the bucket id it was asked to create ALREADY EXISTS in the registry
 * (the conflict-safe reservation insert did not insert). It never overwrites or deletes the existing
 * row — the caller rolls back only storage THIS request exclusively created and surfaces HTTP 409.
 */
export class BucketIdConflictError extends Error {
  constructor(bucketId: string) {
    super(`Bucket id ${bucketId} already exists`)
    this.name = 'BucketIdConflictError'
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
  sizeGB?: number | null
  expiresAt?: number | null
}

/** Bucket metadata from registry (list APIs and internal filtering). */
export type PersistentStorageBucketRecord = {
  bucketId: string
  owner: string
  createdAt: number
  accessLists: AccessList[]
  writeAccessLists?: AccessList[]
  label?: string | null
  sizeGB?: number | null
  expiresAt?: number | null
}

/** One escrow settlement for a paid bucket, appended to the bucket's payment ledger. */
export type BucketPaymentRecord = {
  chainId: number
  token: string
  lockTx: string
  claimTx: string
  cancelTx: string
  cost: number
  /** The pack purchased in this settlement (id within the chain+token group). */
  packId: string
  /** Validity (days) this pack grants; added to the bucket's expiresAt when credited. */
  durationDays: number
  /**
   * The purchased pack size (GB) recorded at intent time. Recovery of a claimed-but-uncredited
   * payment reads the size to apply from HERE — the owner-bound record of what was actually paid
   * for — rather than re-resolving `packId` against live config, which could have been edited
   * (pack removed, or its id reused for a different size) between the claim and the recovery.
   * Optional: absent on records written before this field existed (recovery falls back to
   * re-resolving the pack for those).
   */
  sizeGB?: number
  paidAt: number // Unix ms
  subsidyProviders?: string[]
  // Tri-state, tracking whether this record's `durationDays` have been applied to the bucket's
  // expiresAt: `true` = applied; `false` = NOT yet applied (set at intent creation, flipped to
  // true only when the validity write succeeds); `undefined` = a legacy record written before
  // this field existed, whose validity was applied in the same single write and so must be
  // treated as already credited. A record that is claimed (claimTx set, cancelTx unset) with
  // `credited === false` is a payment whose funds moved but whose validity bump did not persist
  // (crash/DB-outage between the two writes); the pay() retry path completes it (idempotently)
  // rather than charging again. The strict `=== false` check is what keeps legacy records from
  // being re-credited.
  credited?: boolean
}

/**
 * Usability of a bucket under the node's current (free or paid) mode:
 * - `nonbilled`: free mode, or a legacy/unpriced bucket — full access (pre-feature behaviour).
 * - `active`: paid mode, paid and inside the validity window — full access.
 * - `readonly`: paid mode, past expiry but inside the grace window — reads only, no writes.
 * - `unpaid`: paid mode, a pending bucket whose first payment has not been credited yet (the
 *   transient create-time state before the escrow claim, or a crash-abandoned create) — no WRITES
 *   until paid; reclaimed by the sweep if never completed.
 * - `expired`: paid mode, past expiry + grace — awaiting deletion by the sweep.
 * Only WRITE access (upload / delete / rw + output mounts) is gated, via assertBucketWritable;
 * reads stay open through the grace window so an owner can retrieve data before paying again.
 */
export type BucketUsability = 'nonbilled' | 'active' | 'readonly' | 'unpaid' | 'expired'

export class PersistentStoragePaymentRequiredError extends Error {
  constructor(message = 'This bucket requires a valid payment') {
    super(message)
    this.name = 'PersistentStoragePaymentRequiredError'
  }
}

const DEFAULT_DELETE_GRACE_DAYS = 7
const DEFAULT_MAX_VALIDITY_DAYS = 365

export abstract class PersistentStorageFactory {
  private node: OceanNode
  private buckets: BucketRegistry
  // When this backend was built for a CANDIDATE config (admin pushConfig prepare path), the config
  // snapshot it must read POLICY from — quota size, quota enforcement, pricing, sharing. The live
  // config is still the PREVIOUS one until the candidate is activated, so a pre-publish reconcile
  // that read the live config would apply the OUTGOING quotas, not the proposed ones. Undefined on a
  // normally-constructed (live) backend, which then reads the live config dynamically. After
  // activation the live config equals this snapshot, so a retained override never diverges from live.
  // Only POLICY reads use it; backend options (folder / S3 endpoint+creds) are snapshotted by the
  // subclasses. See createPersistentStorage / OceanNode.preparePersistentStorage.
  private readonly configOverride?: OceanNodeConfig

  constructor(
    node: OceanNode,
    buckets: BucketRegistry,
    configOverride?: OceanNodeConfig
  ) {
    this.node = node
    this.buckets = buckets
    this.configOverride = configOverride
  }

  /**
   * The `persistentStorage` config section this backend reads policy from: the CANDIDATE snapshot
   * when the backend was built for a pushConfig prepare, otherwise the live config. Binding quota /
   * enforcement / pricing / sharing reads to the candidate is what lets the pre-publish reconcile
   * apply the PROPOSED policy instead of the outgoing one.
   */
  private psConfig(): OceanNodeConfig['persistentStorage'] {
    return (this.configOverride ?? this.node.getConfig()).persistentStorage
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
    writeAccessList?: AccessList[],
    sizeGB?: number | null,
    // Optional caller-chosen bucket id (a UUIDv4), for idempotent create. Omitted ⇒ a random id.
    bucketId?: string
  ): Promise<CreateBucketResult>

  /**
   * Permanently remove a bucket and all its backing data from the storage backend, then
   * delete its registry row. Used by the expired-bucket sweep. Idempotent: a missing bucket
   * is not an error.
   */
  public abstract deleteBucket(bucketId: string): Promise<boolean>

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
      label: row.label ?? null,
      sizeGB: row.sizeGB ?? null,
      expiresAt: row.expiresAt ?? null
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
    realBucketName: string | null = null,
    sizeGB: number | null = null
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
      realBucketName,
      sizeGB
    )
  }

  /**
   * Conflict-safe reservation insert: inserts the row only if bucketId is absent, returns true when
   * it inserted and false when a row already existed (NEVER overwriting it). Used by createNewBucket
   * so a (cross-process) id collision cannot clobber another tenant's ACLs. Falls back to upsertBucket
   * for a registry that predates insertBucketIfAbsent — safe only in single-process test setups, where
   * the per-bucket lock + absence-check already serialize creates; every real backend implements it.
   */
  async dbInsertBucketIfAbsent(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes: number | null = null,
    projectId: number | null = null,
    realBucketName: string | null = null,
    sizeGB: number | null = null
  ): Promise<boolean> {
    if (this.buckets.insertBucketIfAbsent) {
      return this.buckets.insertBucketIfAbsent(
        bucketId,
        owner,
        accessListJson,
        writeAccessListJson,
        createdAt,
        label,
        maxSizeBytes,
        projectId,
        realBucketName,
        sizeGB
      )
    }
    await this.buckets.upsertBucket(
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson,
      createdAt,
      label,
      maxSizeBytes,
      projectId,
      realBucketName,
      sizeGB
    )
    return true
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
    const cfg = this.psConfig() as { maxBucketSizeBytes?: number } | undefined
    const max = cfg?.maxBucketSizeBytes
    return typeof max === 'number' && max > 0 ? Math.floor(max) : 0
  }

  /**
   * Whether the node assigns a hard per-bucket disk cap to at least some buckets, so quota-dependent
   * features (rw bucket mounts, the enforced-startup guarantee) are in effect. True when either a
   * node-wide flat quota (PERSISTENT_STORAGE_MAX_BUCKET_SIZE) is configured, OR the node runs in paid
   * mode — where each sized bucket's cap is derived from its paid `sizeGB`. Note this is a node-level
   * predicate: in paid mode a specific legacy (unsized) bucket may still be uncapped, which the
   * per-bucket apply/mount paths check individually.
   */
  public hasPerBucketQuota(): boolean {
    return this.getPerBucketQuotaBytes() > 0 || this.isPaidMode()
  }

  /**
   * Whether THIS bucket would receive a kernel-enforced hard disk cap on this node — i.e. an rw
   * mount of it can be bounded. A node-wide flat quota caps every bucket; otherwise, in paid mode,
   * the cap comes from the bucket's paid `sizeGB`, so an unsized (legacy) bucket is NOT cappable.
   * Used pre-escrow to reject an uncappable rw mount before any payment is claimed.
   */
  public async bucketIsHardCappable(bucketId: string): Promise<boolean> {
    if (this.getPerBucketQuotaBytes() > 0) return true
    if (!this.isPaidMode()) return false
    const row = await this.getBucket(bucketId)
    return !!row && typeof row.sizeGB === 'number' && row.sizeGB > 0
  }

  /** Whether the node refuses to operate without hard quotas (PERSISTENT_STORAGE_QUOTA_ENFORCED). */
  public isQuotaEnforced(): boolean {
    const cfg = this.psConfig() as { quotaEnforced?: boolean } | undefined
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

  dbUpdateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null,
    sizeGB?: number | null
  ): Promise<boolean> {
    return this.buckets.updateBucketBilling(
      bucketId,
      owner,
      expiresAt,
      paymentJson,
      sizeGB
    )
  }

  dbListExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    return this.buckets.listExpiredBuckets(cutoffMs)
  }

  dbListUnpaidBuckets(createdBeforeSeconds: number): Promise<BucketRow[]> {
    // In pay-at-create mode a bucket row is persisted only transiently (expiresAt NULL) while its
    // first escrow claim is in flight; this reclaims one abandoned by a crash before the claim
    // credited. `minSizeGB = 0` sweeps every unsized-expiry bucket above 0 GB (no free tier exists).
    return this.buckets.listUnpaidBuckets(createdBeforeSeconds, 0)
  }

  // ---------------------------------------------------------------------------
  // Paid-bucket billing (operator-defined packs)
  // ---------------------------------------------------------------------------

  /** The configured pricing (packs), or null when the node runs in FREE mode (no packs). */
  public getPricing(): PersistentStoragePricing | null {
    const pricing = this.psConfig()?.pricing
    if (!pricing || !pricing.packs) return null
    // At least one pack must be offered on some chain/token, else it is effectively free mode.
    const hasAny = Object.values(pricing.packs).some((groups) =>
      (groups ?? []).some((g) => (g.packs ?? []).length > 0)
    )
    return hasAny ? pricing : null
  }

  /** True when the node charges for buckets (at least one pack configured). */
  public isPaidMode(): boolean {
    return this.getPricing() !== null
  }

  /** Grace window in ms: read-only after expiry, before deletion. */
  public graceMs(): number {
    const days = this.getPricing()?.deleteGraceDays ?? DEFAULT_DELETE_GRACE_DAYS
    return days * 24 * 60 * 60 * 1000
  }

  /** Max total validity ahead of now, in ms, a bucket's expiresAt may be extended to. */
  public maxValidityMs(): number {
    const days = this.getPricing()?.maxValidityDays ?? DEFAULT_MAX_VALIDITY_DAYS
    return days * 24 * 60 * 60 * 1000
  }

  /**
   * All packs offered, flattened for client listing: one entry per (chainId, feeToken, pack).
   * Empty in free mode.
   */
  public listPacks(): Array<StoragePack & { chainId: number; feeToken: string }> {
    const pricing = this.getPricing()
    if (!pricing) return []
    const out: Array<StoragePack & { chainId: number; feeToken: string }> = []
    for (const [chainIdStr, groups] of Object.entries(pricing.packs)) {
      const chainId = Number(chainIdStr)
      for (const group of groups ?? []) {
        for (const pack of group.packs ?? []) {
          out.push({ ...pack, chainId, feeToken: group.feeToken })
        }
      }
    }
    return out
  }

  /**
   * Resolve a specific pack by chain + token + pack id. Returns null when not offered (paid mode) or
   * always null in free mode. feeToken is compared case-insensitively (EVM address).
   */
  public resolvePack(
    chainId: number,
    feeToken: string,
    packId: string
  ): (StoragePack & { chainId: number; feeToken: string }) | null {
    const pricing = this.getPricing()
    if (!pricing || !feeToken || !packId) return null
    const groups = pricing.packs[String(chainId)] ?? []
    const token = feeToken.toLowerCase()
    for (const group of groups) {
      if ((group.feeToken ?? '').toLowerCase() !== token) continue
      const pack = (group.packs ?? []).find((p) => p.id === packId)
      if (pack) return { ...pack, chainId, feeToken: group.feeToken }
    }
    return null
  }

  /**
   * Whether `buyer` may purchase/renew `pack`. A public pack (no `accessList`, or an empty one) is
   * always purchasable; a gated pack requires the buyer to hold a token in one of the pack's on-chain
   * access-list contracts. Fail-closed: a transient RPC/lookup failure denies (returns false), so a
   * restricted pack is never sold to a non-member on an inconclusive check. The node enforces this
   * authoritatively on create/pay (clients may preflight it as advisory).
   */
  public async isPackPurchasable(pack: StoragePack, buyer: string): Promise<boolean> {
    const lists = pack.accessList
    if (!lists || lists.length === 0) return true // public pack
    try {
      // throwOnError:false => an RPC blip is treated as "not a member" (deny), i.e. fail-closed.
      return await this.isAllowed(buyer, lists, false)
    } catch {
      return false
    }
  }

  /** Classify a bucket's current usability under the node's billing mode. */
  public getUsability(bucket: BucketRow, now: number = Date.now()): BucketUsability {
    if (!this.isPaidMode()) return 'nonbilled'
    // A bucket with no size is a legacy/unpriced bucket (created before pricing was enabled):
    // it is never charged and keeps full access, as documented. Paid-mode buckets always carry
    // a size (from the purchased pack), so this never masks a genuinely unpaid bucket.
    if (bucket.sizeGB === null || bucket.sizeGB === undefined) return 'nonbilled'
    if (bucket.expiresAt === null || bucket.expiresAt === undefined) return 'unpaid'
    if (now <= bucket.expiresAt) return 'active'
    if (now <= bucket.expiresAt + this.graceMs()) return 'readonly'
    return 'expired'
  }

  /**
   * Throw {@link PersistentStoragePaymentRequiredError} unless the bucket may currently be
   * WRITTEN (upload/delete/rw-mount). Allowed for `nonbilled`, `active`; denied for
   * `unpaid`, `readonly`, `expired`.
   */
  public async assertBucketWritable(bucketId: string): Promise<void> {
    const bucket = await this.getBucket(bucketId)
    if (!bucket) throw new Error(`Bucket not found: ${bucketId}`)
    const state = this.getUsability(bucket)
    if (state === 'nonbilled' || state === 'active') return
    const reason =
      state === 'unpaid'
        ? 'Bucket has not been paid for yet'
        : state === 'readonly'
          ? 'Bucket payment has expired (read-only during grace period) — extend it to write again'
          : 'Bucket payment has expired'
    throw new PersistentStoragePaymentRequiredError(reason)
  }

  /** Whether bucket access lists are honoured (off by default). When off, only the bucket owner can use a bucket. */
  public isBucketSharingAllowed(): boolean {
    return this.psConfig()?.allowBucketSharing === true
  }

  /** Max buckets a single owner may hold; 0 = unlimited (default). */
  public getMaxBucketsPerOwner(): number {
    const max = this.psConfig()?.maxBucketsPerOwner
    return typeof max === 'number' && max > 0 ? max : 0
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
    // In strict mode use the THROWING registry lookup: `getBucket` swallows DB errors and returns
    // null, which `if (!bucket)` below would convert into a (false) access-denied — so a transient
    // registry failure would look like a revocation and stop a healthy workload. `dbGetBucket`
    // propagates the DB error (surfacing as a non-AccessDenied error the C10 re-check tolerates) and
    // still returns null for a genuinely missing bucket, which correctly denies.
    const bucket = throwOnError
      ? await this.dbGetBucket(bucketId)
      : await this.getBucket(bucketId)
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
