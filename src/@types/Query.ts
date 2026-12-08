import type { RangeFilter } from './commands.js'

// The filters of the query items (POST /api/query/{item}), one for each item. The schemas of
// itemQuery.ts check a request against them. See the "Query items" section of
// docs/database.md for each filter.

type AssetType = 'dataset' | 'algorithm'

// assets: the 6.0.0 asset filters and the order and price filters
export interface AssetsFilter {
  chainIds?: number[]
  versions?: string[]
  ids?: string[]
  excludeIds?: string[]
  excludeNftAddresses?: string[]
  owners?: string[]
  anyOf?: { ids?: string[]; owners?: string[]; datatokenAddresses?: string[] }[]
  types?: AssetType[]
  serviceTypes?: ('access' | 'compute')[]
  datatokenAddresses?: string[]
  tags?: string[]
  text?: string
  nftStates?: number[]
  includeUnlisted?: boolean
  includePurgatory?: boolean
  priceTypes?: string[]
  excludePriceTypes?: string[]
  // ISO date
  createdAfter?: string
  serviceEndpoints?: string[]
  dataspace?: string
  trustedAlgorithm?: { did: string; serviceId: string }
  trustedAlgorithmPublisher?: string
  indexedOnly?: boolean
  ordersMin?: number
  priceMin?: number
  priceMax?: number
}

// tags: the top tags of the market
export interface TagsFilter {
  chainIds?: number[]
  owners?: string[]
  types?: AssetType[]
  ordersMin?: number
}

// owners: the publishers with most sales
export interface OwnersFilter {
  chainIds?: number[]
  types?: AssetType[]
  ordersMin?: number
}

// stats: the totals of the market footer and of a profile
export interface StatsFilter {
  chainIds?: number[]
  owners?: string[]
  types?: AssetType[]
}

// orders: it names an account or an asset (consumer, payer, dids or datatokenAddresses)
export interface OrdersFilter {
  consumer?: string
  payer?: string
  dids?: string[]
  datatokenAddresses?: string[]
  nftAddresses?: string[]
  types?: ('startOrder' | 'reuseOrder')[]
  // Unix seconds
  after?: number
}

// escrowEvents: the filters of getEscrowEvents, the ranges in one object
export interface EscrowEventsFilter {
  chainId?: number
  eventType?: string
  payer?: string
  payee?: string
  token?: string
  provider?: string
  contract?: string
  jobId?: string
  txId?: string
  reclaimable?: boolean
  ranges?: Record<string, RangeFilter>
}

// accessLists: the access list contracts
export interface AccessListsFilter {
  // the lists that hold this wallet
  wallet?: string
  chainIds?: number[]
  contractAddresses?: string[]
}
