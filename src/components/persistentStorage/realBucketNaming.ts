/**
 * Shared naming rules for S3 `realBucket` mode (Ceph RGW), used by BOTH the config schema and the
 * `PersistentStorageS3` backend so the validation can never drift between them.
 */

/** Default name prefix for the per-logical-bucket real buckets in `realBucket` mode. */
export const DEFAULT_REAL_BUCKET_PREFIX = 'on-ps-'

/** Max length of a DNS-compliant S3/RGW bucket name. */
const MAX_BUCKET_NAME_LENGTH = 63
/** A logical bucketId is a 36-char UUID, appended (lowercased) to the prefix to form the real name. */
const BUCKET_ID_LENGTH = 36

/**
 * Whether `prefix` is a safe real-bucket name prefix: concatenated with a 36-char lowercase UUID it
 * must yield a DNS-compliant S3/RGW bucket name. The empty string is allowed (the real bucket name is
 * then the bare UUID, which is itself DNS-safe). Otherwise the prefix must:
 *  - start with a lowercase alphanumeric (so the full name does not start with `-`/`.`),
 *  - contain only `[a-z0-9.-]`,
 *  - contain no empty DNS label (`..`), and no label boundary adjacent to a hyphen (`.-` or `-.`),
 *    which would otherwise yield a label that starts or ends with `-`, and
 *  - leave room for the UUID within the 63-char bucket-name limit.
 * A trailing `-` or `.` is allowed because the UUID (which always starts with a hex digit) follows it.
 */
export function isValidRealBucketPrefix(prefix: string): boolean {
  if (typeof prefix !== 'string') return false
  if (prefix.length === 0) return true
  if (prefix.length + BUCKET_ID_LENGTH > MAX_BUCKET_NAME_LENGTH) return false
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(prefix)) return false
  if (prefix.includes('..')) return false
  // Reject a `.`/`-` adjacency: `a.-` → `a.-<uuid>` has a label starting with `-`; `a-.` → `a-.<uuid>`
  // has a label ending with `-`. Both are invalid DNS labels. (Start char is alnum and `..` is already
  // rejected, so after this no completed label can begin or end with `-`.)
  if (prefix.includes('.-') || prefix.includes('-.')) return false
  return true
}
