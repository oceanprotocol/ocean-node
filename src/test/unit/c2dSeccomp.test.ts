import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  FS_IOC_FSSETXATTR,
  FS_IOC_SETFLAGS,
  FS_IOC32_SETFLAGS,
  buildBucketQuotaSeccompProfile,
  bucketQuotaSeccompSecurityOpt,
  hasWritableBucketMount,
  _resetBucketQuotaSeccompCache
} from '../../components/c2d/seccomp.js'

describe('c2d bucket-quota seccomp guard', () => {
  beforeEach(() => _resetBucketQuotaSeccompCache())

  // The denied request lives in `valueTwo` (the masked-equality datum); `value` is the mask.
  function denyValues(profile: any): number[] {
    return (profile.syscalls as any[])
      .filter((r) => r.names?.includes('ioctl') && r.action === 'SCMP_ACT_ERRNO')
      .flatMap((r) => (r.args ?? []).map((a: any) => a.valueTwo))
  }

  it('denies the project-id / inode-flag ioctls on a fallback (no base) profile', () => {
    const profile = buildBucketQuotaSeccompProfile()
    expect(profile.defaultAction).to.equal('SCMP_ACT_ALLOW')
    const values = denyValues(profile)
    expect(values).to.include.members([
      FS_IOC_FSSETXATTR,
      FS_IOC_SETFLAGS,
      FS_IOC32_SETFLAGS
    ])
    // every deny rule returns EPERM and matches ioctl arg index 1 (the request number) with a
    // MASKED low-32-bit compare, so a high-bit-aliased request (request | 0x100000000, which the
    // kernel truncates back to the same cmd) is denied too — a plain SCMP_CMP_EQ would miss it.
    for (const rule of profile.syscalls as any[]) {
      expect(rule.action).to.equal('SCMP_ACT_ERRNO')
      expect(rule.errnoRet).to.equal(1)
      expect(rule.args[0].index).to.equal(1)
      expect(rule.args[0].op).to.equal('SCMP_CMP_MASKED_EQ')
      expect(rule.args[0].value).to.equal(0xffffffff)
    }
  })

  it('prepends deny rules to a base profile, preserving its defaultAction and syscalls', () => {
    const base = {
      defaultAction: 'SCMP_ACT_ERRNO',
      syscalls: [{ names: ['read', 'write'], action: 'SCMP_ACT_ALLOW' }]
    }
    const profile = buildBucketQuotaSeccompProfile(base as any)
    expect(profile.defaultAction).to.equal('SCMP_ACT_ERRNO')
    // 3 deny rules first, then the base's own rule(s)
    expect(profile.syscalls).to.have.length(4)
    expect(denyValues(profile)).to.include.members([FS_IOC_FSSETXATTR])
    const last = (profile.syscalls as any[])[3]
    expect(last.names).to.deep.equal(['read', 'write'])
    // input is not mutated
    expect((base.syscalls as any[]).length).to.equal(1)
  })

  it('returns null when the guard is disabled, a seccomp= opt when enabled', () => {
    expect(bucketQuotaSeccompSecurityOpt(undefined)).to.equal(null)
    expect(bucketQuotaSeccompSecurityOpt('false')).to.equal(null)
    _resetBucketQuotaSeccompCache()
    const opt = bucketQuotaSeccompSecurityOpt('true')
    expect(opt).to.be.a('string')
    expect(opt!.startsWith('seccomp=')).to.equal(true)
    const parsed = JSON.parse(opt!.slice('seccomp='.length))
    expect(denyValues(parsed)).to.include(FS_IOC_FSSETXATTR)
  })

  it('layers the deny rules onto a configured base profile file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seccomp-'))
    const file = path.join(dir, 'base.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        defaultAction: 'SCMP_ACT_ERRNO',
        syscalls: [{ names: ['ioctl'], action: 'SCMP_ACT_ALLOW' }]
      })
    )
    try {
      _resetBucketQuotaSeccompCache()
      const opt = bucketQuotaSeccompSecurityOpt('true', file)
      const parsed = JSON.parse(opt!.slice('seccomp='.length))
      expect(parsed.defaultAction).to.equal('SCMP_ACT_ERRNO')
      // deny rules come before the base's allow-all ioctl, so they win
      expect((parsed.syscalls as any[])[0].action).to.equal('SCMP_ACT_ERRNO')
      expect(denyValues(parsed)).to.include.members([FS_IOC_FSSETXATTR, FS_IOC_SETFLAGS])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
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

  it('falls back to the minimal base when the configured base file is unreadable', () => {
    _resetBucketQuotaSeccompCache()
    const opt = bucketQuotaSeccompSecurityOpt('true', '/nonexistent/seccomp-base.json')
    const parsed = JSON.parse(opt!.slice('seccomp='.length))
    expect(parsed.defaultAction).to.equal('SCMP_ACT_ALLOW')
    expect(denyValues(parsed)).to.include(FS_IOC_FSSETXATTR)
  })
})
