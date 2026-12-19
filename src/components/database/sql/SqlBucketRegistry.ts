import type { BucketRegistry, BucketRow } from '../BucketRegistry.js'
import type { SqlClient } from './SqlClient.js'

const COLUMNS =
  '"bucketId", "owner", "accessListJson", "writeAccessListJson", "createdAt", "label", "maxSizeBytes", "projectId", "realBucketName", "sizeGB", "expiresAt", "paymentJson"'

// one row per persistent-storage bucket
export class SqlBucketRegistry implements BucketRegistry {
  constructor(private db: SqlClient) {}

  async init(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS persistent_storage_buckets (
        "bucketId" TEXT PRIMARY KEY,
        "owner" TEXT NOT NULL,
        "accessListJson" TEXT NOT NULL,
        "writeAccessListJson" TEXT,
        "createdAt" BIGINT NOT NULL,
        "label" TEXT,
        "maxSizeBytes" BIGINT,
        "projectId" BIGINT,
        "realBucketName" TEXT,
        "sizeGB" BIGINT,
        "expiresAt" BIGINT,
        "paymentJson" TEXT
      )`)
    // Bring an older table (created before these columns) up to date. Idempotent and
    // dialect-agnostic on both SQLite and PostgreSQL: a re-run that finds the column already
    // present throws a "duplicate/already exists" error, which we swallow. New databases got
    // the columns from CREATE TABLE above, so this is a no-op there. The PostgreSQL startup path
    // does not run the SQLite legacy upgrade, so without this an existing PostgreSQL table would
    // be missing the columns and every COLUMNS projection/insert would fail.
    await this.addColumnIfMissing('writeAccessListJson', 'TEXT')
    await this.addColumnIfMissing('maxSizeBytes', 'BIGINT')
    await this.addColumnIfMissing('projectId', 'BIGINT')
    await this.addColumnIfMissing('realBucketName', 'TEXT')
    await this.addColumnIfMissing('sizeGB', 'BIGINT')
    await this.addColumnIfMissing('expiresAt', 'BIGINT')
    await this.addColumnIfMissing('paymentJson', 'TEXT')
  }

  private async addColumnIfMissing(column: string, type: string): Promise<void> {
    try {
      await this.db.exec(
        `ALTER TABLE persistent_storage_buckets ADD COLUMN "${column}" ${type}`
      )
    } catch (e: any) {
      const msg = (e?.message ?? '').toLowerCase()
      // SQLite: "duplicate column name"; PostgreSQL: "column ... already exists"
      if (msg.includes('duplicate column') || msg.includes('already exists')) return
      throw e
    }
  }

  // A conflict changes the access list only, so a second create never removes a new name, nor
  // the bucket's size, nor an already-paid validity (sizeGB / expiresAt / paymentJson are all
  // fixed at creation / set by billing and preserved on conflict).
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
    await this.db.run(
      `INSERT INTO persistent_storage_buckets (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT ("bucketId") DO UPDATE SET "accessListJson" = excluded."accessListJson",
         "writeAccessListJson" = excluded."writeAccessListJson"`,
      [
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
        null,
        null
      ]
    )
  }

  // Conflict-safe reservation insert: INSERT ... ON CONFLICT DO NOTHING never touches an existing
  // row (so a colliding create cannot rewrite another bucket's ACLs). Returns true only when a row
  // was actually inserted.
  async insertBucketIfAbsent(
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
  ): Promise<boolean> {
    const { changes } = await this.db.run(
      `INSERT INTO persistent_storage_buckets (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT ("bucketId") DO NOTHING`,
      [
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
        null,
        null
      ]
    )
    return changes === 1
  }

  async updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null,
    sizeGB?: number | null
  ): Promise<boolean> {
    // sizeGB is updated only when explicitly provided (pack upgrade); omitted => size unchanged.
    if (sizeGB === undefined) {
      const { changes } = await this.db.run(
        `UPDATE persistent_storage_buckets SET "expiresAt" = ?, "paymentJson" = ?
         WHERE "bucketId" = ? AND "owner" = ?`,
        [expiresAt, paymentJson, bucketId, owner]
      )
      return changes === 1
    }
    const { changes } = await this.db.run(
      `UPDATE persistent_storage_buckets SET "expiresAt" = ?, "paymentJson" = ?, "sizeGB" = ?
       WHERE "bucketId" = ? AND "owner" = ?`,
      [expiresAt, paymentJson, sizeGB, bucketId, owner]
    )
    return changes === 1
  }

  listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    // Bounded: the sweep is idempotent and runs on a schedule, so a large backlog is drained
    // over successive runs rather than loaded all at once.
    return this.db.all<BucketRow>(
      `SELECT ${COLUMNS} FROM persistent_storage_buckets
       WHERE "expiresAt" IS NOT NULL AND "expiresAt" < ? ORDER BY "expiresAt" ASC
       LIMIT 1000`,
      [cutoffMs]
    )
  }

  listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    // Only chargeable, never-paid buckets: a real size above the free quota, no validity yet.
    // Legacy (NULL size) and free (size ≤ quota) buckets are excluded here so they neither get
    // deleted nor consume the LIMIT ahead of genuinely-unpaid ones.
    return this.db.all<BucketRow>(
      `SELECT ${COLUMNS} FROM persistent_storage_buckets
       WHERE "expiresAt" IS NULL AND "sizeGB" IS NOT NULL AND "sizeGB" > ?
         AND "createdAt" < ? ORDER BY "createdAt" ASC
       LIMIT 1000`,
      [minSizeGB, createdBeforeSeconds]
    )
  }

  async getBucket(bucketId: string): Promise<BucketRow | null> {
    const row = await this.db.get<BucketRow>(
      `SELECT ${COLUMNS} FROM persistent_storage_buckets WHERE "bucketId" = ?`,
      [bucketId]
    )
    return row ?? null
  }

  listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    return this.db.all<BucketRow>(
      `SELECT ${COLUMNS} FROM persistent_storage_buckets
       WHERE "owner" = ? ORDER BY "createdAt" ASC`,
      [owner]
    )
  }

  listAllBuckets(): Promise<BucketRow[]> {
    return this.db.all<BucketRow>(
      `SELECT ${COLUMNS} FROM persistent_storage_buckets ORDER BY "createdAt" ASC`
    )
  }

  // MAX over the column: O(1)-ish on both backends, no rows into memory. INT8 is parsed to a
  // JS number by PostgresClient; an empty table yields NULL -> 0.
  async getMaxProjectId(): Promise<number> {
    const row = await this.db.get<{ maxId: number | null }>(
      `SELECT MAX("projectId") AS "maxId" FROM persistent_storage_buckets`
    )
    return row?.maxId ?? 0
  }

  async deleteBucket(bucketId: string): Promise<boolean> {
    const { changes } = await this.db.run(
      'DELETE FROM persistent_storage_buckets WHERE "bucketId" = ?',
      [bucketId]
    )
    return changes === 1
  }

  async updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean> {
    const { changes } = await this.db.run(
      'UPDATE persistent_storage_buckets SET "label" = ? WHERE "bucketId" = ? AND "owner" = ?',
      [label, bucketId, owner]
    )
    return changes === 1
  }

  async updateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean> {
    const { changes } = await this.db.run(
      `UPDATE persistent_storage_buckets SET "accessListJson" = ?, "writeAccessListJson" = ?
       WHERE "bucketId" = ? AND "owner" = ?`,
      [accessListJson, writeAccessListJson, bucketId, owner]
    )
    return changes === 1
  }

  async updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    const sql = owner
      ? 'UPDATE persistent_storage_buckets SET "maxSizeBytes" = ?, "projectId" = ? WHERE "bucketId" = ? AND "owner" = ?'
      : 'UPDATE persistent_storage_buckets SET "maxSizeBytes" = ?, "projectId" = ? WHERE "bucketId" = ?'
    const params = owner
      ? [maxSizeBytes, projectId, bucketId, owner]
      : [maxSizeBytes, projectId, bucketId]
    const { changes } = await this.db.run(sql, params)
    return changes === 1
  }
}
