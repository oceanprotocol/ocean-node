import express from 'express'
import { Readable } from 'stream'

import { SERVICES_API_BASE_PATH, PROTOCOL_COMMANDS } from '../../utils/constants.js'
import { HTTP_LOGGER } from '../../utils/logging/common.js'
import {
  resolveDownloadOffset,
  streamToObject,
  streamToString
} from '../../utils/util.js'

import {
  PersistentStorageCreateBucketHandler,
  PersistentStorageDeleteFileHandler,
  PersistentStorageDownloadFileHandler,
  PersistentStorageGetBucketsHandler,
  PersistentStorageGetFileObjectHandler,
  PersistentStorageListFilesHandler,
  PersistentStorageUpdateBucketHandler,
  PersistentStorageUploadFileHandler
} from '../core/handler/persistentStorage.js'
import {
  PersistentStorageInitializePaymentHandler,
  PersistentStoragePayBucketHandler,
  PersistentStorageListPacksHandler
} from '../core/handler/persistentStoragePayment.js'

export const persistentStorageRoutes = express.Router()

/**
 * Drain any unread bytes of a request body. After a failed streaming upload the body may be left
 * paused (the backend deliberately does not tear down the HTTP source so the route can send its
 * mapped error first). An un-drained paused request blocks the next keepalive request on the same
 * socket, so resume it once the response has been sent. No-op when the body is already consumed.
 */
function drainRequest(req: express.Request): void {
  if (!req.readableEnded) {
    req.unpipe()
    req.resume()
  }
}

