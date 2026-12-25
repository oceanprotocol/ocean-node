import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  FS_IOC_FSSETXATTR,
  FS_IOC_SETFLAGS,
  FS_IOC32_SETFLAGS,
  DANGEROUS_SYSCALL_DENYLIST,
  AF_VSOCK,
  kernelHasFileSetattr,
  fileSetattrGuardEffective,
  buildBucketQuotaSeccompProfile,
  bucketQuotaSeccompSecurityOpt,
  hasWritableBucketMount,
  isBucketQuotaSeccompEnabled,
  isExplicitlyFalse,
  _resetBucketQuotaSeccompCache
} from '../../components/c2d/seccomp.js'

describe('c2d bucket-quota seccomp guard', () => {
  beforeEach(() => _resetBucketQuotaSeccompCache())

  // The denied request lives in `valueTwo` (the masked-equality datum); `value` is the mask.
  function ioctlDenyValues(profile: any): number[] {
    return (profile.syscalls as any[])
      .filter((r) => r.names?.includes('ioctl') && r.action === 'SCMP_ACT_ERRNO')
      .flatMap((r) => (r.args ?? []).map((a: any) => a.valueTwo))
  }

  // Does any rule UNCONDITIONALLY allow this syscall? Such a rule would shadow our conditional
  // ioctl deny (libseccomp keeps one rule, the unconditional allow wins) and must never survive.
  function unconditionallyAllows(profile: any, name: string): boolean {
    return (profile.syscalls as any[]).some(
      (r) =>
        r.action === 'SCMP_ACT_ALLOW' &&
        (!r.args || r.args.length === 0) &&
        (r.names ?? []).includes(name)
    )
  }

  it('builds an allow-default profile that denies the project-id / inode-flag ioctls', () => {
    const profile = buildBucketQuotaSeccompProfile()
    // MUST be allow-default: a conditional ioctl deny only binds when nothing in the filter allows
    // ioctl unconditionally (see components/c2d/seccomp.ts).
    expect(profile.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(unconditionallyAllows(profile, 'ioctl')).to.equal(false)
    expect(ioctlDenyValues(profile)).to.include.members([
      FS_IOC_FSSETXATTR,
      FS_IOC_SETFLAGS,
      FS_IOC32_SETFLAGS
    ])
    // every ioctl deny returns EPERM and matches arg index 1 (the request number) with a MASKED
    // low-32-bit compare, so a high-bit-aliased request (request | 0x100000000, which the kernel
    // truncates back to the same cmd) is denied too — a plain SCMP_CMP_EQ would miss it.
    const ioctlRules = (profile.syscalls as any[]).filter(
      (r) => r.names?.includes('ioctl') && r.action === 'SCMP_ACT_ERRNO'
    )
    for (const rule of ioctlRules) {
      expect(rule.errnoRet).to.equal(1)
      expect(rule.args[0].index).to.equal(1)
      expect(rule.args[0].op).to.equal('SCMP_CMP_MASKED_EQ')
      expect(rule.args[0].value).to.equal(0xffffffff)
    }
  })

  it('ERRNO-denies the dangerous-syscall denylist (restores hardening lost by allow-default)', () => {
    const profile = buildBucketQuotaSeccompProfile()
    const denied = new Set<string>()
    for (const r of profile.syscalls as any[]) {
      if (r.action === 'SCMP_ACT_ERRNO' && (!r.args || r.args.length === 0)) {
        for (const n of r.names ?? []) denied.add(n)
      }
    }
    for (const name of [
      'keyctl',
      'bpf',
      'mount',
      'init_module',
      'userfaultfd',
      // file_setattr(2) (Linux 6.17+): the non-ioctl project-id re-tag vector must be denied by
      // name, or the ioctl denies alone leave the quota escape open on a >=6.17 kernel.
      'file_setattr'
    ]) {
      expect(denied.has(name), `expected ${name} denied`).to.equal(true)
    }
    // the denylist must never contain a syscall legit runtimes need (threads/fork), nor the
    // debugging/profiling syscalls Docker's own default allows (gdb/strace/py-spy) — denying those
    // breaks legit tools and gives no quota bypass (a tracee keeps this inherited filter).
    for (const name of [
      'clone',
      'clone3',
      'fork',
      'read',
      'write',
      'ptrace',
      'process_vm_readv',
      'process_vm_writev'
    ])
      expect(DANGEROUS_SYSCALL_DENYLIST).to.not.include(name)
  })

  // A4: an allow-default profile re-exposes kernel surface Docker's deny-default would have blocked.
  // io_uring (blocked by Docker's default since 25.0) must be denied here too.
  it('ERRNO-denies the io_uring syscalls (A4)', () => {
    const profile = buildBucketQuotaSeccompProfile()
    const denied = new Set<string>()
    for (const r of profile.syscalls as any[]) {
      if (r.action === 'SCMP_ACT_ERRNO' && (!r.args || r.args.length === 0)) {
        for (const n of r.names ?? []) denied.add(n)
      }
    }
    for (const name of ['io_uring_setup', 'io_uring_enter', 'io_uring_register']) {
      expect(denied.has(name), `expected ${name} denied`).to.equal(true)
    }
  })

  // A4: socket(AF_VSOCK) is an escape surface with no use in a data-processing container. It is
  // denied CONDITIONALLY (only the AF_VSOCK domain) with a masked low-32-bit compare like ioctl, so
  // other address families fall through to the ALLOW default.
  it('conditionally denies socket(AF_VSOCK) with a masked domain compare (A4)', () => {
    const profile = buildBucketQuotaSeccompProfile()
    // socket must not be left unconditionally allowed, or the conditional deny would be shadowed.
    expect(unconditionallyAllows(profile, 'socket')).to.equal(false)
    const socketRules = (profile.syscalls as any[]).filter(
      (r) => r.names?.includes('socket') && r.action === 'SCMP_ACT_ERRNO'
    )
    expect(socketRules.length).to.be.greaterThan(0)
    for (const rule of socketRules) {
      expect(rule.errnoRet).to.equal(1)
      expect(rule.args[0].index).to.equal(0) // domain is arg 0
      expect(rule.args[0].op).to.equal('SCMP_CMP_MASKED_EQ')
      expect(rule.args[0].value).to.equal(0xffffffff)
      expect(rule.args[0].valueTwo).to.equal(AF_VSOCK)
    }
  })

  // A base profile that unconditionally allows socket/ioctl must have those allows stripped, or they
  // would shadow our conditional AF_VSOCK / project-id denies.
  it('strips a base profile unconditional allow of socket (A4 shadow guard)', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ALLOW',
      syscalls: [{ names: ['socket', 'read'], action: 'SCMP_ACT_ALLOW' }]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any)
    expect(unconditionallyAllows(profile, 'socket')).to.equal(false)
    // a co-listed benign syscall keeps its unconditional allow
    expect(unconditionallyAllows(profile, 'read')).to.equal(true)
  })

  it('ignores a DENY-default base profile (it cannot be layered) and uses the built-in one', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ERRNO',
      syscalls: [{ names: ['ioctl', 'read', 'write'], action: 'SCMP_ACT_ALLOW' }]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any)
    expect(profile.defaultAction).to.equal('SCMP_ACT_ALLOW')
    // the base's unconditional ioctl allow must NOT have been carried over
    expect(unconditionallyAllows(profile, 'ioctl')).to.equal(false)
    // and the ioctl denies are present
    expect(ioctlDenyValues(profile)).to.include(FS_IOC_FSSETXATTR)
  })

  it('merges an ALLOW-default base but strips unconditional allows of the denied syscalls', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ALLOW',
      syscalls: [
        // unconditional ioctl allow + a denied syscall: both must be stripped so our denies bind
        { names: ['ioctl', 'read', 'keyctl'], action: 'SCMP_ACT_ALLOW' },
        // an operator's own extra deny is preserved
        { names: ['extra_syscall_name'], action: 'SCMP_ACT_ERRNO', errnoRet: 1 }
      ]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any)
    expect(profile.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(unconditionallyAllows(profile, 'ioctl')).to.equal(false)
    expect(unconditionallyAllows(profile, 'keyctl')).to.equal(false)
    // the harmless `read` name survived the sanitized allow rule
    expect(unconditionallyAllows(profile, 'read')).to.equal(true)
    // operator's extra deny preserved
    expect(
      (profile.syscalls as any[]).some((r) => r.names?.includes('extra_syscall_name'))
    ).to.equal(true)
    // ioctl denies still bind
    expect(ioctlDenyValues(profile)).to.include(FS_IOC_FSSETXATTR)
    // input not mutated
    expect((base.syscalls as any[])[0].names).to.deep.equal(['ioctl', 'read', 'keyctl'])
  })

  it('preserves the architectures / archMap of an accepted ALLOW-default base', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ALLOW',
      architectures: ['SCMP_ARCH_X86_64', 'SCMP_ARCH_X86', 'SCMP_ARCH_X32'],
      archMap: [
        {
          architecture: 'SCMP_ARCH_X86_64',
          subArchitectures: ['SCMP_ARCH_X86', 'SCMP_ARCH_X32']
        }
      ],
      syscalls: [{ names: ['read'], action: 'SCMP_ACT_ALLOW' }]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any) as any
    // dropping these would narrow the single installed filter to the native arch and can turn a
    // 32-bit syscall the base allowed into a kill — they must survive verbatim.
    expect(profile.architectures).to.deep.equal(base.architectures)
    expect(profile.archMap).to.deep.equal(base.archMap)
    // still an allow-default profile with the ioctl denies bound
    expect(profile.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(ioctlDenyValues(profile)).to.include(FS_IOC_FSSETXATTR)
    // input not mutated
    expect(base.architectures).to.deep.equal([
      'SCMP_ARCH_X86_64',
      'SCMP_ARCH_X86',
      'SCMP_ARCH_X32'
    ])
  })

  it('emits the native-ABI archMap when there is no base (covers 32-bit syscalls)', () => {
    const profile = buildBucketQuotaSeccompProfile() as any
    // architectures is never set; archMap carries the native ABI family so a 32-bit binary cannot
    // sidestep the ioctl/file_setattr denies under an undeclared ABI.
    expect(profile.architectures).to.equal(undefined)
    if (process.arch === 'x64') {
      expect(profile.archMap).to.deep.equal([
        {
          architecture: 'SCMP_ARCH_X86_64',
          subArchitectures: ['SCMP_ARCH_X86', 'SCMP_ARCH_X32']
        }
      ])
    } else if (process.arch === 'arm64') {
      expect(profile.archMap).to.deep.equal([
        { architecture: 'SCMP_ARCH_AARCH64', subArchitectures: ['SCMP_ARCH_ARM'] }
      ])
    } else {
      expect(profile.archMap).to.equal(undefined)
    }
  })

  it('does not carry architectures from an ignored DENY-default base (uses native archMap)', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ERRNO',
      architectures: ['SCMP_ARCH_X86'],
      syscalls: [] as any[]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any) as any
    // the base is ignored; `architectures` is not carried over, and the built-in native archMap
    // applies instead (the base supplied neither to the accepted path).
    expect(profile.architectures).to.equal(undefined)
    if (process.arch === 'x64' || process.arch === 'arm64') {
      expect(profile.archMap).to.not.equal(undefined)
    }
  })

  it('bucketQuotaSeccompSecurityOpt: null when disabled, a seccomp= opt when enabled', () => {
    expect(bucketQuotaSeccompSecurityOpt(false)).to.equal(null)
    _resetBucketQuotaSeccompCache()
    const opt = bucketQuotaSeccompSecurityOpt(true)
    expect(opt).to.be.a('string')
    expect(opt!.startsWith('seccomp=')).to.equal(true)
    const parsed = JSON.parse(opt!.slice('seccomp='.length))
    expect(parsed.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(ioctlDenyValues(parsed)).to.include(FS_IOC_FSSETXATTR)
  })

  it('loads a configured ALLOW-default base profile file and strips its unconditional ioctl allow', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seccomp-'))
    const file = path.join(dir, 'base.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        defaultAction: 'SCMP_ACT_ALLOW',
        syscalls: [{ names: ['ioctl'], action: 'SCMP_ACT_ALLOW' }]
      })
    )
    try {
      _resetBucketQuotaSeccompCache()
      const opt = bucketQuotaSeccompSecurityOpt(true, file)
      const parsed = JSON.parse(opt!.slice('seccomp='.length))
      expect(parsed.defaultAction).to.equal('SCMP_ACT_ALLOW')
      expect(unconditionallyAllows(parsed, 'ioctl')).to.equal(false)
      expect(ioctlDenyValues(parsed)).to.include.members([
        FS_IOC_FSSETXATTR,
        FS_IOC_SETFLAGS
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the built-in profile when the configured base file is unreadable', () => {
    _resetBucketQuotaSeccompCache()
    const opt = bucketQuotaSeccompSecurityOpt(true, '/nonexistent/seccomp-base.json')
    const parsed = JSON.parse(opt!.slice('seccomp='.length))
    expect(parsed.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(ioctlDenyValues(parsed)).to.include(FS_IOC_FSSETXATTR)
  })

  it('isBucketQuotaSeccompEnabled: explicit true, or default-on under quota enforcement', () => {
    // explicitly enabled regardless of enforcement
    expect(isBucketQuotaSeccompEnabled('true', false)).to.equal(true)
    expect(isBucketQuotaSeccompEnabled(true, false)).to.equal(true)
    // unset: off without enforcement, ON with enforcement
    expect(isBucketQuotaSeccompEnabled(undefined, false)).to.equal(false)
    expect(isBucketQuotaSeccompEnabled(undefined, true)).to.equal(true)
    // explicit opt-out wins even under enforcement
    expect(isBucketQuotaSeccompEnabled('false', true)).to.equal(false)
    expect(isBucketQuotaSeccompEnabled(false, true)).to.equal(false)
  })

  it('isExplicitlyFalse: only an explicit falsey value, not an unset one', () => {
    expect(isExplicitlyFalse(undefined)).to.equal(false)
    expect(isExplicitlyFalse('false')).to.equal(true)
    expect(isExplicitlyFalse('0')).to.equal(true)
    expect(isExplicitlyFalse('no')).to.equal(true)
    expect(isExplicitlyFalse(false)).to.equal(true)
    expect(isExplicitlyFalse('true')).to.equal(false)
    expect(isExplicitlyFalse(true)).to.equal(false)
  })

  it('kernelHasFileSetattr: true only on Linux >= 6.17 (fails closed on junk)', () => {
    // file_setattr(2) merged in 6.17 — absent below it (ioctl denies fully cover the vector).
    expect(kernelHasFileSetattr('6.16.0-generic')).to.equal(false)
    expect(kernelHasFileSetattr('5.15.0-generic')).to.equal(false)
    expect(kernelHasFileSetattr('4.18.0-553.el8.x86_64')).to.equal(false) // RHEL 8
    // present at / above 6.17
    expect(kernelHasFileSetattr('6.17.0-generic')).to.equal(true)
    expect(kernelHasFileSetattr('6.18.58.1-microsoft-standard-WSL2')).to.equal(true)
    expect(kernelHasFileSetattr('7.0.0')).to.equal(true)
    // unparseable → assume the vector is present (fail closed)
    expect(kernelHasFileSetattr('')).to.equal(true)
    expect(kernelHasFileSetattr('not-a-version')).to.equal(true)
  })

  it('fileSetattrGuardEffective: kernel < 6.17 OK without assertion; >= 6.17 needs the opt-in', () => {
    // No file_setattr vector → effective regardless of the operator flag.
    expect(fileSetattrGuardEffective(undefined, '6.16.0')).to.equal(true)
    expect(fileSetattrGuardEffective('false', '6.16.0')).to.equal(true)
    // Vector present → effective ONLY when the operator asserts a capable runtime.
    expect(fileSetattrGuardEffective(undefined, '6.17.0')).to.equal(false)
    expect(fileSetattrGuardEffective('false', '6.18.0')).to.equal(false)
    expect(fileSetattrGuardEffective('true', '6.18.0')).to.equal(true)
    expect(fileSetattrGuardEffective(true, '6.17.0')).to.equal(true)
  })

  it('hasWritableBucketMount: only an rw buckets[] entry or an outputBucketId counts', () => {
    expect(hasWritableBucketMount(undefined)).to.equal(false)
    expect(hasWritableBucketMount(null)).to.equal(false)
    expect(hasWritableBucketMount({})).to.equal(false)
    // ro-only mounts: the workload cannot write, so no project-quota tree to tamper with
    expect(hasWritableBucketMount({ buckets: [{ mode: 'ro' }, {}] })).to.equal(false)
    // an rw entry
    expect(
      hasWritableBucketMount({ buckets: [{ mode: 'ro' }, { mode: 'rw' }] })
    ).to.equal(true)
    // an output bucket is always mounted rw
    expect(hasWritableBucketMount({ outputBucketId: 'b1' })).to.equal(true)
  })
})
