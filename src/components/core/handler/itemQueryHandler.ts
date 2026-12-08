import { Readable } from 'stream'
import { CommandHandler } from './handler.js'
import { ItemQueryCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import type { OceanNode } from '../../../OceanNode.js'
import {
  ValidateParams,
  validateCommandParameters
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { PROTOCOL_COMMANDS } from '../../../utils/constants.js'
import type { Database } from '../../database/index.js'
import {
  Found,
  Group,
  MAX_RESULT_WINDOW,
  QueryError
} from '../../database/BaseDatabase.js'
import { DDO_FIELDS, assetConditions, pageOf, sortOf } from '../../database/assetQuery.js'
import {
  ItemRequests,
  QueryItem,
  accessListConditions,
  orderConditions,
  parseItemQuery
} from '../../database/itemQuery.js'
import { searchEscrowEvents } from '../../database/escrowSearch.js'

// the P2P command of each item
export const QUERY_ITEM_COMMANDS: Record<QueryItem, string> = {
  assets: PROTOCOL_COMMANDS.QUERY_ASSETS,
  orders: PROTOCOL_COMMANDS.QUERY_ORDERS,
  tags: PROTOCOL_COMMANDS.QUERY_TAGS,
  owners: PROTOCOL_COMMANDS.QUERY_OWNERS,
  stats: PROTOCOL_COMMANDS.QUERY_STATS,
  escrowEvents: PROTOCOL_COMMANDS.QUERY_ESCROW_EVENTS,
  accessLists: PROTOCOL_COMMANDS.QUERY_ACCESS_LISTS
}

// the groups as the entries of an answer: the value under `name`, the assets under `countName`
function entries(
  groups: Group[],
  name: string,
  countName: string,
  valueOf: (value: string) => unknown = String
): Found<any> {
  const results = groups.map(({ value, count, orders }) => ({
    [name]: valueOf(value),
    [countName]: count,
    orders
  }))
  return { results, totalResults: results.length }
}

type Run = {
  [I in QueryItem]: (db: Database, request: ItemRequests[I]) => Promise<Found<any>>
}

// the answer of each item: { results, totalResults }
const RUN: Run = {
  assets: (db, r) => db.ddo.query(assetConditions(r.filter), sortOf(r.sort), pageOf(r)),
  orders: (db, r) => db.order.query(orderConditions(r.filter), pageOf(r)),
  tags: async (db, r) =>
    entries(
      await db.ddo.groups(DDO_FIELDS.tags, assetConditions(r.filter), r.size, r.by),
      'tag',
      'count'
    ),
  owners: async (db, r) =>
    entries(
      await db.ddo.groups(DDO_FIELDS.owner, assetConditions(r.filter), r.size, r.by),
      'owner',
      'assets'
    ),
  stats: async (db, r) =>
    entries(
      await db.ddo.groups(
        DDO_FIELDS.chainId,
        assetConditions(r.filter),
        MAX_RESULT_WINDOW,
        'assets'
      ),
      'chainId',
      'count',
      Number
    ),
  escrowEvents: (db, r) =>
    searchEscrowEvents(
      db.escrow,
      r.filter,
      [{ paths: [r.sort.by], order: r.sort.order }],
      pageOf(r)
    ),
  accessLists: (db, r) => db.accessList.query(accessListConditions(r.filter), pageOf(r))
}

export function runItemQuery<I extends QueryItem>(
  database: Database,
  item: I,
  request: ItemRequests[I]
): Promise<Found<any>> {
  return RUN[item](database, request)
}

// the command of one query item: POST /api/query/{item} and its P2P command
export class ItemQueryHandler extends CommandHandler {
  constructor(
    node: OceanNode,
    private readonly item: QueryItem
  ) {
    super(node)
  }

  validate(command: ItemQueryCommand): ValidateParams {
    return validateCommandParameters(command, ['query'])
  }

  async handle(task: ItemQueryCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const request = parseItemQuery(this.item, task.query)
      const database = await this.getOceanNode().getDatabase()
      if (!database) {
        return {
          stream: null,
          status: { httpStatus: 503, error: 'The database is not available' }
        }
      }
      const result = await runItemQuery(database, this.item, request)
      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      if (error instanceof QueryError) {
        return { stream: null, status: { httpStatus: 400, error: error.message } }
      }
      // the details stay in the log
      CORE_LOGGER.error(`Error in the ${this.item} query: ${error.message}`)
      return { stream: null, status: { httpStatus: 500, error: 'Internal Server Error' } }
    }
  }
}