// Create bucket
persistentStorageRoutes.post(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets`,
  express.json(),
  async (req, res) => {
    try {
      const response = await new PersistentStorageCreateBucketHandler(
        req.oceanNode
      ).handle({
        ...req.body,
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
        authorization: req.headers?.authorization,
        caller: req.caller
      })
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage create bucket error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// List the storage packs this node offers (public read; no auth). Optional ?chainId= filter.
persistentStorageRoutes.get(
  `${SERVICES_API_BASE_PATH}/persistentStorage/packs`,
  async (req, res) => {
    try {
      let chainId: number | undefined
      if (req.query.chainId !== undefined) {
        chainId = Number(req.query.chainId)
        if (!Number.isFinite(chainId)) {
          res.status(400).send('Invalid query parameter: "chainId" must be a number')
          return
        }
      }
      const response = await new PersistentStorageListPacksHandler(req.oceanNode).handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_PACKS,
        chainId,
        caller: req.caller
      } as any)
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage list packs error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Preview a pack payment for a NEW bucket (no bucketId): escrow authorization + amount (read-only).
persistentStorageRoutes.post(
  `${SERVICES_API_BASE_PATH}/persistentStorage/payment/initialize`,
  express.json(),
  async (req, res) => {
    try {
      const response = await new PersistentStorageInitializePaymentHandler(
        req.oceanNode
      ).handle({
        ...req.body,
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
        authorization: req.headers?.authorization,
        caller: req.caller
      })
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage initialize payment (create) error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Initialize a RENEWAL payment for an existing bucket: escrow authorization + amount (read-only).
persistentStorageRoutes.post(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/payment/initialize`,
  express.json(),
  async (req, res) => {
    try {
      const response = await new PersistentStorageInitializePaymentHandler(
        req.oceanNode
      ).handle({
        ...req.body,
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
        bucketId: req.params.bucketId,
        authorization: req.headers?.authorization,
        caller: req.caller
      })
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage initialize payment error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Renew or upgrade an existing paid bucket (the first payment happens at create time).
persistentStorageRoutes.post(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/pay`,
  express.json(),
  async (req, res) => {
    try {
      const response = await new PersistentStoragePayBucketHandler(req.oceanNode).handle({
        ...req.body,
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET,
        bucketId: req.params.bucketId,
        authorization: req.headers?.authorization,
        caller: req.caller
      })
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage pay bucket error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Update bucket (rename / set label)
persistentStorageRoutes.patch(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId`,
  express.json(),
  async (req, res) => {
    try {
      const response = await new PersistentStorageUpdateBucketHandler(
        req.oceanNode
      ).handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPDATE_BUCKET,
        consumerAddress: req.query.consumerAddress as string,
        signature: req.query.signature as string,
        nonce: req.query.nonce as string,
        bucketId: req.params.bucketId,
        label: req.body?.label,
        accessLists: req.body?.accessLists,
        writeAccessLists: req.body?.writeAccessLists,
        authorization: req.headers?.authorization,
        caller: req.caller
      } as any)
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage update bucket error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// List buckets for an owner (then filtered by ACL in handler)
persistentStorageRoutes.get(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets`,
  async (req, res) => {
    try {
      const response = await new PersistentStorageGetBucketsHandler(req.oceanNode).handle(
        {
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS,
          consumerAddress: req.query.consumerAddress as string,
          signature: req.query.signature as string,
          nonce: req.query.nonce as string,
          owner: req.query.owner as string,
          authorization: req.headers?.authorization,
          caller: req.caller
        } as any
      )
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage get buckets error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// List files in bucket
persistentStorageRoutes.get(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/files`,
  async (req, res) => {
    try {
      const response = await new PersistentStorageListFilesHandler(req.oceanNode).handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES,
        consumerAddress: req.query.consumerAddress as string,
        signature: req.query.signature as string,
        nonce: req.query.nonce as string,
        bucketId: req.params.bucketId,
        authorization: req.headers?.authorization,
        caller: req.caller
      } as any)
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage list files error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Get file object for a file in a bucket
persistentStorageRoutes.get(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/files/:fileName/object`,
  async (req, res) => {
    try {
      const response = await new PersistentStorageGetFileObjectHandler(
        req.oceanNode
      ).handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT,
        consumerAddress: req.query.consumerAddress as string,
        signature: req.query.signature as string,
        nonce: req.query.nonce as string,
        bucketId: req.params.bucketId,
        fileName: req.params.fileName,
        authorization: req.headers?.authorization,
        caller: req.caller
      } as any)
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage get file object error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Download a file from a bucket. Response body is the raw file bytes.
persistentStorageRoutes.get(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/files/:fileName`,
  async (req, res) => {
    try {
      // Resume support: a valid `Range: bytes=<offset>-` header (sent by resuming clients)
      // wins; an explicit but malformed `?offset=` is a 400 (not a silent full download).
      const { offset, error: offsetError } = resolveDownloadOffset(
        req.headers.range,
        req.query.offset
      )
      if (offsetError) {
        res.status(400).send(offsetError)
        return
      }
      const response = await new PersistentStorageDownloadFileHandler(
        req.oceanNode
      ).handle({
        command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
        consumerAddress: req.query.consumerAddress as string,
        signature: req.query.signature as string,
        nonce: req.query.nonce as string,
        bucketId: req.params.bucketId,
        fileName: req.params.fileName,
        offset,
        authorization: req.headers?.authorization,
        caller: req.caller
      } as any)
      if (!response.stream) {
        // e.g. 416 Range Not Satisfiable carries a Content-Range header.
        if (response.status.headers) {
          res.set(response.status.headers)
        }
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }
      res.status(response.status.httpStatus)
      if (response.status.headers) {
        // Includes Cache-Control: no-store (authenticated per-user download).
        res.set(response.status.headers)
      }
      const sourceStream = response.stream as Readable
      // Guard against a mid-flight source error so the request can't hang or crash the process.
      sourceStream.on('error', (err) => {
        HTTP_LOGGER.error(`PersistentStorage download stream error: ${err}`)
        if (!res.headersSent) {
          // Drop the partial-download header we set before piping: this is now a 500.
          res.removeHeader('Content-Range')
          res.status(500).send('Internal Server Error')
        } else {
          res.end()
        }
      })
      // If the client goes away before the stream finishes, tear down the source
      // stream so the underlying handle/connection isn't leaked.
      res.on('close', () => {
        if (!res.writableEnded) {
          sourceStream.destroy()
        }
      })
      sourceStream.pipe(res)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage download error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)

// Upload file to bucket. Body is treated as raw bytes.
persistentStorageRoutes.post(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/files/:fileName`,
  async (req, res) => {
    try {
      const response = await new PersistentStorageUploadFileHandler(req.oceanNode).handle(
        {
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE,
          consumerAddress: req.query.consumerAddress as string,
          signature: req.query.signature as string,
          nonce: req.query.nonce as string,
          bucketId: req.params.bucketId,
          fileName: req.params.fileName,
          // Stream request body directly (supports chunked uploads, avoids buffering).
          stream: req,
          authorization: req.headers?.authorization,
          caller: req.caller
        } as any
      )
      if (!response.stream) {
        res.status(response.status.httpStatus).send(response.status.error)
        // The upload failed, possibly before the request body was fully read (the backend leaves the
        // HTTP source open deterministically for the route to reclaim — see PersistentStorageS3.
        // uploadFile). Drain any unread bytes so the paused request cannot block the next keepalive
        // request on this socket.
        drainRequest(req)
        return
      }
      const payload = await streamToObject(response.stream as Readable)
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage upload error: ${error}`)
      res.status(500).send('Internal Server Error')
      drainRequest(req)
    }
  }
)

// Delete file from bucket
persistentStorageRoutes.delete(
  `${SERVICES_API_BASE_PATH}/persistentStorage/buckets/:bucketId/files/:fileName`,
  async (req, res) => {
    try {
      const response = await new PersistentStorageDeleteFileHandler(req.oceanNode).handle(
        {
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE,
          consumerAddress: req.query.consumerAddress as string,
          signature: req.query.signature as string,
          nonce: req.query.nonce as string,
          bucketId: req.params.bucketId,
          fileName: req.params.fileName,
          authorization: req.headers?.authorization,
          caller: req.caller
        } as any
      )

      if (response.status.httpStatus !== 200) {
        res.status(response.status.httpStatus).send(response.status.error)
        return
      }

      if (!response.stream) {
        res.status(200).json({ success: true })
        return
      }

      const payload = JSON.parse(await streamToString(response.stream as Readable))
      res.status(200).json(payload)
    } catch (error) {
      HTTP_LOGGER.error(`PersistentStorage delete error: ${error}`)
      res.status(500).send('Internal Server Error')
    }
  }
)
