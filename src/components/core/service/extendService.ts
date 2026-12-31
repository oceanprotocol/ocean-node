import { Readable } from 'stream'
import { P2PCommandResponse } from '../../../@types/index.js'
import { ServiceExtendCommand } from '../../../@types/commands.js'
import { CommandHandler } from '../handler/handler.js'
import {
  ValidateParams,
  validateCommandParameters,
  buildInvalidParametersResponse,
  buildInvalidRequestMessage
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { JobType, ZERO_PAYMENT_TX, isZeroPaymentTx } from '../../../utils/constants.js'
import type { ComputeEnvironment } from '../../../@types/C2D/C2D.js'
import { ServiceStatusNumber } from '../../../@types/C2D/ServiceOnDemand.js'
import { validateAccess } from '../compute/startCompute.js'
import { validateBucketMounts } from '../compute/utils.js'
import { findServiceJobAndEngine, toPublicServiceJob } from './utils.js'
import {
  filterSubsidyByAllowedImages,
  isNonEmpty,
  resolveUserSubsidyProviders
} from '../utils/subsidyProviders.js'
import { maintenanceGuard } from '../utils/maintenance.js'

export class ServiceExtendHandler extends CommandHandler {
  validate(command: ServiceExtendCommand): ValidateParams {
    const commandValidation = validateCommandParameters(command, [
      'consumerAddress',
      'serviceId',
      'additionalDuration',
      'payment'
    ])
    if (commandValidation.valid) {
      if (parseInt(String(command.additionalDuration)) <= 0)
        return buildInvalidRequestMessage('Invalid additionalDuration')
    }
    return commandValidation
  }

  async handle(task: ServiceExtendCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    // Maintenance (drain) gate — an extend is new commitment (another lock+claim), so reject
    // it while draining, before any auth/escrow work.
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

    const engines = this.getOceanNode().getC2DEngines()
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

    // Resolve the environment the service actually runs on. This MUST exist: both the
    // access gate and pricing key off it. A missing env would otherwise let validateAccess
    // auto-allow (undefined access → true) and pricing fall back to an unrelated env.
    const runEnv: ComputeEnvironment | undefined = (
      await engine.getComputeEnvironments()
    ).find((e) => e.id === job!.environment)
    if (!runEnv)
      return buildInvalidParametersResponse(
        buildInvalidRequestMessage(`Service environment "${job.environment}" not found`)
      )

    // Access-list gate (mirrors paid compute → 403). Re-checked here because access
    // lists are mutable and extending prolongs use of the restricted environment.
    const accessGranted = await validateAccess(
      task.consumerAddress,
      runEnv.access,
      this.getOceanNode()
    )
    if (!accessGranted)
      return { stream: null, status: { httpStatus: 403, error: 'Access denied' } }

    // Output-bucket gate, same check as SERVICE_START. Re-checked for the same reason: the
    // owner can lose the bucket after the start (bucket sharing turned off, removed from its
    // access list, bucket deleted), and extending would prolong a mount they may no longer
    // use. The service keeps running until expiresAt. Checked before any escrow operation, so
    // a refusal costs nothing. No-op for a service without a bucket.
    // Re-validate the output bucket AND the user-declared buckets[] the service mounts, for
    // the same reason: the owner may have lost access since start. Restart already re-checks
    // (serviceBucketMounts asserts ACL), so extend is the remaining path that must re-gate.
    const outputBucketCheck = await validateBucketMounts(
      this.getOceanNode(),
      job.buckets,
      job.outputBucketId,
      '',
      task.consumerAddress
    )
    if (outputBucketCheck.status.httpStatus !== 200) return outputBucketCheck

    // Everything from the state check to the final write runs under the per-service
    // lifecycle lock: extend is a read-mutate-write of the job row, and without the lock
    // its final updateServiceJob could overwrite a concurrent stop/restart/Expired state
    // (and the expiry sweep could tear the service down between our payment and write).
    // The lock is taken BEFORE any escrow operation, so a busy lock costs nothing.
    try {
      return await engine.runExclusive(
        task.serviceId,
        async (): Promise<P2PCommandResponse> => {
          // Re-read under the lock — every other mutator holds the same lock, so this
          // snapshot cannot go stale before our write.
          const [freshJob] = await engine.db.getServiceJob(
            task.serviceId,
            task.consumerAddress
          )
          if (!freshJob)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage('Service job not found: ' + task.serviceId)
            )

          // Payment-phase check — Locking and Claiming are the start's own escrow phases:
          // funds are locked but not yet settled. Charging a second, independent
          // lock+claim for the same service while that is in flight risks tangling the two
          // escrow flows (and the start may still cancel its lock and fail), so extension
          // must wait until the start has settled into a stable state.
          if (
            freshJob.status === ServiceStatusNumber.Locking ||
            freshJob.status === ServiceStatusNumber.Claiming
          )
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Cannot extend service ${task.serviceId} while its payment is in progress (state "${freshJob.statusText}") — retry once the service has started`
              )
            )

          // Expiry check — every remaining state can be extended except an expired one:
          // once the service's window is over there is nothing left to prolong (a new
          // start is required). The others still have a live/pending job row whose
          // expiresAt is meaningful. A passed expiresAt counts as expired even when the
          // status still says otherwise: the expiry sweep runs on a cron, so there is
          // always a window in which a de-facto expired job has not been relabelled yet.
          const remainingSeconds = Math.floor((freshJob.expiresAt - Date.now()) / 1000)
          if (freshJob.status === ServiceStatusNumber.Expired || remainingSeconds <= 0)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Cannot extend service ${task.serviceId}: it has expired (state "${freshJob.statusText}", expiresAt ${freshJob.expiresAt}). Expired services cannot be extended.`
              )
            )

          // Extension must not push the remaining window beyond the cap of the env the
          // service actually runs on (already clamped to the daemon ceiling at engine start).
          const maxDuration = runEnv.maxServiceDuration ?? engine.getMaxServiceDuration()
          const newTotalDuration = remainingSeconds + task.additionalDuration
          if (newTotalDuration > maxDuration)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Extension would result in ${newTotalDuration}s remaining, exceeding maximum ${maxDuration}s`
              )
            )

          // Reject a top-up below the floor rather than rounding its price up to it. Billing a
          // 100s extension as 600s on a 600s-floor env would let ten such top-ups add 1000s of
          // runtime while charging for 6000s; the floor is a minimum purchase, so it gates what
          // may be bought instead of silently inflating what a smaller purchase costs. Same rule
          // and same message shape as SERVICE_START.
          const minDuration =
            runEnv.minServiceDuration ??
            Math.max(runEnv.minJobDuration ?? 0, engine.getMinServiceDuration())
          if (task.additionalDuration < minDuration)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Additional duration ${task.additionalDuration}s is below minimum ${minDuration}s`
              )
            )
          // Re-check bucket access on the FRESH job under the lock. The outer validateBucketMounts
          // ran before the lifecycle lock, so the owner could have revoked access (sharing off,
          // removed from the access list, bucket deleted) in between. Access lists govern the whole
          // service lifecycle — a revoked consumer must not keep a service alive by extending it —
          // and this runs before any escrow operation, so a refusal costs nothing.
          const freshBucketCheck = await validateBucketMounts(
            this.getOceanNode(),
            freshJob.buckets,
            freshJob.outputBucketId,
            '',
            task.consumerAddress
          )
          if (freshBucketCheck.status.httpStatus !== 200) return freshBucketCheck

          // Cost — same price formula as the start, priced off the env the service runs
          // on. No fallback: pricing must use runEnv (resolved above);
          // calculateResourcesCost returns null if that env has no pricing for the token.
          const costExtend = engine.calculateResourcesCost(
            freshJob.resources.map((r) => ({ id: r.id, amount: r.amount })),
            runEnv,
            task.payment.chainId,
            task.payment.token,
            task.additionalDuration,
            // Guarded above to be >= minDuration, so this never rounds the price up; it is passed
            // to keep a service off the compute-job floor (minJobDuration), which may be higher.
            minDuration
          )
          if (costExtend === null)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `No pricing configured for token ${task.payment.token} on chain ${task.payment.chainId}`
              )
            )

          // Resolve the user-supplied subsidy providers (if any) for the payment chain, enforcing
          // the node's whitelist filter when enabled. The extend claim is synchronous, so the
          // resolved value is passed straight to claimLock below rather than persisted.
          const subsidyResolution = resolveUserSubsidyProviders(
            task.subsidyProviders,
            task.payment.chainId,
            this.getOceanNode().getConfig()
          )
          if (!subsidyResolution.valid)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(subsidyResolution.reason)
            )

          // Materialize the EFFECTIVE subsidy list (explicit user list, else node config for this
          // chain) so the image gate can filter it, then pass the kept list EXPLICITLY to
          // createLock/claimLock below (extend's claim is synchronous, so a request-time snapshot
          // is safe — it settles moments later). `??` so an explicit `[]` survives. Escrow treats
          // an explicit `[]` as "no providers", matching the old `resolved ?? null` fallback when
          // node config is empty. Gate on the service's RUNNING spec (freshJob.image/tag/checksum +
          // its stored entrypoint/cmd); unset/`{}` config → kept === effective (no gating).
          const config = this.getOceanNode().getConfig()
          const effectiveSubsidy =
            subsidyResolution.resolved ??
            config.subsidyProviders?.[String(task.payment.chainId)] ??
            []
          const { kept: effectiveSubsidyKept, dropped: droppedSubsidy } =
            filterSubsidyByAllowedImages(
              effectiveSubsidy,
              {
                image: freshJob.image,
                tag: freshJob.tag,
                checksum: freshJob.checksum,
                dockerfile: freshJob.dockerfile
              },
              isNonEmpty(freshJob.dockerEntrypoint) || isNonEmpty(freshJob.dockerCmd),
              config.subsidyProviderAllowedImages
            )

          // An extendPayments entry with a lockTx but neither claimTx nor cancelTx is an
          // UNRESOLVED intent from a previous crash (see below — the intent is persisted
          // before claiming). Resolve it before charging again: try to cancel (refund)
          // the old lock; if that fails the lock was most likely already claimed and a
          // human must reconcile — reject rather than risk a double charge.
          const unresolved = (freshJob.extendPayments ?? []).find(
            (p) => p.lockTx && !p.claimTx && !p.cancelTx
          )
          if (unresolved && isZeroPaymentTx(unresolved.lockTx)) {
            // The unresolved intent's lock was the 0xempty sentinel — no on-chain lock was ever
            // created, so there is nothing to refund. Resolve it directly instead of attempting
            // (and failing) an on-chain cancel, which would otherwise 409 this service's extends
            // forever. Equivalent to a refunded lock: cancelTx = sentinel.
            unresolved.cancelTx = ZERO_PAYMENT_TX
            await engine.db.updateServiceJob(freshJob)
            CORE_LOGGER.info(
              `Service ${task.serviceId}: resolved unresolved zero-cost extension intent (lock ${unresolved.lockTx}) with the ${ZERO_PAYMENT_TX} sentinel — no on-chain refund needed`
            )
          } else if (unresolved) {
            try {
              const cancelTx = await engine.escrow.cancelExpiredLock(
                unresolved.chainId,
                task.serviceId,
                unresolved.token,
                task.consumerAddress
              )
              if (!cancelTx) throw new Error('cancelExpiredLock returned no tx')
              unresolved.cancelTx = cancelTx
              await engine.db.updateServiceJob(freshJob)
              CORE_LOGGER.info(
                `Service ${task.serviceId}: cancelExpiredLock tx ${cancelTx} for unresolved extension lock ${unresolved.lockTx} (chain ${unresolved.chainId})`
              )
            } catch (e: any) {
              CORE_LOGGER.error(
                `Service ${task.serviceId}: unresolved extension intent (lock ${unresolved.lockTx}) could not be refunded: ${e.message}`
              )
              return {
                stream: null,
                status: {
                  httpStatus: 409,
                  error: `A previous extension of this service is unresolved (lock ${unresolved.lockTx}) and could not be auto-refunded — retry later or contact the node operator`
                }
              }
            }
          }

          // Re-check expiry immediately before charging. The expiry gate above ran before the
          // bucket-ACL re-validation and the unresolved-intent refund (both async, and
          // cancelExpiredLock is an on-chain call that can take seconds), so wall-clock may have
          // crossed expiresAt since. The lifecycle lock stops a concurrent teardown but does NOT
          // add time — opening a new escrow lock for a window that already elapsed would bill for
          // runtime the service cannot deliver. Nothing is charged yet, so refusing here is free.
          // (status cannot be Expired here — the gate above already returned on it; only
          // wall-clock may have advanced past expiresAt since, which this re-measures.)
          if (Math.floor((freshJob.expiresAt - Date.now()) / 1000) <= 0)
            return buildInvalidParametersResponse(
              buildInvalidRequestMessage(
                `Cannot extend service ${task.serviceId}: it expired while the extension was being prepared (expiresAt ${freshJob.expiresAt}). Expired services cannot be extended.`
              )
            )

          // Escrow lock + immediate claim
          let lockTx: string | null
          try {
            lockTx = await engine.escrow.createLock(
              task.payment.chainId,
              task.serviceId,
              task.payment.token,
              task.consumerAddress,
              costExtend,
              engine.escrow.getMinLockTime(task.additionalDuration),
              JobType.SERVICE,
              // Same (image-gated) subsidy-provider list the in-scope claimLock uses below — lock
              // & claim must agree on the sponsoring providers.
              effectiveSubsidyKept
            )
          } catch (e: any) {
            CORE_LOGGER.error(
              `Service ${task.serviceId} extend createLock failed (chain ${task.payment.chainId}): ${e.message}`
            )
            return { stream: null, status: { httpStatus: 402, error: e.message } }
          }
          if (!lockTx)
            return {
              stream: null,
              status: { httpStatus: 402, error: 'Escrow lock failed for extend' }
            }

          // Wait for the lock tx to be mined before claiming (same-signer back-to-back txs).
          try {
            await engine.escrow.waitForTransaction(task.payment.chainId, lockTx)
          } catch (e: any) {
            CORE_LOGGER.error(
              `Service ${task.serviceId} extend lock ${lockTx} not confirmed on chain ${task.payment.chainId}: ${e.message}`
            )
            await engine.escrow
              .cancelExpiredLock(
                task.payment.chainId,
                task.serviceId,
                task.payment.token,
                task.consumerAddress
              )
              .catch((err) =>
                CORE_LOGGER.error(
                  `Service ${task.serviceId}: cancelExpiredLock failed for lock ${lockTx} (chain ${task.payment.chainId}): ${err.message}`
                )
              )
            return {
              stream: null,
              status: {
                httpStatus: 402,
                error: 'Escrow lock not confirmed — lock cancelled'
              }
            }
          }

          // Persist the extension INTENT (lockTx recorded, claim pending) BEFORE
          // claiming: a crash between claim and the final write is then auditable — the
          // consumer's money can never be taken without a durable record of why — and a
          // retry finds the intent (unresolved branch above) instead of charging twice.
          // The intent records BOTH the applied subsidy providers (`effectiveSubsidyKept`) and the
          // gate-dropped ones. The claim below is synchronous (it uses the in-scope
          // `effectiveSubsidyKept`), so the applied list is not needed for *this* settlement — but
          // persisting it is what lets SERVICE_RESTART's image gate see extension sponsors: a
          // service can start UNSUBSIDIZED and later be extended WITH subsidy, and a restart runs on
          // that extended (subsidized) window, so the restart gate unions these in. Both are written
          // only when non-empty, so an unconfigured node keeps the pre-feature intent shape.
          const intent = {
            chainId: task.payment.chainId,
            token: task.payment.token,
            lockTx,
            claimTx: '',
            cancelTx: '',
            cost: costExtend,
            ...(effectiveSubsidyKept.length
              ? { subsidyProviders: effectiveSubsidyKept }
              : {}),
            ...(droppedSubsidy.length ? { droppedSubsidies: droppedSubsidy } : {})
          }
          freshJob.extendPayments = [...(freshJob.extendPayments ?? []), intent]
          try {
            await engine.db.updateServiceJob(freshJob)
          } catch (persistErr: any) {
            // The lock is mined but we could NOT make it durable — without a record, the
            // unresolved-intent recovery would never find it. Compensate: refund the
            // lock now. If even that fails, funds are stranded on-chain → 409 so a
            // human reconciles; nothing was claimed either way.
            CORE_LOGGER.error(
              `Service extend: intent persistence failed (${persistErr.message}) — refunding lock ${lockTx}`
            )
            freshJob.extendPayments = freshJob.extendPayments.filter((p) => p !== intent)
            // A zero-cost extension's lock is the 0xempty sentinel — nothing was locked on-chain,
            // so there is nothing to refund. Treat it as already-refunded rather than attempting a
            // doomed on-chain cancel that would 409.
            const cancelTx = isZeroPaymentTx(lockTx)
              ? ZERO_PAYMENT_TX
              : await engine.escrow
                  .cancelExpiredLock(
                    task.payment.chainId,
                    task.serviceId,
                    task.payment.token,
                    task.consumerAddress
                  )
                  .catch((e): string | null => {
                    CORE_LOGGER.error(
                      `Service ${task.serviceId}: cancelExpiredLock failed for lock ${lockTx} (chain ${task.payment.chainId}): ${e.message}`
                    )
                    return null
                  })
            if (!cancelTx)
              return {
                stream: null,
                status: {
                  httpStatus: 409,
                  error: `Extension aborted: the payment intent could not be persisted AND the escrow lock ${lockTx} could not be refunded — contact the node operator`
                }
              }
            return {
              stream: null,
              status: {
                httpStatus: 402,
                error:
                  'Extension aborted before charging: the payment intent could not be persisted — the escrow lock was refunded'
              }
            }
          }

          let claimTx: string | null
          let claimThrew = false
          try {
            claimTx = await engine.escrow.claimLock(
              task.payment.chainId,
              task.serviceId,
              task.payment.token,
              task.consumerAddress,
              costExtend,
              `service-extend:${task.serviceId}`,
              JobType.SERVICE,
              effectiveSubsidyKept,
              lockTx
            )
          } catch (e: any) {
            claimTx = null
            claimThrew = true
            CORE_LOGGER.error(
              `Service ${task.serviceId} extend claimLock failed for lock ${lockTx} (chain ${task.payment.chainId}): ${e.message}`
            )
          }
          if (!claimTx) {
            if (!claimThrew) {
              CORE_LOGGER.error(
                `Service ${task.serviceId}: claimLock returned no tx for lock ${lockTx} (chain ${task.payment.chainId})`
              )
            }
            const cancelTx = await engine.escrow
              .cancelExpiredLock(
                task.payment.chainId,
                task.serviceId,
                task.payment.token,
                task.consumerAddress
              )
              .catch((e): string | null => {
                CORE_LOGGER.error(
                  `Service ${task.serviceId}: cancelExpiredLock failed for lock ${lockTx} (chain ${task.payment.chainId}): ${e.message}`
                )
                return null
              })
            // close the intent (refunded) — or leave it unresolved for the next attempt
            if (cancelTx) {
              intent.cancelTx = cancelTx
              await engine.db.updateServiceJob(freshJob)
            }
            return {
              stream: null,
              status: { httpStatus: 402, error: 'Escrow claim failed — lock cancelled' }
            }
          }

          // Payment successful — finalize the intent and push expiresAt forward
          intent.claimTx = claimTx
          freshJob.expiresAt += task.additionalDuration * 1000
          freshJob.duration += task.additionalDuration
          await engine.db.updateServiceJob(freshJob)

          CORE_LOGGER.info(
            `Service ${task.serviceId} extended by ${task.additionalDuration}s (expires ${new Date(freshJob.expiresAt).toISOString()}, claimTx=${claimTx})`
          )
          return {
            stream: Readable.from(JSON.stringify([toPublicServiceJob(freshJob)])),
            status: { httpStatus: 200 }
          }
        }
      )
    } catch (error: any) {
      // Lifecycle lock busy (a stop/restart/expiry owns the service) or engine stopped —
      // nothing was charged yet, the client simply retries shortly.
      CORE_LOGGER.error(`ServiceExtend ${task.serviceId} rejected: ${error.message}`)
      return { stream: null, status: { httpStatus: 400, error: error.message } }
    }
  }
}
