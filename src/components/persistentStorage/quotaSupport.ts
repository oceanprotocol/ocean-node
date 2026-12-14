import fsp from 'fs/promises'
import path from 'path'
import { execFile } from 'node:child_process'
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
 * gated): a service/compute image that runs as root writes root-owned files into its rw bucket,
 * and a uid-1000 node without CAP_FOWNER gets EPERM on the next `chattr -R` / `project -s` re-walk,
 * failing the apply and leaving the bucket uncapped. The shipped image setcaps the quota binaries
 * with cap_sys_admin+cap_fowner, and CAP_FOWNER is in Docker's default capability set. See
 * docs/persistentStorage.md "Configuring XFS/ext4 project quotas".
 *
 * All external tooling is invoked with execFile (argv, no shell) — never string-interpolated
 * into a shell — so bucket ids / paths cannot inject commands.
 */

export type QuotaProbeReason =
  | 'ok'
  | 'fs-unsupported' // not XFS/ext4, or not mounted with project quota
  | 'not-mounted'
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
  const msg = `${e?.stderr ?? ''} ${e?.message ?? ''}`.toLowerCase()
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
// project number, field 1 the flag string. Fails closed (throws) unless BOTH the project id matches
// AND the project-inherit flag ('P') is set: without inheritance, new files/dirs created under the
// bucket root would NOT get the project id, so writes beneath an otherwise-tagged root would go
// uncounted — a missing 'P' is as much an uncapped bucket as a missing id.
export function assertProjectTagMatches(
  lsattrStdout: string,
  projectId: number,
  absolute: string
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
  if (!flags.includes('P')) {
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
async function verifyProjectTag(absolute: string, projectId: number): Promise<void> {
  const { stdout } = await run('lsattr', ['-pd', absolute])
  assertProjectTagMatches(stdout, projectId, absolute)
}

// Apply (create + set) a project-quota hard limit on `folder`. limitBytes <= 0 clears the
// limit (unlimited). Throws on failure; the caller classifies/degrades.
export async function applyProjectQuota(
  folder: string,
  projectId: number,
  limitBytes: number,
  fsType: QuotaFsType,
  mountPoint: string
): Promise<void> {
  const absolute = path.resolve(folder)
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
    // tag the subtree with the project id, then set the hard block limit
    await run('xfs_quota', [
      '-x',
      '-c',
      `project -s -p ${absolute} ${projectId}`,
      mountPoint
    ])
    await run('xfs_quota', [
      '-x',
      '-c',
      `limit -p bhard=${Math.max(0, limitBytes)} ${projectId}`,
      mountPoint
    ])
    // Read the project id + inherit flag back on the subtree ROOT (cheap, single inode — not a
    // `project -c` re-walk of the whole tree, which is costly and brittle across xfsprogs versions)
    // and fail closed. This catches the xfsprogs case where `project -s` prints an error yet exits 0
    // (e.g. a path it could not resolve) and leaves the subtree untagged while the separate limit
    // command still succeeds. The whitespace trigger is already rejected above; this closes the
    // remaining "exit 0 but untagged" gap.
    await verifyProjectTag(absolute, projectId)
    return
  }
  if (fsType === 'ext4') {
    // Tag the inode subtree with the project id + inherit flag, then set the hard limit.
    // `-R` is required so that EXISTING descendants (files and subdirs already in the bucket
    // when quotas are (re)applied — e.g. startup reconcile over a populated bucket) are tagged
    // too: without it only the root dir is tagged and the inherit flag affects just NEW files,
    // leaving pre-existing files outside the project and writes to them uncounted. On a freshly
    // created (empty) bucket `-R` is a cheap no-op.
    await run('chattr', ['-R', '-p', String(projectId), '+P', absolute])
    // setquota -P <projid> <blockSoft> <blockHard> <inodeSoft> <inodeHard> <filesystem>
    // block units are 1K blocks
    const hardKB = Math.ceil(Math.max(0, limitBytes) / 1024)
    await run('setquota', [
      '-P',
      String(projectId),
      '0',
      String(hardKB),
      '0',
      '0',
      mountPoint
    ])
    // Read the tag back and fail closed on a mismatch, so a chattr/setquota that reported success
    // without actually tagging the subtree cannot make the node treat the bucket as capped.
    await verifyProjectTag(absolute, projectId)
    return
  }
  throw new Error(`Project quota not supported for filesystem type: ${fsType}`)
}

/**
 * Probe whether per-bucket project quotas can be applied under `baseFolder`. Creates a temp
 * subdir, tries to assign a project id + a tiny hard limit, classifies the error and always
 * cleans up. Returns a structured reason (never throws) so the startup log is actionable.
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
  try {
    await fsp.mkdir(probeDir, { recursive: true })
    await applyProjectQuota(probeDir, probeProjId, 1024 * 1024, fsType, mountPoint)
    // clear the probe limit again so the id is left unused
    await applyProjectQuota(probeDir, probeProjId, 0, fsType, mountPoint).catch(() => {})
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
