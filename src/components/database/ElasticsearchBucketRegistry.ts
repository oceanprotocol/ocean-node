import { Client } from '@elastic/elasticsearch'
import { OceanNodeDBConfig } from '../../@types/OceanNode.js'
import { MAX_RESULT_WINDOW } from './BaseDatabase.js'
import { BucketRegistry, BucketRow } from './BucketRegistry.js'
import {
  assertCompleteSearch,
  createElasticsearchClientWithRetry,
  ensureIndex,
  getOrNull,
  isStatus,
  searchAllPages
} from './ElasticsearchConfigHelper.js'
import { stateSchemas } from './ElasticSchemas.js'

const INDEX = stateSchemas.buckets.index

type BucketDoc = Omit<BucketRow, 'bucketId'>

function toRow(bucketId: string, doc: BucketDoc): BucketRow {
  return {
    bucketId,
    owner: doc.owner,
    accessListJson: doc.accessListJson,
    writeAccessListJson: doc.writeAccessListJson ?? null,
    createdAt: doc.createdAt,
    label: doc.label ?? null,
    maxSizeBytes: doc.maxSizeBytes ?? null,
    projectId: doc.projectId ?? null,
    realBucketName: doc.realBucketName ?? null,
    sizeGB: doc.sizeGB ?? null,
    expiresAt: doc.expiresAt ?? null,
    paymentJson: doc.paymentJson ?? null
  }
}

// one document per bucket: id = bucketId
export class ElasticsearchBucketRegistry implements BucketRegistry {
  private constructor(private config: OceanNodeDBConfig) {}

  // resolved per call: the health monitor replaces the client after a reconnect
  private client(): Promise<Client> {
    return createElasticsearchClientWithRetry(this.config)
  }

