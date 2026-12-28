import { expect } from 'chai'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'
import { Wallet } from 'ethers'

import { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import { validateBucketMounts } from '../../components/core/compute/utils.js'
import {
  setQuotaRuntimeSupport,
  PROJECT_ID_BASE
} from '../../components/persistentStorage/quotaSupport.js'
import { kernelHasFileSetattr } from '../../components/c2d/seccomp.js'
import type {
  BucketRegistry,
  BucketRow
} from '../../components/database/BucketRegistry.js'

// Minimal in-memory bucket registry (no DB): this suite exercises mount descriptors,
// symlink hardening and the pre-escrow validator, not persisted bucket metadata.
class InMemoryBucketRegistry implements BucketRegistry {
  private rows = new Map<string, BucketRow>()

  // eslint-disable-next-line require-await
  async upsertBucket(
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
    const existing = this.rows.get(bucketId)
    if (existing) {
      existing.accessListJson = accessListJson
      existing.writeAccessListJson = writeAccessListJson
      return
    }
    this.rows.set(bucketId, {
      bucketId,
      owner,
      accessListJson,
      writeAccessListJson,
      createdAt,
      label,
      maxSizeBytes,
      projectId,
      realBucketName,
      sizeGB,
      expiresAt: null,
      paymentJson: null
    })
  }

  // eslint-disable-next-line require-await
  async getBucket(bucketId: string): Promise<BucketRow | null> {
    return this.rows.get(bucketId) ?? null
  }

  // eslint-disable-next-line require-await
  async listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return [...this.rows.values()].filter((r) => r.owner === owner)
  }

  // eslint-disable-next-line require-await
  async listAllBuckets(): Promise<BucketRow[]> {
    return [...this.rows.values()]
  }

  // eslint-disable-next-line require-await
  async getMaxProjectId(): Promise<number> {
    let max = 0
    for (const r of this.rows.values()) {
      if (typeof r.projectId === 'number' && r.projectId > max) max = r.projectId
    }
    return max
  }

  // eslint-disable-next-line require-await
  async deleteBucket(bucketId: string): Promise<boolean> {
    return this.rows.delete(bucketId)
  }

  // eslint-disable-next-line require-await
  async updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return false
    row.label = label
    return true
  }

  updateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return Promise.resolve(false)
    row.accessListJson = accessListJson
    row.writeAccessListJson = writeAccessListJson
    return Promise.resolve(true)
  }

  // eslint-disable-next-line require-await
  async updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row) return false
    if (owner && row.owner !== owner) return false
    row.maxSizeBytes = maxSizeBytes
    row.projectId = projectId
    return true
  }

  // eslint-disable-next-line require-await
  async updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null
  ): Promise<boolean> {
    const row = this.rows.get(bucketId)
    if (!row || row.owner !== owner) return false
    row.expiresAt = expiresAt
    row.paymentJson = paymentJson
    return true
  }

  // eslint-disable-next-line require-await
  async listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    return [...this.rows.values()].filter(
      (r) => r.expiresAt !== null && r.expiresAt !== undefined && r.expiresAt < cutoffMs
    )
  }

  // eslint-disable-next-line require-await
  async listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    return [...this.rows.values()].filter(
      (r) =>
        (r.expiresAt === null || r.expiresAt === undefined) &&
        r.sizeGB !== null &&
        r.sizeGB !== undefined &&
        r.sizeGB > minSizeGB &&
        r.createdAt < createdBeforeSeconds
    )
  }
}

// A stable, MUTABLE config object so tests can toggle maxBucketSizeBytes at runtime (the
// backend reads it live via getPerBucketQuotaBytes).
function makeNode(folder: string, backendRef: { backend?: PersistentStorageLocalFS }) {
  const cfg: any = {
    // Assert a file_setattr-capable runtime by default so the rw-mount quota gate is exercised for
    // its quota concern, not the Linux >= 6.17 file_setattr guard (which has its own test below).
    c2dSeccompFileSetattrSupported: 'true',
    persistentStorage: {
      enabled: true,
      type: 'localfs',
      accessLists: [] as any[],
      maxBucketSizeBytes: 0,
      options: { folder }
    }
  }
  const node = {
    getConfig: () => cfg,
    getPersistentStorage: () => backendRef.backend ?? null
  } as unknown as OceanNode
  return { node, cfg }
}

