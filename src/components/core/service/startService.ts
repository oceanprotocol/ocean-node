import { Readable } from 'stream'
import { P2PCommandResponse } from '../../../@types/index.js'
import { ServiceStartCommand } from '../../../@types/commands.js'
import { CommandHandler } from '../handler/handler.js'
import {
  ValidateParams,
  validateCommandParameters,
  buildInvalidParametersResponse,
  buildInvalidRequestMessage,
  validatePortSpecStructure,
  MAX_SERVICE_PORTS
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { isAddress } from 'ethers'
import type { C2DEngine } from '../../c2d/compute_engine_base.js'
import type {
  ComputeEnvironment,
  DBComputeJobPayment as Payment
} from '../../../@types/C2D/C2D.js'
import { DEFAULT_SERVICE_HOST_PORT_RANGE } from '../../../@types/C2D/ServiceOnDemand.js'
import { generateUniqueID, validateBucketMounts } from '../compute/utils.js'
import { validateAccess } from '../compute/startCompute.js'
import { isJobMetadataSizeValid, INVALID_JOB_METADATA_MESSAGE } from '../../c2d/index.js'
import {
  decryptUserData,
  toPublicServiceJob,
  normalizePortSpec,
  portInRange,
  isHostPortFree
} from './utils.js'
import {
  filterSubsidyByAllowedImages,
  isNonEmpty,
  resolveUserSubsidyProviders
} from '../utils/subsidyProviders.js'
import { maintenanceGuard } from '../utils/maintenance.js'
import {
  validateSecureTls,
  SECURE_TLS_UNAVAILABLE_MESSAGE
} from '../../c2d/serviceTls.js'

export class ServiceStartHandler extends CommandHandler {
  validate(command: ServiceStartCommand): ValidateParams {
    const commandValidation = validateCommandParameters(command, [
      'consumerAddress',
      'environment',
      'image',
      'duration',
      'payment'
    ])
    if (commandValidation.valid) {
      if (!isAddress(command.consumerAddress))
        return buildInvalidRequestMessage(
          'Parameter : "consumerAddress" is not a valid web3 address'
        )
      if (parseInt(String(command.duration)) <= 0)
        return buildInvalidRequestMessage('Invalid duration')
      const imageModes = [command.tag, command.checksum, command.dockerfile].filter(
        Boolean
      ).length
      if (imageModes > 1)
        return buildInvalidRequestMessage(
          'Provide at most one of "tag", "checksum", "dockerfile"'
        )
      if (!isJobMetadataSizeValid(command.metadata))
        return buildInvalidRequestMessage(INVALID_JOB_METADATA_MESSAGE)
      if (command.ports !== undefined) {
        const portsValidation = validatePortSpecStructure(command.ports)
        if (portsValidation) return portsValidation
      }
      // Cap the legacy field too: `ports` is bounded by validatePortSpecStructure, but a large
      // `exposedPorts` array would otherwise reach CONTINUE and exhaust the host-port range after
      // the escrow charge (charge-without-service). An oversized request is a no-charge 400.
      if (
        Array.isArray(command.exposedPorts) &&
        command.exposedPorts.length > MAX_SERVICE_PORTS
      )
        return buildInvalidRequestMessage(
          `"exposedPorts" may contain at most ${MAX_SERVICE_PORTS} entries`
        )
    }
    return commandValidation
  }

  async handle(task: ServiceStartCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    // Maintenance (drain) gate — reject new service commitment before any auth/escrow work.
    const maintenanceResponse = maintenanceGuard(this.getOceanNode())
    if (maintenanceResponse) return maintenanceResponse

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

    try {
      // 1. Resolve engine + environment (environment is mandatory)
      let engine: C2DEngine
      try {
        engine = await engines.getC2DByEnvId(task.environment)
      } catch {
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(`Unknown environment "${task.environment}"`)
        )
      }
      const env: ComputeEnvironment | undefined = (
        await engine.getComputeEnvironments()
      ).find((e) => e.id === task.environment)
      if (!env)
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(`Unknown environment "${task.environment}"`)
        )

      // 1a. Services capability gate (mirrors compute F4/F5 gates → 403)
      if (env.features?.services === false)
        return {
          stream: null,
          status: {
            httpStatus: 403,
            error: 'Services are not enabled on this environment'
          }
        }

      if (task.secureTls?.length && !env.features?.secureTls)
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(SECURE_TLS_UNAVAILABLE_MESSAGE)
        )

      // 1b. Access-list gate (mirrors paid compute → 403). The signature only proves
      //     control of consumerAddress, not allowlist membership, so this must be
      //     enforced here before any escrow/charge logic.
      const accessGranted = await validateAccess(task.consumerAddress, env.access, node)
      if (!accessGranted)
        return {
          stream: null,
          status: {
            httpStatus: 403,
            error: 'Access denied'
          }
        }

      // 2. Decrypt userData (pre-escrow validity check, so undecryptable input isn't charged).
      //    The decrypted object becomes the container's env-var map inside the engine.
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

      // Must run before createServiceJob claims escrow, or a bad bucket burns the user's
      // payment. Validates the output bucket AND the user-declared buckets[] (identity + ACL
      // + dup + limit). No-op when the task carries no bucket. '' = no `output` to conflict with.
      const outputBucketCheck = await validateBucketMounts(
        node,
        task.buckets,
        task.outputBucketId,
        '',
        task.consumerAddress
      )
      if (outputBucketCheck.status.httpStatus !== 200) {
        return outputBucketCheck
      }

      // 4. Duration limits. Both are per-env, resolved and clamped against the daemon's
      //    serviceOnDemand bounds at engine start; the daemon values are the fallback for an
      //    env built without them.
      const maxDuration = env.maxServiceDuration ?? engine.getMaxServiceDuration()
      if (task.duration > maxDuration)
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(
            `Duration ${task.duration}s exceeds maximum ${maxDuration}s`
          )
        )
      // Reject rather than silently round up: below the floor the service would be billed for
      // time it is not granted, and the caller would never learn why it cost what it did.
      const minDuration =
        env.minServiceDuration ??
        Math.max(env.minJobDuration ?? 0, engine.getMinServiceDuration())
      if (task.duration < minDuration)
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(
            `Duration ${task.duration}s is below minimum ${minDuration}s`
          )
        )

      // 5. Resolve resources (fill cpu/ram/disk defaults the same way compute jobs do)
      let resources
      try {
        resources = await engine.checkAndFillMissingResources(
          task.resources ?? [],
          env,
          false
        )
        await engine.checkIfResourcesAreAvailable(
          resources,
          env,
          false,
          await engine.getComputeEnvironments()
        )
      } catch (e: any) {
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(e?.message || String(e))
        )
      }
      // The disk check only runs for a positive disk amount, and an omitted one fills to the
      // env min (0 by default), so a service without one would never be checked.
      if (
        env.resources?.some((r) => r.id === 'disk') &&
        !((resources.find((r) => r.id === 'disk')?.amount ?? 0) > 0)
      )
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage('A service needs a disk amount greater than 0')
        )

      // 5b. Resolve the port spec (ports supersedes exposedPorts). For any PINNED host port do
      //     a best-effort pre-check (range + currently free) so an obviously-unavailable port is
      //     a fast 400 rather than an async failure. This is NOT authoritative: the charge-safe
      //     reservation happens in the engine before the escrow lock (processServiceStart).
      const { exposedPorts: normExposedPorts, requestedHostPorts } = normalizePortSpec(
        task.ports,
        task.exposedPorts
      )
      const tlsError = validateSecureTls(task.secureTls, normExposedPorts)
      if (tlsError)
        return buildInvalidParametersResponse(buildInvalidRequestMessage(tlsError))
      if (requestedHostPorts) {
        const range =
          engine.getC2DConfig().connection?.serviceOnDemand?.hostPortRange ??
          DEFAULT_SERVICE_HOST_PORT_RANGE
        for (const hp of Object.values(requestedHostPorts)) {
          if (!portInRange(hp, range))
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Requested host port ${hp} is outside the allowed range ${range[0]}–${range[1]}`
              )
            )
          if (!(await isHostPortFree(hp)))
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(`Requested host port ${hp} is not free`)
            )
        }
      }

      // 6. Server-side cost (used to size the escrow lock the background loop will create).
      const cost = engine.calculateResourcesCost(
        resources,
        env,
        task.payment.chainId,
        task.payment.token,
        task.duration,
        // Services bill against their own floor, never the compute-job one.
        minDuration
      )
      if (cost === null)
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(
            `No pricing configured for token ${task.payment.token} on chain ${task.payment.chainId}`
          )
        )

      // Resolve the user-supplied subsidy providers (if any) for the payment chain BEFORE the
      // funds pre-check, so a sponsored request can skip it. Snapshot the EFFECTIVE list (the
      // explicit user list, else the node's configured list for this chain) and persist it on the
      // job, so the background lock and the later claim settle from the exact same provider set
      // instead of each re-reading config. `??` (not `||`) so an explicit `[]` survives.
      const subsidyResolution = resolveUserSubsidyProviders(
        task.subsidyProviders,
        task.payment.chainId,
        node.getConfig()
      )
      if (!subsidyResolution.valid) {
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(subsidyResolution.reason)
        )
      }
      const effectiveSubsidy =
        subsidyResolution.resolved ??
        node.getConfig().subsidyProviders?.[String(task.payment.chainId)] ??
        []
      // Image gate (SUBSIDY_PROVIDER_ALLOWED_IMAGES): a listed subsidy address only applies to a
      // service running an allowed image with NO custom entrypoint OR cmd (overriding either can
      // run arbitrary code inside a trusted image → not the trusted workload → no subsidy). The
      // kept list drives both the sponsored funds pre-check below and the persisted/claim snapshot;
      // the dropped list is recorded for observability. Unset/`{}` config → no gating.
      const { kept: effectiveSubsidyKept, dropped: droppedSubsidy } =
        filterSubsidyByAllowedImages(
          effectiveSubsidy,
          {
            image: task.image,
            tag: task.tag,
            checksum: task.checksum,
            dockerfile: task.dockerfile
          },
          isNonEmpty(task.dockerEntrypoint) || isNonEmpty(task.dockerCmd),
          node.getConfig().subsidyProviderAllowedImages
        )
      const isSponsored = effectiveSubsidyKept.length > 0

      // 6b. Fail fast when the consumer's escrow visibly can't cover the cost, instead
      // of returning a serviceId doomed to fail asynchronously at the Locking step.
      // Best-effort UX only: balances can change before the background createLock runs,
      // so the authoritative check stays in the pipeline — and an RPC hiccup here must
      // not block starts (the pipeline check will catch a genuine shortfall anyway).
      // Skipped for a sponsored request: a (partly) sponsored lock only needs the payer to
      // cover the unsponsored portion — a fully-sponsored user may hold 0 — so this mirrors
      // the createLock stopgap and lets zero-deposit Service-on-Demand through.
      if (!isSponsored) {
        try {
          const [availableWei, costWei] = await Promise.all([
            engine.escrow.getUserAvailableFunds(
              task.payment.chainId,
              task.consumerAddress,
              task.payment.token
            ),
            engine.escrow.getPaymentAmountInWei(
              cost,
              task.payment.chainId,
              task.payment.token
            )
          ])
          if (BigInt(availableWei.toString()) < BigInt(costWei.toString())) {
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Insufficient escrow funds for token ${task.payment.token} on chain ` +
                  `${task.payment.chainId}: available ${availableWei}, required ${costWei} ` +
                  `wei — deposit and authorize escrow funds before starting the service`
              )
            )
          }
        } catch (e: any) {
          CORE_LOGGER.debug(
            `SERVICE_START: escrow funds pre-check skipped (${e.message}) — the background Locking step will verify`
          )
        }
      }

      const serviceId = generateUniqueID({
        owner: task.consumerAddress,
        environment: task.environment,
        image: task.image,
        duration: task.duration,
        nonce: task.nonce
      })

      // Escrow tx hashes are filled in later by the background pipeline (locking → payment).
      const payment: Payment = {
        chainId: task.payment.chainId,
        token: task.payment.token,
        lockTx: '',
        claimTx: '',
        cancelTx: '',
        cost,
        subsidyProviders: effectiveSubsidyKept,
        // Only when the gate removed something, so unconfigured nodes keep the pre-feature shape.
        ...(droppedSubsidy.length ? { droppedSubsidies: droppedSubsidy } : {})
      }

      // 7. Persist the Starting record and return immediately with the serviceId. The
      //    engine's background loop (processServiceStart) then performs escrow lock → image
      //    pull/build → claim/cancel → container start. Clients poll SERVICE_GET_STATUS to
      //    watch the service progress to Running (or a *Failed / Error terminal status).
      const job = await engine.createServiceJob(
        task.environment,
        task.image,
        task.tag,
        task.checksum,
        task.dockerfile,
        task.additionalDockerFiles,
        task.dockerCmd,
        task.dockerEntrypoint,
        normExposedPorts,
        resources,
        task.duration,
        task.consumerAddress,
        payment,
        serviceId,
        task.userData,
        task.metadata,
        task.outputBucketId,
        requestedHostPorts,
        task.secureTls,
        task.buckets
      )

      CORE_LOGGER.info(
        `Service ${job.serviceId} started: env=${task.environment} owner=${task.consumerAddress}`
      )
      return {
        stream: Readable.from(JSON.stringify([toPublicServiceJob(job)])),
        status: { httpStatus: 200 }
      }
    } catch (error: any) {
      CORE_LOGGER.error(
        `ServiceStart failed (env=${task.environment}, owner=${task.consumerAddress}): ${error.message}`
      )
      return { stream: null, status: { httpStatus: 500, error: error.message } }
    }
  }
}
