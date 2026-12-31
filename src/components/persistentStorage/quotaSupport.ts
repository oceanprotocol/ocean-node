import fsp from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import { execFile } from 'node:child_process'
import { constants as OS_CONSTANTS } from 'node:os'
import { randomUUID } from 'crypto'
import { CORE_LOGGER } from '../../utils/logging/common.js'

/*
 * Kernel-enforced per-bucket disk quotas via XFS/ext4 project quotas.
 *
 * A project quota attaches a hard block limit to an inode subtree (the bucket dir), not to a
 * mount, so it survives a Docker bind mount and charges any writer (the node's own upload API
 * AND a container writing through an `rw` bucket mount) with EDQUOT at the syscall. Applying a
 * project quota needs CAP_SYS_ADMIN against a filesystem already mounted with project-quota
 * support (XFS `pquota`/`prjquota`, ext4 `project` feature + `prjquota` mount). This module
 * probes for that capability at startup and applies/updates limits per bucket.
 *
 * Privilege model: the node process carries CAP_SYS_ADMIN (deployment grants `cap_add:
 * [SYS_ADMIN]` and runs the quota step as root, or setcap's the quota binaries). Re-tagging files
 * CREATED BY ANOTHER UID additionally needs CAP_FOWNER (the project-id set is owner-or-CAP_FOWNER
 * gated), and traversing restrictive-mode (e.g. 0700/0000) dirs such a workload may have created
 * needs CAP_DAC_OVERRIDE: a service/compute image that runs as root writes root-owned files into
 * its rw bucket, and a uid-1000 node without these gets EPERM/EACCES on the next `chattr -R` /
 * `project -s` re-walk, failing the apply and leaving the bucket uncapped. The shipped image setcaps
 * the quota binaries with cap_sys_admin+cap_fowner+cap_dac_override, and the latter two are in
 * Docker's default capability set. Note the re-walk only runs the FIRST time a bucket is tagged
 * (see applyProjectQuota's skip-when-already-tagged fast path), so this applies to the initial tag
 * / startup reconcile, not every mount. See docs/persistentStorage.md "Configuring XFS/ext4 project
 * quotas".
 *
 * All external tooling is invoked with execFile (argv, no shell) — never string-interpolated
 * into a shell — so bucket ids / paths cannot inject commands.
 */

export type QuotaProbeReason =
  | 'ok'
  | 'fs-unsupported' // not XFS/ext4, or not mounted with project quota
  | 'not-mounted'
  | 'not-enforcing' // tags + limits are accepted but writes past the limit are NOT rejected
  | 'no-permission' // no CAP_SYS_ADMIN (or userns-remapped root)
  | 'tooling-missing' // xfs_quota / setquota / chattr absent
  | 'unknown'

export type QuotaFsType = 'xfs' | 'ext4' | 'unknown'

export interface QuotaSupport {
  ok: boolean
  reason: QuotaProbeReason
  fsType: QuotaFsType
  mountPoint?: string
  detail?: string
}

const EXEC_TIMEOUT_MS = 10_000

// Project ids are allocated SEQUENTIALLY from the bucket registry (max(projectId)+1), starting
// at this base, and stored on the bucket row. Sequential allocation is collision-free (unlike a
// hash into a fixed space), which matters because a shared project id would merge two buckets
// into one quota pool and let one tenant's writes starve the other. The probe id below is kept
// above any value this will realistically reach.
export const PROJECT_ID_BASE = 100_000
// Reserved id used only by the startup capability probe; never allocated to a bucket.
export const PROBE_PROJECT_ID = 0xffff_fff0

// Inode (file-count) hard limit derived from the block limit. A block quota alone does NOT bound
// the number of inodes a tenant can create: on ext4 a 0-byte file consumes an inode but no blocks,
// and on XFS inodes are not charged to the project block quota at all, so an rw mount could create
// millions of empty files and exhaust the filesystem's shared inode table (ENOSPC for every bucket
// on the fs) or, on XFS, push real disk use past the cap. We therefore set an inode hard limit
// alongside every block limit. One inode per 4 KiB of quota is generous for real data files (most
// are far larger) while still capping the empty-file attack to roughly what the block limit would
// allow anyway. A floor keeps tiny buckets usable. limitBytes<=0 (clearing) ⇒ 0 = unlimited inodes.
export const QUOTA_BYTES_PER_INODE = 4096
export const QUOTA_MIN_INODE_LIMIT = 1024
export function deriveInodeHardLimit(limitBytes: number): number {
  if (limitBytes <= 0) return 0
  return Math.max(QUOTA_MIN_INODE_LIMIT, Math.ceil(limitBytes / QUOTA_BYTES_PER_INODE))
}

