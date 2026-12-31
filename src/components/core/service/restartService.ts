import { Readable } from 'stream'
import { P2PCommandResponse } from '../../../@types/index.js'
import { ServiceRestartCommand } from '../../../@types/commands.js'
import { CommandHandler } from '../handler/handler.js'
import {
  ValidateParams,
  validateCommandParameters,
  buildInvalidParametersResponse,
  buildInvalidRequestMessage,
  validatePortSpecStructure
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import type { ComputeEnvironment } from '../../../@types/C2D/C2D.js'
import { ServiceStatusNumber } from '../../../@types/C2D/ServiceOnDemand.js'
import { validateAccess } from '../compute/startCompute.js'
import { isJobMetadataSizeValid, INVALID_JOB_METADATA_MESSAGE } from '../../c2d/index.js'
import {
  decryptUserData,
  findServiceJobAndEngine,
  toPublicServiceJob,
  normalizePortSpec,
  HostPortUnavailableError
} from './utils.js'
import {
  validateSecureTls,
  SECURE_TLS_UNAVAILABLE_MESSAGE
} from '../../c2d/serviceTls.js'
import { PersistentStorageAccessDeniedError } from '../../persistentStorage/PersistentStorageFactory.js'
import {
  restartSubsidyDropped,
  isNonEmpty,
  SubsidyGateError
} from '../utils/subsidyProviders.js'

export class ServiceRestartHandler extends CommandHandler {
  validate(command: ServiceRestartCommand): ValidateParams {
    const commandValidation = validateCommandParameters(command, [
      'consumerAddress',
      'serviceId'
    ])
    if (!commandValidation.valid) return commandValidation
    // Any container param present ⇒ RESPEC mode (the container is rebuilt entirely from
    // this request). In that mode `image` is mandatory — this is the discriminator that
    // makes a partial change impossible: you cannot send a new userData/dockerCmd on top
    // of the stored image, you must re-supply the whole spec. When no container param is
    // present the service restarts on its stored spec (REUSE mode) and no image is needed.
    const respec =
      command.image !== undefined ||
      command.tag !== undefined ||
      command.checksum !== undefined ||
      command.dockerfile !== undefined ||
      command.additionalDockerFiles !== undefined ||
      command.userData !== undefined ||
      command.dockerCmd !== undefined ||
      command.dockerEntrypoint !== undefined
    if (respec) {
      if (!command.image)
        return buildInvalidRequestMessage(
          'Restarting with new parameters requires "image": send the full container spec, ' +
            'not a partial change (restart is all-old or all-new)'
        )
      const imageModes = [command.tag, command.checksum, command.dockerfile].filter(
        Boolean
      ).length
      if (imageModes > 1)
        return buildInvalidRequestMessage(
          'Provide at most one of "tag", "checksum", "dockerfile"'
        )
    }
    // Metadata is independent of the RESPEC discriminator, so validate it outside the
    // `respec` block — a lone oversized metadata bag must still be rejected up front (400).
    if (!isJobMetadataSizeValid(command.metadata))
      return buildInvalidRequestMessage(INVALID_JOB_METADATA_MESSAGE)
    // Ports are likewise independent of RESPEC (a port change does NOT require `image`); only
    // the structure is checked here, range/freeness is enforced in the engine.
    if (command.ports !== undefined) {
      const portsValidation = validatePortSpecStructure(command.ports)
      if (portsValidation) return portsValidation
    }
    // Optional, backwards-compatible: wipeCache must be a boolean when present.
    if (command.wipeCache !== undefined && typeof command.wipeCache !== 'boolean')
      return buildInvalidRequestMessage('"wipeCache" must be a boolean')
    return commandValidation
  }

  async handle(task: ServiceRestartCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const auth = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (auth.status.httpStatus !== 200) return auth

    const node = this.getOceanNode()
    const engines = node.getC2DEngines()
    if (!engines)
      return {
        stream: null,
        status: { httpStatus: 503, error: 'Compute engines not configured' }
      }

    // Find the job and the engine that owns it (by clusterHash — see helper)
    const { job, engine } = await findServiceJobAndEngine(
      engines,
      task.serviceId,
      task.consumerAddress
    )
    if (!job)
      return buildInvalidParametersResponse(
        buildInvalidRequestMessage('Service job not found: ' + task.serviceId)
      )
    if (!engine) {
      CORE_LOGGER.throttled(
        `service-orphan:${job.clusterHash}`,
        'warn',
        `Service ${task.serviceId} belongs to cluster ${job.clusterHash}, which no configured engine owns; check DOCKER_COMPUTE_ENVIRONMENTS`
      )
    }
    if (!engine)
      return {
        stream: null,
        status: {
          httpStatus: 500,
          error: `No compute engine owns service ${task.serviceId} (cluster ${job.clusterHash}) — the node's compute configuration may have changed`
        }
      }

    // Ownership check
    if (job.owner.toLowerCase() !== task.consumerAddress.toLowerCase())
      return { stream: null, status: { httpStatus: 401, error: 'Not the service owner' } }

    // Resolve the environment the service runs on. This MUST exist: the services gate and
    // access gate both key off it, and restarting resumes the container on it.
    const runEnv: ComputeEnvironment | undefined = (
      await engine.getComputeEnvironments()
    ).find((e) => e.id === job!.environment)
    if (!runEnv)
      return buildInvalidParametersResponse(
        buildInvalidRequestMessage(`Service environment "${job.environment}" not found`)
      )

    // Services capability gate (mirrors the start path → 403). features.services is mutable,
    // so an environment that no longer offers services must not have its services resumed.
    if (runEnv.features?.services === false)
      return {
        stream: null,
        status: { httpStatus: 403, error: 'Services are not enabled on this environment' }
      }

    // Access-list gate (mirrors paid compute → 403). Re-checked here because access
    // lists are mutable and restarting resumes use of the restricted environment.
    const accessGranted = await validateAccess(task.consumerAddress, runEnv.access, node)
    if (!accessGranted)
      return { stream: null, status: { httpStatus: 403, error: 'Access denied' } }

    // Port change is independent of REUSE/RESPEC: `ports` present ⇒ change ports, omitted ⇒
    // keep the current ones. Only `ports` is honoured (not the legacy `exposedPorts`), so a
    // client echoing a start body into a restart does not accidentally change ports.
    const normalizedPorts =
      task.ports !== undefined ? normalizePortSpec(task.ports, undefined) : undefined
    const tlsError = validateSecureTls(
      task.secureTls,
      normalizedPorts?.exposedPorts ?? job.exposedPorts
    )
    if (tlsError)
      return buildInvalidParametersResponse(buildInvalidRequestMessage(tlsError))
    if (task.secureTls?.length && !runEnv.features?.secureTls)
      return buildInvalidParametersResponse(
        buildInvalidRequestMessage(SECURE_TLS_UNAVAILABLE_MESSAGE)
      )
    // A node whose config no longer allows TLS restarts an omitted list plain (no 400 loop)
    const dropTls =
      task.secureTls === undefined &&
      !!job.secureTls?.length &&
      !engine.serviceTlsConfigured()

    // State check — cannot restart an expired service
    if (job.status === ServiceStatusNumber.Expired)
      return buildInvalidParametersResponse(
        buildInvalidRequestMessage('Cannot restart an expired service')
      )

    // RESPEC mode with a Dockerfile: fast-fail if this daemon forbids image builds, so the
    // caller gets an immediate 403 instead of an async BuildImage failure. The engine's
    // doRestartService re-checks this as the authoritative backstop.
    if (task.dockerfile) {
      const sod = engine.getC2DConfig().connection?.serviceOnDemand
      if (!sod?.allowImageBuild)
        return {
          stream: null,
          status: {
            httpStatus: 403,
            error:
              'Dockerfile-based services are not allowed on this environment (allowImageBuild=false)'
          }
        }
    }

    // In RESPEC mode userData (if sent) becomes the new container env — decrypt it as a
    // validity check before touching the container. In REUSE mode task.userData is absent
    // and the stored userData is reused untouched.
    if (task.userData) {
      try {
        await decryptUserData(task.userData, node.getKeyManager())
      } catch {
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(
            'userData could not be decrypted — it must be ECIES-encrypted to the node public key'
          )
        )
      }
    }

    // Image gate (SUBSIDY_PROVIDER_ALLOWED_IMAGES) — reject-only, FAST-FAIL. A RESPEC restart runs a
    // NEW image/entrypoint/cmd on the service's ALREADY-subsidized funds, and restart creates no new
    // escrow lock (it reuses the claimed start payment and never touches escrow). So there is no lock
    // to re-filter: a swap to a non-allowed image or a custom entrypoint/cmd would be a
    // bait-and-switch on the operator's subsidy. Reject it — the owner must start a fresh service.
    // REUSE restarts (no task.image) and unsubsidized jobs are unaffected.
    //
    // This runs on the pre-lock `job` read as a cheap 403 for the common case. It is NOT the
    // authoritative check: engine.restartService re-runs the same gate on the FRESH row under the
    // lifecycle lock (closing the TOCTOU where a concurrent serviceExtend subsidizes the job between
    // this read and the restart). See restartSubsidyDropped + the backstop in compute_engine_docker.
    if (
      task.image !== undefined &&
      restartSubsidyDropped(
        job,
        {
          image: task.image,
          tag: task.tag,
          checksum: task.checksum,
          dockerfile: task.dockerfile
        },
        isNonEmpty(task.dockerEntrypoint) || isNonEmpty(task.dockerCmd),
        node.getConfig().subsidyProviderAllowedImages
      ).length > 0
    )
      return {
        stream: null,
        status: {
          httpStatus: 403,
          error:
            'Cannot restart a subsidized service into a non-allowed image or with a custom ' +
            'entrypoint/command — start a new service instead'
        }
      }

    if (dropTls)
      CORE_LOGGER.info(
        `service ${task.serviceId}: TLS no longer available, restarting without it`
      )
    try {
      // Asynchronous, like SERVICE_START: engine.restartService validates, persists the
      // job as Restarting and returns immediately — the teardown + image pull/build +
      // new container run in the background (an image pull can take minutes and must
      // not block the HTTP/P2P response). Clients poll SERVICE_GET_STATUS and watch
      // Restarting → … → Running (or an Error status with the failure reason).
      const restarted = await engine.restartService(
        task.serviceId,
        task.consumerAddress,
        task.image,
        task.tag,
        task.checksum,
        task.dockerfile,
        task.additionalDockerFiles,
        task.userData,
        task.dockerCmd,
        task.dockerEntrypoint,
        task.metadata,
        normalizedPorts?.exposedPorts,
        normalizedPorts?.requestedHostPorts,
        dropTls ? [] : task.secureTls,
        task.wipeCache === true
      )
      CORE_LOGGER.info(`Service ${task.serviceId} restarted by ${task.consumerAddress}`)
      return {
        stream: Readable.from(JSON.stringify([toPublicServiceJob(restarted)])),
        status: { httpStatus: 200 }
      }
    } catch (error: any) {
      CORE_LOGGER.error(`ServiceRestart ${task.serviceId} failed: ${error.message}`)
      // 403 for forbidden-action errors: the owner lost access to the service's output bucket, or the
      // subsidy image gate rejected the RESPEC on the fresh row under the lock (the handler's pre-lock
      // fast-fail already returns 403 — this covers the concurrent-extend race that only the backstop
      // catches). 400 when a requested host port is unavailable (a client error — out of range or
      // taken by another service; the running service was left untouched). Everything else is a
      // genuine server fault → 500.
      let httpStatus = 500
      if (
        error instanceof PersistentStorageAccessDeniedError ||
        error instanceof SubsidyGateError
      )
        httpStatus = 403
      else if (error instanceof HostPortUnavailableError) httpStatus = 400
      return { stream: null, status: { httpStatus, error: error.message } }
    }
  }
}
