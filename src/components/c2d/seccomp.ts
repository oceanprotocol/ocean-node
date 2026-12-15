import fs from 'fs'
import os from 'os'
import { CORE_LOGGER } from '../../utils/logging/common.js'

/*
 * Bucket-quota seccomp guard.
 *
 * A workload with a read-write bucket bind-mount OWNS the files it creates there. On ext4
 * `ext4_ioctl_setproject()` gates a project-id change on `inode_owner_or_capable()` — i.e. the
 * file OWNER may re-tag it, with NO capability required — so `CapDrop: ['ALL']` does not stop it
 * (the ioctl is owner-gated, not capability-gated). A hostile workload can therefore set its
 * files' project id to 0 (unaccounted → escapes its own kernel disk quota) or to another bucket's
 * sequential id (PROJECT_ID_BASE=100000, predictable → fills another tenant's quota). The same
 * FS_IOC_SETFLAGS path also carries the owner-gated project-inherit flag (no capability needed). The
 * immutable flag (+i) would be a further DoS on the node's own re-tagging, but SETTING +i needs
 * CAP_LINUX_IMMUTABLE, which `CapDrop: ['ALL']` already removes — so the SETFLAGS deny is primarily
 * about the owner-gated project-inherit flag, and belt-and-suspenders for +i.
 *
 * The only per-container lever that stops this regardless of filesystem is a seccomp filter that
 * ERRNO-denies the ioctl(2) requests carrying the project id / inode flags. We attach the result
 * as a `seccomp=<json>` SecurityOpt on compute and service containers.
 *
 * WHY THE PROFILE IS defaultAction=ALLOW (and why we do NOT "layer" onto Docker's default).
 * -----------------------------------------------------------------------------------------
 * A conditional `ioctl` deny only takes effect when NOTHING in the same filter allows `ioctl`
 * unconditionally. libseccomp (and therefore runc/containerd) collapses a syscall that has both an
 * unconditional rule and a conditional rule of a *different* action down to ONE rule, and the
 * unconditional one WINS — in BOTH insertion orders (libseccomp keeps a single rule per syscall in
 * its internal filter DB — src/db.c — resolving a same-syscall conflict to one action; the kernel's
 * "most-restrictive-wins" precedence applies only ACROSS stacked filters, never within the single
 * filter Docker installs). Docker's own default profile allows `ioctl` unconditionally (it does NOT
 * arg-filter it — TIOCSTI is handled by the kernel's CONFIG_LEGACY_TIOCSTI, not by this profile),
 * so prepending/appending our conditional deny onto Docker's default is silently dropped and the
 * quota escape succeeds. The guard therefore builds its OWN allow-default profile in which `ioctl`
 * is never unconditionally allowed, so the conditional denies bind; benign `ioctl` requests fall
 * through to the ALLOW default and keep working.
 *
 * Because a bare allow-default profile would drop the syscall hardening Docker's deny-default
 * profile gives for free, we restore a focused slice of it: an explicit ERRNO denylist of dangerous
 * syscalls no data-processing algorithm needs (DANGEROUS_SYSCALL_DENYLIST). These are unconditional
 * ERRNO rules on distinct syscalls, so they coexist with the allow default and with the ioctl
 * denies without the collision above. The containers also already run with CapDrop:['ALL'] +
 * no-new-privileges, which blocks most of what Docker's default seccomp profile would.
 *
 * The ioctl comparison is a MASKED equality on the low 32 bits (SCMP_CMP_MASKED_EQ, mask
 * 0xffffffff), not a plain SCMP_CMP_EQ: seccomp inspects the raw 64-bit syscall register, but the
 * kernel truncates `ioctl`'s `cmd` to `unsigned int` AFTER the filter runs, so a plain exact match
 * on the full register is bypassable by setting any high bit (e.g. request | 0x100000000) — the
 * kernel still performs the dangerous request while the exact-match rule misses it. Masking to the
 * low 32 bits denies every such alias.
 *
 * file_setattr(2) (Linux 6.17+) is a SECOND path to the same re-tag: a dedicated syscall (no ioctl)
 * that writes the inode's fsx_projid and flags directly, so NONE of the ioctl denies above see it —
 * on a >=6.17 kernel a workload can reset its files' project id to 0 (unaccounted → escape its own
 * cap) through file_setattr while every ioctl rule misses it. We ERRNO-deny it by NAME (it is in
 * DANGEROUS_SYSCALL_DENYLIST). CAVEAT: libseccomp only learned the name "file_setattr" in 2.6.1, and
 * an older libseccomp (hence an older runc/containerd) silently SKIPS an unknown syscall name — on
 * such a host that vector stays open even with the guard installed. A per-container allow-default
 * profile cannot verify the deny bound, and the node cannot introspect the (possibly remote) runtime
 * to confirm it. So this is ENFORCED at the mount gate, not just documented: on a kernel with
 * file_setattr (>= 6.17) a writable bucket mount is REFUSED unless the operator ASSERTS a capable
 * runtime (C2D_SECCOMP_FILE_SETATTR_SUPPORTED). The node does NOT itself verify the runtime's
 * libseccomp — it trusts this flag; the operator is expected to confirm `runc --version` reports
 * libseccomp >= 2.6.1 before setting it — see fileSetattrGuardEffective() and
 * components/core/compute/utils.ts. The denylist stays name-based
 * (not a raw syscall number) because the OCI seccomp schema is name-based and syscall numbers are not
 * portable across architectures.
 *
 * WHY WE ALSO HARDEN THE WIDER KERNEL SURFACE THE ALLOW-DEFAULT GIVES UP.
 * ----------------------------------------------------------------------
 * Switching from Docker's deny-default profile to this allow-default one does more than open the
 * quota-escape vectors: it hands the workload every syscall Docker's default would have blocked.
 * Treating only the quota vectors as in-scope understates that, so the denylist below also ERRNOs
 * the highest-value classes of kernel attack surface an allow-default would otherwise re-expose and
 * that no data-processing algorithm needs:
 *   - io_uring (io_uring_setup / io_uring_enter / io_uring_register): a large, repeatedly
 *     CVE-bearing async-I/O subsystem. Docker's DEFAULT profile has BLOCKED it since Docker 25.0
 *     (moby/moby #46762) — the earlier claim here that the default allows it was out of date. We do
 *     not allow it either.
 *   - socket(AF_VSOCK): host<->guest virtio transport, a known escape/attack surface with no use in
 *     a data-processing container. Denied by a conditional rule on socket's domain arg (see
 *     socketDenyRules), analogous to the masked ioctl denies.
 *
 * NOT additionally denied: namespace creation via clone(CLONE_NEWUSER|…) / clone3, and `personality`.
 * seccomp filters are INHERITED across clone/fork and are NOT reset by entering a new (user)
 * namespace, and the containers run with no-new-privileges — so a child in a freshly created userns
 * still carries this exact filter and still gets ERRNO on the project-id ioctls, file_setattr,
 * mount/pivot_root, quotactl, etc. A new userns therefore buys no path to re-tag a project id or
 * alter a limit. Arg-filtering clone's namespace flags cannot be made complete anyway (clone3 passes
 * its flags by struct pointer, which seccomp cannot inspect), and broad container-escape hardening is
 * the job of CapDrop:['ALL'] + no-new-privileges, not of this quota filter. A full deny-by-default
 * profile (or user-namespace remapping, which makes the project-id change impossible from a non-init
 * userns and removes the need for this filter altogether) would subsume all of this — and close the
 * libseccomp-name gap below — but cannot be layered here: the conditional ioctl/socket denies require
 * the allow-default this profile is built on (see below). Operators who can run with userns remapping
 * should prefer it over this guard.
 *
 * LIBSECCOMP NAME GAP (general, not only file_setattr). Every name-based deny here (file_setattr, the
 * mount-API names move_mount/open_tree/fsopen/fsconfig/fsmount/fspick, io_uring_*, …) is silently
 * SKIPPED by a libseccomp too old to know that name, so on an old runtime those specific denies may
 * not bind. file_setattr is the one with a quota-escape consequence, so it is additionally gated at
 * the mount (see fileSetattrGuardEffective); the rest are cap-gated or defense-in-depth. Only a
 * deny-default profile or userns remapping closes the gap for all of them.
 */

