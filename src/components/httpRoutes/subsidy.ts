import express, { Request, Response } from 'express'
import { Readable } from 'stream'
import {
  SubsidyEventsHandler,
  SubsidyProvidersHandler
} from '../core/handler/subsidyHandler.js'
import { PROTOCOL_COMMANDS } from '../../utils/constants.js'
import { streamToString } from '../../utils/util.js'
import {
  GetSubsidyEventsCommand,
  GetSubsidyProvidersCommand
} from '../../@types/commands.js'
import { parseRangeParams } from './escrow.js'

export const subsidyRoutes = express.Router()

// GET /api/services/subsidy/events — query indexed subsidy-provider events.
subsidyRoutes.get(
  '/api/services/subsidy/events',
  async (req: Request, res: Response): Promise<void> => {
    const { chainId } = req.query
    let parsedChainId: number | undefined
    if (chainId !== undefined) {
      parsedChainId = Number(chainId)
      if (Number.isNaN(parsedChainId)) {
        res.status(400).type('text/plain').send('chainId must be a number')
        return
      }
    }

    const ranges = parseRangeParams(req.query as Record<string, any>)

    const command: GetSubsidyEventsCommand = {
      command: PROTOCOL_COMMANDS.GET_SUBSIDY_EVENTS,
      chainId: parsedChainId,
      eventType: req.query.eventType ? String(req.query.eventType) : undefined,
      provider: req.query.provider ? String(req.query.provider) : undefined,
      payer: req.query.payer ? String(req.query.payer) : undefined,
      nodeAddress: req.query.nodeAddress ? String(req.query.nodeAddress) : undefined,
      token: req.query.token ? String(req.query.token) : undefined,
      lockId: req.query.lockId ? String(req.query.lockId) : undefined,
      txId: req.query.txId ? String(req.query.txId) : undefined,
      ranges: Object.keys(ranges).length ? ranges : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
      size: req.query.size ? Number(req.query.size) : undefined,
      caller: req.caller
    }

    const result = await new SubsidyEventsHandler(req.oceanNode).handle(command)
    // Only a 200 carries a JSON body. A denial (e.g. 403 rate limit) also returns a stream, but
    // of plain text — parsing it as JSON would throw and turn the intended status into a 500, so
    // let every non-200 fall through to the plain-text status branch below.
    if (result.stream && result.status.httpStatus === 200) {
      const data = JSON.parse(await streamToString(result.stream as Readable))
      res.json(data)
    } else {
      // text/plain, not Express's default text/html: the error can echo a caller-supplied field
      // name, so an HTML content type would make that a reflected-XSS vector in a browser.
      res.status(result.status.httpStatus).type('text/plain').send(result.status.error)
    }
  }
)

// GET /api/services/subsidy/providers — query the provider characteristics registry.
subsidyRoutes.get(
  '/api/services/subsidy/providers',
  async (req: Request, res: Response): Promise<void> => {
    const { chainId } = req.query
    let parsedChainId: number | undefined
    if (chainId !== undefined) {
      parsedChainId = Number(chainId)
      if (Number.isNaN(parsedChainId)) {
        res.status(400).type('text/plain').send('chainId must be a number')
        return
      }
    }

    const command: GetSubsidyProvidersCommand = {
      command: PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS,
      chainId: parsedChainId,
      address: req.query.address ? String(req.query.address) : undefined,
      mode: req.query.mode ? String(req.query.mode) : undefined,
      kind: req.query.kind ? String(req.query.kind) : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
      size: req.query.size ? Number(req.query.size) : undefined,
      caller: req.caller
    }

    const result = await new SubsidyProvidersHandler(req.oceanNode).handle(command)
    // Only a 200 carries a JSON body; a non-200 denial returns a plain-text stream, so route it
    // through the plain-text status branch instead of JSON.parse (which would 500 on it).
    if (result.stream && result.status.httpStatus === 200) {
      const data = JSON.parse(await streamToString(result.stream as Readable))
      res.json(data)
    } else {
      res.status(result.status.httpStatus).type('text/plain').send(result.status.error)
    }
  }
)
