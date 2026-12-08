import { z } from 'zod'
import { Condition, MAX_RESULT_WINDOW, QueryError, Scalar } from './BaseDatabase.js'
import {
  QUERY_PAGE_SIZE,
  RELEVANCE,
  SORT_FIELDS,
  assetFilter,
  isObject,
  paging,
  strings
} from './assetQuery.js'
import { validateEscrowRanges } from './escrowSearch.js'
import type { RangeFilter } from '../../@types/commands.js'
import type {
  AccessListsFilter,
  AssetsFilter,
  EscrowEventsFilter,
  OrdersFilter,
  OwnersFilter,
  StatsFilter,
  TagsFilter
} from '../../@types/Query.js'
import { ESCROW_EVENTS } from '../../utils/constants.js'

// The query items: POST /api/query/{item} and one P2P command for each. Each item has its
// own request; every database runs it with fixed queries. See the "Query items" section of
// docs/database.md. POST /api/query keeps the 6.0.0 request (assetQuery.ts).

// the schemas of the fields of a filter interface (@types/Query.ts): each field, and no other
type Fields<T> = { [K in keyof Required<T>]: z.ZodType<T[K]> }

const assetsFilter = z
  .object({
    ...assetFilter.shape,
    ordersMin: z.number().int().min(0).optional(),
    priceMin: z.number().min(0).optional(),
    priceMax: z.number().min(0).optional()
  } satisfies Fields<AssetsFilter>)
  .strict()

const asset = assetsFilter.shape

const tagsFilter = z
  .object({
    chainIds: asset.chainIds,
    owners: asset.owners,
    types: asset.types,
    ordersMin: asset.ordersMin
  } satisfies Fields<TagsFilter>)
  .strict()

const ownersFilter = z
  .object({
    chainIds: asset.chainIds,
    types: asset.types,
    ordersMin: asset.ordersMin
  } satisfies Fields<OwnersFilter>)
  .strict()

const statsFilter = z
  .object({
    chainIds: asset.chainIds,
    owners: asset.owners,
    types: asset.types
  } satisfies Fields<StatsFilter>)
  .strict()

const assets = z
  .object({
    filter: assetsFilter.default({}),
    sort: z
      .object({
        by: z.enum([RELEVANCE, ...Object.keys(SORT_FIELDS)] as [string, ...string[]]),
        order: z.enum(['asc', 'desc']).default('desc')
      })
      .strict()
      .optional(),
    ...paging
  })
  .strict()

// an orders query names an account or an asset, so it cannot list all orders
const orderFilter = z
  .object({
    consumer: z.string().optional(),
    payer: z.string().optional(),
    dids: strings.optional(),
    datatokenAddresses: strings.optional(),
    nftAddresses: strings.optional(),
    types: z.array(z.enum(['startOrder', 'reuseOrder'])).optional(),
    // Unix seconds
    after: z.number().int().min(0).optional()
  } satisfies Fields<OrdersFilter>)
  .strict()
  .refine(
    (f) =>
      [f.consumer, f.payer, f.dids, f.datatokenAddresses].some((v) => v !== undefined),
    'must have consumer, payer, dids or datatokenAddresses'
  )

const orders = z.object({ filter: orderFilter, ...paging }).strict()

// tags and owners group the DDOs that match by the value of a field; the size is the largest
// number of entries in the answer
const groupSize = z.number().int().min(1).max(MAX_RESULT_WINDOW).default(QUERY_PAGE_SIZE)
const rankBy = (rank: 'assets' | 'orders') => z.enum(['assets', 'orders']).default(rank)

const tags = z
  .object({ filter: tagsFilter.default({}), size: groupSize, by: rankBy('assets') })
  .strict()

const owners = z
  .object({ filter: ownersFilter.default({}), size: groupSize, by: rankBy('orders') })
  .strict()

// the number of DDOs and the sum of their orders, for each chain
const stats = z.object({ filter: statsFilter.default({}) }).strict()