// ioctl request numbers (x86_64 / arm64 share these values).
export const FS_IOC_FSSETXATTR = 0x401c5820 // 1075599392 — carries fsx_projid (the re-tag vector)
export const FS_IOC_SETFLAGS = 0x40086602 //   1074292226 — sets inode flags (projinherit, +i)
export const FS_IOC32_SETFLAGS = 0x40046602 // 1074030082 — 32-bit variant of FS_IOC_SETFLAGS

const DENY_IOCTL_REQUESTS = [FS_IOC_FSSETXATTR, FS_IOC_SETFLAGS, FS_IOC32_SETFLAGS]

// Compare only the low 32 bits of the ioctl request: the kernel ignores the high bits of `cmd`.
const IOCTL_REQUEST_MASK = 0xffffffff

// socket(2) address family we deny: AF_VSOCK (host<->guest virtio transport, an escape surface with
// no use in a data-processing container). The value is the same on x86_64 and arm64. socket's domain
// arg is an `int` the kernel truncates after the filter runs, so — exactly as for ioctl — we match
// the low 32 bits with SCMP_CMP_MASKED_EQ to also catch high-bit aliases.
export const AF_VSOCK = 40
const SOCKET_DOMAIN_MASK = 0xffffffff

// Dangerous syscalls ERRNO-denied unconditionally to restore a focused slice of hardening a plain
// allow-default profile would drop. Every entry is privilege-escalation / container-escape / kernel
// attack surface that a data-processing algorithm never issues, and most are already cap-gated (so
// denying them is defense-in-depth, not new breakage). Deliberately does NOT touch `clone`/`clone3`/
// `fork` (threads) or anything a normal runtime needs. It also deliberately does NOT deny `ptrace` /
// `process_vm_readv` / `process_vm_writev`: Docker's own default profile allows them, legitimate
// compute uses them (gdb, strace, py-spy profiling), and they give NO quota bypass — seccomp filters
// are inherited by a tracee, so a traced process is still bound by this same filter and cannot issue
// the denied project-id ioctls on the tracer's behalf. Kept as an exported constant so it is
// reviewable and testable.
export const DANGEROUS_SYSCALL_DENYLIST = [
  // file_setattr(2) (Linux 6.17+): the non-ioctl path to set fsx_projid / inode flags, i.e. a
  // SECOND project-id re-tag vector the ioctl denies above cannot see (see the header comment). No
  // data-processing algorithm sets inode attributes, so it is denied unconditionally by name.
  // Resolving the name needs libseccomp 2.6.1+; an older libseccomp skips it silently (residual gap
  // that only a deny-default profile or userns remapping can close).
  'file_setattr',
  // io_uring: a large, repeatedly CVE-bearing async-I/O subsystem that Docker's DEFAULT profile has
  // blocked since Docker 25.0 (moby/moby #46762). An allow-default profile would re-expose it, so we
  // deny it here too. No data-processing algorithm needs the io_uring interface.
  'io_uring_setup',
  'io_uring_enter',
  'io_uring_register',
  // kernel keyring (no capability required — a real in-container attack surface)
  'add_key',
  'keyctl',
  'request_key',
  // eBPF / perf / kernel instrumentation
  'bpf',
  'perf_event_open',
  // userfaultfd — a classic exploitation primitive, unused by compute
  'userfaultfd',
  // mount / namespace manipulation (cap-gated, but defense-in-depth against userns escapes)
  'mount',
  'umount2',
  'pivot_root',
  'move_mount',
  'open_tree',
  'fsopen',
  'fsconfig',
  'fsmount',
  'fspick',
  'unshare',
  'setns',
  // kernel modules / kexec / reboot / swap / accounting (all cap-gated)
  'init_module',
  'finit_module',
  'delete_module',
  'kexec_load',
  'kexec_file_load',
  'reboot',
  'swapon',
  'swapoff',
  'acct',
  'quotactl'
]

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

