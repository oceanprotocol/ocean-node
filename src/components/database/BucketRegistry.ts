export type BucketRow = {
  bucketId: string
  owner: string
  // Read/use access list (JSON-encoded AccessList[]). A member may read a bucket and mount it ro.
  accessListJson: string
  // Write access list (JSON-encoded AccessList[]). A member may additionally mount it rw and
  // upload/delete. Write implies read. null/'' ⇒ only the owner can write.
  writeAccessListJson?: string | null
  createdAt: number
  label: string | null
  // Per-bucket kernel-enforced disk quota in bytes. null/undefined ⇒ no quota requested.
  maxSizeBytes?: number | null
  // The XFS/ext4 project id tagged on the bucket subtree, so startup can reconcile the
  // kernel limit from this row. null/undefined ⇒ no quota applied.
  projectId?: number | null
  // S3 `realBucket` mode only: the dedicated real S3 bucket that physically backs this logical
  // bucket, recorded AT CREATE TIME (persisted layout marker). It is the ground truth for which
  // layout — and which real bucket name/prefix — a bucket was created under, so the startup layout
  // guard reads it instead of reconstructing the name from mutable config. null/undefined ⇒ the
  // bucket was created under `prefix` mode (shared bucket, key prefix) or by a non-S3 backend.
  realBucketName?: string | null
}

// persistent-storage bucket metadata; the bucket files live in the storage backend
export interface BucketRegistry {
  // a conflict updates accessListJson only, so a re-create never clobbers a rename
  upsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes?: number | null,
    projectId?: number | null,
    realBucketName?: string | null
  ): Promise<void>
  getBucket(bucketId: string): Promise<BucketRow | null>
  // exact owner match, createdAt ascending
  listBucketsByOwner(owner: string): Promise<BucketRow[]>
  // all buckets, oldest first — used at startup to reconcile kernel quota limits from the DB.
  // Must return EVERY bucket (on Elasticsearch it pages past MAX_RESULT_WINDOW with
  // search_after), so the reconcile never silently skips the newest buckets.
  listAllBuckets(): Promise<BucketRow[]>
  // Highest projectId across all buckets, or 0 when none is set. Pushed down to the DB
  // (SQL MAX / Elasticsearch max aggregation) so project-id allocation never loads every
  // bucket into memory, and — crucially on Elasticsearch — sees ids beyond MAX_RESULT_WINDOW.
  // A truncated max would re-issue a live id and merge two buckets into one kernel quota pool.
  getMaxProjectId(): Promise<number>
  deleteBucket(bucketId: string): Promise<boolean>
  // false when the bucket is unknown or the owner does not match
  updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
  ): Promise<boolean>
  // Replace both access-list columns (read + write JSON). Owner-scoped: false when the bucket is
  // unknown or the owner does not match. The caller resolves PATCH (omitted = keep) semantics and
  // passes the final JSON for each column.
  updateBucketAccessLists(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null
  ): Promise<boolean>
  // Update the per-bucket quota (bytes) and the applied project id. false when unknown/owner
  // mismatch. Pass owner null to reconcile internally (startup) without an owner check.
  updateBucketQuota(
    bucketId: string,
    owner: string | null,
    maxSizeBytes: number | null,
    projectId: number | null
  ): Promise<boolean>
}