// the escrow events of the indexed chains
const escrowFilter = z
  .object({
    chainId: z.number().int().optional(),
    eventType: z.enum(ESCROW_EVENTS as [string, ...string[]]).optional(),
    payer: z.string().optional(),
    payee: z.string().optional(),
    token: z.string().optional(),
    provider: z.string().optional(),
    contract: z.string().optional(),
    jobId: z.string().optional(),
    txId: z.string().optional(),
    reclaimable: z.boolean().optional(),
    // validateEscrowRanges checks the fields and the bounds
    ranges: z.record(z.string(), z.custom<RangeFilter>()).optional()
  } satisfies Fields<EscrowEventsFilter>)
  .strict()
  .superRefine((filter, ctx) => {
    const { valid, reason } = validateEscrowRanges(filter.ranges)
    if (!valid) ctx.addIssue({ code: 'custom', message: reason, path: ['ranges'] })
  })

const escrowEvents = z
  .object({
    filter: escrowFilter.default({}),
    sort: z
      .object({
        by: z.enum(['block']),
        order: z.enum(['asc', 'desc']).default('desc')
      })
      .strict()
      .default({ by: 'block', order: 'desc' }),
    ...paging
  })
  .strict()

// the access list contracts of the indexed chains
const accessListFilter = z
  .object({
    // the lists that hold this wallet
    wallet: z.string().optional(),
    chainIds: z.array(z.number().int()).optional(),
    contractAddresses: strings.optional()
  } satisfies Fields<AccessListsFilter>)
  .strict()

const accessLists = z.object({ filter: accessListFilter.default({}), ...paging }).strict()

const ITEM_REQUESTS = {
  assets,
  orders,
  tags,
  owners,
  stats,
  escrowEvents,
  accessLists
}

export type QueryItem = keyof typeof ITEM_REQUESTS

export function isQueryItem(value: string): value is QueryItem {
  return Object.hasOwn(ITEM_REQUESTS, value)
}

export type ItemRequests = {
  [I in QueryItem]: z.infer<(typeof ITEM_REQUESTS)[I]>
}

// the request of one item, checked; throws QueryError (HTTP 400)
export function parseItemQuery<I extends QueryItem>(
  item: I,
  body: unknown
): ItemRequests[I] {
  if (!isObject(body)) throw new QueryError('The query must be a JSON object')
  if ('query' in body || 'from' in body || 'index' in body) {
    throw new QueryError(
      'The query of an item is { filter, sort, page, size }: an Elasticsearch query ' +
        'body is not accepted. See the query items section of docs/database.md'
    )
  }
  const parsed = ITEM_REQUESTS[item].safeParse(body)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'query'}: ${issue.message}`)
      .join('; ')
    throw new QueryError(`Invalid query: ${issues}`)
  }
  const request = parsed.data as ItemRequests[I]
  if ('page' in request && request.page * request.size > MAX_RESULT_WINDOW) {
    throw new QueryError(`A query reads the first ${MAX_RESULT_WINDOW} documents at most`)
  }
  return request
}

// the conditions of a filter on fields of the same name; unset fields add none
function fieldConditions(lists: Record<string, Scalar[] | undefined>): Condition[] {
  return Object.entries(lists)
    .filter(([, values]) => values !== undefined)
    .map(([path, values]) => ({ paths: [path], anyOf: values }))
}

const one = (value: string | undefined) => (value === undefined ? undefined : [value])

// the conditions of an orders filter; unset fields add none
export function orderConditions(filter: OrdersFilter): Condition[] {
  const conditions = fieldConditions({
    consumer: one(filter.consumer),
    payer: one(filter.payer),
    did: filter.dids,
    datatokenAddress: filter.datatokenAddresses,
    nftAddress: filter.nftAddresses,
    type: filter.types
  })
  if (filter.after !== undefined) {
    conditions.push({ paths: ['timestamp'], range: { gte: filter.after } })
  }
  return conditions
}

// the conditions of an access lists filter; the addresses are stored in lower case
export function accessListConditions(filter: AccessListsFilter): Condition[] {
  return fieldConditions({
    'users.wallet': one(filter.wallet?.toLowerCase()),
    chainId: filter.chainIds,
    contractAddress: filter.contractAddresses?.map((address) => address.toLowerCase())
  })
}