// Actions that ALLOW a syscall through. A base profile's unconditional rule with one of these
// actions, for a syscall we deny, would shadow our deny (libseccomp keeps one rule, the
// unconditional allow wins — see the header comment), so we strip such entries when merging a base.
const ALLOW_ACTIONS = new Set(['SCMP_ACT_ALLOW', 'SCMP_ACT_LOG', 'SCMP_ACT_NOTIFY'])

// The syscalls our profile denies and therefore must never be left unconditionally allowed by a
// merged base profile. `ioctl` and `socket` are here because we deny them CONDITIONALLY (specific
// ioctl requests / the AF_VSOCK domain): a base profile's UNCONDITIONAL allow of either would shadow
// our conditional deny (libseccomp keeps one rule per syscall, the unconditional allow wins — see the
// header comment), so sanitizeBaseRules strips it and the allow-default lets benign calls through.
const DENIED_SYSCALL_NAMES = new Set(['ioctl', 'socket', ...DANGEROUS_SYSCALL_DENYLIST])

// Sub-architecture map for the host's native ABI family, so the SINGLE installed filter also covers
// the 32-bit (and x32) ABIs. Without it a workload running a 32-bit binary issues ioctl/file_setattr
// under an ABI the filter does not describe: the rule (resolved for the native arch's syscall
// numbers) misses it, the allow-default lets it through, and the project-id re-tag escapes its quota.
// We emit the SAME shape Docker's default profile uses (archMap, for the node's build arch — which,
// for localfs buckets, is the container host arch since only a local Docker daemon is supported); an
// unknown arch emits none (native-only, unchanged). Only used for the BUILT-IN profile — an accepted
// base supplies its own architectures/archMap, which are preserved instead.
function nativeArchMap(
  arch: string = process.arch
): { architecture: string; subArchitectures: string[] }[] | undefined {
  if (arch === 'x64')
    return [
      {
        architecture: 'SCMP_ARCH_X86_64',
        subArchitectures: ['SCMP_ARCH_X86', 'SCMP_ARCH_X32']
      }
    ]
  if (arch === 'arm64')
    return [{ architecture: 'SCMP_ARCH_AARCH64', subArchitectures: ['SCMP_ARCH_ARM'] }]
  return undefined
}

