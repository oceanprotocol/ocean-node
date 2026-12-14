import { expect } from 'chai'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import {
  applyProjectQuota,
  checkPersistentStorageQuotaSupport,
  deriveInodeHardLimit,
  QUOTA_MIN_INODE_LIMIT,
  PROJECT_ID_BASE
} from '../../components/persistentStorage/quotaSupport.js'

// Docker/host-gated integration tests for the kernel-enforced per-bucket quota layer, run against a
// REAL ext4 and/or XFS filesystem mounted with project quotas (prjquota). They are SKIPPED unless the
// mount point is provided AND the process can actually apply a quota there (needs CAP_SYS_ADMIN — run
// the suite as root, e.g. under `sudo -E`, on a prjquota mount), so an ordinary `npm test` on a
// laptop or unprivileged CI never fails on them. barge's `--with-bucket-quota` sets these env vars:
//   OCEAN_TEST_EXT4_MOUNT  — a prjquota-mounted ext4 filesystem (project+quota features)
//   OCEAN_TEST_XFS_MOUNT   — a prjquota-mounted XFS filesystem
// See docs/testing.md and the barge bucket-quota module.
//
// What this exercises that the unit tests cannot (they stub the exec path): the quota tools actually
// enforcing EDQUOT on the live kernel, on BOTH filesystems — block cap, the A1 inode cap, the C3
// enforcement probe, and the A6 XFS "skip ⇒ fail closed" symlink-swap defence.
const TARGETS: { fsType: 'ext4' | 'xfs'; mount: string | undefined }[] = [
  { fsType: 'ext4', mount: process.env.OCEAN_TEST_EXT4_MOUNT },
  { fsType: 'xfs', mount: process.env.OCEAN_TEST_XFS_MOUNT }
]

// A chunk small enough to loop quickly but large enough that a few writes cross a 1 MiB cap.
const CHUNK = Buffer.alloc(256 * 1024)

async function canApplyQuotaHere(bucketsDir: string): Promise<boolean> {
  // The probe applies + enforces a real quota; if it is not ok here (no privilege, wrong fs, not
  // enforcing) we skip rather than fail — the environment simply cannot run these.
  try {
    const sup = await checkPersistentStorageQuotaSupport(bucketsDir)
    return sup.ok
  } catch {
    return false
  }
}

