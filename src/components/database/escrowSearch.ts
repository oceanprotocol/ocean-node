import { RangeFilter } from '../../@types/commands.js'
import { MAX_ESCROW_CLIENT_SCAN, ESCROW_SCAN_PAGE_SIZE } from '../../utils/constants.js'
import type { AbstractEscrowDatabase, Found, Page, SortSpec } from './BaseDatabase.js'
import { Condition, DEFAULT_PAGE_SIZE, QueryError } from './BaseDatabase.js'
import type { EscrowEventsFilter } from '../../@types/Query.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'

// Fields stored as native numeric types (ES long).
// Range filters on these are pushed down to the store's query DSL.
export const NATIVE_RANGE_FIELDS = ['block', 'chainId']

// uint256 fields stored as strings/text to avoid precision loss. Lexicographic range in the
// store would be wrong (e.g. "9" > "100"), so range filters on these are applied client-side
// with BigInt comparison after fetching candidate rows.
export const CLIENT_RANGE_FIELDS = [
  'amount',
  'subsidyAmount',
  'bonusAmount',
  'oldAmount',
  'newAmount',
  'maxLockedAmount',
  'maxLockSeconds',
  'maxLockCounts',
  'expiry',
  'newExpiry',
  'expiryTimestamp'
]

export const ALLOWED_RANGE_FIELDS = [...NATIVE_RANGE_FIELDS, ...CLIENT_RANGE_FIELDS]

// A filter value is a range (vs an equality scalar) when it is a plain object carrying at
// least one of the range bounds.
export function isRangeFilter(value: any): value is RangeFilter {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    ('min' in value || 'max' in value || 'gt' in value || 'lt' in value)
  )
}

function toBigInt(x: string | number | undefined | null): bigint | undefined {
  if (x === undefined || x === null || x === '') return undefined
  try {
    return BigInt(x)
  } catch {
    return undefined
  }
}

function hasValue(x: string | number | undefined | null): boolean {
  return x !== undefined && x !== null && x !== ''
}

// Validate the `ranges` map coming from the command: known fields only, integer bounds,
// and min<=max / gt<lt where both sides are given.
export function validateEscrowRanges(ranges?: Record<string, RangeFilter>): {
  valid: boolean
  reason?: string
} {
  if (ranges === undefined || ranges === null) return { valid: true }
  if (typeof ranges !== 'object' || Array.isArray(ranges)) {
    return { valid: false, reason: 'ranges must be an object' }
  }
  for (const [field, r] of Object.entries(ranges)) {
    if (!ALLOWED_RANGE_FIELDS.includes(field)) {
      return {
        valid: false,
        reason: `range filter not supported for field '${field}'. Allowed: ${ALLOWED_RANGE_FIELDS.join(
          ', '
        )}`
      }
    }
    if (!isRangeFilter(r)) {
      return {
        valid: false,
        reason: `range for '${field}' must specify min, max, gt or lt`
      }
    }
    for (const bound of ['min', 'max', 'gt', 'lt'] as const) {
      const val = r[bound]
      if (hasValue(val) && toBigInt(val) === undefined) {
        return {
          valid: false,
          reason: `range bound '${field}.${bound}' must be an integer`
        }
      }
    }
    const min = toBigInt(r.min)
    const max = toBigInt(r.max)
    if (min !== undefined && max !== undefined && min > max) {
      return { valid: false, reason: `range for '${field}': min must be <= max` }
    }
    const gt = toBigInt(r.gt)
    const lt = toBigInt(r.lt)
    if (gt !== undefined && lt !== undefined && gt >= lt) {
      return { valid: false, reason: `range for '${field}': gt must be < lt` }
    }
  }
  return { valid: true }
}

// Native range fields are numeric in the store (ES long), so their bounds go
// straight into the numeric DSL. Emit each defined bound as a canonical decimal string so a
// value given as hex ("0x64"), a number, or with leading zeros ("007") is not sent verbatim.
// Absent bounds stay absent; a non-parseable bound (shouldn't occur post-validation) is left
// untouched. Client-side ranges are NOT normalized — passesClientRanges parses them with BigInt.
function normalizeNativeRange(r: RangeFilter): RangeFilter {
  const out: RangeFilter = {}
  for (const bound of ['min', 'max', 'gt', 'lt'] as const) {
    const v = r[bound]
    if (!hasValue(v)) continue
    const big = toBigInt(v)
    out[bound] = big !== undefined ? big.toString() : v
  }
  return out
}