describe('Persistent storage — user-mounted buckets', () => {
  const owner = Wallet.createRandom().address
  const stranger = Wallet.createRandom().address
  let folder: string
  let backend: PersistentStorageLocalFS
  let node: OceanNode
  let cfg: any
  let bucketId: string

  before(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-ub-'))
    const ref: { backend?: PersistentStorageLocalFS } = {}
    ;({ node, cfg } = makeNode(folder, ref))
    backend = new PersistentStorageLocalFS(node, new InMemoryBucketRegistry())
    ref.backend = backend
    ;({ bucketId } = await backend.createNewBucket([], owner))
    await backend.uploadFile(bucketId, 'hello.txt', Readable.from(['hi']), owner)
  })

  after(async () => {
    await fsp.rm(folder, { recursive: true, force: true })
    setQuotaRuntimeSupport(null)
  })

  afterEach(() => {
    // Reset the process-wide quota runtime + node config between cases.
    setQuotaRuntimeSupport(null)
    cfg.persistentStorage.maxBucketSizeBytes = 0
  })

  describe('getDockerBucketMountObject', () => {
    it('derives the target to /data/persistentStorage/<bucketId> (never caller-supplied)', async () => {
      const ro = await backend.getDockerBucketMountObject(bucketId, owner, 'ro')
      expect(ro.Target).to.equal(`/data/persistentStorage/${bucketId}`)
      expect(ro.Type).to.equal('bind')
      expect(ro.ReadOnly).to.equal(true)
      expect(path.resolve(ro.Source)).to.equal(ro.Source) // absolute source
    })

    it('honours rw mode', async () => {
      const rw = await backend.getDockerBucketMountObject(bucketId, owner, 'rw')
      expect(rw.ReadOnly).to.equal(false)
      expect(rw.Target).to.equal(`/data/persistentStorage/${bucketId}`)
    })

    it('denies a consumer not on the ACL', async () => {
      let threw = false
      try {
        await backend.getDockerBucketMountObject(bucketId, stranger, 'ro')
      } catch {
        threw = true
      }
      expect(threw).to.equal(true)
    })
  })

  describe('symlink hardening (§5.1)', () => {
    it('refuses to download/stat/checksum a planted symlink (no follow)', async () => {
      // Plant a plain-named symlink to a host file directly in the bucket dir (as an rw
      // mount would let a workload do).
      const secret = path.join(folder, 'host-secret.txt')
      await fsp.writeFile(secret, 'TOP SECRET')
      const linkPath = path.join(folder, 'buckets', bucketId, 'evil')
      await fsp.symlink(secret, linkPath)

      // lstat-based existence gate ⇒ not a regular file ⇒ "File not found"
      let readThrew = false
      try {
        await backend.getReadableStream(bucketId, 'evil', owner)
      } catch (e: any) {
        readThrew = true
        expect(e.message.toLowerCase()).to.contain('not found')
      }
      expect(readThrew, 'getReadableStream should refuse the symlink').to.equal(true)

      let infoThrew = false
      try {
        await backend.getFileInfo(bucketId, 'evil', owner)
      } catch {
        infoThrew = true
      }
      expect(infoThrew, 'getFileInfo should refuse the symlink').to.equal(true)

      let sumThrew = false
      try {
        await backend.getFileChecksum(bucketId, 'evil', owner)
      } catch {
        sumThrew = true
      }
      expect(sumThrew, 'getFileChecksum should refuse the symlink').to.equal(true)
    })

    it('does not list a planted symlink', async () => {
      const files = await backend.listFiles(bucketId, owner)
      expect(files.map((f) => f.name)).to.not.include('evil')
      expect(files.map((f) => f.name)).to.include('hello.txt')
    })

    it('upload never writes through a pre-planted symlink', async () => {
      const secret = path.join(folder, 'upload-target.txt')
      await fsp.writeFile(secret, 'ORIGINAL')
      const linkPath = path.join(folder, 'buckets', bucketId, 'sneaky')
      await fsp.symlink(secret, linkPath)

      // Upload stages to a temp file and publishes by atomic rename, so a pre-planted symlink is
      // REPLACED (as a whole, never followed) rather than written through: the host file behind
      // the link must stay untouched, and the bucket entry must become a regular file holding the
      // uploaded content.
      await backend.uploadFile(bucketId, 'sneaky', Readable.from(['OVERWRITE']), owner)
      // the host file behind the link is untouched
      expect(fs.readFileSync(secret, 'utf8')).to.equal('ORIGINAL')
      // the bucket entry is now a regular file with our content, not a symlink
      const st = await fsp.lstat(linkPath)
      expect(st.isSymbolicLink(), 'symlink must have been replaced').to.equal(false)
      expect(st.isFile()).to.equal(true)
      expect(fs.readFileSync(linkPath, 'utf8')).to.equal('OVERWRITE')
    })
  })

  describe('validateBucketMounts (pre-escrow)', () => {
    const ok = (r: any) => r.status.httpStatus === 200

    it('passes with no buckets', async () => {
      const r = await validateBucketMounts(node, undefined, undefined, undefined, owner)
      expect(ok(r)).to.equal(true)
    })

    it('passes a valid ro mount for the owner', async () => {
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'ro' }],
        undefined,
        undefined,
        owner
      )
      expect(ok(r)).to.equal(true)
    })

    it('rejects a rw mount when no enforceable quota is configured (400)', async () => {
      // default: no runtime quota support + maxBucketSizeBytes 0
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'rw' }],
        undefined,
        undefined,
        owner
      )
      expect(r.status.httpStatus).to.equal(400)
      expect(r.status.error).to.contain('Read-write bucket mounts cannot be bounded')
    })

    it('allows a rw mount when quota support + a per-bucket quota are configured', async () => {
      setQuotaRuntimeSupport({
        ok: true,
        reason: 'ok',
        fsType: 'xfs',
        mountPoint: '/'
      })
      cfg.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'rw' }],
        undefined,
        undefined,
        owner
      )
      expect(ok(r)).to.equal(true)
    })

    // On a Linux >= 6.17 host the quota guard's file_setattr(2) deny may be silently skipped by an
    // older libseccomp, so an rw mount is refused unless the operator asserts a capable runtime. The
    // gate reads the real kernel (os.release()), so assert kernel-dependent behaviour deterministically.
    it('refuses a rw mount on a file_setattr-capable host without the runtime assertion', async () => {
      setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType: 'xfs', mountPoint: '/' })
      cfg.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024
      cfg.c2dSeccompFileSetattrSupported = undefined // clear the default assertion
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'rw' }],
        undefined,
        undefined,
        owner
      )
      if (kernelHasFileSetattr()) {
        expect(r.status.httpStatus).to.equal(400)
        expect(r.status.error).to.contain('file_setattr')
      } else {
        // kernel < 6.17: no vector, the mount is admitted
        expect(r.status.httpStatus).to.equal(200)
      }
      // asserting a capable runtime admits it on any kernel
      cfg.c2dSeccompFileSetattrSupported = 'true'
      const r2 = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'rw' }],
        undefined,
        undefined,
        owner
      )
      expect(r2.status.httpStatus).to.equal(200)
    })

    it('rejects a path-unsafe bucketId (400)', async () => {
      const r = await validateBucketMounts(
        node,
        [{ bucketId: '../escape', mode: 'ro' }],
        undefined,
        undefined,
        owner
      )
      expect(r.status.httpStatus).to.equal(400)
    })

    it('rejects an invalid mode (400)', async () => {
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'x' as any }],
        undefined,
        undefined,
        owner
      )
      expect(r.status.httpStatus).to.equal(400)
    })

    it('rejects a duplicate bucketId (400)', async () => {
      const r = await validateBucketMounts(
        node,
        [
          { bucketId, mode: 'ro' },
          { bucketId, mode: 'ro' }
        ],
        undefined,
        undefined,
        owner
      )
      expect(r.status.httpStatus).to.equal(400)
      expect(r.status.error).to.contain('Duplicate')
    })

    it('rejects a buckets[] entry that repeats the outputBucketId (400)', async () => {
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'ro' }],
        bucketId, // same bucket as the output bucket → mounted twice
        undefined,
        owner
      )
      expect(r.status.httpStatus).to.equal(400)
      expect(r.status.error).to.contain('output bucket')
    })

    // The output bucket's bytes are counted against the job's own disk quota (unlike buckets[]
    // mounts, which are excluded), so — unlike an rw buckets[] mount — it does NOT require a
    // quota-capable node. An output-only job on a node without per-bucket quotas is allowed.
    it('allows an output-only job (no buckets[]) on a node without a per-bucket quota', async () => {
      // default beforeEach: no runtime quota support + maxBucketSizeBytes 0
      const r = await validateBucketMounts(node, undefined, bucketId, undefined, owner)
      expect(r.status.httpStatus).to.equal(200)
    })

    // ...but WHEN per-bucket quotas are in effect, the output bucket gets one too, so the
    // file_setattr guard must confirm the runtime can protect it (Linux >= 6.17).
    it('refuses an output-only job on a file_setattr-capable host without the runtime assertion', async () => {
      setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType: 'xfs', mountPoint: '/' })
      cfg.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024
      cfg.c2dSeccompFileSetattrSupported = undefined // clear the default assertion
      const r = await validateBucketMounts(node, [], bucketId, undefined, owner)
      if (kernelHasFileSetattr()) {
        expect(r.status.httpStatus).to.equal(400)
        expect(r.status.error).to.contain('file_setattr')
      } else {
        expect(r.status.httpStatus).to.equal(200)
      }
      // asserting a capable runtime admits the output-only job on any kernel
      cfg.c2dSeccompFileSetattrSupported = 'true'
      const r2 = await validateBucketMounts(node, [], bucketId, undefined, owner)
      expect(r2.status.httpStatus).to.equal(200)
    })

    it('rejects more than MAX_BUCKET_MOUNTS entries (400)', async () => {
      const many = Array.from({ length: 9 }, () => ({
        bucketId: Wallet.createRandom().address, // distinct, but count cap trips first
        mode: 'ro' as const
      }))
      const r = await validateBucketMounts(node, many, undefined, undefined, owner)
      expect(r.status.httpStatus).to.equal(400)
    })

    it('denies a consumer not on the ACL (403)', async () => {
      const r = await validateBucketMounts(
        node,
        [{ bucketId, mode: 'ro' }],
        undefined,
        undefined,
        stranger
      )
      expect(r.status.httpStatus).to.equal(403)
    })
  })

  describe('read/write ACL split', () => {
    const reader = Wallet.createRandom().address
    const writer = Wallet.createRandom().address
    const outsider = Wallet.createRandom().address
    let sharedBucketId: string
    let origIsAllowed: any

    before(async () => {
      cfg.persistentStorage.allowBucketSharing = true
      // Stub membership: an address is "on" a list if it literally appears in it (bypasses the
      // on-chain access-list contract check, which needs a real chain).
      origIsAllowed = (backend as any).isAllowed
      ;(backend as any).isAllowed = (addr: string, lists: any[]) =>
        Promise.resolve(lists.some((entry) => Object.values(entry).flat().includes(addr)))
      ;({ bucketId: sharedBucketId } = await backend.createNewBucket(
        [{ '8996': [reader] }], // read list
        owner,
        'shared',
        [{ '8996': [writer] }] // write list
      ))
    })

    after(() => {
      cfg.persistentStorage.allowBucketSharing = false
      ;(backend as any).isAllowed = origIsAllowed
    })

    const assertMode = (consumer: string, mode: 'ro' | 'rw') =>
      backend.assertConsumerAllowedForBucket(consumer, sharedBucketId, mode)

    it('owner has both read and write', async () => {
      await assertMode(owner, 'ro')
      await assertMode(owner, 'rw')
    })

    it('a read-list member can read but NOT write', async () => {
      await assertMode(reader, 'ro') // resolves
      let denied = false
      try {
        await assertMode(reader, 'rw')
      } catch {
        denied = true
      }
      expect(denied, 'reader must be denied rw').to.equal(true)
    })

    it('a write-list member can both read and write (write implies read)', async () => {
      await assertMode(writer, 'ro')
      await assertMode(writer, 'rw')
    })

    it('an outsider is denied both', async () => {
      for (const mode of ['ro', 'rw'] as const) {
        let denied = false
        try {
          await assertMode(outsider, mode)
        } catch {
          denied = true
        }
        expect(denied, `outsider must be denied ${mode}`).to.equal(true)
      }
    })

    it('validateBucketMounts rejects a read-only member requesting rw (403)', async () => {
      // rw needs an enforceable quota too; configure one so we reach the ACL check.
      setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType: 'xfs', mountPoint: '/' })
      cfg.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024
      const r = await validateBucketMounts(
        node,
        [{ bucketId: sharedBucketId, mode: 'rw' }],
        undefined,
        undefined,
        reader
      )
      expect(r.status.httpStatus).to.equal(403)
      // but the same member may mount it ro
      const ro = await validateBucketMounts(
        node,
        [{ bucketId: sharedBucketId, mode: 'ro' }],
        undefined,
        undefined,
        reader
      )
      expect(ro.status.httpStatus).to.equal(200)
    })
  })
})