  static async create(config: OceanNodeDBConfig): Promise<ElasticsearchBucketRegistry> {
    await ensureIndex(config, stateSchemas.buckets)
    return new ElasticsearchBucketRegistry(config)
  }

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
    // On create: full doc incl. quota, size and null billing. On conflict: update the access
    // lists only, preserving the bucket's fixed size, applied quota, and any already-paid
    // expiresAt / paymentJson.
    const upsert: BucketDoc = {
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
    }
    const client = await this.client()
    await client.update({
      index: INDEX,
      id: bucketId,
      doc: { accessListJson, writeAccessListJson },
      upsert,
      refresh: 'wait_for'
    })
  }

  // Conflict-safe reservation insert: `create` (op_type=create) fails with 409 if the document
  // already exists, so it never overwrites an existing bucket's fields. Returns true only when the
  // document was actually created.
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
    const doc: BucketDoc = {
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
    }
    const client = await this.client()
    try {
      await client.create({
        index: INDEX,
        id: bucketId,
        document: doc,
        refresh: 'wait_for'
      })
      return true
    } catch (error) {
      // 409 = the document already exists: a conflict, not an error — report "not inserted".
      if (isStatus(error, 409)) return false
      throw error
    }
  }

  async updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null,
    sizeGB?: number | null
  ): Promise<boolean> {
    const client = await this.client()
    const row = await getOrNull<BucketDoc>(client, INDEX, bucketId)
    if (!row || row.source.owner !== owner) return false
    // sizeGB is updated only when explicitly provided (pack upgrade); omitted => size unchanged.
    const doc =
      sizeGB === undefined
        ? { expiresAt, paymentJson }
        : { expiresAt, paymentJson, sizeGB }
    await client.update({
      index: INDEX,
      id: bucketId,
      doc,
      refresh: 'wait_for'
    })
    return true
  }

  async listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]> {
    const client = await this.client()
    const result = await client.search<BucketDoc>({
      index: INDEX,
      // A missing/null expiresAt never matches a range query, so free/unpaid buckets are excluded.
      query: { range: { expiresAt: { lt: cutoffMs } } },
      // unmapped_type lets the sort succeed (returning empty) on an index created by an older
      // release whose mapping predates the expiresAt field, instead of throwing.
      sort: [{ expiresAt: { order: 'asc', unmapped_type: 'long' } }],
      size: MAX_RESULT_WINDOW
    })
    return result.hits.hits.map((hit) => toRow(hit._id, hit._source))
  }

  async listUnpaidBuckets(
    createdBeforeSeconds: number,
    minSizeGB: number
  ): Promise<BucketRow[]> {
    const client = await this.client()
    const result = await client.search<BucketDoc>({
      index: INDEX,
      // Chargeable, never-paid buckets only: a real size above the free quota and no expiry yet.
      // Excludes legacy (no size) and free buckets so they are neither deleted nor starve the sweep.
      query: {
        bool: {
          must: { exists: { field: 'sizeGB' } },
          must_not: { exists: { field: 'expiresAt' } },
          filter: [
            { range: { sizeGB: { gt: minSizeGB } } },
            { range: { createdAt: { lt: createdBeforeSeconds } } }
          ]
        }
      },
      sort: [{ createdAt: { order: 'asc' } }],
      size: MAX_RESULT_WINDOW
    })
    return result.hits.hits.map((hit) => toRow(hit._id, hit._source))
  }

  async getBucket(bucketId: string): Promise<BucketRow | null> {
    const row = await getOrNull<BucketDoc>(await this.client(), INDEX, bucketId)
    return row ? toRow(bucketId, row.source) : null
  }

  async listBucketsByOwner(owner: string): Promise<BucketRow[]> {
    const client = await this.client()
    const result = await client.search<BucketDoc>({
      index: INDEX,
      query: { term: { owner } },
      sort: [{ createdAt: { order: 'asc' } }],
      // an owner with more buckets sees the oldest MAX_RESULT_WINDOW
      size: MAX_RESULT_WINDOW
    })
    return result.hits.hits.map((hit) => toRow(hit._id, hit._source))
  }

  // Used by the startup quota reconcile, which must see EVERY bucket. Pages the whole index
  // with search_after on a point in time (via searchAllPages), so it is not capped at
  // MAX_RESULT_WINDOW — a deployment with more buckets than that still reconciles all of them.
  async listAllBuckets(): Promise<BucketRow[]> {
    const client = await this.client()
    const hits = await searchAllPages<BucketDoc>(client, {
      index: INDEX,
      query: { match_all: {} },
      sort: [{ createdAt: { order: 'asc' } }]
    })
    return hits.map((hit) => toRow(hit._id, hit._source))
  }

  // Highest projectId across all buckets (0 when none). A max aggregation is not subject to
  // MAX_RESULT_WINDOW, so it sees every bucket — unlike a capped search — and never reports a
  // stale max that would let allocateProjectId re-issue a live id. size:0 fetches no documents.
  async getMaxProjectId(): Promise<number> {
    const client = await this.client()
    // Refuse a partial result: Elasticsearch returns one by default when a shard fails, and if
    // the shard holding the highest projectId is missing the max comes back too low — which would
    // let allocateProjectId re-issue a live id and merge two buckets into one kernel quota pool.
    // Fail the allocation instead (same guarantee as searchAllPages / ElasticsearchNodeMetrics).
    const result = await client.search<BucketDoc>({
      index: INDEX,
      size: 0,
      allow_partial_search_results: false,
      aggs: { maxProjectId: { max: { field: 'projectId' } } }
    })
    assertCompleteSearch(result, INDEX)
    const agg = result.aggregations?.maxProjectId as { value: number | null } | undefined
    return agg?.value ?? 0
  }

  async deleteBucket(bucketId: string): Promise<boolean> {
    try {
      const client = await this.client()
      await client.delete({ index: INDEX, id: bucketId, refresh: 'wait_for' })
      return true
    } catch (error) {
      if (isStatus(error, 404)) return false
      throw error
    }
  }

  async updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean> {
    const client = await this.client()
    const row = await getOrNull<BucketDoc>(client, INDEX, bucketId)
    if (!row || row.source.owner !== owner) return false
    await client.update({
      index: INDEX,
      id: bucketId,
      doc: { label },
      refresh: 'wait_for'
    })
    return true
  }

  async updateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean> {
    const client = await this.client()
    const row = await getOrNull<BucketDoc>(client, INDEX, bucketId)
    if (!row || row.source.owner !== owner) return false
    await client.update({
      index: INDEX,
      id: bucketId,
      doc: { accessListJson, writeAccessListJson },
      refresh: 'wait_for'
    })
    return true
  }

  async updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean> {
    const client = await this.client()
    const row = await getOrNull<BucketDoc>(client, INDEX, bucketId)
    if (!row) return false
    if (owner && row.source.owner !== owner) return false
    await client.update({
      index: INDEX,
      id: bucketId,
      doc: { maxSizeBytes, projectId },
      refresh: 'wait_for'
    })
    return true
  }
}
