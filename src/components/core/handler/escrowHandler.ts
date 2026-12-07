import { CommandHandler } from './handler.js'
import { GetEscrowEventsCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import { Readable } from 'stream'
import {
  ValidateParams,
  validateCommandParameters
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { ESCROW_EVENTS, MAX_ESCROW_CLIENT_SCAN } from '../../../utils/constants.js'
import {
  escrowPage,
  searchEscrowEvents,
  validateEscrowRanges
} from '../../database/escrowSearch.js'

export class EscrowEventsHandler extends CommandHandler {
  validate(command: GetEscrowEventsCommand): ValidateParams {
    if (command.eventType && !ESCROW_EVENTS.includes(command.eventType)) {
      return {
        valid: false,
        status: 400,
        reason: `eventType must be one of: ${ESCROW_EVENTS.join(', ')}`
      }
    }
    const rangeCheck = validateEscrowRanges(command.ranges)
    if (!rangeCheck.valid) {
      return { valid: false, status: 400, reason: rangeCheck.reason }
    }
    // NOTE: intentionally no auth check here — getEscrowEvents is a public read on both the
    // P2P and HTTP paths. Do not add a token/signature gate.
    return validateCommandParameters(command, [])
  }

  async handle(task: GetEscrowEventsCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }
    try {
      const database = await this.getOceanNode().getDatabase()
      if (!database || !database.escrow) {
        CORE_LOGGER.debug('Escrow database is not available')
        return {
          stream: null,
          status: { httpStatus: 503, error: 'Escrow database is not available' }
        }
      }

      const { results, complete } = await searchEscrowEvents(
        database.escrow,
        task,
        [{ paths: ['block'], order: 'desc' }],
        escrowPage(task.offset, task.size)
      )
      if (!complete) {
        CORE_LOGGER.warn(
          `getEscrowEvents: the amount range scan stopped at ${MAX_ESCROW_CLIENT_SCAN} ` +
            `rows, so the answer can be incomplete. Narrow the filter (chainId, eventType ` +
            `or a block range).`
        )
      }

      return {
        stream: Readable.from(JSON.stringify(results)),
        status: { httpStatus: 200 }
      }
    } catch (error) {
      CORE_LOGGER.error(`Error in EscrowEventsHandler: ${error.message}`)
      return {
        stream: null,
        status: { httpStatus: 500, error: 'Unknown error: ' + error.message }
      }
    }
  }
}
