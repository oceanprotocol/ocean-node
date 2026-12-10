import { Client } from '@elastic/elasticsearch'
import { OceanNodeDBConfig } from '../../@types/OceanNode.js'
import { MAX_RESULT_WINDOW } from './BaseDatabase.js'
import { BucketRegistry, BucketRow } from './BucketRegistry.js'
import {
  createElasticsearchClientWithRetry,
  ensureIndex,
  getOrNull,
  isStatus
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
    projectId: doc.projectId ?? null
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
    projectId: number | null = null
  ): Promise<void> {
    const upsert: BucketDoc = {
      owner,
      accessListJson,
      writeAccessListJson,
      createdAt,
      label,
      maxSizeBytes,
      projectId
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

  // Used by the startup quota reconcile. Capped at MAX_RESULT_WINDOW: a deployment with more
  // buckets than that on Elasticsearch would reconcile only the oldest window. SQLite/Postgres
  // have no such cap. If very large bucket counts on ES become real, switch to search_after.
  async listAllBuckets(): Promise<BucketRow[]> {
    const client = await this.client()
    const result = await client.search<BucketDoc>({
      index: INDEX,
      query: { match_all: {} },
      sort: [{ createdAt: { order: 'asc' } }],
      size: MAX_RESULT_WINDOW
    })
    return result.hits.hits.map((hit) => toRow(hit._id, hit._source))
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
