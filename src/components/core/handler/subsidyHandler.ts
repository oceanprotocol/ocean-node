import { CommandHandler } from './handler.js'
import {
  GetSubsidyEventsCommand,
  GetSubsidyProvidersCommand
} from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import { Readable } from 'stream'
import {
  ValidateParams,
  validateCommandParameters
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { SUBSIDY_EVENT_NAMES } from '../../../utils/constants.js'
import { SubsidyKind, SubsidyMode } from '../../../@types/Subsidy.js'
import {
  validateEscrowRanges,
  splitRanges,
  searchWithClientRanges,
  MAX_PAGE_SIZE
} from '../../database/escrowSearch.js'

const VALID_MODES: SubsidyMode[] = ['both', 'refund', 'prepaid']
const VALID_KINDS: SubsidyKind[] = ['rolling-window', 'one-time']

// offset/size are paging controls; reject non-integer / negative values up front so a bad input
// (a non-numeric query param the route coerces to NaN, or a fractional page size ES would reject)
// is a clean 400 instead of a 503 or odd store behavior. undefined is allowed — each store then
// applies its own default page size.
function validatePaging(command: {
  offset?: number
  size?: number
}): ValidateParams | null {
  for (const field of ['offset', 'size'] as const) {
    const value = command[field]
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      return {
        valid: false,
        status: 400,
        reason: `${field} must be a non-negative integer`
      }
    }
  }
  return null
}

// getSubsidyEvents — query the indexed subsidy-provider EVENTS. Mirrors getEscrowEvents (same
// native/client range handling); public read on both HTTP and P2P.
export class SubsidyEventsHandler extends CommandHandler {
  validate(command: GetSubsidyEventsCommand): ValidateParams {
    if (command.eventType && !SUBSIDY_EVENT_NAMES.includes(command.eventType)) {
      return {
        valid: false,
        status: 400,
        reason: `eventType must be one of: ${SUBSIDY_EVENT_NAMES.join(', ')}`
      }
    }
    const rangeCheck = validateEscrowRanges(command.ranges)
    if (!rangeCheck.valid) {
      return { valid: false, status: 400, reason: rangeCheck.reason }
    }
    const pagingCheck = validatePaging(command)
    if (pagingCheck) return pagingCheck
    // Public read: no auth gate (same policy as getEscrowEvents).
    return validateCommandParameters(command, [])
  }

  async handle(task: GetSubsidyEventsCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const database = await this.getOceanNode().getDatabase()
      if (!database || !database.subsidyEvents) {
        CORE_LOGGER.debug('Subsidy events database is not available')
        return {
          stream: null,
          status: { httpStatus: 503, error: 'Subsidy events database is not available' }
        }
      }

      const { nativeRanges, clientRanges } = splitRanges(task.ranges)

      // Enforce the same page-size ceiling on BOTH search paths. The ordinary path clamps to
      // MAX_PAGE_SIZE inside the store (escrowPage), but searchWithClientRanges honors the
      // requested size directly, so a caller using a client-side (uint256) range filter could
      // otherwise read an unbounded window. Clamp once here so both paths agree; leaving it
      // undefined keeps each path's existing default (100).
      const cappedSize =
        task.size && task.size > 0 ? Math.min(task.size, MAX_PAGE_SIZE) : task.size

      const filters: Record<string, any> = {
        chainId: task.chainId,
        eventType: task.eventType,
        provider:
          typeof task.provider === 'string' ? task.provider.toLowerCase() : undefined,
        payer: typeof task.payer === 'string' ? task.payer.toLowerCase() : undefined,
        node:
          typeof task.nodeAddress === 'string'
            ? task.nodeAddress.toLowerCase()
            : undefined,
        token: typeof task.token === 'string' ? task.token.toLowerCase() : undefined,
        lockId: typeof task.lockId === 'string' ? task.lockId : undefined,
        txHash: typeof task.txId === 'string' ? task.txId.toLowerCase() : undefined
      }
      for (const [field, range] of Object.entries(nativeRanges)) {
        const existing = filters[field]
        filters[field] =
          existing !== undefined && existing !== null && existing !== ''
            ? [existing, range]
            : range
      }

      const result =
        Object.keys(clientRanges).length === 0
          ? await database.subsidyEvents.search(filters, task.offset, cappedSize)
          : await searchWithClientRanges(
              (f, from, size) => database.subsidyEvents.search(f, from, size),
              filters,
              clientRanges,
              task.offset,
              cappedSize,
              'getSubsidyEvents'
            )

      // null = the backend query failed (both stores return null on error, [] on no match).
      // Surfacing it as 200 [] would hide an outage and look like "no events"; report it.
      if (result === null) {
        return {
          stream: null,
          status: { httpStatus: 503, error: 'Subsidy events query failed' }
        }
      }

      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      CORE_LOGGER.error(`Error in SubsidyEventsHandler: ${error.message}`)
      return {
        stream: null,
        status: { httpStatus: 500, error: 'Unknown error: ' + error.message }
      }
    }
  }
}

// getSubsidyProviders — query the subsidy-provider CHARACTERISTICS registry. Lets a client ask
// e.g. "which prepaid daily-limit providers does this node know on chain X". Public read.
export class SubsidyProvidersHandler extends CommandHandler {
  validate(command: GetSubsidyProvidersCommand): ValidateParams {
    if (command.mode && !VALID_MODES.includes(command.mode as SubsidyMode)) {
      return {
        valid: false,
        status: 400,
        reason: `mode must be one of: ${VALID_MODES.join(', ')}`
      }
    }
    if (command.kind && !VALID_KINDS.includes(command.kind as SubsidyKind)) {
      return {
        valid: false,
        status: 400,
        reason: `kind must be one of: ${VALID_KINDS.join(', ')}`
      }
    }
    const pagingCheck = validatePaging(command)
    if (pagingCheck) return pagingCheck
    return validateCommandParameters(command, [])
  }

  async handle(task: GetSubsidyProvidersCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const database = await this.getOceanNode().getDatabase()
      if (!database || !database.subsidyProviders) {
        CORE_LOGGER.debug('Subsidy providers database is not available')
        return {
          stream: null,
          status: {
            httpStatus: 503,
            error: 'Subsidy providers database is not available'
          }
        }
      }

      const filters: Record<string, any> = {
        chainId: task.chainId,
        address:
          typeof task.address === 'string' ? task.address.toLowerCase() : undefined,
        mode: task.mode,
        kind: task.kind
      }

      const result = await database.subsidyProviders.search(
        filters,
        task.offset,
        task.size
      )

      // null = backend query failed (vs [] = no match). Don't pass an outage off as "no providers".
      if (result === null) {
        return {
          stream: null,
          status: { httpStatus: 503, error: 'Subsidy providers query failed' }
        }
      }

      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      CORE_LOGGER.error(`Error in SubsidyProvidersHandler: ${error.message}`)
      return {
        stream: null,
        status: { httpStatus: 500, error: 'Unknown error: ' + error.message }
      }
    }
  }
}