function ioctlDenyRules(): SeccompSyscallRule[] {
  return DENY_IOCTL_REQUESTS.map((request) => ({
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
}

function socketDenyRules(): SeccompSyscallRule[] {
  return [
    {
      names: ['socket'],
      action: 'SCMP_ACT_ERRNO',
      errnoRet: 1, // EPERM
      // Deny when (domain & 0xffffffff) === AF_VSOCK; masked like ioctl so a high-bit alias of the
      // domain arg cannot slip past (the kernel truncates it back to AF_VSOCK). Other families fall
      // through to the ALLOW default and keep working.
      args: [
        {
          index: 0,
          value: SOCKET_DOMAIN_MASK,
          valueTwo: AF_VSOCK,
          op: 'SCMP_CMP_MASKED_EQ'
        }
      ]
    }
  ]
}

function dangerousSyscallDenyRules(): SeccompSyscallRule[] {
  return [
    {
      names: [...DANGEROUS_SYSCALL_DENYLIST],
      action: 'SCMP_ACT_ERRNO',
      errnoRet: 1 // EPERM
    }
  ]
}

// Returns a copy of `base`'s syscall rules with every entry that would unconditionally ALLOW one of
// the syscalls we deny removed (an unconditional `ioctl`/denylist allow would shadow our deny — see
// the header comment). A rule naming only denied syscalls is dropped; a rule naming a mix keeps its
// other names. Conditional (args) rules and non-allow rules are preserved untouched.
function sanitizeBaseRules(rules: SeccompSyscallRule[]): SeccompSyscallRule[] {
  const out: SeccompSyscallRule[] = []
  for (const rule of rules) {
    const isUnconditionalAllow =
      ALLOW_ACTIONS.has(rule.action) && (!rule.args || rule.args.length === 0)
    if (!isUnconditionalAllow) {
      out.push(rule)
      continue
    }
    const kept = (rule.names ?? []).filter((n) => !DENIED_SYSCALL_NAMES.has(n))
    if (kept.length === 0) continue // the whole rule was denied syscalls — drop it
    out.push({ ...rule, names: kept })
  }
  return out
}

/**
 * Builds the bucket-quota guard profile: an allow-default profile whose syscalls are the ioctl
 * project-id denies, the dangerous-syscall denylist, and (optionally) the sanitized rules of a
 * supplied base profile. Always `defaultAction: SCMP_ACT_ALLOW` so the conditional ioctl denies
 * bind (see the header comment). Does not mutate the input.
 *
 * A supplied `base` is only useful as EXTRA allow/deny rules on top of the allow default — e.g. an
 * operator's own curated allow-default profile. A deny-default base (such as Docker's own default
 * profile) CANNOT be honored here: its implicit hardening lives in its default action, which we
 * must override to ALLOW for the ioctl denies to work, and keeping its default would ERRNO every
 * un-listed syscall and break the container. Such a base is ignored with a warning; use
 * DANGEROUS_SYSCALL_DENYLIST (built in) for hardening instead.
 */
export function buildBucketQuotaSeccompProfile(base?: SeccompProfile): SeccompProfile {
  let baseRules: SeccompSyscallRule[] = []
  const profile: SeccompProfile = {
    defaultAction: 'SCMP_ACT_ALLOW',
    syscalls: []
  }
  if (base) {
    if (
      typeof base.defaultAction === 'string' &&
      base.defaultAction !== 'SCMP_ACT_ALLOW'
    ) {
      CORE_LOGGER.warn(
        `bucket-quota seccomp guard: base profile has defaultAction="${base.defaultAction}" ` +
          `(not SCMP_ACT_ALLOW); a deny-default base cannot be layered (the ioctl denies would be ` +
          `shadowed, see components/c2d/seccomp.ts) — ignoring it and using the built-in ` +
          `allow-default profile with the dangerous-syscall denylist.`
      )
    } else {
      const existing = Array.isArray(base.syscalls) ? base.syscalls : []
      baseRules = sanitizeBaseRules(existing)
      // Preserve the ABIs the accepted base declares. A base can list e.g. SCMP_ARCH_X86 (and/or an
      // archMap) so the single installed filter also covers 32-bit syscalls on an x86_64 host.
      // Dropping that narrows the profile to the native arch, and the kernel then evaluates a
      // syscall made under an undeclared ABI against the NATIVE syscall table — which, for a
      // mismatched number, can turn a call the base allowed into a kill. We only override the
      // default action (forced to ALLOW above) and the syscall list (the constructed denies plus
      // the sanitized base rules); the architecture declarations are carried through untouched.
      if (Array.isArray(base.architectures)) {
        profile.architectures = [...base.architectures]
      }
      if (Array.isArray(base.archMap)) {
        profile.archMap = base.archMap
      }
    }
  }
  // If the accepted base supplied no ABI declaration (or there is no base), cover the native ABI
  // family ourselves so a 32-bit workload cannot sidestep the ioctl/file_setattr denies by issuing
  // them under an undeclared ABI (see nativeArchMap). Only archMap is set, leaving `architectures`
  // untouched.
  if (!profile.architectures && !profile.archMap) {
    const archMap = nativeArchMap()
    if (archMap) profile.archMap = archMap
  }
  profile.syscalls = [
    ...ioctlDenyRules(),
    ...socketDenyRules(),
    ...dangerousSyscallDenyRules(),
    ...baseRules
  ]
  return profile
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
    // Fall back to the built-in profile (logged): a broken base path must not silently drop the
    // guard, and must not crash container creation either.
    CORE_LOGGER.error(
      `C2D_SECCOMP_BASE_PROFILE_PATH="${profilePath}" could not be loaded (${
        e?.message ?? e
      }); using the built-in allow-default profile for the bucket-quota seccomp guard`
    )
    return undefined
  }
}

export function isTruthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') return ['true', '1', 'yes'].includes(v.trim().toLowerCase())
  return false
}

// Whether a config value explicitly disables the guard (as opposed to being merely unset).
export function isExplicitlyFalse(v: unknown): boolean {
  if (typeof v === 'boolean') return v === false
  if (typeof v === 'string') return ['false', '0', 'no'].includes(v.trim().toLowerCase())
  return false // undefined / unset is NOT an explicit opt-out
}

/**
 * Resolves whether the bucket-quota seccomp guard is active. It is ON when explicitly enabled, OR
 * when hard kernel disk quotas are in effect and it has not been explicitly disabled — a hard quota
 * that any rw-bucket workload can trivially escape is a false guarantee, so the guard defaults ON
 * whenever such quotas apply (operators opt out with C2D_BUCKET_SECCOMP_GUARD=false). `quotaInEffect`
 * means hard project quotas are actually applied (quota runtime available + a positive per-bucket
 * quota), which the startup matrix does whether or not PERSISTENT_STORAGE_QUOTA_ENFORCED is set —
 * not merely that enforcement was requested.
 */
export function isBucketQuotaSeccompEnabled(
  guard: boolean | string | undefined,
  quotaInEffect: boolean
): boolean {
  if (isTruthy(guard)) return true
  if (quotaInEffect && !isExplicitlyFalse(guard)) return true
  return false
}

let cached: { key: string; opt: string } | undefined

/**
 * The `seccomp=<json>` SecurityOpt string to add to compute/service containers when the
 * bucket-quota guard is enabled (`enabled` truthy), or `null` when disabled. Result is cached
 * (keyed by base path) so the profile JSON is built once.
 */
export function bucketQuotaSeccompSecurityOpt(
  enabled: boolean,
  basePath?: string
): string | null {
  if (!enabled) return null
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

// Whether THIS host's kernel has the file_setattr(2) syscall (merged in Linux 6.17). On an older
// kernel the syscall does not exist, so the project-id re-tag cannot go through it and the guard's
// ioctl denies fully cover the vector regardless of the runtime's libseccomp. Containers share the
// host kernel, so os.release() (the node's own kernel) is the kernel the workloads run under.
// Fails CLOSED on an unparseable release string (assumes the vector is present).
export function kernelHasFileSetattr(release: string = os.release()): boolean {
  const m = /^(\d+)\.(\d+)/.exec((release ?? '').trim())
  if (!m) return true
  const major = Number(m[1])
  const minor = Number(m[2])
  return major > 6 || (major === 6 && minor >= 17)
}

/**
 * Whether the bucket-quota seccomp guard can actually BLOCK the file_setattr(2) project-id re-tag on
 * this host — the precondition for an rw bucket mount's quota to be a real hard cap on Linux >= 6.17.
 *
 * The guard denies file_setattr BY NAME, a deny the container runtime's libseccomp must resolve
 * (>= 2.6.1); an older libseccomp makes runc silently skip the rule, so an admitted rw mount could
 * escape its quota through file_setattr. The node cannot introspect the (possibly remote) runtime's
 * libseccomp, so protection is considered confirmed only when EITHER the kernel is too old to have
 * the syscall (no vector) OR the operator ASSERTS a capable runtime via
 * C2D_SECCOMP_FILE_SETATTR_SUPPORTED. This flag is TRUSTED, not verified: the node cannot introspect
 * the (possibly remote) runtime, so it takes the operator's word (who should first confirm `runc
 * --version` reports libseccomp >= 2.6.1). Otherwise rw mounts are refused (see
 * components/core/compute/utils.ts) rather than silently admitted unprotected.
 */
export function fileSetattrGuardEffective(
  operatorAssertsRuntimeSupport: boolean | string | undefined,
  release: string = os.release()
): boolean {
  if (!kernelHasFileSetattr(release)) return true
  return isTruthy(operatorAssertsRuntimeSupport)
}

// A compute/service job has a WRITABLE bucket mount when it declares an rw `buckets[]` entry or an
// `outputBucketId` (always mounted rw at /data/outputs). Only such a mount gives the workload a
// file it owns on a project-quota tree — the sole case the bucket-quota seccomp guard protects —
// so the guard is applied only then (otherwise it is useless overhead).
export function hasWritableBucketMount(
  job: { buckets?: { mode?: string }[]; outputBucketId?: string } | null | undefined
): boolean {
  if (!job) return false
  if (job.outputBucketId) return true
  return (job.buckets ?? []).some((b) => (b?.mode ?? 'ro') === 'rw')
}