// Quota reservation + enforcement behaviour of createNewBucket / uploadFile. Host quota support is
// reported as available but with fsType 'unknown', so applyProjectQuota throws ("not supported for
// filesystem type") before invoking any binary and applyBucketQuota deterministically returns false
// — exactly the "quota cannot be enforced" branch these cases depend on, in EVERY environment. (A
// prior version used fsType 'xfs' and relied on xfs_quota being absent/failing; that is not true on
// a CI runner where xfs_quota is installed and exits 0 on a non-XFS mount, so the apply "succeeded".
// A real hard-cap apply needs a real XFS/ext4 mount + CAP_SYS_ADMIN and is covered by integration.)
describe('Persistent storage — quota reservation + enforcement', () => {
  const qOwner = Wallet.createRandom().address
  let qFolder: string
  let registry: InMemoryBucketRegistry
  let qBackend: PersistentStorageLocalFS
  let qNode: OceanNode
  let qCfg: any

  const bucketsDir = () => path.join(qFolder, 'buckets')

  beforeEach(async () => {
    qFolder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-q-'))
    const ref: { backend?: PersistentStorageLocalFS } = {}
    ;({ node: qNode, cfg: qCfg } = makeNode(qFolder, ref))
    registry = new InMemoryBucketRegistry()
    qBackend = new PersistentStorageLocalFS(qNode, registry)
    ref.backend = qBackend
    setQuotaRuntimeSupport({
      ok: true,
      reason: 'ok',
      fsType: 'unknown',
      mountPoint: qFolder
    })
    qCfg.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024
  })

  afterEach(async () => {
    setQuotaRuntimeSupport(null)
    await fsp.rm(qFolder, { recursive: true, force: true })
  })

  it('best-effort: reserves the project id on the row even when the apply fails', async () => {
    const { bucketId: bid } = await qBackend.createNewBucket([], qOwner)
    const row = await registry.getBucket(bid)
    expect(row, 'row persisted').to.not.equal(null)
    expect(typeof row!.projectId, 'project id reserved before tagging').to.equal('number')
    expect(row!.projectId!).to.be.greaterThanOrEqual(PROJECT_ID_BASE)
    // the applied size is recorded only after a successful apply — here the apply failed
    expect(row!.maxSizeBytes).to.equal(null)
    // best-effort keeps the dir (soft-accounted)
    expect(fs.existsSync(path.join(bucketsDir(), bid))).to.equal(true)
  })

  it('best-effort: a later bucket never reuses the first bucket reserved id', async () => {
    // The reserved id is on the row BEFORE tagging, so allocateProjectId (max+1) cannot hand it
    // out again even though neither apply succeeded — the core collision Finding guarded against.
    const a = await qBackend.createNewBucket([], qOwner)
    const b = await qBackend.createNewBucket([], qOwner)
    const ra = await registry.getBucket(a.bucketId)
    const rb = await registry.getBucket(b.bucketId)
    expect(ra!.projectId).to.be.a('number')
    expect(rb!.projectId).to.not.equal(ra!.projectId)
  })

  it('enforced: a failed apply leaves no orphan dir and no ghost row', async () => {
    qCfg.persistentStorage.quotaEnforced = true
    let threw = false
    try {
      await qBackend.createNewBucket([], qOwner)
    } catch {
      threw = true
    }
    expect(
      threw,
      'create must reject under enforcement when the cap cannot be applied'
    ).to.equal(true)
    expect(await registry.listAllBuckets(), 'no ghost row').to.have.length(0)
    expect(await fsp.readdir(bucketsDir()), 'no orphan bucket dir').to.have.length(0)
  })

  it('enforced: upload to a bucket whose dir went missing is refused and leaves no untagged dir', async () => {
    const { bucketId: bid } = await qBackend.createNewBucket([], qOwner) // best-effort
    const dir = path.join(bucketsDir(), bid)
    await fsp.rm(dir, { recursive: true, force: true }) // simulate a storage move
    qCfg.persistentStorage.quotaEnforced = true
    let err: Error | undefined
    try {
      await qBackend.uploadFile(bid, 'f.txt', Readable.from(['x']), qOwner)
    } catch (e: any) {
      err = e
    }
    expect(err, 'upload must be refused').to.be.instanceOf(Error)
    // the recreated dir is removed again so the next upload retries instead of writing uncapped
    expect(fs.existsSync(dir), 'recreated dir removed for retry').to.equal(false)
    // and the bucket is quarantined, so even if cleanup had left the dir behind the next upload
    // would re-verify the cap (not skip it on an existing-but-uncapped dir) under enforcement
    expect(
      qBackend.getQuarantinedBuckets(),
      'quarantined after a failed restore'
    ).to.include(bid)
  })

  it('enforced: an upload queued during a failing creation cannot write to the uncapped bucket', async () => {
    // The reserved row is persisted (and so becomes discoverable) INSIDE the creation's quota-alloc
    // lock, before the cap is applied. Launch a concurrent upload the instant that row appears: the
    // creation then fails the apply and cleans up. Because the cleanup/quarantine now runs inside the
    // same lock, the upload must serialize behind it and be refused — it must never acquire the lock
    // in a gap, see the still-present dir, and write to the uncapped bucket.
    qCfg.persistentStorage.quotaEnforced = true
    let uploadResult: Promise<unknown> | undefined
    const origUpsert = registry.upsertBucket.bind(registry)
    ;(registry as any).upsertBucket = async (...args: any[]) => {
      await (origUpsert as any)(...args)
      if (!uploadResult) {
        const bid = args[0] as string
        uploadResult = qBackend
          .uploadFile(bid, 'race.txt', Readable.from(['x']), qOwner)
          .catch((e) => e)
      }
    }
    let createErr: Error | undefined
    try {
      await qBackend.createNewBucket([], qOwner)
    } catch (e: any) {
      createErr = e
    }
    expect(createErr, 'create rejected under enforcement').to.be.instanceOf(Error)
    expect(uploadResult, 'a concurrent upload was launched').to.not.equal(undefined)
    expect(await uploadResult, 'queued upload refused').to.be.instanceOf(Error)
    // and no file was written to any bucket dir (the bucket was never capped)
    const dirs = await fsp.readdir(bucketsDir()).catch((): string[] => [])
    for (const d of dirs) {
      const files = await fsp
        .readdir(path.join(bucketsDir(), d))
        .catch((): string[] => [])
      expect(files, 'no file written to an uncapped bucket').to.not.include('race.txt')
    }
  })

  it('enforced: concurrent uploads to a missing-dir bucket serialize, all refuse, leave no dir', async () => {
    const { bucketId: bid } = await qBackend.createNewBucket([], qOwner)
    const dir = path.join(bucketsDir(), bid)
    await fsp.rm(dir, { recursive: true, force: true })
    qCfg.persistentStorage.quotaEnforced = true
    const results = await Promise.allSettled([
      qBackend.uploadFile(bid, 'a.txt', Readable.from(['a']), qOwner),
      qBackend.uploadFile(bid, 'b.txt', Readable.from(['b']), qOwner)
    ])
    // no upload may slip through to an uncapped dir; the serialized preamble must not deadlock
    expect(
      results.every((r) => r.status === 'rejected'),
      'both refused'
    ).to.equal(true)
    expect(fs.existsSync(dir), 'no untagged dir left behind').to.equal(false)
  })

  // #25 reload path (real backend). A pushConfig RELOAD whose new backend cannot reconcile must NOT
  // swap: reloadPersistentStorage only assigns the new backend after reconcileQuotas() resolves, so a
  // throw retains the PREVIOUS backend. Verified on a REAL quarantined PersistentStorageLocalFS (not a
  // mock): its quarantine guard still refuses the upload after the failed reload.
  it('#25 reload: a failed reload keeps the REAL quarantined localfs backend and its upload refusal', async () => {
    // Quarantine a real bucket on the LIVE backend: best-effort create keeps the dir; then an enforced
    // upload to a bucket whose dir went missing is refused and quarantines it (same path as above).
    const { bucketId: bid } = await qBackend.createNewBucket([], qOwner)
    await fsp.rm(path.join(bucketsDir(), bid), { recursive: true, force: true })
    qCfg.persistentStorage.quotaEnforced = true
    let firstErr: any
    try {
      await qBackend.uploadFile(bid, 'f.txt', Readable.from(['x']), qOwner)
    } catch (e) {
      firstErr = e
    }
    expect(firstErr, 'live backend refuses the uncapped upload').to.be.instanceOf(Error)
    expect(
      qBackend.getQuarantinedBuckets(),
      'bucket quarantined on the live backend'
    ).to.include(bid)

    // A reload whose NEW backend cannot reconcile (paid mode + an unreadable registry) must fail.
    const paidCfg: any = {
      persistentStorage: {
        enabled: true,
        type: 'localfs',
        accessLists: [],
        maxBucketSizeBytes: 0,
        options: { folder: qFolder },
        pricing: {
          packs: {
            '8996': [
              {
                feeToken: '0x0000000000000000000000000000000000000001',
                packs: [{ id: 'p', sizeGB: 10, durationDays: 30, price: 1 }]
              }
            ]
          },
          deleteGraceDays: 7,
          maxValidityDays: 365
        }
      }
    }
    const throwingRegistry: any = {
      listAllBuckets: () => Promise.reject(new Error('registry read failed'))
    }
    const fakeThis: any = {
      config: paidCfg,
      getConfig: () => paidCfg,
      db: { buckets: throwingRegistry },
      persistentStorage: qBackend
    }
    let reloadThrew = false
    try {
      await OceanNode.prototype.reloadPersistentStorage.call(fakeThis)
    } catch {
      reloadThrew = true
    }
    expect(reloadThrew, 'reload fails when the new backend cannot reconcile').to.equal(
      true
    )
    // the REAL previous backend is retained, still quarantined, and still refuses the upload
    expect(fakeThis.persistentStorage, 'previous backend retained').to.equal(qBackend)
    expect(
      qBackend.getQuarantinedBuckets(),
      'quarantine preserved across the failed reload'
    ).to.include(bid)
    let secondErr: any
    try {
      await qBackend.uploadFile(bid, 'f2.txt', Readable.from(['y']), qOwner)
    } catch (e) {
      secondErr = e
    }
    expect(
      secondErr,
      'quarantined bucket still refuses uploads after the failed reload'
    ).to.be.instanceOf(Error)
  })
})