// Split the ranges into those pushed to the store (native numeric fields) and those applied
// client-side (uint256 string fields). Unknown fields are dropped (validation rejects them
// before this is reached).
export function splitRanges(ranges?: Record<string, RangeFilter>): {
  nativeRanges: Record<string, RangeFilter>
  clientRanges: Record<string, RangeFilter>
} {
  const nativeRanges: Record<string, RangeFilter> = {}
  const clientRanges: Record<string, RangeFilter> = {}
  for (const [field, r] of Object.entries(ranges || {})) {
    if (!isRangeFilter(r)) continue
    if (NATIVE_RANGE_FIELDS.includes(field)) nativeRanges[field] = normalizeNativeRange(r)
    else if (CLIENT_RANGE_FIELDS.includes(field)) clientRanges[field] = r
  }
  return { nativeRanges, clientRanges }
}

// Does a record satisfy every client-side (BigInt) range? A record missing a filtered field,
// or holding a non-numeric value, fails.
export function passesClientRanges(
  record: Record<string, any>,
  clientRanges: Record<string, RangeFilter>
): boolean {
  for (const [field, r] of Object.entries(clientRanges || {})) {
    const value = toBigInt(record?.[field])
    if (value === undefined) return false
    const min = toBigInt(r.min)
    const max = toBigInt(r.max)
    const gt = toBigInt(r.gt)
    const lt = toBigInt(r.lt)
    if (min !== undefined && value < min) return false
    if (max !== undefined && value > max) return false
    if (gt !== undefined && value <= gt) return false
    if (lt !== undefined && value >= lt) return false
  }
  return true
}

export const MAX_PAGE_SIZE = 250

// the page of an escrow search; the size has a limit so that one request cannot read all
export function escrowPage(
  offset?: number,
  size?: number
): { from: number; limit: number } {
  return {
    from: offset && offset > 0 ? offset : 0,
    limit: Math.min(size && size > 0 ? size : DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
  }
}

// The same filters map as conditions (for the SQL stores): equality, or a range for a
// RangeFilter object. An array value is several conditions on the same field.
export function escrowConditions(filters: Record<string, any>): Condition[] {
  const conditions: Condition[] = []
  const add = (field: string, value: any) => {
    if (value === undefined || value === null || value === '') return
    if (!isRangeFilter(value)) {
      conditions.push({ paths: [field], anyOf: [value] })
      return
    }
    const range: Record<string, any> = {}
    if (hasValue(value.min)) range.gte = value.min
    if (hasValue(value.max)) range.lte = value.max
    if (hasValue(value.gt)) range.gt = value.gt
    if (hasValue(value.lt)) range.lt = value.lt
    if (Object.keys(range).length) conditions.push({ paths: [field], range })
  }
  for (const [field, value] of Object.entries(filters || {})) {
    if (Array.isArray(value)) value.forEach((v) => add(field, v))
    else add(field, value)
  }
  return conditions
}

// Build an Elasticsearch query body from the same filters map: `term` for equality,
// `range` for RangeFilter objects.
export function buildElasticQuery(filters: Record<string, any>): Record<string, any> {
  const must: Record<string, any>[] = []
  // An array value means several constraints on the SAME field, all ANDed (e.g. an equality
  // term plus a range on `chainId`); each element becomes its own clause in `must`.
  const emit = (field: string, value: any) => {
    if (value === undefined || value === null || value === '') return
    if (isRangeFilter(value)) {
      const range: Record<string, any> = {}
      if (hasValue(value.min)) range.gte = value.min
      if (hasValue(value.max)) range.lte = value.max
      if (hasValue(value.gt)) range.gt = value.gt
      if (hasValue(value.lt)) range.lt = value.lt
      if (Object.keys(range).length) must.push({ range: { [field]: range } })
    } else {
      must.push({ term: { [field]: value } })
    }
  }
  for (const [field, value] of Object.entries(filters || {})) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) value.forEach((v) => emit(field, v))
    else emit(field, value)
  }
  return must.length ? { bool: { must } } : { match_all: {} }
}

