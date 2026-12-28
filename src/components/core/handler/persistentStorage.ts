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
  PersistentStoragePaymentRequiredError,
  BucketIdConflictError,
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
import {
  resolvePackOrError,
  assertPackAllowedOrError,
  settlePackPayment,
  tryLockBucket,
  unlockBucket,
  reserveFreshBucketId
} from './persistentStoragePayment.js'
import { resolveUserSubsidyProviders } from '../utils/subsidyProviders.js'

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

// Maps the two access-related errors to their HTTP codes: 403 for ACL denial, 402 (Payment
// Required) for an unpaid/expired paid bucket. Returns null for anything else.
function mapAccessError(e: unknown): P2PCommandResponse | null {
  if (e instanceof PersistentStorageAccessDeniedError) {
    return { stream: null, status: { httpStatus: 403, error: e.message } }
  }
  if (e instanceof PersistentStoragePaymentRequiredError) {
    return { stream: null, status: { httpStatus: 402, error: e.message } }
  }
  if (e instanceof PersistentStorageQuotaExceededError) {
    // 507 Insufficient Storage: the bucket quota (or host disk) is full.
    return { stream: null, status: { httpStatus: 507, error: e.message } }
  }
  return null
}

// Parse a stored JSON access list defensively (a malformed/empty value ⇒ []).
function parseAccessListJson(json?: string | null): AccessList[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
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
    // Pack selection (paid mode): chainId/feeToken/packId are type-checked here; whether they are
    // REQUIRED is decided in handle() (only when the node runs in paid mode).
    if (
      command.chainId !== undefined &&
      command.chainId !== null &&
      (typeof command.chainId !== 'number' || !Number.isInteger(command.chainId))
    ) {
      return buildInvalidRequestMessage('Invalid parameter: "chainId" must be an integer')
    }
    if (
      command.feeToken !== undefined &&
      command.feeToken !== null &&
      typeof command.feeToken !== 'string'
    ) {
      return buildInvalidRequestMessage('Invalid parameter: "feeToken" must be a string')
    }
    if (
      command.packId !== undefined &&
      command.packId !== null &&
      typeof command.packId !== 'string'
    ) {
      return buildInvalidRequestMessage('Invalid parameter: "packId" must be a string')
    }
    if (
      command.idempotencyKey !== undefined &&
      command.idempotencyKey !== null &&
      typeof command.idempotencyKey !== 'string'
    ) {
      return buildInvalidRequestMessage(
        'Invalid parameter: "idempotencyKey" must be a string'
      )
    }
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

      // Canonicalize a caller-supplied id to lowercase BEFORE any lookup / create / ACL write. The id
      // names the physical backing store (S3 realBucketName + deleteBucket already lowercase it, and
      // prefix-mode object keys use it raw), so accepting mixed case would let an uppercase variant of
      // an existing bucket's id create a SECOND registry row that maps to the SAME physical
      // bucket/prefix — a cross-tenant hazard (quota/upload/delete would then target the victim's
      // data). randomUUID() (the no-key path) is already lowercase.
      const idempotencyKey =
        task.idempotencyKey !== undefined && task.idempotencyKey !== null
          ? String(task.idempotencyKey).toLowerCase()
          : undefined

      // Idempotent create: when the caller supplies an idempotencyKey (used as the bucketId), a retry
      // after a lost response must NOT create a second bucket or charge again. If a bucket with that id
      // already exists for this owner, return its current state instead. A paid-but-unfinalized bucket
      // (no expiresAt) is reported as pendingRecovery so the client finishes it via `.../:bucketId/pay`
      // — which credits the already-claimed payment without charging again — rather than re-creating.
      // (The client chose the id, so it already knows the bucketId even if the first response was lost.)
      //
      // Reserve the id up front by taking its per-bucket lock here — before the absence check and
      // createNewBucket — so two concurrent creates with the SAME id serialize: the second blocks
      // (409) instead of both passing the absence check and racing createNewBucket (which could create
      // a duplicate row, overwrite the winner's ACLs, or delete the winner's bucket mid-payment). The
      // lock is released in the `finally` below. A node-generated (no-key) id is reserved the same way
      // just below — generated, locked and absence-checked BEFORE createNewBucket — so a collision can
      // never overwrite or delete an existing bucket either.
      let lockedId: string | undefined
      let ownerLockKey: string | undefined
      if (idempotencyKey !== undefined) {
        try {
          storage.validateBucket(idempotencyKey)
        } catch {
          return {
            stream: null,
            status: {
              httpStatus: 400,
              error: 'Invalid parameter: "idempotencyKey" must be a UUIDv4'
            }
          }
        }
        if (!tryLockBucket(idempotencyKey)) {
          return {
            stream: null,
            status: {
              httpStatus: 409,
              error:
                'A create for this idempotencyKey is already in progress — retry shortly'
            }
          }
        }
        lockedId = idempotencyKey
      }

      try {
        if (idempotencyKey !== undefined) {
          // dbGetBucket (NOT getBucket, which swallows backend errors as null): a FAILED lookup must
          // abort (fail closed) rather than fall through to createNewBucket, where S3 realBucket mode
          // would reuse/re-quota an existing bucket before the registry insert detects the conflict.
          const existing = await storage.dbGetBucket(idempotencyKey)
          if (existing) {
            let existingOwner: string
            try {
              existingOwner = getAddress(existing.owner)
            } catch {
              existingOwner = existing.owner
            }
            if (existingOwner !== ownerNormalized) {
              return {
                stream: null,
                status: {
                  httpStatus: 409,
                  error: 'idempotencyKey already in use by another bucket'
                }
              }
            }
            const paidPending = storage.isPaidMode() && existing.expiresAt == null
            const replay = {
              bucketId: existing.bucketId,
              owner: existing.owner,
              accessList: parseAccessListJson(existing.accessListJson),
              writeAccessList: parseAccessListJson(existing.writeAccessListJson),
              label: existing.label,
              sizeGB: existing.sizeGB ?? null,
              expiresAt: existing.expiresAt ?? null,
              ...(paidPending ? { pendingRecovery: true } : {})
            }
            return {
              stream: Readable.from(JSON.stringify(replay)),
              status: { httpStatus: 200, error: null }
            }
          }
        }

        // Per-owner bucket cap (0 = unlimited): bounds row/inode growth from repeated creates
        // (notably unpaid buckets in paid mode, only reclaimed after the grace window).
        // Serialize the count-check WITH the create under an owner-scoped lock: the per-bucket-id
        // locks use distinct ids, so without this two concurrent creates for the same owner could
        // both read a count below the limit and both create, bypassing maxBucketsPerOwner (and the
        // public-free-pack guard that relies on it). The lock key `owner:<addr>` can never collide
        // with a bucket-id (UUID) lock; held until the finally. Acquire BEFORE reserving a bucket id
        // so the lock order is always owner→id (the sweep/pay paths take only id locks).
        const maxBuckets = storage.getMaxBucketsPerOwner()
        if (maxBuckets > 0) {
          ownerLockKey = `owner:${ownerNormalized}`
          if (!tryLockBucket(ownerLockKey)) {
            ownerLockKey = undefined
            return {
              stream: null,
              status: {
                httpStatus: 409,
                error:
                  'Another bucket create for this owner is in progress — retry shortly'
              }
            }
          }
          const owned = await storage.listBuckets(ownerNormalized)
          if (owned.length >= maxBuckets) {
            return {
              stream: null,
              status: {
                httpStatus: 400,
                error: `Bucket limit reached: an owner may hold at most ${maxBuckets} bucket(s)`
              }
            }
          }
        }

        // Pick the id to create under. A caller-supplied idempotencyKey was validated + locked up
        // front. For a node-generated id, reserve it NOW (generate + lock + absence-check) BEFORE any
        // backend creation, so a UUID collision can never reach the ACL-overwriting registry upsert or
        // the delete-on-collision branch. lockedId is then always set and released in the `finally`.
        let bucketIdToCreate = idempotencyKey
        if (idempotencyKey === undefined) {
          bucketIdToCreate = await reserveFreshBucketId(storage)
          if (bucketIdToCreate === undefined) {
            return {
              stream: null,
              status: {
                httpStatus: 409,
                error: 'Could not reserve a new bucket id — retry'
              }
            }
          }
          lockedId = bucketIdToCreate
        }

        // FREE mode: create the bucket with no size / no expiry, exactly as before.
        if (!storage.isPaidMode()) {
          const result = await storage.createNewBucket(
            task.accessLists,
            ownerNormalized,
            task.label,
            writeAccessLists,
            null,
            bucketIdToCreate
          )
          return {
            stream: Readable.from(JSON.stringify(result)),
            status: { httpStatus: 200, error: null }
          }
        }

        // PAID mode: a bucket cannot be created without a valid escrow payment. Resolve the chosen
        // pack, create the bucket as a PENDING row (sizeGB from the pack, expiresAt=null), then settle
        // the payment atomically. On any payment failure the pending row is rolled back so no unpaid
        // bucket lingers; a crash between create and claim leaves an `unpaid` row the sweep reclaims.
        const resolved = resolvePackOrError(
          storage,
          task.chainId,
          task.feeToken,
          task.packId
        )
        if (resolved.response) return resolved.response
        const { pack } = resolved

        // Access gate: a restricted pack may be bought only by an on-chain access-list member. Enforced
        // before any row is created or any payment attempted (public packs pass straight through).
        const packGate = await assertPackAllowedOrError(storage, pack, ownerNormalized)
        if (packGate) return packGate

        const subsidyResolution = resolveUserSubsidyProviders(
          task.subsidyProviders,
          pack.chainId,
          config
        )
        if (!subsidyResolution.valid) {
          return {
            stream: null,
            status: {
              httpStatus: 400,
              error: subsidyResolution.reason || 'Invalid subsidyProviders'
            }
          }
        }
        const subsidyProviders = subsidyResolution.resolved ?? null

        const created = await storage.createNewBucket(
          task.accessLists,
          ownerNormalized,
          task.label,
          writeAccessLists,
          pack.sizeGB,
          bucketIdToCreate
        )
        // bucketIdToCreate was reserved + locked before this create (caller-supplied or node-generated),
        // so lockedId === bucketId already — no post-create lock/collision handling is needed here.
        const { bucketId } = created
        const bucketRow = await storage.getBucket(bucketId)
        if (!bucketRow) {
          return {
            stream: null,
            status: { httpStatus: 500, error: 'Bucket row missing after creation' }
          }
        }
        const settled = await settlePackPayment(
          node,
          storage,
          bucketRow,
          pack,
          ownerNormalized,
          subsidyProviders
        )
        if (settled.response) {
          if (settled.committed) {
            // Funds moved (or may have) — the pending row carries the only record of the claimed
            // payment (claimTx / lockTx in paymentJson). Deleting it would make the funds
            // unrecoverable, so KEEP the row: the owner retries via `.../:bucketId/pay` (the
            // claimed-uncredited recovery credits it without re-charging), or an operator reconciles.
            // The bucket stays `unpaid` until credited; the unpaid sweep skips claimed rows.
            CORE_LOGGER.error(
              `Bucket ${bucketId}: create-time payment settled but could not be finalized — kept for recovery (bucketId returned to caller)`
            )
            // 200 with the bucketId so the owner can retry `.../:bucketId/pay` to credit it;
            // `pendingRecovery` + absent `expiresAt` tell the client it is not yet usable.
            return {
              stream: Readable.from(
                JSON.stringify({
                  ...created,
                  sizeGB: pack.sizeGB,
                  packId: pack.id,
                  chainId: pack.chainId,
                  token: pack.feeToken,
                  expiresAt: null,
                  pendingRecovery: true,
                  error: settled.response.status.error
                })
              ),
              status: { httpStatus: 200, error: null }
            }
          }
          // Clean pre-claim failure: no funds moved. Roll back so creation is all-or-nothing.
          await storage
            .deleteBucket(bucketId)
            .catch((e) =>
              CORE_LOGGER.error(
                `Failed to roll back unpaid bucket ${bucketId} after payment failure: ${
                  e instanceof Error ? e.message : String(e)
                }`
              )
            )
          return settled.response
        }
        return {
          stream: Readable.from(
            JSON.stringify({
              ...created,
              sizeGB: pack.sizeGB,
              expiresAt: settled.newExpiresAt,
              packId: pack.id,
              chainId: pack.chainId,
              token: pack.feeToken,
              claimTx: settled.claimTx
            })
          ),
          status: { httpStatus: 200, error: null }
        }
      } finally {
        // Release whichever id we reserved: the caller-supplied id (locked up front) or the
        // generated random id (locked after create). No-op in free mode with no idempotencyKey.
        if (lockedId !== undefined) unlockBucket(lockedId)
        // Release the owner-scoped create lock (held across the count-check + create).
        if (ownerLockKey !== undefined) unlockBucket(ownerLockKey)
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // A bucket-id collision (the conflict-safe reservation insert found the id already taken) is a
      // 409, not a 500: nothing of the existing bucket was overwritten or deleted, and a retry gets a
      // fresh id. createNewBucket throws BEFORE returning, so the paid rollback (deleteBucket) that
      // runs only after a successful create is never reached for a collided id.
      if (e instanceof BucketIdConflictError) {
        return {
          stream: null,
          status: { httpStatus: 409, error: 'Bucket creation collided — retry' }
        }
      }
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
      // Serialize the whole label + access-list read-merge-write under the per-bucket lock.
      // updateBucketAccessLists snapshots BOTH ACL columns, fills omitted fields from the snapshot,
      // then rewrites both — so two concurrent PATCHes without this lock could lose an update (B's
      // merged write resurrecting a list A just cleared). The lock also makes an ACL change mutually
      // exclusive with a pay/extend/sweep on the same bucket (same lock).
      if (!tryLockBucket(task.bucketId)) {
        return {
          stream: null,
          status: {
            httpStatus: 409,
            error: 'Another operation for this bucket is in progress — retry shortly'
          }
        }
      }
      try {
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
      } finally {
        unlockBucket(task.bucketId)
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
      // Access (403) is checked BEFORE the payment gate (402) so a non-owner never learns a
      // bucket's billing state. uploadFile re-checks access internally (defence in depth).
      await storage.assertConsumerAllowedForBucket(ownerNormalized, task.bucketId, 'rw')
      // Paid mode: an unpaid/expired bucket may not be written to (402). No-op in free mode.
      await storage.assertBucketWritable(task.bucketId)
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
      const mapped = mapAccessError(e)
      if (mapped) return mapped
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
      // Access (403) before the payment gate (402); see the upload handler.
      await storage.assertConsumerAllowedForBucket(ownerNormalized, task.bucketId, 'rw')
      // Deleting a file mutates the bucket, so it follows the same writable gate as upload.
      await storage.assertBucketWritable(task.bucketId)
      await storage.deleteFile(task.bucketId, task.fileName, ownerNormalized)
      return {
        stream: Readable.from(JSON.stringify({ success: true })),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      const mapped = mapAccessError(e)
      if (mapped) return mapped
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
      const lower = message.toLowerCase()
      if (lower.includes('not found')) {
        return { stream: null, status: { httpStatus: 404, error: message } }
      }
      // An unsatisfiable range (first-byte-pos at/past EOF) is a 416, not a 500. The localfs path is
      // caught above (offset >= size), but the S3 backend only learns the object size from the ranged
      // GetObject itself: an at/past-EOF offset makes S3 throw InvalidRange ("not satisfiable") from
      // getReadableStreamWithInfo BEFORE that check runs, so map it here. The object size is not known
      // on this error path, so the (RFC 7233 SHOULD, not MUST) Content-Range header is omitted.
      if (
        (e as any)?.name === 'InvalidRange' ||
        lower.includes('not satisfiable') ||
        lower.includes('invalid range')
      ) {
        return { stream: null, status: { httpStatus: 416, error: message } }
      }
      logHandlerError('PersistentStorageDownloadFileHandler', message)
      return { stream: null, status: { httpStatus: 500, error: message } }
    }
  }
}
