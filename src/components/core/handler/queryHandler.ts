import { CommandHandler } from './handler.js'
import { QueryCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import { Readable } from 'stream'
import {
  ValidateParams,
  validateCommandParameters
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { safeStringify } from '../../../utils/logging/redact.js'
import type { Database } from '../../database/index.js'
import {
  DdoStateKey,
  Found,
  Group,
  MAX_RESULT_WINDOW,
  QueryError
} from '../../database/BaseDatabase.js'
import {
  DDO_FIELDS,
  QueryRequest,
  assetConditions,
  orderConditions,
  pageOf,
  parseQueryRequest,
  sortOf
} from '../../database/assetQuery.js'
import { searchEscrowEvents } from '../../database/escrowSearch.js'
import { MAX_ESCROW_CLIENT_SCAN } from '../../../utils/constants.js'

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

// The answer is { results, totalResults } for each type of query.
export async function runQuery(
  database: Database,
  request: QueryRequest
): Promise<Found<any>> {
  switch (request.type) {
    case 'orders':
      return await database.order.find(orderConditions(request.filter), pageOf(request))
    case 'tags':
    case 'owners': {
      const tags = request.type === 'tags'
      const groups = await database.ddo.groups(
        tags ? DDO_FIELDS.tags : DDO_FIELDS.owner,
        assetConditions(request.filter),
        request.size,
        request.by
      )
      // tags keep `count`, as in 6.0.0
      return entries(groups, tags ? 'tag' : 'owner', tags ? 'count' : 'assets')
    }
    case 'stats': {
      const groups = await database.ddo.groups(
        DDO_FIELDS.chainId,
        assetConditions(request.filter),
        MAX_RESULT_WINDOW,
        'assets'
      )
      return entries(groups, 'chainId', 'count', Number)
    }
    case 'escrowEvents': {
      const { by, order } = request.sort
      const { complete, ...found } = await searchEscrowEvents(
        database.escrow,
        request.filter,
        [{ paths: [by], order }],
        pageOf(request)
      )
      // a total from part of the matches would look exact
      if (!complete) {
        throw new QueryError(
          `More than ${MAX_ESCROW_CLIENT_SCAN} escrow events match the other filters, so the ` +
            `node cannot check the amount range on all of them. Narrow the filter: chainId, ` +
            `eventType or a block range.`
        )
      }
      return found
    }
    default:
      return await database.ddo.find(
        assetConditions(request.filter),
        sortOf(request.sort),
        pageOf(request)
      )
  }
}

export class QueryHandler extends CommandHandler {
  validate(command: QueryCommand): ValidateParams {
    return validateCommandParameters(command, ['query'])
  }

  async handle(task: QueryCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const request = parseQueryRequest(task.query)
      const database = await this.getOceanNode().getDatabase()
      if (!database || !database.ddo) {
        CORE_LOGGER.debug('DDO database is not available')
        return {
          stream: null,
          status: { httpStatus: 503, error: 'DDO database is not available' }
        }
      }
      const result = await runQuery(database, request)
      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      if (error instanceof QueryError) {
        return { stream: null, status: { httpStatus: 400, error: error.message } }
      }
      CORE_LOGGER.error(`Error in QueryHandler: ${error.message}`)
      return {
        stream: null,
        status: { httpStatus: 500, error: 'Unknown error: ' + error.message }
      }
    }
  }
}

// `query` is the key of the state: { did }, { nft } or { txId }
export class QueryDdoStateHandler extends QueryHandler {
  async handle(task: QueryCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const database = await this.getOceanNode().getDatabase()
      if (!database || !database.ddoState) {
        CORE_LOGGER.debug('DDO State database is not available')
        return {
          stream: null,
          status: { httpStatus: 503, error: 'DDO State database is not available' }
        }
      }

      const result = await database.ddoState.find(task.query as DdoStateKey)

      CORE_LOGGER.debug(`DDO State search result: ${safeStringify(result)}`)

      if (result === null) {
        CORE_LOGGER.debug('Database search returned null')
        return {
          stream: null,
          status: { httpStatus: 500, error: 'Database search failed' }
        }
      }

      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      CORE_LOGGER.error(`Error in QueryDdoStateHandler: ${error.message}`)
      return {
        stream: null,
        status: { httpStatus: 500, error: 'Unknown error: ' + error.message }
      }
    }
  }
}
