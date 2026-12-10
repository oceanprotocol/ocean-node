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
    projectId?: number | null
  ): Promise<void>
  getBucket(bucketId: string): Promise<BucketRow | null>
  // exact owner match, createdAt ascending
  listBucketsByOwner(owner: string): Promise<BucketRow[]>
  // all buckets, oldest first — used at startup to reconcile kernel quota limits from the DB
  listAllBuckets(): Promise<BucketRow[]>
  deleteBucket(bucketId: string): Promise<boolean>
  // false when the bucket is unknown or the owner does not match
  updateBucketLabel(
    bucketId: string,
    owner: string,
    label: string | null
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