// CodeRabbit follow-up: the durable completion marker (row.maxSizeBytes) must be CLEARED before a
// re-walk and RESTORED only after one succeeds. Two failure modes are covered here, through the
// DB-backed reconcileQuotas and the real exec path (fake chattr/xfs_quota/setquota/lsattr on PATH),
// for BOTH ext4 and XFS:
//   (1) a SUCCESSFUL re-walk (root tag dropped by a storage move) must leave the marker restored —
//       reconcile must not skip the DB write on the stale in-memory maxSizeBytes;
//   (2) an INTERRUPTED re-walk must leave the marker cleared + the bucket quarantined, and the next
//       retry must re-walk (not skip) and, on success, restore the marker and lift quarantine.
// A snapshot registry models SQL semantics: listAllBuckets/getBucket return COPIES, so the pre-walk
// hook's DB clear does not retroactively mutate the row reconcile is iterating (an in-memory registry
// returning live references would hide the "stale snapshot" bug the fix targets).
class SnapshotBucketRegistry extends InMemoryBucketRegistry {
  async listAllBuckets() {
    return (await super.listAllBuckets()).map((r) => ({ ...r }))
  }

  async getBucket(bucketId: string) {
    const r = await super.getBucket(bucketId)
    return r ? { ...r } : null
  }
}