// the equality filters as store conditions; the addresses are stored in lower case
function equalityConditions(filter: EscrowEventsFilter): Condition[] {
  return escrowConditions({
    chainId: filter.chainId,
    eventType: filter.eventType,
    payer: filter.payer?.toLowerCase(),
    payee: filter.payee?.toLowerCase(),
    token: filter.token?.toLowerCase(),
    provider: filter.provider?.toLowerCase(),
    contract: filter.contract?.toLowerCase(),
    jobId: filter.jobId,
    txHash: filter.txId?.toLowerCase(),
    reclaimable: filter.reclaimable
  })
}

// One page of the escrow events that match the filter, and their number. The uint256
// ranges (stored as text) run here, on MAX_ESCROW_CLIENT_SCAN store rows at most; when more
// events match the other filters, a total from part of them would look exact: QueryError.
export async function searchEscrowEvents(
  store: AbstractEscrowDatabase,
  filter: EscrowEventsFilter,
  sort: SortSpec[],
  page: Page
): Promise<Found> {
  const { nativeRanges, clientRanges } = splitRanges(filter.ranges)
  const conditions = [...equalityConditions(filter), ...escrowConditions(nativeRanges)]
  if (Object.keys(clientRanges).length === 0) return store.query(conditions, sort, page)
  // one row more than the scan: the rows of one statement show that more events match
  const { results } = await store.query(conditions, sort, {
    offset: 0,
    limit: MAX_ESCROW_CLIENT_SCAN + 1
  })
  if (results.length > MAX_ESCROW_CLIENT_SCAN) {
    throw new QueryError(
      `More than ${MAX_ESCROW_CLIENT_SCAN} escrow events match the other filters, so the ` +
        `node cannot check the amount range on all of them. Narrow the filter: chainId, ` +
        `eventType or a block range.`
    )
  }
  const matched = results.filter((record) => passesClientRanges(record, clientRanges))
  return {
    results: matched.slice(page.offset, page.offset + page.limit),
    totalResults: matched.length
  }
}

// Range filters on uint256 fields (stored as strings) can't be pushed to the store, so we page
// through the store-side matches (equality + native ranges) and apply the BigInt range predicate
// client-side, then slice to the requested offset/size. Bounded by MAX_ESCROW_CLIENT_SCAN so a
// selective filter can't trigger unbounded deep pagination. Shared by the escrow and subsidy
// event handlers; `searchFn` is the collection's `search(filters, offset, size)` method and
// `commandName` only labels the "scan cap reached" warning.
export async function searchWithClientRanges(
  searchFn: (
    filters: Record<string, any>,
    offset?: number,
    size?: number
  ) => Promise<Record<string, any>[] | null>,
  filters: Record<string, any>,
  clientRanges: Record<string, RangeFilter>,
  offset?: number,
  size?: number,
  commandName: string = 'getEvents'
): Promise<Record<string, any>[] | null> {
  const wantOffset = offset && offset > 0 ? offset : 0
  const wantSize = size && size > 0 ? size : 100
  const needed = wantOffset + wantSize
  const pageSize = ESCROW_SCAN_PAGE_SIZE

  const matched: Record<string, any>[] = []
  let scanned = 0
  let from = 0
  let exhausted = false
  while (scanned < MAX_ESCROW_CLIENT_SCAN) {
    const page = await searchFn(filters, from, pageSize)
    // null = the store query FAILED (both stores return null on error, [] on no match).
    // Treating it as exhaustion would return the rows gathered so far as a COMPLETE result,
    // hiding the failure; return null so the caller reports the error instead.
    if (page === null) return null
    if (page.length === 0) {
      exhausted = true
      break
    }
    scanned += page.length
    for (const record of page) {
      if (passesClientRanges(record, clientRanges)) matched.push(record)
    }
    if (matched.length >= needed) break
    if (page.length < pageSize) {
      exhausted = true // store has no more rows for this filter
      break
    }
    from += pageSize
  }
  // We stopped at the scan cap (not the store's end) without filling the requested page: the
  // result is a partial window, not the complete set. Report it instead of returning it as if it
  // were complete, so the caller can narrow the filter.
  if (!exhausted && matched.length < needed) {
    CORE_LOGGER.warn(
      `${commandName}: client-side range scan reached the ${MAX_ESCROW_CLIENT_SCAN}-row cap ` +
        `before filling the requested page (offset=${wantOffset}, size=${wantSize}); results ` +
        `may be incomplete. Narrow the filter (e.g. chainId, eventType or a block range).`
    )
  }
  return matched.slice(wantOffset, wantOffset + wantSize)
}