for (const { fsType, mount } of TARGETS) {
  describe(`persistent-storage quota — real ${fsType} filesystem`, function () {
    this.timeout(120_000)
    let bucketsDir: string
    let mountPoint: string
    const createdDirs: string[] = []
    // Project-quota usage persists on the filesystem KEYED BY PROJECT ID (independent of the
    // directory), so reusing an id across runs on a non-fresh mount inherits that id's old usage.
    // Start from a run-unique base so repeated local runs on the same mount don't collide. (barge
    // creates a fresh image per run, so there it never matters.)
    let nextProjectId = PROJECT_ID_BASE + 1000 + (Date.now() % 100000)

    before(async function () {
      if (!mount) {
        this.skip() // mount not provided (ordinary dev/CI) — nothing to test here
      }
      bucketsDir = path.join(mount as string, 'buckets')
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        fs.mkdirSync(bucketsDir, { recursive: true })
      } catch {
        this.skip() // not writable → cannot run
      }
      if (!(await canApplyQuotaHere(bucketsDir))) {
        this.skip() // no CAP_SYS_ADMIN / not a prjquota mount → cannot enforce
      }
      const sup = await checkPersistentStorageQuotaSupport(bucketsDir)
      mountPoint = sup.mountPoint as string
    })

    async function freshBucket(): Promise<string> {
      const dir = path.join(bucketsDir, randomUUID())
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fsp.mkdir(dir)
      createdDirs.push(dir)
      return dir
    }

    // Remove the buckets this suite created so a repeated run on the same (non-fresh) mount does not
    // accumulate files / project-quota usage. Best-effort.
    afterEach(async () => {
      while (createdDirs.length) {
        const d = createdDirs.pop() as string

        await fsp.rm(d, { recursive: true, force: true }).catch(() => {})
      }
    })

    it('startup probe reports the quota as available and enforcing (C3)', async () => {
      const sup = await checkPersistentStorageQuotaSupport(bucketsDir)
      expect(sup.ok, `probe: ${JSON.stringify(sup)}`).to.equal(true)
      expect(sup.fsType).to.equal(fsType)
      expect(sup.reason).to.equal('ok')
    })

    it('enforces the block hard limit with EDQUOT on an over-limit write', async () => {
      const dir = await freshBucket()
      await applyProjectQuota(dir, ++nextProjectId, 1024 * 1024, fsType, mountPoint)
      let code: string | undefined
      let handle
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        handle = await fsp.open(path.join(dir, 'big.bin'), 'w')
        // write ~4 MiB into a 1 MiB cap — the kernel must stop us with EDQUOT
        for (let i = 0; i < 16; i++) await handle.write(CHUNK)
      } catch (e: any) {
        code = e?.code
      } finally {
        await handle?.close().catch(() => {})
      }
      expect(code, 'expected the over-limit write to be rejected').to.be.oneOf([
        'EDQUOT',
        'ENOSPC'
      ])
    })

    it('enforces the inode (file-count) hard limit (A1)', async () => {
      const dir = await freshBucket()
      // A small byte limit still floors the inode cap at QUOTA_MIN_INODE_LIMIT (empty files consume
      // an inode but ~no blocks, so only the inode cap can stop them — the A1 vector).
      const limitBytes = 1024 * 1024
      expect(deriveInodeHardLimit(limitBytes)).to.equal(QUOTA_MIN_INODE_LIMIT)
      await applyProjectQuota(dir, ++nextProjectId, limitBytes, fsType, mountPoint)
      let created = 0
      let code: string | undefined
      try {
        // create empty files until the inode cap bites; stop well past the floor as a safety net
        for (let i = 0; i < QUOTA_MIN_INODE_LIMIT + 200; i++) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          const h = await fsp.open(path.join(dir, `f${i}`), 'w')
          await h.close()
          created++
        }
      } catch (e: any) {
        code = e?.code
      }
      expect(
        code,
        `expected EDQUOT after ~${QUOTA_MIN_INODE_LIMIT} files, created ${created}`
      ).to.be.oneOf(['EDQUOT', 'ENOSPC'])
      // the cap must bite within a small margin of the floor, not far beyond it
      expect(created).to.be.lessThan(QUOTA_MIN_INODE_LIMIT + 200)
    })

    it('tags a POPULATED bucket and charges its existing files against the cap', async () => {
      const dir = await freshBucket()
      // pre-fill with real files BEFORE tagging (the startup-reconcile-over-a-populated-bucket case)
      for (let i = 0; i < 4; i++) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        await fsp.writeFile(path.join(dir, `pre${i}.bin`), CHUNK) // 4 * 256 KiB = 1 MiB already
      }
      // Cap BELOW the pre-existing usage: the recursive tag must charge the already-present 1 MiB to
      // the project, so with a 512 KiB cap the bucket is immediately over-limit and any further write
      // is rejected — proving the pre-existing files were counted (not just files created after tag).
      await applyProjectQuota(dir, ++nextProjectId, 512 * 1024, fsType, mountPoint)
      let code: string | undefined
      let handle
      try {
        // the open itself can fail ENOSPC when the bucket is already past its cap
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        handle = await fsp.open(path.join(dir, 'more.bin'), 'w')
        for (let i = 0; i < 8; i++) await handle.write(CHUNK)
      } catch (e: any) {
        code = e?.code
      } finally {
        await handle?.close().catch(() => {})
      }
      expect(code, 'expected the populated bucket to already be at its cap').to.be.oneOf([
        'EDQUOT',
        'ENOSPC'
      ])
    })

    it('fails closed when a subdirectory is swapped for a symlink mid-tag (A6)', async () => {
      const dir = await freshBucket()
      // a second bucket the symlink will point at (the "other tenant")
      const other = await freshBucket()
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fsp.mkdir(path.join(dir, 'sub'))
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fsp.writeFile(path.join(dir, 'sub', 'a.txt'), 'data')
      // swap sub -> symlink to the other bucket (the attack)

      await fsp.rm(path.join(dir, 'sub'), { recursive: true, force: true })
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fsp.symlink(other, path.join(dir, 'sub'))

      let threw: Error | undefined
      try {
        await applyProjectQuota(dir, ++nextProjectId, 1024 * 1024, fsType, mountPoint)
      } catch (e: any) {
        threw = e
      }
      // ext4 chattr errors on the symlink; XFS skips it (and our code then throws). Either way the
      // apply must NOT silently succeed, so the caller quarantines the bucket.
      expect(
        threw,
        'expected a fail-closed rejection on the symlink swap'
      ).to.be.instanceOf(Error)
    })
  })
}