function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error) {
        ;(error as any).stdout = stdout
        ;(error as any).stderr = stderr
        return reject(error)
      }
      resolve({ stdout, stderr })
    })
  })
}

// Filesystem type as reported by statfs. coreutils stat reports 'xfs' for XFS and
// 'ext2/ext3' for ext2/3/4 (they share a magic). Returns 'unknown' on any failure.
async function detectFsType(folder: string): Promise<QuotaFsType> {
  try {
    const { stdout } = await run('stat', ['-f', '-c', '%T', folder])
    const t = stdout.trim().toLowerCase()
    if (t === 'xfs') return 'xfs'
    if (t.startsWith('ext')) return 'ext4'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// Mount point of the filesystem holding `folder` (coreutils stat %m). Needed as the
// filesystem argument to xfs_quota / setquota.
async function detectMountPoint(folder: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('stat', ['-c', '%m', folder])
    const mp = stdout.trim()
    return mp.length > 0 ? mp : undefined
  } catch {
    return undefined
  }
}

function classifyError(e: any): QuotaProbeReason {
  const code = e?.code
  // execFile's error message echoes the whole command line, which includes the probe directory
  // ".quota-probe-<uuid>" — whose name contains "quota". Strip that token before substring matching
  // so a genuinely different failure is not misclassified as 'not-mounted' by the bare 'quota' match.
  const msg = `${e?.stderr ?? ''} ${e?.message ?? ''}`
    .toLowerCase()
    .replace(/\.quota-probe-\S*/g, '')
  if (code === 'ENOENT') return 'tooling-missing'
  if (
    msg.includes('permission denied') ||
    msg.includes('operation not permitted') ||
    msg.includes('eperm') ||
    msg.includes('not privileged')
  ) {
    return 'no-permission'
  }
  if (
    msg.includes('no such device') ||
    msg.includes('not supported') ||
    msg.includes('enotsup') ||
    msg.includes('einval') ||
    msg.includes('invalid argument') ||
    msg.includes('quota') ||
    msg.includes('not a mountpoint') ||
    msg.includes('not mounted')
  ) {
    return 'not-mounted'
  }
  return 'unknown'
}

// Pure parse + compare of `lsattr -pd` output; exported for unit tests. Field 0 is the inode's
// project number, field 1 the flag string. Fails closed (throws) unless the project id matches and
// (when `requireInheritFlag`) the project-inherit flag ('P') is set: without inheritance, new
// files/dirs created under the bucket root would NOT get the project id, so writes beneath an
// otherwise-tagged root would go uncounted — a missing 'P' is as much an uncapped bucket as a
// missing id.
//
// `requireInheritFlag` is false on XFS: `xfs_quota project -s` sets the project id and the inherit
// behaviour together on the directory, and lsattr only surfaces 'P' on XFS from Linux 5.13 (RHEL 8
// and other < 5.13 kernels report a correctly tagged dir WITHOUT 'P'), so demanding 'P' there would
// fail closed on a correct tag. On ext4 we set the flag explicitly with `chattr +P` and lsattr
// reports it reliably, so the check stays on.
export function assertProjectTagMatches(
  lsattrStdout: string,
  projectId: number,
  absolute: string,
  requireInheritFlag = true
): void {
  const fields = lsattrStdout.trim().split(/\s+/)
  const tagged = parseInt(fields[0], 10)
  const flags = fields[1] ?? ''
  if (tagged !== projectId) {
    throw new Error(
      `project-tag verification failed on ${absolute}: expected project ${projectId}, got ` +
        `${Number.isNaN(tagged) ? 'none' : tagged}`
    )
  }
  if (requireInheritFlag && !flags.includes('P')) {
    throw new Error(
      `project-tag verification failed on ${absolute}: project-inherit flag (P) not set ` +
        `(flags: ${flags || 'none'})`
    )
  }
}

// Read the applied project id + inherit flag back from the subtree root and confirm they match.
// `lsattr -p` reads them via the generic FS_IOC_FSGETXATTR / FS_IOC_GETFLAGS ioctls, which BOTH ext4
// and XFS implement, so it reads back what the apply just set on either filesystem (-d reports the
// dir itself, not its contents). A quota tool that prints an error yet exits 0 (e.g. xfs_quota
// `project -s` given a path it cannot resolve) would otherwise leave the tree UNTAGGED while the
// separate limit command succeeds, making the node report an uncapped bucket as capped — defeating
// the hard-cap guarantee. FAIL CLOSED: a read failure throws too (not just a mismatch), so the caller
// treats the bucket as uncapped — applyBucketQuota catches the throw and returns false, so
// best-effort soft-accounts, enforced create/upload refuses, and reconcile quarantines the single
// bucket; never a silent uncapped write, and never a node-down. lsattr absence is a non-issue here:
// the startup capability probe runs this same apply, so ENOENT surfaces as `tooling-missing`
// (support not ok) before any real bucket is served, and this runtime path then never executes.
async function verifyProjectTag(
  absolute: string,
  projectId: number,
  fsType: QuotaFsType
): Promise<void> {
  const { stdout } = await run('lsattr', ['-pd', absolute])
  // XFS: project id only (the inherit 'P' flag is not surfaced by lsattr on < 5.13 kernels even on a
  // correctly tagged dir — see assertProjectTagMatches). ext4: require 'P' (set via chattr +P).
  assertProjectTagMatches(stdout, projectId, absolute, fsType !== 'xfs')
}

// True when the subtree ROOT already carries the target project id (and, on ext4, the inherit
// flag). Reads a single inode (cheap) and never throws — a read failure or any mismatch returns
// false so the caller re-applies. Used to skip the expensive recursive re-tag on an already-tagged
// bucket (see applyProjectQuota).
async function isRootProjectTagged(
  absolute: string,
  projectId: number,
  fsType: QuotaFsType
): Promise<boolean> {
  try {
    await verifyProjectTag(absolute, projectId, fsType)
    return true
  } catch {
    return false
  }
}

// Apply (create + set) a project-quota hard limit on `folder`. limitBytes <= 0 clears the
// limit (unlimited). Throws on failure; the caller classifies/degrades.
export async function applyProjectQuota(
  folder: string,
  projectId: number,
  limitBytes: number,
  fsType: QuotaFsType,
  mountPoint: string,
  assumeTagged = false,
  // Invoked exactly once, BEFORE the O(files) recursive (re)tag actually runs (i.e. only when the
  // fast-path skip does NOT apply). The caller uses it to durably mark initialization INCOMPLETE
  // before the walk, so a walk interrupted after tagging the root but before its descendants is not
  // mistaken for complete on the next retry (the completion marker is re-set only after a successful
  // apply). Never called on the fast-path skip. If it throws, the apply aborts before any tagging.
  onBeforeRecursiveTag?: () => Promise<void>
): Promise<void> {
  const absolute = path.resolve(folder)
  // Skip the recursive re-tag when the subtree was ALREADY fully tagged for this project id. The
  // recursive step (`chattr -R` on ext4, `xfs_quota project -s` on XFS) walks the WHOLE bucket —
  // O(files) — and runs under the node's single global quota lock, so re-walking on every rw/output
  // mount lets one tenant with a large bucket stall bucket creation, uploads and rw mounts for
  // everyone. It is only needed the FIRST time a (possibly populated) bucket is tagged: once every
  // inode carries the id + inherit behaviour, files created afterwards inherit the id from the
  // kernel, so a re-walk changes nothing.
  //
  // The skip requires TWO independent signals, because neither alone is sound:
  //   - `assumeTagged`: the caller's DURABLE proof that an EARLIER apply ran the walk to completion
  //     (the bucket row records a size only after applyProjectQuota returned without throwing, i.e.
  //     after the walk finished). The live root inode tag is NOT such proof: a `chattr -R` that
  //     timed out AFTER tagging the root but BEFORE finishing descendants leaves the root tagged yet
  //     descendants uncounted — relying on the root tag alone would then skip the walk forever and
  //     leave those descendants outside the quota (silent uncapped writes).
  //   - the live root tag (`isRootProjectTagged`): a storage move / fs reset can drop the kernel tag
  //     while the durable marker survives, so even with `assumeTagged` we re-walk when the root is no
  //     longer tagged.
  // Those two signals are still not enough on their OWN for a re-walk: after a storage move the
  // marker survives, the re-walk runs, and if THAT walk is interrupted after tagging only the root,
  // the marker + now-tagged root would make the next retry skip the unfinished walk (uncapped
  // descendants). `onBeforeRecursiveTag` closes that: whenever a walk is actually going to run, the
  // caller durably clears the completion marker FIRST, so an interrupted re-walk leaves the bucket
  // marked incomplete and every retry re-walks until one completes.
  // The hard limit is still (re)applied below unconditionally (cheap, no walk) and the read-back
  // still verifies the live kernel tag, so the hard-cap guarantee is unchanged — only the redundant
  // walk is skipped.
  const alreadyTagged =
    assumeTagged && (await isRootProjectTagged(absolute, projectId, fsType))
  // A walk is about to run (not the fast-path skip): let the caller mark init incomplete first.
  if (!alreadyTagged && onBeforeRecursiveTag) {
    await onBeforeRecursiveTag()
  }
  if (fsType === 'xfs') {
    // xfs_quota parses the `-c` command string and splits it on whitespace, so a path containing
    // a space (e.g. "/srv/ocean storage") is truncated at the first space: the subtree is tagged
    // under the wrong (or nonexistent) path while the separate limit command can still succeed,
    // leaving an UNTAGGED, uncapped bucket. execFile cannot help — the split is inside xfs_quota.
    // Fail closed rather than silently mis-tag (ext4 uses argv and is unaffected).
    if (/\s/.test(absolute)) {
      throw new Error(
        `XFS project-quota path must not contain whitespace (xfs_quota -c splits on spaces): ${absolute}`
      )
    }
    // tag the subtree with the project id (skipped when the root is already tagged), then set the
    // hard block limit.
    //
    // A6 (tenant swaps a subdirectory for a symlink mid-walk): both quota tools traverse with
    // AT_SYMLINK_NOFOLLOW (verified empirically on xfsprogs 5.13 and e2fsprogs trixie), so the walk
    // NEVER follows a swapped symlink onto another tenant's tree — the cross-tenant tagging the
    // finding feared does not happen. On ext4 `chattr -R` ERRORS on the symlink (non-zero exit →
    // run() rejects → the apply fails closed → the bucket is quarantined); on XFS `xfs_quota
    // project -s` simply SKIPS it and exits 0. Skipping is safe here: the only entries it skips are
    // symlinks and special files (FIFOs/sockets/devices), none of which can hold the tenant's bulk
    // data IN the bucket — a regular file is always tagged, and a directory full of files is not a
    // symlink, so there is no reachable way to leave in-bucket bulk data untagged. We therefore do
    // NOT parse xfs_quota's output for a skip (that message is version-specific and not a security
    // signal); the root-tag read-back below still guarantees the subtree root carries the id.
    if (!alreadyTagged) {
      await run('xfs_quota', [
        '-x',
        '-c',
        `project -s -p ${absolute} ${projectId}`,
        mountPoint
      ])
    }
    await run('xfs_quota', [
      '-x',
      '-c',
      `limit -p bhard=${Math.max(0, limitBytes)} ihard=${deriveInodeHardLimit(
        limitBytes
      )} ${projectId}`,
      mountPoint
    ])
    // Read the project id back on the subtree ROOT (cheap, single inode — not a `project -c` re-walk
    // of the whole tree, which is costly and brittle across xfsprogs versions) and fail closed. This
    // catches the xfsprogs case where `project -s` prints an error yet exits 0 (e.g. a path it could
    // not resolve) and leaves the subtree untagged while the separate limit command still succeeds.
    // The whitespace trigger is already rejected above; this closes the remaining "exit 0 but
    // untagged" gap.
    await verifyProjectTag(absolute, projectId, 'xfs')
    return
  }
  if (fsType === 'ext4') {
    // Tag the inode subtree with the project id + inherit flag, then set the hard limit.
    // `-R` is required so that EXISTING descendants (files and subdirs already in the bucket
    // when quotas are (re)applied — e.g. startup reconcile over a populated bucket) are tagged
    // too: without it only the root dir is tagged and the inherit flag affects just NEW files,
    // leaving pre-existing files outside the project and writes to them uncounted. On a freshly
    // created (empty) bucket `-R` is a cheap no-op. Skipped when the root is already tagged (the
    // one-time walk already ran and new files inherit the id).
    //
    // The project id and the project-inherit flag (+P) MUST be applied in two steps: +P is a
    // DIRECTORY-ONLY attribute, and `chattr +P` on a regular file errors ("Operation not
    // supported"). A combined `chattr -R -p <id> +P` therefore exits non-zero on any bucket that
    // already holds a regular file (a bucket populated before quotas were enabled), failing the
    // apply and quarantining the bucket forever. So: (1) set the project id on EVERY inode in the
    // subtree (valid on files and dirs), then (2) set +P only on DIRECTORIES, found with `find`.
    // New files created afterwards inherit the id from their +P-tagged parent dir. On a freshly
    // created empty bucket step (2) still tags the single root dir. argv only (no shell); `find`'s
    // own -exec runs chattr directly, so bucket ids / paths cannot inject commands.
    // NOTE: `find` itself must traverse the subtree, including workload-created root-owned
    // 0700/0000 dirs, so the shipped image grants it CAP_DAC_OVERRIDE (see Dockerfile) — without it
    // the walk exits non-zero on such a dir, failing the apply and quarantining a valid bucket.
    if (!alreadyTagged) {
      await run('chattr', ['-R', '-p', String(projectId), absolute])
      await run('find', [absolute, '-type', 'd', '-exec', 'chattr', '+P', '{}', '+'])
    }
    // setquota -P <projid> <blockSoft> <blockHard> <inodeSoft> <inodeHard> <filesystem>
    // block units are 1K blocks. The inode hard limit (derived from the block limit) caps the
    // number of files so an rw mount cannot exhaust the fs inode table with empty files.
    const hardKB = Math.ceil(Math.max(0, limitBytes) / 1024)
    const inodeHard = deriveInodeHardLimit(limitBytes)
    await run('setquota', [
      '-P',
      String(projectId),
      '0',
      String(hardKB),
      '0',
      String(inodeHard),
      mountPoint
    ])
    // Read the tag back and fail closed on a mismatch, so a chattr/setquota that reported success
    // without actually tagging the subtree cannot make the node treat the bucket as capped.
    await verifyProjectTag(absolute, projectId, 'ext4')
    return
  }
  throw new Error(`Project quota not supported for filesystem type: ${fsType}`)
}

// Write past `limitBytes` into `dir` and report whether the kernel REJECTED the over-limit write
// (quota enforced) or ACCEPTED it (accounting-only / not enforced). The file lives under the
// project-tagged probe dir, so with enforcement the write hits EDQUOT; ENOSPC (a genuinely full
// host disk during the probe) is also treated as "write stopped" rather than a false negative.
// Any other error propagates so the caller's classifier can report it. Always removes its fill file.
async function probeQuotaEnforced(dir: string, limitBytes: number): Promise<boolean> {
  const fillPath = path.join(dir, 'enforcement-probe.bin')
  const chunk = Buffer.alloc(64 * 1024)
  const total = limitBytes + 512 * 1024 // write comfortably past the cap
  let handle: FileHandle | undefined
  try {
    handle = await fsp.open(fillPath, 'w')
    let written = 0
    while (written < total) {
      // Each write() is a separate syscall, so the hard limit surfaces as EDQUOT mid-fill. Advance
      // by the bytes the kernel ACTUALLY accepted (not the chunk length): a short write that
      // resolves without error must not let the loop exit early and misreport enforcement as off.
      const { bytesWritten } = await handle.write(chunk)
      if (bytesWritten <= 0) break // no progress and no error — stop rather than spin
      written += bytesWritten
    }
    // The entire over-limit write was accepted ⇒ the limit is not enforced.
    return false
  } catch (e: any) {
    // The over-limit write was rejected ⇒ enforcement is on. EDQUOT is the signal, but libuv/Node
    // does NOT map errno 122 (EDQUOT on Linux) to a named code: on ext4 the rejected write surfaces
    // with e.errno === -122 and e.code 'UNKNOWN' ("Unknown system error -122"), NOT 'EDQUOT'. Match
    // the numeric errno too, otherwise the probe misreads real enforcement as "not enforced" and a
    // node configured to require quotas refuses to start. ENOSPC (a genuinely full host disk during
    // the probe) likewise counts as "write stopped".
    if (
      e?.code === 'EDQUOT' ||
      e?.code === 'ENOSPC' ||
      e?.errno === -OS_CONSTANTS.errno.EDQUOT ||
      e?.errno === -OS_CONSTANTS.errno.ENOSPC
    ) {
      return true
    }
    throw e
  } finally {
    await handle?.close().catch(() => {})
    await fsp.rm(fillPath, { force: true }).catch(() => {})
  }
}

/**
 * Probe whether per-bucket project quotas can be applied AND enforced under `baseFolder`. Creates a
 * temp subdir, assigns a project id + a tiny hard limit, then writes past that limit and requires
 * EDQUOT; classifies any error and always cleans up. Returns a structured reason (never throws) so
 * the startup log is actionable.
 */
export async function checkPersistentStorageQuotaSupport(
  baseFolder: string
): Promise<QuotaSupport> {
  const fsType = await detectFsType(baseFolder)
  const mountPoint = await detectMountPoint(baseFolder)
  if (fsType === 'unknown') {
    return {
      ok: false,
      reason: 'fs-unsupported',
      fsType,
      mountPoint,
      detail: `filesystem of ${baseFolder} is neither XFS nor ext4`
    }
  }
  if (!mountPoint) {
    return {
      ok: false,
      reason: 'not-mounted',
      fsType,
      detail: `could not resolve the mount point of ${baseFolder}`
    }
  }

  const probeDir = path.join(baseFolder, `.quota-probe-${randomUUID()}`)
  // A reserved high project id, never allocated to a real bucket.
  const probeProjId = PROBE_PROJECT_ID
  // Small enough that a single probe write crosses it, but comfortably above the XFS 512-byte
  // block-quota granularity and the ext4 1K block rounding (so it is not itself an "unlimited" cap).
  const PROBE_LIMIT_BYTES = 256 * 1024
  try {
    await fsp.mkdir(probeDir, { recursive: true })
    await applyProjectQuota(probeDir, probeProjId, PROBE_LIMIT_BYTES, fsType, mountPoint)
    // A filesystem can ACCEPT the project tag + limit yet never ENFORCE them: XFS mounted
    // `pqnoenforce`, or ext4 with the `project` feature but quotas not actually turned on, does
    // accounting only. The tag/limit commands above then all succeed while writes past the cap are
    // allowed — the node would admit uncapped rw mounts believing they are hard-capped. Prove real
    // enforcement by writing past the probe limit and REQUIRING EDQUOT (fail closed if it does not).
    const enforced = await probeQuotaEnforced(probeDir, PROBE_LIMIT_BYTES)
    // clear the probe limit again so the id is left unused
    await applyProjectQuota(probeDir, probeProjId, 0, fsType, mountPoint, true).catch(
      () => {}
    )
    if (!enforced) {
      return {
        ok: false,
        reason: 'not-enforcing',
        fsType,
        mountPoint,
        detail:
          `project quotas can be set under ${baseFolder} but are NOT enforced (a write past the ` +
          `limit was accepted) — mount with enforcement (XFS: pquota/prjquota, not pqnoenforce; ` +
          `ext4: quotas turned on), not accounting-only`
      }
    }
    return { ok: true, reason: 'ok', fsType, mountPoint }
  } catch (e: any) {
    return {
      ok: false,
      reason: classifyError(e),
      fsType,
      mountPoint,
      detail: (e?.stderr || e?.message || String(e)).toString().trim().slice(0, 300)
    }
  } finally {
    await fsp.rm(probeDir, { recursive: true, force: true }).catch(() => {})
  }
}

// Shared, process-wide result of the startup probe, set by src/index.ts. The LocalFS backend
// reads it to decide whether to apply hard quotas or fall back to soft (du) accounting.
let quotaRuntime: QuotaSupport | null = null

export function setQuotaRuntimeSupport(support: QuotaSupport | null): void {
  quotaRuntime = support
  if (support) {
    CORE_LOGGER.debug(
      `Persistent-storage quota runtime set: ok=${support.ok} reason=${support.reason} fs=${support.fsType}`
    )
  }
}

export function getQuotaRuntimeSupport(): QuotaSupport | null {
  return quotaRuntime
}
