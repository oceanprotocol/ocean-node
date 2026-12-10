import { expect } from 'chai'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'
import { Wallet } from 'ethers'

import type { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import { validateBucketMounts } from '../../components/core/compute/utils.js'
import { setQuotaRuntimeSupport } from '../../components/persistentStorage/quotaSupport.js'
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
    projectId: number | null = null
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
      projectId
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
}

// A stable, MUTABLE config object so tests can toggle maxBucketSizeBytes at runtime (the
// backend reads it live via getPerBucketQuotaBytes).
function makeNode(folder: string, backendRef: { backend?: PersistentStorageLocalFS }) {
  const cfg = {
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
      expect(r.status.error).to.contain('Read-write bucket mounts require')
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
