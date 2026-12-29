import { P2PCommandResponse } from '../../../@types/index.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { CommandHandler } from '../handler/handler.js'
import { ComputeGetResultCommand } from '../../../@types/commands.js'
import {
  buildInvalidRequestMessage,
  validateCommandParameters,
  ValidateParams
} from '../../httpRoutes/validateCommands.js'
import { isAddress } from 'ethers'
import { ComputeResultError } from '../../c2d/serviceOutputsZip.js'

export class ComputeGetResultHandler extends CommandHandler {
  validate(command: ComputeGetResultCommand): ValidateParams {
    const validation = validateCommandParameters(command, ['jobId', 'index'])
    if (validation.valid) {
      if (command.consumerAddress && !isAddress(command.consumerAddress)) {
        return buildInvalidRequestMessage(
          'Parameter : "consumerAddress" is not a valid web3 address'
        )
      }
      if (isNaN(command.index) || command.index < 0) {
        return buildInvalidRequestMessage('Invalid result index')
      }
      if (
        command.offset !== undefined &&
        (!Number.isSafeInteger(command.offset) || command.offset < 0)
      ) {
        return buildInvalidRequestMessage(
          'Invalid parameter: "offset" must be a non-negative integer'
        )
      }
    }
    return validation
  }

  async handle(task: ComputeGetResultCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) {
      return validationResponse
    }

    const authValidationResponse = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (authValidationResponse.status.httpStatus !== 200) {
      return authValidationResponse
    }

    // The jobId may arrive either as the full `${clusterHash}-${jobId}` form or as the bare
    // jobId — clients built from getComputeStatus's download hint send the bare form. Only split
    // off the cluster-hash prefix when a dash is actually present; otherwise `indexOf('-')` is
    // -1 and `slice(0, -1)` would silently MANGLE the hash (drop its last char), making
    // getC2DByHash fail. Mirrors the status handler (getStatus.ts), which already tolerates both.
    const sep = task.jobId.indexOf('-')
    const hash = sep > -1 ? task.jobId.slice(0, sep) : null
    const jobId = sep > -1 ? task.jobId.slice(sep + 1) : task.jobId

    let engine
    if (hash) {
      try {
        engine = await this.getOceanNode().getC2DEngines().getC2DByHash(hash)
      } catch (e) {
        // A full jobId whose prefix does not resolve (engine-hash desync): log and fall through
        // to the engine search below, instead of the previous UNLOGGED 500 that hid the cause.
        CORE_LOGGER.error(
          `getComputeResult ${task.jobId}: getC2DByHash('${hash}') failed (${e?.message}); ` +
            `falling back to engine search`
        )
      }
    }
    if (!engine) {
      // No cluster-hash prefix (bare jobId), or the hash lookup failed: resolve the engine that
      // actually owns this job, mirroring the status handler's getAllEngines resilience so a
      // finished job's results are never stranded behind an opaque 500.
      //
      // All docker engines share ONE db, so getComputeJobStatus is not engine-scoped: any engine
      // returns the row for a given jobId. We must therefore not pick the first candidate that
      // returns a match — that would route result retrieval to the wrong engine's storage dir in a
      // multi-engine deployment. The status result carries the full `${ownerHash}-${jobId}` form
      // (prefixed with the job's own clusterHash), so recover the owner hash from it and resolve
      // the owning engine by hash; only if no prefix is present do we keep the matching candidate.
      try {
        for (const candidate of this.getOceanNode().getC2DEngines().getAllEngines()) {
          const jobs = await candidate.getComputeJobStatus(
            task.consumerAddress,
            null,
            jobId
          )
          if (jobs && jobs.length > 0) {
            const ownerSep = jobs[0].jobId.indexOf('-')
            const ownerHash = ownerSep > -1 ? jobs[0].jobId.slice(0, ownerSep) : null
            engine = ownerHash
              ? await this.getOceanNode().getC2DEngines().getC2DByHash(ownerHash)
              : candidate
            break
          }
        }
      } catch (fallbackErr) {
        CORE_LOGGER.error(
          `getComputeResult ${task.jobId}: engine fallback search failed: ${fallbackErr?.message}`
        )
      }
    }
    if (!engine) {
      return {
        stream: null,
        status: {
          httpStatus: 500,
          error: 'Invalid C2D Environment'
        }
      }
    }
    try {
      const respStream = await engine.getComputeJobResult(
        task.consumerAddress,
        jobId,
        task.index,
        task.offset ?? 0
      )
      const response: P2PCommandResponse = {
        stream: respStream?.stream,
        status: {
          httpStatus: 200
        }
      }
      // need to pass the headers properly
      if (respStream?.headers) {
        response.status.headers = respStream?.headers
        // A partial result carries a Content-Range: answer 206 here (not only in the HTTP
        // route) so P2P and /directCommand callers see the partial status too.
        if (respStream.headers['Content-Range']) {
          response.status.httpStatus = 206
        }
      }
      return response
    } catch (error) {
      CORE_LOGGER.error(`getComputeResult ${task.jobId}: ${error.message}`)
      // A range past the end of the result is a client error (416), typed by the engine so
      // it isn't confused with a genuine 500; it carries the size for a Content-Range header.
      if (error instanceof ComputeResultError) {
        const headers =
          error.httpStatus === 416 && typeof error.size === 'number'
            ? { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${error.size}` }
            : undefined
        return {
          stream: null,
          status: { httpStatus: error.httpStatus, error: error.message, headers }
        }
      }
      return {
        stream: null,
        status: {
          httpStatus: 500,
          error: error.message
        }
      }
    }
  }
}
