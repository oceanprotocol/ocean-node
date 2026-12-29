import fs from 'fs'
import fsp from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import { pipeline } from 'stream/promises'
import { createHash, randomUUID } from 'crypto'
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator'

import type { AccessList } from '../../@types/AccessList.js'
import type {
  BucketMountMode,
  DockerMountObject,
  PersistentStorageLocalFSOptions,
  PersistentStorageObject
} from '../../@types/PersistentStorage.js'

import {
  BucketIdConflictError,
  CreateBucketResult,
  PersistentStorageBucketRecord,
  PersistentStorageFactory,
  PersistentStorageFileInfo,
  PersistentStorageQuotaExceededError
} from './PersistentStorageFactory.js'
import { OceanNode } from '../../OceanNode.js'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import type { BucketRegistry } from '../database/BucketRegistry.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import {
  applyProjectQuota,
  getQuotaRuntimeSupport,
  PROJECT_ID_BASE
} from './quotaSupport.js'

// Upper bound on the number of files a single listFiles call will return. An rw bucket mount lets a
// workload create a very large number of entries; without a cap any reader could then call the list
// command repeatedly, with one lstat per entry, stalling the event loop and exhausting memory. The
// per-bucket inode quota (quotaSupport) bounds the worst case, but a listing is still capped and the
// directory is streamed (opendir) rather than loaded whole into memory (readdir).
const MAX_LIST_ENTRIES = 10_000

// Bytes per paid GB tier when deriving a bucket's kernel disk cap from its `sizeGB`. GiB (1024^3)
// is used (rather than 10^9) so the enforced cap is never smaller than the advertised size.
const BYTES_PER_GB = 1024 * 1024 * 1024

// Process-wide project-id allocation state, keyed by the resolved storage folder. The serialization
// chain AND the high-water mark are shared by every localfs instance that points at the same folder,
// so the brief overlap during a pushConfig-triggered reloadPersistentStorage (old instance finishing
// an in-flight create while the replacement takes new ones) cannot let two instances read the same
// registry max before either reservation commits and allocate the SAME project id — which would merge
// two buckets into one kernel quota pool, with no uniqueness constraint to reject the duplicate. The
// high-water is likewise shared so a reload does not reset it and re-enable reuse of a just-deleted
// bucket's id. Keyed by folder (not global) so unrelated backends never serialize against each other.
type QuotaAllocState = { chain: Promise<unknown>; highWater: number | null }
const QUOTA_ALLOC_STATES = new Map<string, QuotaAllocState>()
function getQuotaAllocState(folder: string): QuotaAllocState {
  let state = QUOTA_ALLOC_STATES.get(folder)
  if (!state) {
    state = { chain: Promise.resolve(), highWater: null }
    QUOTA_ALLOC_STATES.set(folder, state)
  }
  return state
}

export class PersistentStorageLocalFS extends PersistentStorageFactory {
  /* eslint-disable security/detect-non-literal-fs-filename -- localfs backend operates on filesystem paths */
  private baseFolder: string

  constructor(
    node: OceanNode,
    buckets: BucketRegistry,
    configOverride?: OceanNodeConfig
  ) {
    super(node, buckets, configOverride)
    // Default to the live config; a `configOverride` lets pushConfig build this backend against the
    // CANDIDATE config for pre-publish validation (see createPersistentStorage).
    const options = (configOverride ?? node.getConfig()).persistentStorage
      .options as PersistentStorageLocalFSOptions

    // Resolve to an absolute path so all derived paths (incl. Docker bind-mount Source,
    // which must be absolute) are absolute even when a relative folder is configured.
    this.baseFolder = path.resolve(options.folder)

    // Ensure base folder exists and is a directory (sync to avoid startup races).
    try {
      fs.mkdirSync(this.baseFolder, { recursive: true })
      const st = fs.statSync(this.baseFolder)
      if (!st.isDirectory()) {
        throw new Error(
          `Persistent storage folder is not a directory: ${this.baseFolder}`
        )
      }
      // Create the buckets/ parent 0700 (owner-only). The daemon resolves Docker bind sources as
      // root, so containers are unaffected, but a world-readable/traversable parent would let any
      // local host user reach a root-owned (possibly setuid) file a root service/compute container
      // left inside a bucket dir — no-new-privileges protects other containers, not host users.
      // Enforce the mode explicitly (umask can mask the mkdir mode, and an older release created
      // this dir 0755). The storage filesystem should also be mounted nosuid,nodev — see
      // docs/persistentStorage.md.
      const bucketsFolder = path.join(this.baseFolder, 'buckets')
      fs.mkdirSync(bucketsFolder, { recursive: true, mode: 0o700 })
      fs.chmodSync(bucketsFolder, 0o700)
    } catch (e: any) {
      if (e?.code === 'EACCES') {
        throw new Error(
          `Persistent storage folder is not accessible (EACCES): ${this.baseFolder}. ` +
            `Configure 'persistentStorage.options.folder' to a writable path inside the container and mount it as a volume.`
        )
      }
      throw e
    }
  }

  public getBaseFolder(): string {
    return this.baseFolder
  }

  // The directory that actually holds the bucket subtrees (baseFolder/buckets). The startup quota
  // probe must test THIS filesystem, not baseFolder: the quota commands tag dirs under here, so if
  // `buckets` is a different mount than baseFolder the probe would detect the wrong fs/mount point.
  public getBucketsFolder(): string {
    return path.join(this.baseFolder, 'buckets')
  }

  // localfs bounds an rw whole-bucket mount with a kernel per-bucket disk quota: it can do so when
  // the quota runtime is available AND the node caps buckets at all — either a node-wide flat quota
  // or paid mode, where each sized bucket is capped at its paid sizeGB (see hasPerBucketQuota). The
  // per-bucket admission check (bucketIsHardCappable, in validateBucketMounts) then rejects a
  // specific unsized/legacy bucket that still has no cap.
  public canBoundRwMounts(): boolean {
    return getQuotaRuntimeSupport()?.ok === true && this.hasPerBucketQuota()
  }

  private bucketPath(bucketId: string): string {
    return path.join(this.baseFolder, 'buckets', bucketId)
  }

