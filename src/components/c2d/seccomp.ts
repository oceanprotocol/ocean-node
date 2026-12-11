import fs from 'fs'
import { CORE_LOGGER } from '../../utils/logging/common.js'

/*
 * Bucket-quota seccomp guard.
 *
 * A workload with a read-write bucket bind-mount OWNS the files it creates there. On ext4
 * `ext4_ioctl_setproject()` gates a project-id change on `inode_owner_or_capable()` — i.e. the
 * file OWNER may re-tag it, with NO capability required — so `CapDrop: ['ALL']` does not stop it
 * (the ioctl is owner-gated, not capability-gated). A hostile workload can therefore set its
 * files' project id to 0 (unaccounted → escapes its own kernel disk quota) or to another bucket's
 * sequential id (PROJECT_ID_BASE=100000, predictable → fills another tenant's quota). It can also
 * set the immutable flag (+i) so the node's later `chattr -p` fails (a startup DoS).
 *
 * The only per-container lever that stops this regardless of filesystem is a seccomp filter on the
 * ioctl(2) requests that carry the project id / inode flags. We layer those deny rules on top of a
 * base profile (ideally Docker's default, via C2D_SECCOMP_BASE_PROFILE_PATH) and pass the result
 * as a `seccomp=<json>` SecurityOpt on compute and service containers. Layering a conditional
 * `ioctl` deny over a base that also allows `ioctl` unconditionally is exactly how Docker's own
 * default profile denies TIOCSTI/TIOCLINUX, so the conditional deny takes effect on that base too.
 *
 * The comparison is a MASKED equality on the low 32 bits (SCMP_CMP_MASKED_EQ, mask 0xffffffff), not
 * a plain SCMP_CMP_EQ: seccomp inspects the raw 64-bit syscall register, but the kernel truncates
 * `ioctl`'s `cmd` to `unsigned int` AFTER the filter runs, so a plain exact match on the full
 * register is bypassable by setting any high bit (e.g. request | 0x100000000) — the kernel still
 * performs the dangerous request while the exact-match rule misses it. Masking to the low 32 bits
 * denies every such alias.
 */

// ioctl request numbers (x86_64 / arm64 share these values).
export const FS_IOC_FSSETXATTR = 0x401c5820 // 1075868704 — carries fsx_projid (the re-tag vector)
export const FS_IOC_SETFLAGS = 0x40086602 //   1074310146 — sets inode flags (projinherit, +i)
export const FS_IOC32_SETFLAGS = 0x40046602 // 1074048514 — 32-bit variant of FS_IOC_SETFLAGS

const DENY_IOCTL_REQUESTS = [FS_IOC_FSSETXATTR, FS_IOC_SETFLAGS, FS_IOC32_SETFLAGS]

// Compare only the low 32 bits of the ioctl request: the kernel ignores the high bits of `cmd`.
const IOCTL_REQUEST_MASK = 0xffffffff

export interface SeccompProfile {
  defaultAction: string
  syscalls?: SeccompSyscallRule[]
  [key: string]: unknown
}

interface SeccompSyscallRule {
  names: string[]
  action: string
  errnoRet?: number
  args?: { index: number; value: number; valueTwo?: number; op: string }[]
  [key: string]: unknown
}

// Minimal fallback base used only when no base profile is configured. defaultAction ALLOW keeps
// the container working but does NOT carry Docker's default syscall hardening — operators who want
// that should point C2D_SECCOMP_BASE_PROFILE_PATH at Docker's default profile and the guard layers
// the deny rules on top. These containers already run with CapDrop: ['ALL'] + no-new-privileges.
const FALLBACK_BASE: SeccompProfile = { defaultAction: 'SCMP_ACT_ALLOW', syscalls: [] }

// Returns `base` with the ioctl deny rules PREPENDED to its syscalls, so they take precedence over
// any later allow-all `ioctl` entry in the base profile. Does not mutate the input.
export function buildBucketQuotaSeccompProfile(base?: SeccompProfile): SeccompProfile {
  const src = base ?? FALLBACK_BASE
  const existing = Array.isArray(src.syscalls) ? src.syscalls : []
  const denies: SeccompSyscallRule[] = DENY_IOCTL_REQUESTS.map((request) => ({
    names: ['ioctl'],
    action: 'SCMP_ACT_ERRNO',
    errnoRet: 1, // EPERM
    // SCMP_CMP_MASKED_EQ: deny when (arg1 & value) === valueTwo, i.e. the low 32 bits of the
    // request equal `request` — catches high-bit aliases the kernel truncates back to the same cmd.
    args: [
      {
        index: 1,
        value: IOCTL_REQUEST_MASK,
        valueTwo: request,
        op: 'SCMP_CMP_MASKED_EQ'
      }
    ]
  }))
  return { ...src, syscalls: [...denies, ...existing] }
}

function loadBaseProfile(profilePath?: string): SeccompProfile | undefined {
  if (!profilePath) return undefined
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const raw = fs.readFileSync(profilePath, 'utf-8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.defaultAction !== 'string') {
      throw new Error('missing a string "defaultAction" — not a seccomp profile')
    }
    return parsed as SeccompProfile
  } catch (e: any) {
    // Fall back to the minimal base (logged): a broken base path must not silently drop the guard,
    // and must not crash container creation either.
    CORE_LOGGER.error(
      `C2D_SECCOMP_BASE_PROFILE_PATH="${profilePath}" could not be loaded (${
        e?.message ?? e
      }); using the minimal fallback base for the bucket-quota seccomp guard`
    )
    return undefined
  }
}

function isTruthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') return ['true', '1', 'yes'].includes(v.trim().toLowerCase())
  return false
}

// A compute/service job has a WRITABLE bucket mount when it declares an rw `buckets[]` entry or an
// `outputBucketId` (always mounted rw at /data/outputs). Only such a mount gives the workload a
// file it owns on a project-quota tree — the sole case the bucket-quota seccomp guard protects —
// so the guard is applied only then (otherwise it is useless overhead that drops Docker's default
// profile for nothing).
export function hasWritableBucketMount(
  job: { buckets?: { mode?: string }[]; outputBucketId?: string } | null | undefined
): boolean {
  if (!job) return false
  if (job.outputBucketId) return true
  return (job.buckets ?? []).some((b) => (b?.mode ?? 'ro') === 'rw')
}

let cached: { key: string; opt: string } | undefined

/**
 * The `seccomp=<json>` SecurityOpt string to add to compute/service containers when the
 * bucket-quota guard is enabled (`enabled` truthy), or `null` when disabled. Result is cached
 * (keyed by base path) so the profile JSON is built once.
 */
export function bucketQuotaSeccompSecurityOpt(
  enabled: boolean | string | undefined,
  basePath?: string
): string | null {
  if (!isTruthy(enabled)) return null
  const key = basePath ?? ''
  if (cached && cached.key === key) return cached.opt
  const profile = buildBucketQuotaSeccompProfile(loadBaseProfile(basePath))
  const opt = `seccomp=${JSON.stringify(profile)}`
  cached = { key, opt }
  return opt
}

// Test-only: drop the memoized profile so a test can exercise a different base path.
export function _resetBucketQuotaSeccompCache(): void {
  cached = undefined
}