describe('Persistent storage — completion marker across re-walks (CodeRabbit)', () => {
  const owner = Wallet.createRandom().address
  const QUOTA = 10 * 1024 * 1024
  const PID = PROJECT_ID_BASE
  let folder: string
  let binDir: string
  let stateDir: string
  let savedPath: string | undefined
  let registry: SnapshotBucketRegistry
  let backend: PersistentStorageLocalFS
  let cfg: any

  async function fakeBin(name: string, body: string): Promise<void> {
    const p = path.join(binDir, name)
    await fsp.writeFile(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    await fsp.chmod(p, 0o755)
  }

  // A recursive-tag body that models a real interrupted walk: it TAGS THE ROOT FIRST (writes the
  // "tagged" state, which lsattr then reports), and only THEN — on the first `failUntil` invocations —
  // exits non-zero as if timed out before finishing the descendants. So after an interrupted walk the
  // root IS tagged, exactly the case that must NOT let a retry skip the unfinished walk. The "$C"
  // counter records every recursive-tag invocation so a test can assert the retry actually re-walked.
  function walkBody(failUntil: number): string {
    return [
      `C="${stateDir}/n"`,
      `n=$(cat "$C" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$C"`,
      `echo tagged > "${stateDir}/tagged"`, // tag the ROOT (survives an interrupted walk)
      `if [ "$n" -le ${failUntil} ]; then exit 1; fi`, // interrupted before descendants finish
      `exit 0`
    ].join('\n')
  }

  // Number of recursive-tag (chattr -R / xfs_quota project -s) invocations so far.
  async function walkCount(): Promise<number> {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const raw = await fsp.readFile(path.join(stateDir, 'n'), 'utf8')
      return parseInt(raw.trim(), 10) || 0
    } catch {
      return 0
    }
  }

  async function setupBins(fsType: 'ext4' | 'xfs', failUntil: number): Promise<void> {
    // lsattr reports UNTAGGED until the walk has succeeded (then the applied id). ext4 needs the 'P'
    // inherit flag in the read-back; XFS checks the id only.
    const idFlags = fsType === 'xfs' ? '--------------------' : '--------------e----P'
    await fakeBin(
      'lsattr',
      `if [ -f "${stateDir}/tagged" ]; then echo "${PID} ${idFlags} /x"; else echo "0 -------------------- /x"; fi`
    )
    if (fsType === 'xfs') {
      // One binary for both the recursive `project -s` (the walk) and `limit` (always ok).
      await fakeBin(
        'xfs_quota',
        [
          `case "$*" in`,
          `  *"project -s"*)`,
          `    ${walkBody(failUntil).replace(/\n/g, '; ')} ;;`,
          `  *) exit 0 ;;`,
          `esac`
        ].join('\n')
      )
    } else {
      await fakeBin('chattr', walkBody(failUntil))
      await fakeBin('setquota', 'exit 0')
    }
  }

  async function seedCompletedBucket(bid: string): Promise<void> {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await fsp.mkdir(path.join(backend.getBucketsFolder(), bid), { recursive: true })
    await registry.upsertBucket(bid, owner, '[]', null, Date.now(), null)
    // completed state: a positive recorded size (the durable "walk finished" marker) + project id
    await registry.updateBucketQuota(bid, null, QUOTA, PID)
  }

  beforeEach(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-rewalk-'))
    binDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-fakebin-'))
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-binstate-'))
    savedPath = process.env.PATH
    process.env.PATH = `${binDir}:${savedPath ?? ''}`
    const ref: { backend?: PersistentStorageLocalFS } = {}
    const made = makeNode(folder, ref)
    cfg = made.cfg
    registry = new SnapshotBucketRegistry()
    backend = new PersistentStorageLocalFS(made.node, registry)
    ref.backend = backend
    cfg.persistentStorage.maxBucketSizeBytes = QUOTA
  })

  afterEach(async () => {
    setQuotaRuntimeSupport(null)
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    await fsp.rm(folder, { recursive: true, force: true })
    await fsp.rm(binDir, { recursive: true, force: true })
    await fsp.rm(stateDir, { recursive: true, force: true })
  })

  for (const fsType of ['ext4', 'xfs'] as const) {
    it(`restores the marker after a successful re-walk (dropped root tag) — ${fsType}`, async () => {
      setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType, mountPoint: folder })
      const bid = `rewalk-ok-${fsType}`
      await seedCompletedBucket(bid)
      await setupBins(fsType, 0) // walk succeeds immediately

      // reconcile sees the completed marker but a dropped root tag ⇒ re-walk. The pre-walk hook clears
      // the marker; the walk succeeds; reconcile MUST restore the marker (not skip on the stale size).
      await backend.reconcileQuotas()

      const row = await registry.getBucket(bid)
      expect(row!.maxSizeBytes, 'marker restored after a successful re-walk').to.equal(
        QUOTA
      )
      expect(backend.getQuarantinedBuckets()).to.not.include(bid)
    })

    it(`clears the marker on an interrupted re-walk, then recovers on retry — ${fsType}`, async () => {
      setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType, mountPoint: folder })
      const bid = `rewalk-fail-${fsType}`
      await seedCompletedBucket(bid)
      await setupBins(fsType, 1) // first walk fails (interrupted), later succeeds

      // Pass 1: dropped root tag ⇒ re-walk; the hook clears the marker, the walk TAGS THE ROOT, then
      // fails before finishing descendants.
      await backend.reconcileQuotas()
      const walksAfterPass1 = await walkCount()
      expect(walksAfterPass1, 'the interrupted walk ran once').to.equal(1)
      // the interrupted walk DID tag the root — the exact state that must not let a retry skip
      expect(fs.existsSync(path.join(stateDir, 'tagged')), 'root was tagged').to.equal(
        true
      )
      let row = await registry.getBucket(bid)
      expect(row!.maxSizeBytes, 'marker cleared by the interrupted re-walk').to.equal(
        null
      )
      expect(
        backend.getQuarantinedBuckets(),
        'quarantined after the failed walk'
      ).to.include(bid)

      // Pass 2 (retry): even though the ROOT IS NOW TAGGED, the cleared marker ⇒ walkComplete=false ⇒
      // a FULL recursive re-walk MUST run (not skip on the tagged root — that is the regression). It
      // succeeds this time, so the marker is restored and the quarantine lifted.
      await backend.reconcileQuotas()
      const walksAfterPass2 = await walkCount()
      expect(
        walksAfterPass2,
        'the retry must re-run the recursive walk despite the tagged root'
      ).to.be.greaterThan(walksAfterPass1)
      row = await registry.getBucket(bid)
      expect(row!.maxSizeBytes, 'marker restored after the retry re-walk').to.equal(QUOTA)
      expect(
        backend.getQuarantinedBuckets(),
        'quarantine lifted on recovery'
      ).to.not.include(bid)
    })
  }

  // #25 / LocalFS:1031 — a listing failure means NO bucket is reconciled. In paid (or enforced) mode
  // that must FAIL CLOSED (throw) so the startup / reload caller refuses rather than serving a paid
  // bucket uncapped. reconcileQuotas is the seam src/index.ts relies on for the startup fail-closed.
  it('reconcile FAILS CLOSED (throws) on a listing failure in PAID mode (#25 / LocalFS:1031)', async () => {
    setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType: 'ext4', mountPoint: folder })
    cfg.persistentStorage.pricing = {
      packs: {
        '8996': [
          {
            feeToken: '0x0000000000000000000000000000000000000001',
            packs: [{ id: 'p10', sizeGB: 10, durationDays: 30, price: 1 }]
          }
        ]
      },
      deleteGraceDays: 7,
      maxValidityDays: 365
    }
    expect(backend.isPaidMode()).to.equal(true)
    registry.listAllBuckets = () => Promise.reject(new Error('registry read failed'))
    let threw = false
    try {
      await backend.reconcileQuotas()
    } catch {
      threw = true
    }
    expect(threw, 'paid-mode reconcile must throw on a listing failure').to.equal(true)
  })

  it('reconcile is best-effort (no throw) on a listing failure when neither paid nor enforced', async () => {
    setQuotaRuntimeSupport({ ok: true, reason: 'ok', fsType: 'ext4', mountPoint: folder })
    // no pricing ⇒ not paid; quotaEnforced stays false
    expect(backend.isPaidMode()).to.equal(false)
    registry.listAllBuckets = () => Promise.reject(new Error('registry read failed'))
    let threw = false
    try {
      await backend.reconcileQuotas()
    } catch {
      threw = true
    }
    expect(
      threw,
      'best-effort reconcile must not throw when neither paid nor enforced'
    ).to.equal(false)
  })
})

