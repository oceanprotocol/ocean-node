export type BucketRow = {
  bucketId: string
  owner: string
  // Read/use access list (JSON-encoded AccessList[]). A member may read a bucket and mount it ro.
  accessListJson: string
  // Write access list (JSON-encoded AccessList[]). A member may additionally mount it rw and
  // upload/delete. Write implies read. null/'' ⇒ only the owner can write.
  writeAccessListJson?: string | null
  createdAt: number // Unix SECONDS (set by the backend at creation)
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
  // Paid buckets (null/absent on free-mode or legacy buckets):
  // requested size in whole GB, fixed at creation; the billing + quota basis.
  sizeGB: number | null
  // Unix MILLISECONDS the paid validity ends; null = never paid yet (or free mode / free-tier).
  // NOTE the unit mismatch with createdAt (seconds): expiresAt is compared against Date.now().
  expiresAt: number | null
  // JSON array of payment records (chainId, token, lockTx, claimTx, cancelTx, cost, packId, durationDays).
  paymentJson: string | null
}

// persistent-storage bucket metadata; the bucket files live in the storage backend
export interface BucketRegistry {
  // a conflict updates accessListJson only, so a re-create never clobbers a rename, the bucket
  // size, or an already-paid validity (sizeGB / expiresAt / paymentJson preserved on conflict).
  upsertBucket(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes?: number | null,
    projectId?: number | null,
    realBucketName?: string | null,
    sizeGB?: number | null
  ): Promise<void>
  // Conflict-safe reservation insert: inserts the row ONLY when bucketId is absent and returns true;
  // returns false when a row already exists and NEVER overwrites it (unlike upsertBucket, whose
  // ON CONFLICT rewrites the access lists). createNewBucket uses this so a (cross-process) id
  // collision can never clobber another tenant's ACLs. Optional: a registry that predates it makes
  // the factory fall back to upsertBucket (safe only in single-process test setups).
  insertBucketIfAbsent?(
    bucketId: string,
    owner: string,
    accessListJson: string,
    writeAccessListJson: string | null,
    createdAt: number,
    label: string | null,
    maxSizeBytes?: number | null,
    projectId?: number | null,
    realBucketName?: string | null,
    sizeGB?: number | null
  ): Promise<boolean>
  // Set the paid validity + payment ledger after a successful escrow claim. Owner-scoped:
  // false when the bucket is unknown or the owner does not match.
  updateBucketBilling(
    bucketId: string,
    owner: string,
    expiresAt: number | null,
    paymentJson: string | null,
    // Optional: the new paid size (pack upgrade). Omitted => the size column is left unchanged.
    sizeGB?: number | null
  ): Promise<boolean>
  // Buckets whose paid validity ended before `cutoffMs` (expiresAt IS NOT NULL AND < cutoff).
  // The sweep passes `now - graceMs`, so only buckets past their grace window are returned.
  listExpiredBuckets(cutoffMs: number): Promise<BucketRow[]>
  // Never-paid, chargeable buckets created before `createdBeforeSeconds` (createdAt is Unix
  // SECONDS): expiresAt IS NULL AND a real size strictly above `minSizeGB` (the free quota).
  // Excluding legacy (null size) and free (size ≤ quota) buckets in SQL — not just in the sweep —
  // keeps them from filling the LIMIT and starving genuinely-unpaid buckets behind them.
  listUnpaidBuckets(createdBeforeSeconds: number, minSizeGB: number): Promise<BucketRow[]>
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
