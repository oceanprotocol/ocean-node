import { Readable } from 'stream'
import type {
  PersistentStorageCreateBucketCommand,
  PersistentStorageDeleteFileCommand,
  PersistentStorageDownloadFileCommand,
  PersistentStorageGetBucketsCommand,
  PersistentStorageGetFileObjectCommand,
  PersistentStorageListFilesCommand,
  PersistentStorageUpdateBucketCommand,
  PersistentStorageUploadFileCommand
} from '../../../@types/commands.js'
import {
  PersistentStorageAccessDeniedError,
  PersistentStorageQuotaExceededError,
  type PersistentStorageFactory
} from '../../persistentStorage/PersistentStorageFactory.js'
import type { P2PCommandResponse } from '../../../@types/OceanNode.js'
import type { AccessList } from '../../../@types/AccessList.js'
import { getAddress } from 'ethers'
import { checkAddressOnAccessList } from '../../../utils/accessList.js'

import { CORE_LOGGER } from '../../../utils/logging/common.js'
import {
  buildInvalidRequestMessage,
  validateCommandParameters,
  type ValidateParams
} from '../../httpRoutes/validateCommands.js'
import { CommandHandler } from './handler.js'

const MAX_BUCKET_LABEL_LENGTH = 256

function validateOptionalLabel(label: unknown): ValidateParams | null {
  if (label === undefined || label === null) return null
  if (typeof label !== 'string') {
    return buildInvalidRequestMessage('Invalid parameter: "label" must be a string')
  }
  if (label.length > MAX_BUCKET_LABEL_LENGTH) {
    return buildInvalidRequestMessage(
      `Invalid parameter: "label" must be at most ${MAX_BUCKET_LABEL_LENGTH} characters`
    )
  }
  return null
}

function requirePersistentStorage(handler: CommandHandler): PersistentStorageFactory {
  const node = handler.getOceanNode() as any
  if (!node.getPersistentStorage) {
    throw new Error('Persistent storage is not available on this node')
  }
  const storage = node.getPersistentStorage()
  if (!storage) {
    throw new Error('Persistent storage is not configured or disabled')
  }
  return storage
}

function logHandlerError(handlerName: string, message: string): void {
  CORE_LOGGER.error(`${handlerName} error: ${message}`)
}

export class PersistentStorageCreateBucketHandler extends CommandHandler {
  validate(command: PersistentStorageCreateBucketCommand): ValidateParams {
    const base = validateCommandParameters(command, ['accessLists'])
    if (!base.valid) return base
    if (!Array.isArray(command.accessLists)) {
      return buildInvalidRequestMessage(
        'Invalid parameter: "accessLists" must be an array of objects'
      )
    }
    if (
      command.writeAccessLists !== undefined &&
      !Array.isArray(command.writeAccessLists)
    ) {
      return buildInvalidRequestMessage(
        'Invalid parameter: "writeAccessLists" must be an array of objects'
      )
    }
    const labelError = validateOptionalLabel(command.label)
    if (labelError) return labelError
    return { valid: true }
  }

  async handle(task: PersistentStorageCreateBucketCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const writeAccessLists = task.writeAccessLists ?? []
      if (
        (task.accessLists.length > 0 || writeAccessLists.length > 0) &&
        !storage.isBucketSharingAllowed()
      ) {
        return {
          stream: null,
          status: {
            httpStatus: 400,
            error:
              'Bucket sharing is disabled on this node: "accessLists" and "writeAccessLists" must be empty arrays'
          }
        }
      }
      const node = this.getOceanNode()
      const config = node.getConfig()
      // if we have access lists,check them.
      if (
        config.persistentStorage?.accessLists &&
        config.persistentStorage?.accessLists.length > 0
      ) {
        const isAllowedCreate = await checkAddressOnAccessList(
          isAuthRequestValid.consumerAddress,
          config.persistentStorage?.accessLists,
          node
        )
        if (!isAllowedCreate) {
          return {
            stream: null,
            status: {
              httpStatus: 403,
              error: 'You are not allowed to create new buckets'
            }
          }
        }
      }

      let ownerNormalized: string
      try {
        ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      } catch {
        return {
          stream: null,
          status: { httpStatus: 400, error: 'Invalid parameter: "consumerAddress"' }
        }
      }

      const result = await storage.createNewBucket(
        task.accessLists,
        ownerNormalized,
        task.label,
        writeAccessLists
      )
      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      logHandlerError('PersistentStorageCreateBucketHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageUpdateBucketHandler extends CommandHandler {
  validate(command: PersistentStorageUpdateBucketCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId'])
    if (!base.valid) return base
    if (!command.bucketId || typeof command.bucketId !== 'string') {
      return buildInvalidRequestMessage('Invalid parameter: "bucketId" must be a string')
    }
    const labelError = validateOptionalLabel(command.label)
    if (labelError) return labelError
    if (command.accessLists !== undefined && !Array.isArray(command.accessLists)) {
      return buildInvalidRequestMessage(
        'Invalid parameter: "accessLists" must be an array of objects'
      )
    }
    if (
      command.writeAccessLists !== undefined &&
      !Array.isArray(command.writeAccessLists)
    ) {
      return buildInvalidRequestMessage(
        'Invalid parameter: "writeAccessLists" must be an array of objects'
      )
    }
    return { valid: true }
  }

  async handle(task: PersistentStorageUpdateBucketCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      const label = await storage.updateBucketLabel(
        task.bucketId,
        task.label,
        ownerNormalized
      )
      const result: {
        bucketId: string
        label: string | null
        accessLists?: AccessList[]
        writeAccessLists?: AccessList[]
      } = { bucketId: task.bucketId, label }
      // Owner-only read/write access-list update (PATCH): only touched when a list is provided.
      if (task.accessLists !== undefined || task.writeAccessLists !== undefined) {
        const lists = await storage.updateBucketAccessLists(
          task.bucketId,
          task.accessLists,
          task.writeAccessLists,
          ownerNormalized
        )
        result.accessLists = lists.accessLists
        result.writeAccessLists = lists.writeAccessLists
      }
      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return { stream: null, status: { httpStatus: 403, error: e.message } }
      }
      const message = e instanceof Error ? e.message : String(e)
      if (message.toLowerCase().includes('not found')) {
        return { stream: null, status: { httpStatus: 404, error: message } }
      }
      if (message.toLowerCase().includes('sharing is disabled')) {
        return { stream: null, status: { httpStatus: 400, error: message } }
      }
      logHandlerError('PersistentStorageUpdateBucketHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageGetBucketsHandler extends CommandHandler {
  validate(command: PersistentStorageGetBucketsCommand): ValidateParams {
    const base = validateCommandParameters(command, ['owner'])
    if (!base.valid) return base
    if (!command.owner || typeof command.owner !== 'string') {
      return buildInvalidRequestMessage(
        'Invalid parameter: "owner" must be a non-empty string'
      )
    }
    return { valid: true }
  }

  async handle(task: PersistentStorageGetBucketsCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    let ownerNormalized: string
    let consumerNormalized: string
    try {
      ownerNormalized = getAddress(task.owner)
      consumerNormalized = getAddress(isAuthRequestValid.consumerAddress)
    } catch {
      return {
        stream: null,
        status: {
          httpStatus: 400,
          error: 'Invalid parameter: "owner" or "consumerAddress"'
        }
      }
    }

    try {
      const storage = requirePersistentStorage(this)
      const rows = await storage.listBucketsForConsumer(
        ownerNormalized,
        consumerNormalized
      )

      return {
        stream: Readable.from(JSON.stringify(rows)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      logHandlerError('PersistentStorageGetBucketsHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageListFilesHandler extends CommandHandler {
  validate(command: PersistentStorageListFilesCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId'])
    if (!base.valid) return base
    if (!command.bucketId || typeof command.bucketId !== 'string') {
      return buildInvalidRequestMessage('Invalid parameter: "bucketId" must be a string')
    }
    return { valid: true }
  }

  async handle(task: PersistentStorageListFilesCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      const result = await storage.listFiles(task.bucketId, ownerNormalized)
      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return {
          stream: null,
          status: { httpStatus: 403, error: e.message }
        }
      }
      const message = e instanceof Error ? e.message : String(e)
      logHandlerError('PersistentStorageListFilesHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageGetFileObjectHandler extends CommandHandler {
  validate(command: PersistentStorageGetFileObjectCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId', 'fileName'])
    if (!base.valid) return base
    return { valid: true }
  }

  async handle(task: PersistentStorageGetFileObjectCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      const obj = await storage.getFileObject(
        task.bucketId,
        task.fileName,
        ownerNormalized
      )

      return {
        stream: Readable.from(JSON.stringify(obj)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return {
          stream: null,
          status: { httpStatus: 403, error: e.message }
        }
      }
      const message = e instanceof Error ? e.message : String(e)
      if (message.toLowerCase().includes('file not found')) {
        return { stream: null, status: { httpStatus: 404, error: message } }
      }
      logHandlerError('PersistentStorageGetFileObjectHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageUploadFileHandler extends CommandHandler {
  validate(command: PersistentStorageUploadFileCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId', 'fileName'])
    if (!base.valid) return base
    return { valid: true }
  }

  async handle(task: PersistentStorageUploadFileCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      if (!task.stream) {
        return {
          stream: null,
          status: { httpStatus: 403, error: 'Upload stream error' }
        }
      }
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      const result = await storage.uploadFile(
        task.bucketId,
        task.fileName,
        task.stream,
        ownerNormalized
      )

      return {
        stream: Readable.from(JSON.stringify(result)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return {
          stream: null,
          status: { httpStatus: 403, error: e.message }
        }
      }
      if (e instanceof PersistentStorageQuotaExceededError) {
        // 507 Insufficient Storage: the bucket quota (or host disk) is full.
        return { stream: null, status: { httpStatus: 507, error: e.message } }
      }
      const message = e instanceof Error ? e.message : String(e)
      logHandlerError('PersistentStorageUploadFileHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageDeleteFileHandler extends CommandHandler {
  validate(command: PersistentStorageDeleteFileCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId', 'fileName'])
    if (!base.valid) return base
    return { valid: true }
  }

  async handle(task: PersistentStorageDeleteFileCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)
      await storage.deleteFile(task.bucketId, task.fileName, ownerNormalized)
      return {
        stream: Readable.from(JSON.stringify({ success: true })),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return {
          stream: null,
          status: { httpStatus: 403, error: e.message }
        }
      }
      const message = e instanceof Error ? e.message : String(e)
      logHandlerError('PersistentStorageDeleteFileHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}

export class PersistentStorageDownloadFileHandler extends CommandHandler {
  validate(command: PersistentStorageDownloadFileCommand): ValidateParams {
    const base = validateCommandParameters(command, ['bucketId', 'fileName'])
    if (!base.valid) return base
    return { valid: true }
  }

  async handle(task: PersistentStorageDownloadFileCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const ownerNormalized = getAddress(isAuthRequestValid.consumerAddress)

      // Optional resume offset. Validate before touching storage so a bad value can't
      // reach fs.createReadStream.
      const offset = task.offset ?? 0
      if (task.offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
        return {
          stream: null,
          status: {
            httpStatus: 400,
            error: 'Invalid parameter: "offset" must be a non-negative integer'
          }
        }
      }

      // RFC 6266: an ASCII fallback plus a UTF-8 filename* so clients render the
      // real name instead of literal %XX escapes. The fallback must be a safe
      // header value, so drop quotes/backslashes and replace any control or
      // non-ASCII character (which Node rejects with ERR_INVALID_CHAR); the
      // untouched name still round-trips via the encoded filename* parameter.
      const asciiFallback = task.fileName
        .replace(/[^\x20-\x7E]/g, '_')
        .replace(/["\\]/g, '')
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        // Authenticated per-user download: never let a shared cache retain the bytes.
        'Cache-Control': 'no-store',
        // Advertise range support so clients know they may resume.
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(
          task.fileName
        )}`
      }

      if (offset > 0) {
        // Partial read. getReadableStreamWithInfo returns the body AND its size/mtime from the SAME
        // open descriptor (enforcing the ACL + file existence), so the Content-Range we emit
        // describes exactly the bytes streamed — a writer cannot swap the file between a size read
        // and the body open (C9).
        const { stream, size } = await storage.getReadableStreamWithInfo(
          task.bucketId,
          task.fileName,
          ownerNormalized,
          offset
        )
        if (typeof size !== 'number') {
          ;(stream as any)?.destroy?.()
          return {
            stream: null,
            status: {
              httpStatus: 500,
              error: 'Unable to determine file size for range request'
            }
          }
        }
        if (offset >= size) {
          // RFC 7233: a first-byte-pos at or past the end is unsatisfiable. Discard the fd we opened.
          ;(stream as any)?.destroy?.()
          return {
            stream: null,
            status: {
              httpStatus: 416,
              error: `Requested range not satisfiable (offset ${offset}, size ${size})`,
              headers: { ...headers, 'Content-Range': `bytes */${size}` }
            }
          }
        }
        headers['Content-Range'] = `bytes ${offset}-${size - 1}/${size}`
        headers['Content-Length'] = String(size - offset)
        return {
          stream,
          status: { httpStatus: 206, error: null, headers }
        }
      }

      // Full download (offset 0 / no Range). getReadableStreamWithInfo enforces the bucket ACL
      // (throws PersistentStorageAccessDeniedError) and returns size from the SAME fd as the body,
      // so Content-Length matches the streamed bytes exactly (C9).
      const { stream, size } = await storage.getReadableStreamWithInfo(
        task.bucketId,
        task.fileName,
        ownerNormalized
      )
      if (typeof size === 'number') {
        headers['Content-Length'] = String(size)
      }

      return {
        stream,
        status: { httpStatus: 200, error: null, headers }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) {
        return { stream: null, status: { httpStatus: 403, error: e.message } }
      }
      const message = e instanceof Error ? e.message : String(e)
      if (message.toLowerCase().includes('not found')) {
        return { stream: null, status: { httpStatus: 404, error: message } }
      }
      logHandlerError('PersistentStorageDownloadFileHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}