  private async ensureBucketExists(bucketId: string): Promise<void> {
    this.validateBucket(bucketId)
    const bucketsRoot = path.resolve(this.baseFolder, 'buckets')
    const resolvedBucketPath = path.resolve(this.bucketPath(bucketId))
    if (
      resolvedBucketPath !== bucketsRoot &&
      !resolvedBucketPath.startsWith(bucketsRoot + path.sep)
    ) {
      throw new Error('Invalid bucketId')
    }
    const row = await this.dbGetBucket(bucketId)
    if (!row) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
  }

  // Security (symlink hardening): `fileName` can never contain '/' or '\' (checked here and at
  // every entry point), and the prefix baseFolder/buckets/<bucketId> is node-created with
  // bucketId realpath-contained, so the ONLY attacker-controlled component is the leaf. An `rw`
  // bucket mount lets a workload plant a host symlink named like a plain file (e.g. a link to
  // /etc/shadow); following it from the node's host-side code would read/write arbitrary host
  // files. lstat here (plus O_NOFOLLOW on every open below) refuses to treat a symlink as a
  // regular file, closing that hole race-free (the final component is the only variable).
  // Reject names that are empty, contain a path separator, or collide with our internal upload
  // staging prefix. `.upload-<uuid>` files are live, partially-written objects published by an
  // atomic rename; a caller must never be able to address one by name (read it, delete it, or
  // overwrite the stream mid-upload) nor upload a file under that reserved prefix. listFiles already
  // hides them; this closes the by-name path.
  private validateFileName(fileName: string): void {
    if (
      !fileName ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      fileName.startsWith('.upload-')
    ) {
      throw new Error('Invalid fileName')
    }
  }

  private async ensureFileExists(bucketId: string, fileName: string): Promise<void> {
    this.validateFileName(fileName)
    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    try {
      const st = await fsp.lstat(targetPath)
      if (!st.isFile()) {
        // a symlink (or dir/device) is not a regular file ⇒ not found (and never followed)
        throw new Error(`File not found: ${fileName}`)
      }
    } catch {
      throw new Error(`File not found: ${fileName}`)
    }
  }

  // eslint-disable-next-line require-await
  async listBuckets(owner: string): Promise<PersistentStorageBucketRecord[]> {
    return super.listBuckets(owner)
  }

