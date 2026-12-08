import express, { Request, Response } from 'express'
import { Readable } from 'stream'
import {
  ItemQueryHandler,
  QUERY_ITEM_COMMANDS
} from '../core/handler/itemQueryHandler.js'
import { isQueryItem } from '../database/itemQuery.js'
import { QUERY_API_PATH } from '../../utils/constants.js'
import { streamToObject } from '../../utils/util.js'
import { HTTP_LOGGER } from '../../utils/logging/common.js'
import { LOG_LEVELS_STR } from '../../utils/logging/Logger.js'

export const queryRoutes = express.Router()

// POST /api/query/{item}: one query item, with the request of the item
queryRoutes.post(
  `${QUERY_API_PATH}/:item`,
  async (req: Request<{ item: string }>, res: Response): Promise<void> => {
    const { item } = req.params
    if (!isQueryItem(item)) {
      const items = Object.keys(QUERY_ITEM_COMMANDS).join(', ')
      res
        .status(404)
        .type('text/plain')
        .send(`Unknown query item. The items are: ${items}`)
      return
    }
    try {
      const result = await new ItemQueryHandler(req.oceanNode, item).handle({
        command: QUERY_ITEM_COMMANDS[item],
        query: req.body,
        caller: req.caller
      })
      if (result.status.httpStatus === 200 && result.stream) {
        res.json(await streamToObject(result.stream as Readable))
      } else {
        // the error can repeat a field name of the request: not HTML
        res.status(result.status.httpStatus).type('text/plain').send(result.status.error)
      }
    } catch (error) {
      HTTP_LOGGER.log(LOG_LEVELS_STR.LEVEL_ERROR, `Error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)
