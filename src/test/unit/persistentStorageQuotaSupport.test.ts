import { expect } from 'chai'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import {
  applyProjectQuota,
  assertProjectTagMatches,
  deriveInodeHardLimit,
  QUOTA_BYTES_PER_INODE,
  QUOTA_MIN_INODE_LIMIT
} from '../../components/persistentStorage/quotaSupport.js'

// A1: every block limit must also set an inode (file-count) hard limit, or a tenant with an rw mount
// could exhaust the filesystem's inode table with empty files. deriveInodeHardLimit is the pure
// derivation applied on both ext4 (setquota 4th field) and XFS (ihard=).
describe('quotaSupport.deriveInodeHardLimit — inode cap derivation (A1)', () => {
  it('returns 0 (unlimited) when clearing the limit (<= 0)', () => {
    expect(deriveInodeHardLimit(0)).to.equal(0)
    expect(deriveInodeHardLimit(-1)).to.equal(0)
  })

  it('floors a tiny positive limit at the minimum so small buckets stay usable', () => {
    expect(deriveInodeHardLimit(1)).to.equal(QUOTA_MIN_INODE_LIMIT)
    expect(deriveInodeHardLimit(1024 * 1024)).to.equal(QUOTA_MIN_INODE_LIMIT)
  })

  it('scales as one inode per QUOTA_BYTES_PER_INODE above the floor', () => {
    const bytes = 1024 * 1024 * 1024 // 1 GiB
    expect(deriveInodeHardLimit(bytes)).to.equal(Math.ceil(bytes / QUOTA_BYTES_PER_INODE))
    expect(deriveInodeHardLimit(bytes)).to.be.greaterThan(QUOTA_MIN_INODE_LIMIT)
  })
})

describe('quotaSupport.applyProjectQuota — XFS path guard', () => {
  it('rejects an XFS project path containing whitespace before invoking xfs_quota', async () => {
    let threw: Error | undefined
    try {
      // A space in the path would be split by `xfs_quota -c`, silently mis-tagging the subtree.
      // The guard must throw (fail closed) rather than exec xfs_quota with a truncated path.
      await applyProjectQuota('/srv/ocean storage', 100000, 1024 * 1024, 'xfs', '/srv')
    } catch (e: any) {
      threw = e
    }
    expect(threw, 'expected a rejection').to.be.instanceOf(Error)
    expect(threw!.message.toLowerCase()).to.contain('whitespace')
  })
})

// Guards the project-tag read-back that applyProjectQuota runs after tagging on BOTH ext4 and XFS.
// The failure it defends against: a quota tool (e.g. xfs_quota `project -s`) that prints an error
// yet exits 0, leaving the subtree untagged while the separate limit command succeeds. lsattr then
// reads back a project id (and inherit flag) that do not match what was applied, and verification
// must fail closed.
describe('quotaSupport.assertProjectTagMatches — project-tag read-back', () => {
  it('passes when the project id matches and the inherit flag (P) is set', () => {
    expect(() =>
      assertProjectTagMatches('100001 --------------e----P /b', 100001, '/b')
    ).to.not.throw()
  })

  it('fails closed when the read-back id differs (tool exited 0 but mis-tagged)', () => {
    expect(() =>
      assertProjectTagMatches('0 -------------------P /b', 100001, '/b')
    ).to.throw(/expected project 100001/)
  })

  it('fails closed when no project id can be parsed (subtree left untagged)', () => {
    expect(() =>
      assertProjectTagMatches('-------------------- /b', 100001, '/b')
    ).to.throw(/got none/)
  })

  it('fails closed when the id matches but the inherit flag (P) is missing (ext4 default)', () => {
    expect(() =>
      assertProjectTagMatches('100001 -------------------- /b', 100001, '/b')
    ).to.throw(/inherit flag/)
  })

  // XFS read-back checks the project id only: lsattr does not surface 'P' on XFS before Linux 5.13
  // (RHEL 8), and `xfs_quota project -s` sets the id + inherit together, so demanding 'P' would fail
  // closed on a correctly tagged dir.
  it('with requireInheritFlag=false passes on an id match even without P (XFS)', () => {
    expect(() =>
      assertProjectTagMatches('100001 -------------------- /b', 100001, '/b', false)
    ).to.not.throw()
  })

  it('with requireInheritFlag=false still fails closed on a wrong id', () => {
    expect(() =>
      assertProjectTagMatches('0 -------------------- /b', 100001, '/b', false)
    ).to.throw(/expected project 100001/)
  })
})