// Paid-mode per-bucket quota (B1): a bucket's kernel disk cap is derived from its paid `sizeGB`, so
// the quota path engages even when the node-wide flat quota (maxBucketSizeBytes) is 0. As in the
// quota-reservation suite above, fsType 'unknown' makes the apply itself fail deterministically, so
// the per-bucket path's ENGAGEMENT is asserted via the project-id reservation (reserved before the
// tag) rather than a successful kernel cap (covered by integration on a real XFS/ext4 mount).
describe('Persistent storage — paid-mode per-bucket quota (sizeGB)', () => {
  const owner = Wallet.createRandom().address
  let folder: string
  let registry: InMemoryBucketRegistry
  let backend: PersistentStorageLocalFS
  let node: OceanNode
  let cfg: any

  beforeEach(async () => {
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-paidq-'))
    const ref: { backend?: PersistentStorageLocalFS } = {}
    ;({ node, cfg } = makeNode(folder, ref))
    registry = new InMemoryBucketRegistry()
    backend = new PersistentStorageLocalFS(node, registry)
    ref.backend = backend
    setQuotaRuntimeSupport({
      ok: true,
      reason: 'ok',
      fsType: 'unknown',
      mountPoint: folder
    })
    // Node-wide flat quota OFF; paid mode ON — the only cap source is the bucket's sizeGB.
    cfg.persistentStorage.maxBucketSizeBytes = 0
    cfg.persistentStorage.pricing = {
      packs: {
        '8996': [
          {
            feeToken: '0x0000000000000000000000000000000000000001',
            packs: [{ id: 'p10', sizeGB: 10, durationDays: 30, price: 1 }]
          }
        ]
      },
      deleteGraceDays: 7,
      maxValidityDays: 365
    }
  })

  afterEach(async () => {
    setQuotaRuntimeSupport(null)
    await fsp.rm(folder, { recursive: true, force: true })
  })

  it('hasPerBucketQuota() is true in paid mode even with the flat quota at 0', () => {
    expect(backend.hasPerBucketQuota()).to.equal(true)
  })

  it('a sized bucket engages the quota path from its sizeGB (flat quota 0)', async () => {
    const { bucketId } = await backend.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      10
    )
    const row = await registry.getBucket(bucketId)
    expect(row, 'row persisted').to.not.equal(null)
    // Paid sizeGB drives the cap: a project id is reserved before tagging (the apply itself fails on
    // fsType 'unknown', best-effort), exactly as when a flat quota is configured.
    expect(typeof row!.projectId, 'project id reserved from sizeGB').to.equal('number')
    expect(row!.projectId!).to.be.greaterThanOrEqual(PROJECT_ID_BASE)
    expect(row!.sizeGB).to.equal(10)
  })

  it('bucketIsHardCappable: true for a sized bucket, false for an unsized one (flat quota 0)', async () => {
    const sized = await backend.createNewBucket([], owner, undefined, undefined, 10)
    const unsized = await backend.createNewBucket([], owner, undefined, undefined, null)
    expect(await backend.bucketIsHardCappable(sized.bucketId)).to.equal(true)
    expect(await backend.bucketIsHardCappable(unsized.bucketId)).to.equal(false)
  })

  it('rw mount of an UNPAID paid bucket is refused with 402; ro is allowed', async () => {
    // A sized but unpaid bucket (expiresAt null). A rw mount is a write path and must be gated by
    // the payment state exactly like an output bucket / upload — otherwise a job writes for free.
    const { bucketId } = await backend.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      10
    )
    const rw = await validateBucketMounts(
      node,
      [{ bucketId, mode: 'rw' }],
      undefined,
      undefined,
      owner
    )
    expect(rw.status.httpStatus).to.equal(402)
    // A read-only mount stays allowed (reads are open; only writes are gated).
    const ro = await validateBucketMounts(
      node,
      [{ bucketId, mode: 'ro' }],
      undefined,
      undefined,
      owner
    )
    expect(ro.status.httpStatus).to.equal(200)
  })

  it('rw mount of an ACTIVE (paid) bucket is allowed', async () => {
    const { bucketId } = await backend.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      10
    )
    // Mark it paid (active) directly in the registry.
    await backend.dbUpdateBucketBilling(bucketId, owner, Date.now() + 100000, '[]')
    const rw = await validateBucketMounts(
      node,
      [{ bucketId, mode: 'rw' }],
      undefined,
      undefined,
      owner
    )
    expect(rw.status.httpStatus).to.equal(200)
  })

  it('an unsized (legacy) bucket does NOT engage the quota path when the flat quota is 0', async () => {
    const { bucketId } = await backend.createNewBucket(
      [],
      owner,
      undefined,
      undefined,
      null
    )
    const row = await registry.getBucket(bucketId)
    expect(row, 'row persisted').to.not.equal(null)
    // sizeGB null + flat 0 ⇒ no cap ⇒ no project id reserved (unchanged legacy behaviour).
    expect(row!.projectId ?? null, 'no quota path for an unsized bucket').to.equal(null)
    expect(row!.sizeGB ?? null).to.equal(null)
  })
})