  async createNewBucket(
    accessList: AccessList[],
    owner: string,
    label?: string,
    writeAccessList?: AccessList[],
    sizeGB: number | null = null,
    providedBucketId?: string
  ): Promise<CreateBucketResult> {
    // Caller-chosen id (idempotent create) must still be a valid UUIDv4 — bucketId is a path segment.
    if (providedBucketId !== undefined) this.validateBucket(providedBucketId)
    const bucketId = providedBucketId ?? randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })
    const dir = this.bucketPath(bucketId)
    CORE_LOGGER.debug(`Creating ${dir} folder for new bucket`)
    await fsp.mkdir(dir)

    const accessJson = JSON.stringify(accessList ?? [])
    const writeJson = JSON.stringify(writeAccessList ?? [])
    // Conflict-safe reservation insert (not an ACL-overwriting upsert): if the id already exists this
    // throws BucketIdConflictError instead of clobbering the other bucket's row. The mkdir above is the
    // primary collision guard (it fails on an existing dir); this closes a dir-absent/row-present race.
    const persist = async (maxSizeBytes: number | null, projectId: number | null) => {
      const inserted = await super.dbInsertBucketIfAbsent(
        bucketId,
        owner,
        accessJson,
        writeJson,
        createdAt,
        finalLabel,
        maxSizeBytes,
        projectId,
        null, // realBucketName: localfs has no per-bucket real S3 bucket
        sizeGB
      )
      if (!inserted) throw new BucketIdConflictError(bucketId)
    }

    // The per-bucket disk cap: in paid mode it is derived from this bucket's paid `sizeGB`, so the
    // tenant gets exactly what they paid for; otherwise the node-wide flat quota applies. The size
    // is NOT otherwise caller-settable. 0 ⇒ no quota applied.
    const quotaBytes = this.bucketQuotaBytes(sizeGB)
    if (quotaBytes > 0) {
      // Serialize id allocation + quota apply + the row write. allocateProjectId derives the
      // next project id from the committed rows (max(projectId)+1), so two concurrent creations
      // must not interleave between that read and the write, or they would allocate the SAME id
      // and share one quota pool (one bucket's writes could then exhaust another's allowance).
      // Supported deployments never share one storage filesystem across nodes, so an in-process
      // lock is sufficient.
      await this.runExclusiveQuotaAlloc(async () => {
        try {
          const projectId = await this.allocateProjectId()
          // Reserve the project id on the row (size null) BEFORE tagging the tree. quotaSupport
          // tags the subtree and ONLY THEN sets the limit, so an interruption/crash between a
          // successful tag and the row write would otherwise orphan a kernel-tagged tree whose id
          // is absent from committed rows — and allocateProjectId (max(projectId)+1) would later
          // hand that same id to a new bucket, merging both trees into one quota pool. Persisting
          // the id first closes that window; reconcile retries applying the cap using this id.
          await persist(null, projectId)
          const ok = await this.applyBucketQuota(bucketId, dir, projectId, quotaBytes)
          if (ok) {
            // Record the applied SIZE only after the limit is actually enforced, so the row never
            // claims a cap the kernel is not holding (the id was already reserved above). Use the
            // quota updater, not persist()/upsert — upsert's ON CONFLICT only rewrites the ACL
            // columns, so a second upsert would not update maxSizeBytes.
            await this.dbUpdateBucketQuota(bucketId, null, quotaBytes, projectId)
          } else if (this.isQuotaEnforced()) {
            // Under enforcement a per-bucket apply failure must not leave an uncapped bucket.
            throw new Error(
              'Failed to apply the required per-bucket disk quota; bucket not created'
            )
          } else if (this.isPaidSizedBucket(sizeGB)) {
            // Best-effort mode, but a PAID bucket must never be left writable without its purchased
            // cap. QUARANTINE it so the first upload re-verifies (and refuses) until the cap can be
            // applied, rather than silently accepting writes beyond the paid size. This keeps the
            // "present, non-quarantined dir ⇒ capped" invariant the upload path relies on. Reconcile
            // (startup) also retries the cap and lifts the quarantine on success.
            this.quotaReconcileFailed.add(bucketId)
          }
          // else node-wide best-effort: leave the reserved row (size null) — reconcile retries the cap.
        } catch (e) {
          // The create failed. Clean up WHILE STILL HOLDING the quota-alloc lock: an upload's
          // enforced preamble serializes on this same lock, so doing the cleanup here (rather than
          // after the lock is released) guarantees no queued upload can acquire the lock in the gap,
          // observe the still-present dir + reserved row, and skip quota verification (uploadFile
          // line "existed && !quarantined") — writing to an uncapped bucket under enforcement.
          // Remove the (possibly partially tagged) dir first; only if that succeeds drop the reserved
          // row, so a dir we could NOT remove keeps its id reserved and can never be reused for
          // another bucket (shared quota pool).
          const removed = await fsp
            .rm(dir, { recursive: true, force: true })
            .then(() => true)
            .catch(() => false)
          if (removed && !(e instanceof BucketIdConflictError)) {
            // Our reserved row — safe to drop now that the dir is gone. On an id CONFLICT the row
            // belongs to ANOTHER bucket, so never delete it: only the dir we just created is removed.
            await this.dbDeleteBucket(bucketId).catch(() => {})
          } else if (!removed) {
            // The dir (and its reserved row) survive but were never capped. QUARANTINE the bucket so
            // a later upload re-verifies (not skips) and refuses the write until the cap can be
            // applied, rather than writing to an uncapped bucket under enforcement.
            this.quotaReconcileFailed.add(bucketId)
          }
          throw e
        }
      })
    } else {
      try {
        await persist(null, null)
      } catch (e) {
        // Remove the dir we just created; never delete a row we did not insert (id conflict).
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
        throw e
      }
    }

    return {
      bucketId,
      owner,
      accessList,
      writeAccessList: writeAccessList ?? [],
      label: finalLabel,
      sizeGB,
      expiresAt: null
    }
  }

  /**
   * Set (and enable) a hard per-bucket size quota, in bytes — the seam the paid-storage layer calls
   * on a pack UPGRADE (localfs enforces the create-time size inline in createNewBucket). Re-applies
   * the kernel project quota at the new limit: reuses the bucket's existing project id (allocating one
   * only if it never had a cap), re-tags only when the subtree was never fully tagged, and records the
   * new limit. No-op for a non-positive size / an unknown bucket.
   */
  async setBucketQuota(bucketId: string, maxSizeBytes: number): Promise<void> {
    if (!(maxSizeBytes > 0)) return
    // Use the THROWING lookup (not getBucket, which swallows DB errors as null): this is an EXPLICIT
    // resize (paid upgrade / reconcile). If getBucket returned null on a transient DB error we would
    // return here as a silent no-op, and applyUpgradeQuota would treat the resize as done and stop
    // retrying — recording the larger paid size while the kernel keeps the old, smaller cap. A real
    // DB error must propagate to that retry loop; only a genuine not-found is a no-op.
    const row = await this.dbGetBucket(bucketId)
    if (!row) return
    const dir = this.bucketPath(bucketId)
    const quotaBytes = maxSizeBytes
    await this.runExclusiveQuotaAlloc(async () => {
      let { projectId } = row
      if (projectId === null || projectId === undefined) {
        projectId = await this.allocateProjectId()
        await this.dbUpdateBucketQuota(bucketId, null, null, projectId)
      }
      // The subtree is already recursively tagged iff an earlier apply recorded a size (maxSizeBytes),
      // so an upgrade only needs to change the limit on the already-tagged tree (walkComplete).
      const walkComplete = row.maxSizeBytes !== null && row.maxSizeBytes !== undefined
      const ok = await this.applyBucketQuota(
        bucketId,
        dir,
        projectId,
        quotaBytes,
        walkComplete
      )
      if (ok) {
        await this.dbUpdateBucketQuota(bucketId, null, quotaBytes, projectId)
      } else {
        // This is an EXPLICIT resize (paid upgrade / reconcile), not a best-effort create-time apply,
        // so a failure must THROW regardless of the `quotaEnforced` flag. Swallowing it when
        // quotaEnforced=false would let applyUpgradeQuota treat the resize as applied and stop
        // retrying, recording the larger paid size while the kernel still enforces the old, smaller
        // cap — under-provisioning a bucket the owner paid to grow until a later reconcile.
        throw new Error(
          'Failed to re-apply the per-bucket disk quota for the upgraded size'
        )
      }
    })
  }

  async deleteBucket(bucketId: string): Promise<boolean> {
    this.validateBucket(bucketId)
    const path = this.bucketPath(bucketId)
    CORE_LOGGER.debug(`Deleting bucket ${bucketId} folder ${path}`)
    // Remove backing files first, then the registry row. `force: true` makes a missing
    // directory a no-op so the sweep is idempotent.
    await fsp.rm(path, { recursive: true, force: true })
    return super.dbDeleteBucket(bucketId)
  }

  async listFiles(
    bucketId: string,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo[]> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)

    const dir = this.bucketPath(bucketId)
    const out: PersistentStorageFileInfo[] = []

    // Stream the directory (opendir) instead of readdir'ing it whole into memory, and stop once
    // MAX_LIST_ENTRIES files have been collected, so a bucket a workload stuffed with a huge number
    // of files cannot stall the event loop or exhaust memory on a repeated list call.
    const handle = await fsp.opendir(dir)
    try {
      for await (const ent of handle) {
        // opendir Dirent uses lstat semantics: a planted symlink is isSymbolicLink() (not isFile())
        // and is skipped here, so it is never listed and never lstat'd further.
        if (!ent.isFile()) continue
        // Skip our own in-progress upload staging files (.upload-<uuid>): they are regular files in
        // the bucket dir until the atomic rename publishes them, and must not surface as a partial
        // object under a name the caller never uploaded.
        if (ent.name.startsWith('.upload-')) continue
        const filePath = path.join(dir, ent.name)
        const st = await fsp.lstat(filePath)
        if (!st.isFile()) continue
        out.push({
          bucketId,
          name: ent.name,
          size: st.size,
          lastModified: Math.floor(st.mtimeMs)
        })
        if (out.length >= MAX_LIST_ENTRIES) {
          CORE_LOGGER.warn(
            `listFiles: bucket ${bucketId} has more than ${MAX_LIST_ENTRIES} files; ` +
              `returning the first ${MAX_LIST_ENTRIES} only`
          )
          break
        }
      }
    } finally {
      // Closing after an early break releases the directory stream (the for-await auto-closes only
      // when the iterator is exhausted).
      await handle.close().catch(() => {})
    }

    return out
  }

  async uploadFile(
    bucketId: string,
    fileName: string,
    content: NodeJS.ReadableStream,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')

    this.validateFileName(fileName)

    const targetDir = this.bucketPath(bucketId)
    // Enforce the per-bucket cap on this write when the operator runs enforced mode, OR when the
    // bucket is a PAID, sized bucket — a paid bucket must stay under its purchased cap even in
    // best-effort mode, or an owner could store more than they paid for on a bucket whose cap was
    // never applied (create-time apply failed, or startup reconcile quarantined it). Node-wide
    // best-effort (soft-accounted) buckets are intentionally left unchanged.
    const quotaRow = await this.dbGetBucket(bucketId)
    const mustCap = this.isQuotaEnforced() || this.isPaidSizedBucket(quotaRow?.sizeGB)
    if (mustCap) {
      // Under enforcement a write must NEVER land in a directory that is not kernel-capped. The
      // dir may be missing (a storage move that startup reconcile skipped with ENOENT) or present
      // but quarantined (startup could not cap it). Detect + (re)create + verify the cap as ONE
      // serialized critical section (the quota-alloc lock), so two concurrent uploads cannot both
      // pass the check before either finishes the restore and then both write uncapped, nor can
      // one skip the restore seeing a directory the other just created but has not yet capped.
      await this.runExclusiveQuotaAlloc(async () => {
        const existed = fs.existsSync(targetDir)
        await fsp.mkdir(targetDir, { recursive: true })
        // A present, non-quarantined dir is already tagged (the project tag is durable on the
        // inode) — no re-verify needed. Only a freshly (re)created or quarantined dir is verified.
        if (existed && !this.quotaReconcileFailed.has(bucketId)) return
        let applied = false
        try {
          applied = await this.ensureBucketQuotaAppliedLocked(bucketId)
        } finally {
          if (!applied) {
            // Could not bring the dir under its cap (including if ensureBucketQuotaAppliedLocked
            // threw). QUARANTINE the bucket so a later upload re-verifies instead of skipping the
            // restore on an existing dir — this also covers the case where the cleanup rm below
            // fails and leaves a recreated-but-uncapped dir behind.
            this.quotaReconcileFailed.add(bucketId)
            // Remove ONLY a dir THIS call created (never a pre-existing one holding caller data).
            if (!existed) {
              await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {})
            }
          }
        }
        if (!applied) {
          throw new PersistentStorageQuotaExceededError(
            existed
              ? `Bucket ${bucketId} is quarantined: its disk quota could not be applied (it may ` +
                  `contain a symlink, an immutable file, or too many files to tag); refusing the ` +
                  `upload until fixed`
              : `Bucket ${bucketId} directory was recreated but could not be brought under its ` +
                  `disk quota; refusing the upload`
          )
        }
        this.quotaReconcileFailed.delete(bucketId)
      })
    } else {
      await fsp.mkdir(targetDir, { recursive: true })
    }
    const targetPath = path.join(targetDir, fileName)

    // Stage to a UNIQUE temp file in the same bucket dir, then publish by atomic rename. This way
    // the upload never touches the existing target until it has fully succeeded: a concurrent
    // workload (via an rw mount) that replaces the target mid-upload keeps its file if our upload
    // fails, and on failure we remove ONLY our own temp file — never the live target. The temp
    // name is node-generated (no separators), so it is path-safe. O_EXCL|O_NOFOLLOW means we only
    // ever write a brand-new regular file we created, never through a planted symlink. The temp
    // lives in the bucket dir, so it inherits the bucket's project quota (EDQUOT still fires).
    const tmpPath = path.join(targetDir, `.upload-${randomUUID()}`)
    let handle: FileHandle | undefined
    try {
      handle = await fsp.open(
        tmpPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o644
      )
      await pipeline(content, handle.createWriteStream())
      await handle.close()
      handle = undefined
      // Atomic publish. rename replaces the target (even a pre-planted symlink at targetPath, as a
      // whole — it is not followed), so the final file is exactly the regular file we wrote.
      await fsp.rename(tmpPath, targetPath)
    } catch (e: any) {
      // Remove ONLY our own temp file; the live target (if any) is never touched on failure.
      await handle?.close().catch(() => {})
      handle = undefined
      await fsp.rm(tmpPath, { force: true }).catch(() => {})
      if (e?.code === 'EDQUOT') {
        throw new PersistentStorageQuotaExceededError(
          'Bucket quota exceeded: not enough space to store the file'
        )
      }
      if (e?.code === 'ENOSPC') {
        throw new PersistentStorageQuotaExceededError(
          'Insufficient storage on the node (host disk is full)'
        )
      }
      throw e
    } finally {
      await handle?.close().catch(() => {})
    }

    const st = await fsp.lstat(targetPath)
    return {
      bucketId,
      name: fileName,
      size: st.size,
      lastModified: Math.floor(st.mtimeMs)
    }
  }

  async deleteFile(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<void> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    await fsp.rm(targetPath)
  }

  async getFileObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<PersistentStorageObject> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    // This is intentionally not a downloadable URL; compute backends can interpret this object.
    const obj: PersistentStorageObject = {
      type: 'nodePersistentStorage',
      bucketId,
      fileName
    }
    return obj
  }

  // SECURITY: the descriptor returned here binds the bucket-owned file path directly. dockerd
  // resolves a bind source with EvalSymlinks at container-create time, so if a writer swaps the
  // leaf for a symlink after this check the container receives the symlink's host target — a
  // TOCTOU the node's O_NOFOLLOW read path cannot prevent. The compute engine therefore does NOT
  // use this for job mounts; it copies the file (via the O_NOFOLLOW getReadableStream) into a
  // node-owned path and binds that copy instead. Do not bind a job container to this source.
  async getDockerMountObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    const source = path.join(this.bucketPath(bucketId), fileName)
    const target = path.posix.join('/data', 'persistentStorage', bucketId, fileName)

    return {
      Type: 'bind',
      Source: source,
      Target: target,
      ReadOnly: true
    }
  }

  async getDockerOutputMountObject(
    bucketId: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    // Output bucket is mounted read-write: requires write access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    await this.ensureRwBucketQuota(bucketId)

    const source = path.resolve(this.bucketPath(bucketId))
    await fsp.chmod(source, 0o777)

    return {
      Type: 'bind',
      Source: source,
      Target: '/data/outputs',
      ReadOnly: false
    }
  }

  // Whole-bucket mount for a user-declared `buckets[]` entry. Target is ALWAYS derived
  // server-side — never caller-supplied — so there is no path-traversal / reserved-path
  // surface: distinct bucketIds map to distinct, non-nested targets under
  // /data/persistentStorage/. bucketId has already been format-validated (UUIDv4), so it
  // cannot contain '/' or '..'.
  async getDockerBucketMountObject(
    bucketId: string,
    consumerAddress: string,
    mode: BucketMountMode
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    // rw mount requires write access; ro requires read access (assert enforces the split).
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, mode)

    const source = path.resolve(this.bucketPath(bucketId))
    const target = path.posix.join('/data', 'persistentStorage', bucketId)
    const readOnly = mode !== 'rw'
    // The registry row can outlive its directory (e.g. a storage-folder move that startup
    // reconcile skipped). Docker rejects a bind with a missing source — for a service that happens
    // AFTER the escrow claim, stranding the payment. Verify the source is a real directory here,
    // during pre-lock mount preparation, so a missing dir fails before any charge. Covers the ro
    // branch (which otherwise never touches the dir) and keeps ro mounts independent of quota
    // support; the rw branch below also fails on a missing dir via quota apply / chmod.
    const st = await fsp.lstat(source).catch((): null => null)
    if (!st || !st.isDirectory()) {
      throw new Error(
        `Bucket ${bucketId} directory is missing on this node (source ${source}); refusing the mount`
      )
    }
    if (!readOnly) {
      await this.ensureRwBucketQuota(bucketId)
      // Same behaviour as the existing output mount: an rw mount must be writable by the
      // container uid. World-writable on the host — pre-existing blast radius for output
      // buckets; see the security checklist in docs/persistentStorage.md.
      await fsp.chmod(source, 0o777)
    }

    return {
      Type: 'bind',
      Source: source,
      Target: target,
      ReadOnly: readOnly
    }
  }

  async getFileChecksum(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<string> {
    await this.ensureBucketExists(bucketId)
    // file checksum can be obtained without consumerAddress, but if provided, it will be validated for access.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const hash = createHash('sha256')
    const handle = await this.openNoFollowRead(targetPath)
    try {
      await pipeline(handle.createReadStream(), hash)
    } finally {
      await handle.close().catch(() => {})
    }
    return hash.digest('hex')
  }

  async getFileInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<{ size: number; lastModified: number }> {
    await this.ensureBucketExists(bucketId)
    // fileInfo can be obtained without consumerAddress, but if provided, it will be validated for access.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const st = await fsp.lstat(targetPath)
    return { size: st.size, lastModified: Math.floor(st.mtimeMs) }
  }

  async getReadableStream(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<NodeJS.ReadableStream> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const handle = await this.openNoFollowRead(targetPath)
    // The stream owns the fd (autoClose by default); a 0 start means the full stream.
    return handle.createReadStream(offset > 0 ? { start: offset } : {})
  }

  // C9: read size/mtime from the SAME open descriptor the body streams from, so the download
  // handler's Content-Length / Content-Range / Last-Modified headers describe exactly the bytes
  // sent. A separate getFileInfo (path lstat) + getReadableStream (open fd) is a TOCTOU: a writer
  // with an rw mount can swap the leaf between the two, so the headers would describe a different
  // file than the body. openNoFollowRead refuses a symlink/FIFO and returns an fd on a regular
  // file; the fstat below is on that fd, after which the swap cannot change what we report or send.
  async getReadableStreamWithInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<{ stream: NodeJS.ReadableStream; size: number; lastModified: number }> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const handle = await this.openNoFollowRead(targetPath)
    try {
      const st = await handle.stat()
      // The stream owns the fd (autoClose by default); a 0 start means the full stream.
      const stream = handle.createReadStream(offset > 0 ? { start: offset } : {})
      return { stream, size: st.size, lastModified: Math.floor(st.mtimeMs) }
    } catch (e) {
      await handle.close().catch(() => {})
      throw e
    }
  }

  // Opens a bucket file for reading with O_NOFOLLOW so a pre-planted symlink is refused
  // (ELOOP ⇒ "File not found") instead of streaming an arbitrary host file. O_NONBLOCK is added so
  // opening a FIFO returns immediately instead of blocking for a writer: O_NOFOLLOW refuses a
  // symlink but NOT a named pipe, and a workload with an rw mount can swap the leaf for a FIFO
  // AFTER ensureFileExists' lstat passed (a TOCTOU the lstat cannot win), where a blocking open
  // would hang the node's read path indefinitely (DoS). We then fstat the fd we actually hold and
  // refuse anything that is not a regular file (no second TOCTOU window — the check is on the open
  // descriptor). O_NONBLOCK has no effect on read semantics for a regular file.
  private async openNoFollowRead(targetPath: string): Promise<FileHandle> {
    let handle: FileHandle
    try {
      handle = await fsp.open(
        targetPath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
      )
    } catch (e: any) {
      if (e?.code === 'ELOOP') {
        throw new Error('File not found')
      }
      throw e
    }
    const st = await handle.stat().catch(async (e) => {
      await handle.close().catch(() => {})
      throw e
    })
    if (!st.isFile()) {
      // a FIFO/socket/device swapped in at the leaf ⇒ not a regular file ⇒ "File not found"
      await handle.close().catch(() => {})
      throw new Error('File not found')
    }
    return handle
  }

  // ---- quotas -------------------------------------------------------------------------

  // Serializes the project-id allocation critical section (see createNewBucket). A simple
  // promise chain is enough: it runs the callbacks one at a time and never lets a rejection
  // break the chain for the next caller. The chain lives in process-wide, folder-keyed state
  // (QUOTA_ALLOC_STATES) rather than on the instance, so it still serializes across a backend swap.

  // Buckets whose startup quota reconcile could not (re)apply the kernel cap — e.g. a workload
  // planted a symlink or enough files in its rw bucket to make `chattr -R` fail/time out, or set
  // an immutable file. These are QUARANTINED, not fatal: the node still boots and serves every
  // other bucket, but writes to a quarantined bucket are re-verified and refused if still uncapped
  // (see uploadFile / ensureRwBucketQuota). This stops one tenant from bricking an enforced node's
  // startup while keeping the per-bucket "no write without a hard cap" guarantee.
  private quotaReconcileFailed: Set<string> = new Set()

  private runExclusiveQuotaAlloc<T>(fn: () => Promise<T>): Promise<T> {
    const state = getQuotaAllocState(this.baseFolder)
    const run = state.chain.then(fn, fn)
    state.chain = run.then(
      (): void => {},
      (): void => {}
    )
    return run
  }

  // Collision-free project id: max(existing projectId, base-1) + 1. Sequential allocation
  // guarantees no two buckets ever share a quota pool (a hash into a fixed space would not) —
  // provided the read+write is serialized (runExclusiveQuotaAlloc) and the registry read below
  // actually succeeded.
  private async allocateProjectId(): Promise<number> {
    let max
    try {
      // Pushed down to the DB (MAX / max aggregation): no bucket rows loaded into memory on
      // this hot path (runs on every bucket create), and on Elasticsearch it sees ids beyond
      // MAX_RESULT_WINDOW — a capped list would miss the newest ids and re-issue a live one.
      max = await this.dbGetMaxProjectId()
    } catch (e: any) {
      // A read failure must NOT fall back to an unverified id: an existing bucket could already
      // hold PROJECT_ID_BASE, and sharing it would merge two buckets into one quota pool. Fail
      // the allocation so a later retry can allocate after a successful registry read.
      throw new Error(
        `Quota: cannot determine max project id to allocate one: ${e?.message ?? e}`
      )
    }
    // max+1, but never below the highest id already issued in THIS process: deleting the row that
    // held the DB max must not let its id be re-issued to a new bucket. Callers are serialized by
    // runExclusiveQuotaAlloc, so the read/compute/update of the high-water is race-free. The
    // high-water is process-wide, folder-keyed state so it survives a backend swap (reload).
    const state = getQuotaAllocState(this.baseFolder)
    const next =
      Math.max(max, state.highWater ?? PROJECT_ID_BASE - 1, PROJECT_ID_BASE - 1) + 1
    state.highWater = next
    return next
  }

  // Apply a project-quota hard limit on a bucket dir. Returns true on success, false when
  // kernel quotas are unavailable or the apply fails (the caller decides whether that is fatal
  // — see createNewBucket under PERSISTENT_STORAGE_QUOTA_ENFORCED).
  // The kernel disk cap (bytes) this bucket should carry. In PAID mode a bucket's own paid `sizeGB`
  // is the enforced cap, so a tenant gets exactly the capacity they paid for; a legacy (unsized)
  // bucket, or any bucket in free mode, falls back to the node-wide flat quota
  // (PERSISTENT_STORAGE_MAX_BUCKET_SIZE). 0 = this bucket is not hard-capped.
  private bucketQuotaBytes(sizeGB: number | null | undefined): number {
    if (this.isPaidMode() && typeof sizeGB === 'number' && sizeGB > 0) {
      return sizeGB * BYTES_PER_GB
    }
    return this.getPerBucketQuotaBytes()
  }

  // A PAID, sized bucket: its hard cap is the size the owner purchased, so it MUST be enforced even
  // when the operator runs best-effort (quotaEnforced=false) — otherwise the owner could store more
  // than they paid for. Distinct from a node-wide flat-quota bucket, which best-effort leaves soft.
  private isPaidSizedBucket(sizeGB: number | null | undefined): boolean {
    return this.isPaidMode() && typeof sizeGB === 'number' && sizeGB > 0
  }

  private async applyBucketQuota(
    bucketId: string,
    dir: string,
    projectId: number,
    limitBytes: number,
    // Durable proof (from the bucket row) that an EARLIER apply already ran the O(files) recursive
    // tag of this subtree to completion, so the walk can be skipped when the kernel still carries
    // the root tag. NEVER pass true from the live kernel tag alone — see applyProjectQuota (C1).
    walkComplete = false
  ): Promise<boolean> {
    const support = getQuotaRuntimeSupport()
    if (!support?.ok || !support.mountPoint) {
      CORE_LOGGER.warn(
        `Persistent-storage quota requested (${limitBytes} bytes) but kernel quotas are ` +
          `unavailable (${support?.reason ?? 'not-probed'})`
      )
      return false
    }
    try {
      await applyProjectQuota(
        dir,
        projectId,
        limitBytes,
        support.fsType,
        support.mountPoint,
        walkComplete,
        // Called only when a recursive (re)tag is actually going to run. Durably clear this bucket's
        // completion marker (maxSizeBytes → null) BEFORE the walk, keeping the project id, so a walk
        // interrupted after tagging only the root cannot be mistaken for complete on the next retry
        // (the marker is re-set to the real size by the caller only after a successful apply). An
        // already-null marker (fresh bucket) is a harmless no-op.
        async () => {
          await this.dbUpdateBucketQuota(bucketId, null, null, projectId)
        }
      )
      CORE_LOGGER.debug(
        `Applied project quota ${projectId} = ${limitBytes} bytes on ${dir}`
      )
      return true
    } catch (e: any) {
      CORE_LOGGER.error(`Failed to apply project quota on ${dir}: ${e?.message ?? e}`)
      return false
    }
  }

  // Ensure THIS bucket's directory is under the node's kernel quota when the node hard-caps
  // buckets. Returns true when the dir is (or need not be) capped, false when a hard cap is
  // configured but could not be applied. No-op (returns true) when the node does not hard-cap
  // (quota unset or host support unavailable). A recorded (projectId, maxSizeBytes) is NOT proof
  // the CURRENT directory is capped — after a storage move or filesystem reset the row can survive
  // while the kernel enforces nothing — so verify by (re)applying the quota (idempotent); only a
  // successful apply proves enforcement. A freshly-allocated id is reserved (acknowledged, not
  // swallowed) BEFORE applying, so a crash/write-failure after apply cannot orphan a kernel id that
  // a later allocation would reuse (shared quota pool); an id already committed on the row needs no
  // re-reservation.
  private ensureBucketQuotaApplied(bucketId: string): Promise<boolean> {
    return this.runExclusiveQuotaAlloc(() =>
      this.ensureBucketQuotaAppliedLocked(bucketId)
    )
  }

  // Body of ensureBucketQuotaApplied WITHOUT the quota-alloc lock. Call only while already holding
  // runExclusiveQuotaAlloc (the uploadFile preamble serializes dir-create + verify under the same
  // lock, and must not re-enter it — the single promise chain would deadlock on itself).
  private async ensureBucketQuotaAppliedLocked(bucketId: string): Promise<boolean> {
    const support = getQuotaRuntimeSupport()
    if (!support?.ok) return true
    const dir = path.resolve(this.bucketPath(bucketId))
    const row = await this.dbGetBucket(bucketId)
    // Derive the cap from the bucket's own paid size (paid mode) or the node flat quota.
    const quotaBytes = this.bucketQuotaBytes(row?.sizeGB)
    if (quotaBytes <= 0) return true
    const existingId = row && typeof row.projectId === 'number' ? row.projectId : null
    const projectId = existingId ?? (await this.allocateProjectId())
    if (existingId === null) {
      // A freshly-allocated id must be reserved (acknowledged) BEFORE applying, or do not tag
      // the kernel dir — otherwise a crash could orphan an id a later allocation would reuse.
      const reserved = await this.dbUpdateBucketQuota(bucketId, null, null, projectId)
      if (!reserved) return false
    }
    // Skip the recursive walk only when this exact project id already has a completed apply on
    // record (a positive recorded size is written only after the walk finished). A freshly reserved
    // id has no recorded size yet ⇒ full walk.
    const walkComplete =
      existingId !== null && typeof row?.maxSizeBytes === 'number' && row.maxSizeBytes > 0
    const applied = await this.applyBucketQuota(
      bucketId,
      dir,
      projectId,
      quotaBytes,
      walkComplete
    )
    if (applied) {
      await this.dbUpdateBucketQuota(bucketId, null, quotaBytes, projectId)
      // Successfully (re)capped — lift any quarantine from a prior failed reconcile.
      this.quotaReconcileFailed.delete(bucketId)
    }
    return applied
  }

  // Before returning a WRITABLE (rw) bind, the specific bucket MUST be kernel-capped (an uncapped
  // rw mount is unbounded host writes AND is excluded from the job/service disk accounting), so a
  // failure to enforce is always fatal here — unlike an upload (see uploadFile), which a
  // best-effort node still soft-accounts.
  private async ensureRwBucketQuota(bucketId: string): Promise<void> {
    if (!(await this.ensureBucketQuotaApplied(bucketId))) {
      throw new Error(
        `Refusing a read-write mount of bucket ${bucketId}: it is not covered by a ` +
          `kernel-enforced disk quota and the quota could not be applied`
      )
    }
  }

  // Re-apply the NODE-DEFINED per-bucket quota to every bucket at startup — covers a moved
  // baseFolder, a reset filesystem, or an operator changing PERSISTENT_STORAGE_MAX_BUCKET_SIZE
  // (node settings are authoritative in this phase). Best-effort per bucket; the DB row records
  // the applied value + project id only when the apply succeeds. When the node quota is 0
  // (unset) nothing is applied — NOTE: an existing kernel limit is not actively cleared here.
  async reconcileQuotas(): Promise<void> {
    const support = getQuotaRuntimeSupport()
    if (!support?.ok) return
    if (!this.hasPerBucketQuota()) {
      // The node caps no buckets (no flat quota AND not paid mode). Actively clear any limit this
      // node previously applied so "no quota" holds after a restart, instead of leaving buckets
      // stuck at the old cap (uploads failing at a limit the operator meant to remove). Always
      // best-effort: enforced + no-cap is already fatal at startup (index.ts), so this only runs
      // unenforced.
      await this.clearAppliedQuotas()
      return
    }
    const enforced = this.isQuotaEnforced()
    let rows
    try {
      rows = await this.dbListAllBuckets()
    } catch (e: any) {
      const msg = `Quota reconcile: cannot list buckets: ${e?.message ?? e}`
      // Abort (throw) when a reconcile that checked NO bucket would otherwise continue as if
      // everything were capped, in two cases: (1) under enforcement, and (2) in PAID mode. Paid mode
      // matters because reconcileQuotas also runs on a pushConfig backend RELOAD: if the new instance
      // cannot list buckets it would go live with an EMPTY quarantine set, and a paid bucket that the
      // previous instance had quarantined (uncappable) could then take the uploadFile "dir exists →
      // skip" fast path and be written UNCAPPED. Throwing rolls the reload back (or aborts startup)
      // rather than silently dropping the quarantine. Free-mode, non-enforced stays best-effort.
      if (enforced || this.isPaidMode()) throw new Error(msg)
      CORE_LOGGER.error(msg)
      return
    }
    // A row missing a projectId is allocated one through the SHARED, folder-keyed allocator (see
    // allocateProjectId / QUOTA_ALLOC_STATES) rather than a reconcile-local counter, so an id a
    // concurrent create reserved — e.g. on the PREVIOUS backend while a reloadPersistentStorage swap
    // is in flight — is never duplicated into a second bucket (shared kernel quota pool).
    let applied = 0
    let failed = 0
    for (const row of rows) {
      const dir = this.bucketPath(row.bucketId)
      try {
        await fsp.access(dir)
      } catch (e: any) {
        // ONLY a confirmed absence (ENOENT) means "this bucket is not on this disk" and can be
        // skipped. Any other lookup error (e.g. EACCES on an existing dir) leaves a real bucket
        // unverified — count it as a failure so enforced startup does not report success while
        // a bucket is left uncapped.
        if (e?.code === 'ENOENT') continue
        CORE_LOGGER.error(
          `Quota reconcile: cannot access bucket dir ${dir}: ${e?.message ?? e}`
        )
        failed++
        this.quotaReconcileFailed.add(row.bucketId)
        continue
      }
      const rowQuota = this.bucketQuotaBytes(row.sizeGB)
      if (rowQuota <= 0) {
        // This bucket must not be capped (a free/legacy unsized bucket in paid mode, or the node
        // flat quota is 0). Lift any limit this node previously applied; keep the project id so a
        // later re-enable reuses it. Not counted as applied or failed.
        if (typeof row.projectId === 'number') {
          const lifted = await this.applyBucketQuota(
            row.bucketId,
            dir,
            row.projectId,
            0,
            true
          )
          if (lifted) {
            this.quotaReconcileFailed.delete(row.bucketId)
            await this.dbUpdateBucketQuota(row.bucketId, null, null, row.projectId).catch(
              (e) =>
                CORE_LOGGER.error(
                  `Quota reconcile: cannot clear recorded quota for ${row.bucketId}: ${
                    e?.message ?? e
                  }`
                )
            )
          }
        }
        continue
      }
      let projectId = row.projectId ?? undefined
      if (projectId === null || projectId === undefined) {
        // Allocate + reserve (persist) a fresh id under the SHARED allocator lock BEFORE applying, so
        // (a) a crash/write-failure after a successful apply cannot leave the kernel associating this
        // bucket with an id absent from committed rows, and (b) a concurrent create on another live
        // instance for the same folder cannot be handed the same id (the lock + high-water are
        // process-wide, folder-keyed).
        try {
          projectId = await this.runExclusiveQuotaAlloc(async () => {
            const id = await this.allocateProjectId()
            await this.dbUpdateBucketQuota(
              row.bucketId,
              null,
              row.maxSizeBytes ?? null,
              id
            )
            return id
          })
        } catch (e: any) {
          CORE_LOGGER.error(
            `Quota reconcile: cannot reserve project id for ${row.bucketId}: ${e?.message ?? e}`
          )
          failed++
          this.quotaReconcileFailed.add(row.bucketId)
          continue
        }
      }
      // Skip the recursive walk only when this row already recorded a completed apply for the same
      // project id (positive recorded size). A moved/reset filesystem that dropped the kernel tag
      // still re-walks: applyProjectQuota re-verifies the live root tag before trusting this.
      const walkComplete =
        row.projectId === projectId &&
        typeof row.maxSizeBytes === 'number' &&
        row.maxSizeBytes > 0
      const ok = await this.applyBucketQuota(
        row.bucketId,
        dir,
        projectId,
        rowQuota,
        walkComplete
      )
      if (!ok) {
        failed++
        this.quotaReconcileFailed.add(row.bucketId)
        continue
      }
      applied++
      // Re-applied successfully — lift any prior quarantine on this bucket.
      this.quotaReconcileFailed.delete(row.bucketId)
      // ALWAYS restore the completion marker after a successful apply — never conditional on the
      // in-memory row.maxSizeBytes. When a re-walk ran, applyBucketQuota's pre-walk hook durably
      // CLEARED the marker (maxSizeBytes → null) before the walk; the stale in-memory value still
      // reads as quotaBytes, so a "skip the write when unchanged" optimisation here would leave the
      // DB marker null and force every later mount to repeat the full O(files) walk. Writing the
      // marker unconditionally (idempotent) is cheap and keeps the fast path available after recovery.
      await this.dbUpdateBucketQuota(row.bucketId, null, rowQuota, projectId).catch((e) =>
        CORE_LOGGER.error(
          `Quota reconcile: cannot persist quota for ${row.bucketId}: ${e?.message ?? e}`
        )
      )
    }
    CORE_LOGGER.info(
      `Persistent-storage quota reconcile: applied ${applied}/${rows.length} buckets ` +
        `(per-bucket cap)` +
        (failed > 0 ? `, ${failed} failed` : '')
    )
    // A bucket left without its hard cap is QUARANTINED, not fatal. Aborting the whole node here
    // (the previous behaviour) let one tenant brick an enforced node at startup: a `chattr -R`
    // that fails or times out on a symlink / huge / immutable file the tenant planted in its own
    // rw bucket would stop the node from booting. Instead keep the node up and serving every other
    // bucket; the per-bucket cap guarantee is preserved because writes to a quarantined bucket are
    // re-verified and refused if still uncapped (uploadFile under enforcement; ensureRwBucketQuota
    // for rw mounts). A global failure (cannot even list buckets, above) still aborts under
    // enforcement — that is not attributable to one bucket.
    if (failed > 0 && enforced) {
      CORE_LOGGER.error(
        `Persistent-storage quota reconcile: ${failed} bucket(s) could not be hard-capped under ` +
          `PERSISTENT_STORAGE_QUOTA_ENFORCED and are QUARANTINED (writes refused until they can be ` +
          `capped): ${[...this.quotaReconcileFailed].join(', ')}`
      )
    }
  }

  // Test/introspection: bucketIds the last reconcile could not hard-cap (quarantined).
  public getQuarantinedBuckets(): string[] {
    return [...this.quotaReconcileFailed]
  }

  // Remove the node-applied hard limit from every bucket this node previously capped (called by
  // reconcileQuotas when PERSISTENT_STORAGE_MAX_BUCKET_SIZE is 0). Applying a hard limit of 0 means
  // "unlimited" on both xfs and ext4, so this lifts the cap while leaving the dir's project tag in
  // place; the recorded maxSizeBytes is cleared but the projectId is kept so a later re-enable
  // reuses the same id. Best-effort: a failure on one bucket is logged and the rest continue.
  private async clearAppliedQuotas(): Promise<void> {
    let rows
    try {
      rows = await this.dbListAllBuckets()
    } catch (e: any) {
      CORE_LOGGER.error(`Quota clear: cannot list buckets: ${e?.message ?? e}`)
      return
    }
    let cleared = 0
    for (const row of rows) {
      // Nothing to clear for a bucket this node never capped (no project id recorded).
      if (typeof row.projectId !== 'number') continue
      const dir = path.resolve(this.bucketPath(row.bucketId))
      try {
        await fsp.access(dir)
      } catch (e: any) {
        // Only a confirmed absence (ENOENT) means the bucket is not on this disk. Any other error
        // (e.g. EACCES on an existing dir) leaves a real bucket whose old kernel limit may still
        // reject writes even though the configured limit is now 0 — report it and continue.
        if (e?.code !== 'ENOENT') {
          CORE_LOGGER.error(
            `Quota clear: cannot access bucket dir ${dir}: ${e?.message ?? e}`
          )
        }
        continue
      }
      // Clearing only sets the limit to 0 (unlimited); the inode tags can stay. The bucket already
      // has a recorded project id, so the subtree was fully tagged before — skip the walk.
      const ok = await this.applyBucketQuota(row.bucketId, dir, row.projectId, 0, true)
      if (!ok) {
        CORE_LOGGER.error(
          `Quota clear: could not lift the disk limit on bucket ${row.bucketId}`
        )
        continue
      }
      await this.dbUpdateBucketQuota(row.bucketId, null, null, row.projectId).catch((e) =>
        CORE_LOGGER.error(
          `Quota clear: cannot clear recorded quota for ${row.bucketId}: ${e?.message ?? e}`
        )
      )
      cleared++
    }
    if (cleared > 0) {
      CORE_LOGGER.info(
        `Persistent-storage quota reconcile: lifted node-applied disk limits on ${cleared} bucket(s)`
      )
    }
  }
}
/* eslint-enable security/detect-non-literal-fs-filename */