// End-to-end regression for the exact xfsprogs failure mode CodeRabbit flagged: xfs_quota exits 0
// but does NOT tag the subtree. applyProjectQuota must still fail closed, because it reads the tag
// back with lsattr. Driven through the real exec path (child_process.execFile) by shadowing
// `xfs_quota`/`lsattr` on PATH with fake executables — no production code is made test-aware.
describe('quotaSupport.applyProjectQuota — XFS tag verification is fail-closed', () => {
  let binDir: string
  let workDir: string
  let savedPath: string | undefined

  async function fakeBin(name: string, shBody: string): Promise<void> {
    const p = path.join(binDir, name)
    await fsp.writeFile(p, `#!/bin/sh\n${shBody}\n`, { mode: 0o755 })
    await fsp.chmod(p, 0o755)
  }

  const applyXfs = () => applyProjectQuota(workDir, 100001, 1024 * 1024, 'xfs', '/')

  beforeEach(async () => {
    binDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-fakebin-'))
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-xfswork-'))
    savedPath = process.env.PATH
    process.env.PATH = `${binDir}:${savedPath ?? ''}`
    // xfs_quota always "succeeds" (exit 0) regardless of whether it actually tagged the subtree —
    // the exact "prints an error yet exits 0" behaviour the read-back defends against.
    await fakeBin('xfs_quota', 'exit 0')
  })

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    await fsp.rm(binDir, { recursive: true, force: true })
    await fsp.rm(workDir, { recursive: true, force: true })
  })

  it('rejects when xfs_quota exits 0 but the subtree is left untagged', async () => {
    await fakeBin('lsattr', 'echo "0 -------------------- /x"') // reads back project 0 (untagged)
    let threw: Error | undefined
    try {
      await applyXfs()
    } catch (e: any) {
      threw = e
    }
    expect(threw, 'expected a fail-closed rejection').to.be.instanceOf(Error)
    expect(threw!.message).to.match(/verification failed/)
  })

  it('rejects when the tag cannot be read at all (lsattr errors)', async () => {
    await fakeBin('lsattr', 'echo "lsattr: cannot read" >&2; exit 1')
    let threw: Error | undefined
    try {
      await applyXfs()
    } catch (e: any) {
      threw = e
    }
    expect(threw, 'expected a fail-closed rejection on read failure').to.be.instanceOf(
      Error
    )
  })

  it('on XFS accepts a project-id-only read-back (lsattr hides P on < 5.13 kernels)', async () => {
    await fakeBin('lsattr', 'echo "100001 -------------------- /x"')
    await applyXfs() // must resolve: XFS verification checks the project id only
  })

  it('succeeds when the read-back shows the applied id (with or without P)', async () => {
    await fakeBin('lsattr', 'echo "100001 -------------------P /x"')
    await applyXfs() // must resolve without throwing
  })
})

// CodeRabbit follow-up: the two-signal skip (durable completion marker + live root tag) is still
// unsafe for a RE-WALK. After a storage move the marker survives, the re-walk runs, and if that walk
// is interrupted AFTER tagging the root but before its descendants, a retry would see marker + tagged
// root and skip the unfinished walk (uncapped descendants). applyProjectQuota therefore invokes an
// `onBeforeRecursiveTag` hook ONCE, immediately before any recursive (re)tag actually runs (never on
// the fast-path skip); the caller uses it to durably clear the completion marker, so an interrupted
// walk leaves the bucket marked incomplete and every retry re-walks until one completes. These tests
// drive the real exec path (fake xfs_quota/chattr/setquota/lsattr on PATH) for BOTH filesystems.
describe('quotaSupport.applyProjectQuota — pre-walk hook clears the completion marker', () => {
  let binDir: string
  let workDir: string
  let savedPath: string | undefined

  async function fakeBin(name: string, shBody: string): Promise<void> {
    const p = path.join(binDir, name)
    await fsp.writeFile(p, `#!/bin/sh\n${shBody}\n`, { mode: 0o755 })
    await fsp.chmod(p, 0o755)
  }

  beforeEach(async () => {
    binDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-fakebin-'))
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-hookwork-'))
    savedPath = process.env.PATH
    process.env.PATH = `${binDir}:${savedPath ?? ''}`
    // All tag/limit tools succeed by default; the read-back reports the applied id (tagged).
    await fakeBin('xfs_quota', 'exit 0')
    await fakeBin('chattr', 'exit 0')
    await fakeBin('setquota', 'exit 0')
    await fakeBin('lsattr', 'echo "100001 -------------------P /x"')
  })

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    await fsp.rm(binDir, { recursive: true, force: true })
    await fsp.rm(workDir, { recursive: true, force: true })
  })

  for (const fsType of ['xfs', 'ext4'] as const) {
    const walkBin = fsType === 'xfs' ? 'xfs_quota' : 'chattr'

    it(`runs the pre-walk hook before a recursive (re)tag — ${fsType}`, async () => {
      let hookCalls = 0
      // assumeTagged=false ⇒ a walk runs ⇒ the hook must fire exactly once.
      await applyProjectQuota(workDir, 100001, 1024 * 1024, fsType, '/', false, () => {
        hookCalls++
        return Promise.resolve()
      })
      expect(hookCalls).to.equal(1)
    })

    it(`does NOT run the pre-walk hook on the fast-path skip — ${fsType}`, async () => {
      let hookCalls = 0
      // assumeTagged=true AND lsattr reports the root already tagged ⇒ the walk is skipped ⇒ no hook.
      await applyProjectQuota(workDir, 100001, 1024 * 1024, fsType, '/', true, () => {
        hookCalls++
        return Promise.resolve()
      })
      expect(hookCalls).to.equal(0)
    })

    it(`still runs the hook when the walk then fails, so the marker is cleared — ${fsType}`, async () => {
      // The recursive tag tool fails (as an interrupted/timed-out walk would): applyProjectQuota must
      // throw, but the hook must already have fired BEFORE the walk — so the durable marker is cleared
      // and the next retry re-walks instead of trusting a half-tagged tree.
      await fakeBin(walkBin, 'exit 1')
      let hookCalls = 0
      let threw: Error | undefined
      try {
        await applyProjectQuota(workDir, 100001, 1024 * 1024, fsType, '/', false, () => {
          hookCalls++
          return Promise.resolve()
        })
      } catch (e: any) {
        threw = e
      }
      expect(threw, 'expected the interrupted walk to fail closed').to.be.instanceOf(
        Error
      )
      expect(hookCalls, 'marker-clear hook must run before the walk').to.equal(1)
    })
  }
})
