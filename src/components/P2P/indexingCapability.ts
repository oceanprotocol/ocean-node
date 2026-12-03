/**
 * The typed and serialized form of a single indexing-capability advertisement.
 *
 * This module is intentionally pure: no network access, no libp2p, no I/O, no dependency on
 * anything else in this package. It only turns a typed capability into the exact byte string
 * that gets hashed into a content id.
 *
 * It is the direct analog of `c2dCapability.ts`: where that module advertises "this node can
 * run compute of resource R at value V", this one advertises "this node indexes chain C". The
 * query side of a discovery lookup lives in a separate package (ocean.js / ocean-cli) that this
 * repository does not (and must not) depend on, so that package computes the same content id
 * from an independently written copy of this same rule. Identical bytes on both sides matter
 * more than almost anything else in this file — if the two implementations ever disagree, a
 * discovery silently returns zero providers, with no error anywhere. That is why the serialized
 * shape is pinned by a golden-vector test that is mirrored, row for row, in the other package.
 *
 * Unlike a compute resource, a chainId is an exact identity, not a magnitude, so there is no
 * bucketing / rounding ladder here — a chain either is or is not indexed.
 */

/** A single indexing capability, in typed form — never a hash, never a raw JSON string. */
export type IndexingCapability = {
  /** The EVM chain id the node indexes. A positive integer, never converted or bucketed. */
  chainId: number
}

/**
 * The canonical byte-exact content string for an indexing capability. This is the only thing
 * that ever gets hashed to derive a content id, on either side of a discovery lookup, and is
 * therefore the single source of truth for it — nothing else in this codebase (or in the
 * cooperating implementation elsewhere) should ever assemble this string by hand.
 *
 * The shape is `{"indexing":{"chainId":<integer>}}`. The wrapper key `"indexing"` namespaces
 * the capability (and implicitly versions it: a future breaking format change becomes a new
 * wrapper key, e.g. `"indexing_v2"`, exactly the way a C2D format change would be a new shape).
 * The string is written out field by field rather than via `JSON.stringify` of an object
 * literal, so the bytes that get hashed can never drift with however a JS engine happens to
 * order object keys — the same discipline `c2dCapabilityContent` follows.
 *
 * `chainId` is validated with `Number.isSafeInteger`, not merely `Number.isInteger`: a value
 * above 2**53 would serialize in exponential form (`1e+21`) and could lose precision, so a
 * cooperating implementation in another language could never reproduce the same bytes. Rejecting
 * it keeps the cross-package golden-vector contract honest. Every real EVM chain id is far below
 * this bound.
 */
export function indexingCapabilityContent(cap: IndexingCapability): string {
  if (!Number.isSafeInteger(cap.chainId) || cap.chainId < 1) {
    throw new Error(
      `indexingCapabilityContent: "chainId" must be a positive safe integer, got ${String(
        cap.chainId
      )}`
    )
  }
  return `{"indexing":{"chainId":${cap.chainId}}}`
}
