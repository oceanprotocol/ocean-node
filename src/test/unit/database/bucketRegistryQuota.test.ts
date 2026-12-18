import { expect } from 'chai'
import { SqlBucketRegistry } from '../../../components/database/sql/SqlBucketRegistry.js'
import type { SqlClient } from '../../../components/database/sql/SqlClient.js'
import { makeSqlClient } from '../../utils/sqlClient.js'

describe('SqlBucketRegistry quota columns', () => {
  let db: SqlClient
  let reg: SqlBucketRegistry
  beforeEach(async () => {
    db = await makeSqlClient()
    reg = new SqlBucketRegistry(db)
    await reg.init()
  })
  afterEach(async () => {
    await db.close()
  })

  it('init() is idempotent on an up-to-date table', async () => {
    await reg.init()
    await reg.init()
  })

  it('migrates a legacy table (no quota columns) and keeps existing rows', async () => {
    const legacy = await makeSqlClient()
    await legacy.exec(`CREATE TABLE persistent_storage_buckets (
      "bucketId" TEXT PRIMARY KEY, "owner" TEXT NOT NULL, "accessListJson" TEXT NOT NULL,
      "createdAt" BIGINT NOT NULL, "label" TEXT)`)
    await legacy.run('INSERT INTO persistent_storage_buckets VALUES (?, ?, ?, ?, ?)', [
      'old',
      '0xa',
      '[]',
      1,
      null
    ])
    const r = new SqlBucketRegistry(legacy)
    await r.init()
    await r.init()
    const row = await r.getBucket('old')
    expect(row.bucketId).to.equal('old')
    expect(row.maxSizeBytes ?? null).to.equal(null)
    expect(row.projectId ?? null).to.equal(null)
    expect(await r.updateBucketQuota('old', '0xa', 5, 6)).to.equal(true)
    await legacy.close()
  })

  it('insertBucketIfAbsent: inserts once (true), then is conflict-safe (false) without overwriting', async () => {
    const first = await reg.insertBucketIfAbsent(
      'c1',
      '0xowner',
      '["a"]',
      '["w"]',
      1,
      'orig',
      123,
      7,
      'real-c1',
      10
    )
    expect(first).to.equal(true)
    // A colliding insert (different owner + ACLs) must NOT touch the existing row and must report false.
    const second = await reg.insertBucketIfAbsent(
      'c1',
      '0xattacker',
      '["evil"]',
      '["evil"]',
      2,
      'hijacked',
      999,
      8,
      'real-evil',
      100
    )
    expect(second).to.equal(false)
    const row = await reg.getBucket('c1')
    expect(row.owner).to.equal('0xowner')
    expect(row.accessListJson).to.equal('["a"]')
    expect(row.writeAccessListJson).to.equal('["w"]')
    expect(row.label).to.equal('orig')
    expect(Number(row.sizeGB)).to.equal(10)
  })

  it('round-trips maxSizeBytes/projectId; defaults to null', async () => {
    await reg.upsertBucket('a', '0xa', '[]', null, 1, null, 1048576, 123456)
    await reg.upsertBucket('b', '0xa', '[]', null, 2, null)
    const a = await reg.getBucket('a')
    expect(Number(a.maxSizeBytes)).to.equal(1048576)
    expect(Number(a.projectId)).to.equal(123456)
    const b = await reg.getBucket('b')
    expect(b.maxSizeBytes ?? null).to.equal(null)
  })

  it('listAllBuckets returns all owners ordered by createdAt', async () => {
    await reg.upsertBucket('late', '0xb', '[]', null, 20, null)
    await reg.upsertBucket('early', '0xa', '[]', null, 10, null)
    const ids = (await reg.listAllBuckets()).map((r) => r.bucketId)
    expect(ids).to.deep.equal(['early', 'late'])
  })

  it('getMaxProjectId: 0 when empty, highest id otherwise', async () => {
    expect(await reg.getMaxProjectId()).to.equal(0)
    await reg.upsertBucket('a', '0xa', '[]', null, 1, null, null, 100_000)
    await reg.upsertBucket('b', '0xa', '[]', null, 2, null, null, 100_005)
    await reg.upsertBucket('c', '0xa', '[]', null, 3, null) // null projectId ignored
    expect(await reg.getMaxProjectId()).to.equal(100_005)
  })

  it('updateBucketQuota: owner check, null owner bypass, unknown id', async () => {
    await reg.upsertBucket('a', '0xa', '[]', null, 1, null)
    expect(await reg.updateBucketQuota('a', '0xwrong', 9, 9)).to.equal(false)
    expect(await reg.updateBucketQuota('a', '0xa', 10, 11)).to.equal(true)
    expect(await reg.updateBucketQuota('a', null, 20, 21)).to.equal(true)
    expect(await reg.updateBucketQuota('nope', null, 1, 1)).to.equal(false)
    const a = await reg.getBucket('a')
    expect(Number(a.maxSizeBytes)).to.equal(20)
    expect(Number(a.projectId)).to.equal(21)
  })

  it('re-create on conflict does not overwrite quota columns', async () => {
    await reg.upsertBucket('a', '0xa', '[]', null, 1, null, 100, 7)
    await reg.upsertBucket('a', '0xa', '["x"]', null, 1, null, 999, 8)
    const a = await reg.getBucket('a')
    expect(Number(a.maxSizeBytes)).to.equal(100)
    expect(a.accessListJson).to.equal('["x"]')
  })

  it('round-trips the realBucketName layout marker; defaults to null; immutable on re-create', async () => {
    await reg.upsertBucket('a', '0xa', '[]', null, 1, null, null, null, 'on-ps-a')
    await reg.upsertBucket('b', '0xa', '[]', null, 2, null) // marker omitted -> null
    expect((await reg.getBucket('a')).realBucketName).to.equal('on-ps-a')
    expect((await reg.getBucket('b')).realBucketName ?? null).to.equal(null)
    // a re-create (conflict) must NOT change which real bucket backs a logical bucket
    await reg.upsertBucket(
      'a',
      '0xa',
      '["x"]',
      null,
      1,
      null,
      null,
      null,
      'on-ps-DIFFERENT'
    )
    expect((await reg.getBucket('a')).realBucketName).to.equal('on-ps-a')
  })

  it('migrates realBucketName onto a legacy table as null', async () => {
    const legacy = await makeSqlClient()
    await legacy.exec(`CREATE TABLE persistent_storage_buckets (
      "bucketId" TEXT PRIMARY KEY, "owner" TEXT NOT NULL, "accessListJson" TEXT NOT NULL,
      "createdAt" BIGINT NOT NULL, "label" TEXT)`)
    await legacy.run('INSERT INTO persistent_storage_buckets VALUES (?, ?, ?, ?, ?)', [
      'old',
      '0xa',
      '[]',
      1,
      null
    ])
    const r = new SqlBucketRegistry(legacy)
    await r.init()
    expect((await r.getBucket('old')).realBucketName ?? null).to.equal(null)
    await legacy.close()
  })
})
