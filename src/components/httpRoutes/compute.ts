import express from 'express'
import {
  ComputeGetEnvironmentsHandler,
  PaidComputeStartHandler,
  FreeComputeStartHandler,
  ComputeStopHandler,
  ComputeGetStatusHandler,
  ComputeGetResultHandler,
  ComputeInitializeHandler,
  ComputeGetStreamableLogsHandler
} from '../core/compute/index.js'
import type {
  ComputeAlgorithm,
  ComputeAsset,
  ComputeResourceRequest
} from '../../@types/C2D/C2D.js'
import type {
  PaidComputeStartCommand,
  ComputePayment,
  FreeComputeStartCommand,
  ComputeStopCommand,
  ComputeGetResultCommand,
  ComputeGetStatusCommand,
  ComputeGetStreamableLogsCommand,
  ServiceGetTemplatesCommand,
  ServiceStartCommand,
  ServiceStopCommand,
  ServiceExtendCommand,
  ServiceRestartCommand,
  ServiceGetStatusCommand,
  GetServicesCommand,
  ServiceGetStreamableLogsCommand,
  ServiceGetResultCommand,
  ServicePortRequest
} from '../../@types/commands.js'
import {
  ServiceGetTemplatesHandler,
  ServiceStartHandler,
  ServiceStopHandler,
  ServiceExtendHandler,
  ServiceRestartHandler,
  ServiceGetStatusHandler,
  GetServicesHandler,
  ServiceGetStreamableLogsHandler,
  ServiceGetResultHandler
} from '../core/service/index.js'

import {
  streamToObject,
  streamToString,
  sanitizeLogValue,
  resolveDownloadOffset
} from '../../utils/util.js'
import { PROTOCOL_COMMANDS, SERVICES_API_BASE_PATH } from '../../utils/constants.js'
import { Readable, pipeline } from 'stream'
import { HTTP_LOGGER } from '../../utils/logging/common.js'
import { errorSummary } from '../../utils/logging/redact.js'
import type { P2PStatusResponse } from '../../@types/OceanNode.js'

export const computeRoutes = express.Router()

// a handler that answered non-200 has no stream, so reading it throws: log the handler's
// status instead (4xx = client-caused, debug)
function logRouteError(route: string, error: unknown, status?: P2PStatusResponse) {
  if (status && status.httpStatus !== 200) {
    HTTP_LOGGER.logByStatus(
      status.httpStatus,
      `${route} failed (${status.httpStatus}): ${status.error}`
    )
    return
  }
  HTTP_LOGGER.error(`${route} failed: ${errorSummary(error)}`)
}

// Send a handler's non-200 status to the HTTP client. When the handler set a machine-readable
// `code` (e.g. MAINTENANCE_MODE), emit `{ error, code }` so clients can discriminate on it;
// otherwise keep the legacy shape (the bare error string) for backwards compatibility.
function sendCommandError(res: express.Response, status?: P2PStatusResponse): void {
  const httpStatus = status?.httpStatus || 500
  if (status?.code) {
    res.status(httpStatus).json({ error: status.error, code: status.code })
  } else {
    res.status(httpStatus).json(status?.error)
  }
}

computeRoutes.get(`${SERVICES_API_BASE_PATH}/computeEnvironments`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `computeEnvironments request: chainId=${sanitizeLogValue(req.query.chainId ?? '-')} node=${sanitizeLogValue(req.query.node ?? '-')}`
    )
    const getEnvironmentsTask = {
      command: PROTOCOL_COMMANDS.COMPUTE_GET_ENVIRONMENTS,
      chainId: parseInt(req.query.chainId as string) || null,
      node: (req.query.node as string) || null,
      caller: req.caller
    }
    const response = await new ComputeGetEnvironmentsHandler(req.oceanNode).handle(
      getEnvironmentsTask
    ) // get compute environments
    // a non-200 answer has no stream: return the handler's status and error
    if (response?.status?.httpStatus === 200) {
      const computeEnvironments = await streamToObject(response.stream as Readable)
      // always return the array, even if it's empty
      res.json(computeEnvironments)
    } else {
      logRouteError('computeEnvironments', null, response?.status)
      res.status(response?.status?.httpStatus || 500).json(response?.status?.error)
    }
  } catch (error) {
    logRouteError('computeEnvironments', error)
    res.status(500).send('Internal Server Error')
  }
})

// start compute
computeRoutes.post(`${SERVICES_API_BASE_PATH}/compute`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `computeStart request: consumer=${sanitizeLogValue(req.body?.consumerAddress)} env=${sanitizeLogValue(req.body?.environment)}`
    )

    const startComputeTask: PaidComputeStartCommand = {
      command: PROTOCOL_COMMANDS.COMPUTE_START,
      node: (req.body.node as string) || null,
      consumerAddress: (req.body.consumerAddress as string) || null,
      signature: (req.body.signature as string) || null,
      nonce: (req.body.nonce as string) || null,
      environment: (req.body.environment as string) || null,
      maxJobDuration: (req.body.maxJobDuration as number) || null,
      algorithm: (req.body.algorithm as ComputeAlgorithm) || null,
      datasets: (req.body.datasets as unknown as ComputeAsset[]) || null,
      payment: (req.body.payment as unknown as ComputePayment) || null,
      resources: (req.body.resources as unknown as ComputeResourceRequest[]) || null,
      policyServer: (req.body.policyServer as any) || null,
      metadata: req.body.metadata || null,
      authorization: req.headers?.authorization,
      additionalViewers: (req.body.additionalViewers as unknown as string[]) || null,
      queueMaxWaitTime: req.body.queueMaxWaitTime || 0,
      caller: req.caller,
      encryptedDockerRegistryAuth:
        (req.body.encryptedDockerRegistryAuth as string) || null,
      // Tri-state preserved: undefined (absent) = use node config, [] = no providers, array = use
      // exactly these. Passing the raw value through keeps the absent-vs-empty distinction.
      subsidyProviders: req.body.subsidyProviders as string[] | undefined
    }
    if (req.body.output) {
      startComputeTask.output = req.body.output
    }
    if (req.body.outputBucketId) {
      startComputeTask.outputBucketId = req.body.outputBucketId
    }
    // Pass buckets through as-is (no coercion): a malformed value must reach
    // validateBucketMounts and return 400, not be silently dropped.
    if (req.body.buckets !== undefined) {
      startComputeTask.buckets = req.body.buckets
    }

    const response = await new PaidComputeStartHandler(req.oceanNode).handle(
      startComputeTask
    )
    if (response?.status?.httpStatus === 200) {
      const jobs = await streamToObject(response.stream as Readable)
      res.status(200).json(jobs)
    } else {
      logRouteError('computeStart', null, response?.status)
      sendCommandError(res, response?.status)
    }
  } catch (error) {
    logRouteError('computeStart', error)
    res.status(500).send('Internal Server Error')
  }
})

// free compute
computeRoutes.post(`${SERVICES_API_BASE_PATH}/freeCompute`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `freeCompute request: consumer=${sanitizeLogValue(req.body?.consumerAddress)} env=${sanitizeLogValue(req.body?.environment)}`
    )
    const startComputeTask: FreeComputeStartCommand = {
      command: PROTOCOL_COMMANDS.FREE_COMPUTE_START,
      node: (req.body.node as string) || null,
      consumerAddress: (req.body.consumerAddress as string) || null,
      signature: (req.body.signature as string) || null,
      nonce: (req.body.nonce as string) || null,
      environment: (req.body.environment as string) || null,
      algorithm: (req.body.algorithm as ComputeAlgorithm) || null,
      datasets: (req.body.datasets as unknown as ComputeAsset[]) || null,
      resources: (req.body.resources as unknown as ComputeResourceRequest[]) || null,
      maxJobDuration: req.body.maxJobDuration || null,
      policyServer: (req.body.policyServer as any) || null,
      metadata: req.body.metadata || null,
      authorization: req.headers?.authorization,
      additionalViewers: (req.body.additionalViewers as unknown as string[]) || null,
      queueMaxWaitTime: req.body.queueMaxWaitTime || 0,
      caller: req.caller,
      encryptedDockerRegistryAuth:
        (req.body.encryptedDockerRegistryAuth as string) || null
    }
    if (req.body.output) {
      startComputeTask.output = req.body.output
    }
    if (req.body.outputBucketId) {
      startComputeTask.outputBucketId = req.body.outputBucketId
    }
    if (req.body.buckets !== undefined) {
      startComputeTask.buckets = req.body.buckets
    }

    const response = await new FreeComputeStartHandler(req.oceanNode).handle(
      startComputeTask
    )
    if (response?.status?.httpStatus === 200) {
      const jobs = await streamToObject(response.stream as Readable)
      res.status(200).json(jobs)
    } else {
      logRouteError('freeCompute', null, response?.status)
      sendCommandError(res, response?.status)
    }
  } catch (error) {
    logRouteError('freeCompute', error)
    res.status(500).send('Internal Server Error')
  }
})

// stop compute
computeRoutes.put(`${SERVICES_API_BASE_PATH}/compute`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `computeStop request: job=${sanitizeLogValue(req.query.jobId ?? '-')} consumer=${sanitizeLogValue(req.query.consumerAddress)}`
    )

    const stopComputeTask: ComputeStopCommand = {
      command: PROTOCOL_COMMANDS.COMPUTE_STOP,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      signature: (req.query.signature as string) || null,
      nonce: (req.query.nonce as string) || null,
      jobId: (req.query.jobId as string) || null,
      agreementId: (req.query.agreementId as string) || null,
      authorization: req.headers?.authorization || null,
      caller: req.caller
    }
    const response = await new ComputeStopHandler(req.oceanNode).handle(stopComputeTask)
    if (response?.status?.httpStatus === 200) {
      const jobs = await streamToObject(response.stream as Readable)
      res.status(200).json(jobs)
    } else {
      logRouteError('computeStop', null, response?.status)
      res.status(response?.status?.httpStatus || 500).json(response?.status?.error)
    }
  } catch (error) {
    logRouteError('computeStop', error)
    res.status(500).send('Internal Server Error')
  }
})

// get status
computeRoutes.get(`${SERVICES_API_BASE_PATH}/compute`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `computeStatus request: job=${sanitizeLogValue(req.query.jobId ?? '-')} consumer=${sanitizeLogValue(req.query.consumerAddress)}`
    )
    const statusComputeTask: ComputeGetStatusCommand = {
      command: PROTOCOL_COMMANDS.COMPUTE_GET_STATUS,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      jobId: (req.query.jobId as string) || null,
      agreementId: (req.query.agreementId as string) || null,
      // Owner-only runtime metrics, on by default for authenticated owners. Absent means
      // "best-effort" (undefined, not false) — see ComputeGetStatusHandler for the tri-state.
      includeMetrics:
        req.query.includeMetrics === undefined
          ? undefined
          : req.query.includeMetrics === 'true',
      nonce: (req.query.nonce as string) || null,
      signature: (req.query.signature as string) || null,
      authorization: req.headers?.authorization || null,
      caller: req.caller
    }
    const response = await new ComputeGetStatusHandler(req.oceanNode).handle(
      statusComputeTask
    )
    if (response?.status?.httpStatus === 200) {
      const jobs = await streamToObject(response.stream as Readable)
      res.status(200).json(jobs)
    } else {
      logRouteError('computeStatus', null, response?.status)
      res.status(response?.status?.httpStatus || 500).json(response?.status?.error)
    }
  } catch (error) {
    logRouteError('computeStatus', error)
    res.status(500).send('Internal Server Error')
  }
})

// compute results
computeRoutes.get(`${SERVICES_API_BASE_PATH}/computeResult`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `computeResult request: job=${sanitizeLogValue(req.query.jobId)} index=${sanitizeLogValue(req.query.index ?? '-')}`
    )
    // Resume support: a valid `Range: bytes=<offset>-` wins; an explicit but malformed
    // `?offset=` is a 400 (not a silent full download).
    const { offset, error: offsetError } = resolveDownloadOffset(
      req.headers.range,
      req.query.offset
    )
    if (offsetError) {
      res.status(400).send(offsetError)
      return
    }
    const resultComputeTask: ComputeGetResultCommand = {
      command: PROTOCOL_COMMANDS.COMPUTE_GET_RESULT,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      index: req.query.index ? Number(req.query.index) : null, // can't be parseInt() because that excludes index 0
      jobId: (req.query.jobId as string) || null,
      signature: (req.query.signature as string) || null,
      nonce: (req.query.nonce as string) || null,
      offset,
      authorization: req.headers?.authorization,
      caller: req.caller
    }

    const response = await new ComputeGetResultHandler(req.oceanNode).handle(
      resultComputeTask
    )
    if (response.stream) {
      // The handler already set 206 when the result is partial (Content-Range present).
      res.status(response.status.httpStatus)
      if (response.status.headers) {
        res.set(response.status.headers)
      }
      const sourceStream = response.stream as Readable
      // pipe() does not forward source errors: guard a mid-flight read error (e.g. the output
      // file is removed/truncated after stat) so it can't crash the process, and tear the
      // source down if the client disconnects, to avoid leaking the file handle.
      sourceStream.on('error', (err) => {
        HTTP_LOGGER.error(`computeResult stream error: ${errorSummary(err)}`)
        if (!res.headersSent) {
          res.removeHeader('Content-Range')
          res.status(500).send('Internal Server Error')
        } else {
          // Headers (and some body) already went out. For a chunked response (no
          // Content-Length) res.end() would emit the terminating zero-length chunk, which
          // the client reads as a *complete* body — silently handing back a truncated file.
          // Destroy the socket instead so the client sees a premature close and can resume.
          res.destroy(err)
        }
      })
      res.on('close', () => {
        if (!res.writableEnded) {
          sourceStream.destroy()
        }
      })
      sourceStream.pipe(res)
    } else {
      if (response.status.headers) {
        res.set(response.status.headers)
      }
      res.status(response.status.httpStatus).send(response.status.error)
    }
  } catch (error) {
    logRouteError('computeResult', error)
    res.status(500).send('Internal Server Error')
  }
})

// streaming logs
computeRoutes.get(`${SERVICES_API_BASE_PATH}/computeStreamableLogs`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(`computeStreamableLogs request: job=${req.query.jobId}`)

    const resultComputeTask: ComputeGetStreamableLogsCommand = {
      command: PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      jobId: (req.query.jobId as string) || null,
      signature: (req.query.signature as string) || null,
      nonce: (req.query.nonce as string) || null,
      authorization: req.headers?.authorization,
      caller: req.caller
    }

    const response = await new ComputeGetStreamableLogsHandler(req.oceanNode).handle(
      resultComputeTask
    )
    if (response.stream) {
      res.status(response.status.httpStatus)
      res.set(response.status.headers)
      const sourceStream = response.stream as Readable
      // pipe() does not forward source errors: guard a mid-flight read error so it can't
      // crash the process, and tear the source down on client disconnect to avoid leaking
      // the handle. Logs stream chunked (no Content-Length), so a plain res.end() on error
      // would look like a clean, complete body to the client — destroy the socket instead.
      sourceStream.on('error', (err) => {
        HTTP_LOGGER.error(`computeStreamableLogs stream error: ${errorSummary(err)}`)
        if (!res.headersSent) {
          res.status(500).send('Internal Server Error')
        } else {
          res.destroy(err)
        }
      })
      res.on('close', () => {
        if (!res.writableEnded) {
          sourceStream.destroy()
        }
      })
      sourceStream.pipe(res)
    } else {
      const body =
        response.status.error ??
        (response.status.httpStatus === 404 ? 'Job not found or not running' : 'Error')
      res.status(response.status.httpStatus).send(body)
    }
  } catch (error) {
    logRouteError('computeStreamableLogs', error)
    res.status(500).send('Internal Server Error')
  }
})

computeRoutes.post(`${SERVICES_API_BASE_PATH}/initializeCompute`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(
      `initializeCompute request: consumer=${sanitizeLogValue(req.body?.consumerAddress)} datasets=${req.body?.datasets?.length ?? 0}`
    )
    const { body } = req
    if (!body) {
      res.status(400).send('Missing required body')
      return
    }

    body.datasets = body.datasets || []

    if (!body.algorithm) {
      res.status(400).send('Missing algorithm')
      return
    }

    for (const dataset of body.datasets) {
      if (!dataset.documentId) {
        res.status(400).send('Missing dataset did')
        return
      }
    }
    body.command = PROTOCOL_COMMANDS.COMPUTE_INITIALIZE
    // Use the trustworthy request IP as the caller, never a client-supplied body value, so the
    // handler-level rate limiter (keyed on task.caller) cannot be evaded here. Matches the other
    // compute routes and the /directCommand local path.
    body.caller = req.caller
    const result = await new ComputeInitializeHandler(req.oceanNode).handle(body)
    // Branch on the status, NOT on the presence of a stream: a maintenance-mode rejection
    // carries BOTH a 503 status and a stream body, so a `if (result.stream)` here would answer
    // 200 and clients would proceed to pay for an order the node will not run.
    if (result.status.httpStatus === 200) {
      const queryResult = JSON.parse(await streamToString(result.stream as Readable))
      res.json(queryResult)
    } else {
      logRouteError('initializeCompute', null, result.status)
      sendCommandError(res, result.status)
    }
  } catch (error) {
    logRouteError('initializeCompute', error)
    res.status(500).send('Internal Server Error')
  }
})

computeRoutes.delete(`${SERVICES_API_BASE_PATH}/compute`, (req, res) => {
  res.status(404).send('Not yet implemented!')
})

// ── Service on Demand ─────────────────────────────────────────────────

async function runServiceCommand(
  HandlerClass: any,
  task: any,
  res: express.Response
): Promise<void> {
  try {
    const response = await new HandlerClass(res.req.oceanNode).handle(task)
    if (response?.status?.httpStatus === 200) {
      const result = await streamToObject(response.stream as Readable)
      res.status(200).json(result)
    } else {
      logRouteError(task?.command, null, response?.status ?? { httpStatus: 500 })
      sendCommandError(res, response?.status)
    }
  } catch (error) {
    logRouteError(task?.command, error)
    res.status(500).send('Internal Server Error')
  }
}

computeRoutes.get(`${SERVICES_API_BASE_PATH}/serviceTemplates`, async (req, res) => {
  const task: ServiceGetTemplatesCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES,
    chainId: parseInt(req.query.chainId as string) || undefined,
    node: (req.query.node as string) || null,
    caller: req.caller
  }
  await runServiceCommand(ServiceGetTemplatesHandler, task, res)
})

computeRoutes.post(`${SERVICES_API_BASE_PATH}/serviceStart`, async (req, res) => {
  const task: ServiceStartCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_START,
    node: (req.body.node as string) || null,
    consumerAddress: (req.body.consumerAddress as string) || null,
    nonce: (req.body.nonce as string) || null,
    signature: (req.body.signature as string) || null,
    environment: (req.body.environment as string) || null,
    image: (req.body.image as string) || null,
    tag: (req.body.tag as string) || undefined,
    checksum: (req.body.checksum as string) || undefined,
    dockerfile: (req.body.dockerfile as string) || undefined,
    additionalDockerFiles: req.body.additionalDockerFiles || undefined,
    dockerCmd: (req.body.dockerCmd as string[]) || undefined,
    dockerEntrypoint: (req.body.dockerEntrypoint as string[]) || undefined,
    exposedPorts: (req.body.exposedPorts as number[]) || undefined,
    ports: (req.body.ports as ServicePortRequest[]) || undefined,
    resources: (req.body.resources as ComputeResourceRequest[]) || undefined,
    duration: req.body.duration as number,
    userData: (req.body.userData as string) || undefined,
    // Normalize only null/undefined to undefined so malformed values (0/false/'',
    // arrays, non-scalar objects) still reach validation and produce a 400 rather
    // than being silently swallowed by `|| undefined`.
    metadata: req.body.metadata ?? undefined,
    secureTls: req.body.secureTls ?? undefined,
    outputBucketId: (req.body.outputBucketId as string) || undefined,
    // Pass buckets as-is (no coercion) so a malformed value reaches validateBucketMounts (400).
    buckets: req.body.buckets ?? undefined,
    payment: req.body.payment,
    // Tri-state preserved: undefined = use node config, [] = no providers, array = use these.
    subsidyProviders: req.body.subsidyProviders as string[] | undefined,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(ServiceStartHandler, task, res)
})

computeRoutes.post(`${SERVICES_API_BASE_PATH}/serviceStop`, async (req, res) => {
  const task: ServiceStopCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_STOP,
    node: (req.body.node as string) || null,
    consumerAddress: (req.body.consumerAddress as string) || null,
    nonce: (req.body.nonce as string) || null,
    signature: (req.body.signature as string) || null,
    serviceId: (req.body.serviceId as string) || null,
    release: req.body.release,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(ServiceStopHandler, task, res)
})

computeRoutes.post(`${SERVICES_API_BASE_PATH}/serviceExtend`, async (req, res) => {
  const task: ServiceExtendCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_EXTEND,
    node: (req.body.node as string) || null,
    consumerAddress: (req.body.consumerAddress as string) || null,
    nonce: (req.body.nonce as string) || null,
    signature: (req.body.signature as string) || null,
    serviceId: (req.body.serviceId as string) || null,
    additionalDuration: req.body.additionalDuration as number,
    payment: req.body.payment,
    // Tri-state preserved: undefined = use node config, [] = no providers, array = use these.
    subsidyProviders: req.body.subsidyProviders as string[] | undefined,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(ServiceExtendHandler, task, res)
})

computeRoutes.post(`${SERVICES_API_BASE_PATH}/serviceRestart`, async (req, res) => {
  const task: ServiceRestartCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_RESTART,
    node: (req.body.node as string) || null,
    consumerAddress: (req.body.consumerAddress as string) || null,
    nonce: (req.body.nonce as string) || null,
    signature: (req.body.signature as string) || null,
    serviceId: (req.body.serviceId as string) || null,
    image: (req.body.image as string) || undefined,
    tag: (req.body.tag as string) || undefined,
    checksum: (req.body.checksum as string) || undefined,
    dockerfile: (req.body.dockerfile as string) || undefined,
    additionalDockerFiles:
      (req.body.additionalDockerFiles as Record<string, string>) || undefined,
    userData: (req.body.userData as string) || undefined,
    dockerCmd: (req.body.dockerCmd as string[]) || undefined,
    dockerEntrypoint: (req.body.dockerEntrypoint as string[]) || undefined,
    // Normalize only null/undefined to undefined so malformed values still reach
    // validation and produce a 400.
    metadata: req.body.metadata ?? undefined,
    // Restart accepts ONLY `ports` (not the legacy `exposedPorts`) — see ServiceRestartCommand.
    ports: (req.body.ports as ServicePortRequest[]) || undefined,
    secureTls: req.body.secureTls ?? undefined,
    // Normalize only null/undefined to undefined; a malformed value reaches validation (400).
    wipeCache: req.body.wipeCache ?? undefined,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(ServiceRestartHandler, task, res)
})

computeRoutes.get(`${SERVICES_API_BASE_PATH}/serviceStatus`, async (req, res) => {
  const task: ServiceGetStatusCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
    consumerAddress: req.query.consumerAddress as string,
    nonce: req.query.nonce as string,
    signature: req.query.signature as string,
    serviceId: (req.query.serviceId as string) || undefined,
    // On by default (this command is always authenticated + owner-scoped); pass
    // includeMetrics=false to opt out.
    includeMetrics:
      req.query.includeMetrics === undefined
        ? undefined
        : req.query.includeMetrics === 'true',
    node: (req.query.node as string) || null,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(ServiceGetStatusHandler, task, res)
})

// node-wide service listing (any owner). Default: only services currently holding a
// resource reservation; `status` filters to one specific status, `includeAllStatuses`
// returns everything, `fromTimestamp` keeps services created at/after that moment.
computeRoutes.get(`${SERVICES_API_BASE_PATH}/serviceList`, async (req, res) => {
  const task: GetServicesCommand = {
    command: PROTOCOL_COMMANDS.SERVICE_LIST,
    consumerAddress: req.query.consumerAddress as string,
    nonce: req.query.nonce as string,
    signature: req.query.signature as string,
    status: req.query.status !== undefined ? Number(req.query.status) : undefined,
    includeAllStatuses: req.query.includeAllStatuses === 'true',
    fromTimestamp: (req.query.fromTimestamp as string) || undefined,
    node: (req.query.node as string) || null,
    authorization: req.headers?.authorization,
    caller: req.caller
  }
  await runServiceCommand(GetServicesHandler, task, res)
})

// streaming logs for services
computeRoutes.get(`${SERVICES_API_BASE_PATH}/serviceStreamableLogs`, async (req, res) => {
  try {
    HTTP_LOGGER.debug(`serviceStreamableLogs request: service=${req.query.serviceId}`)

    const task: ServiceGetStreamableLogsCommand = {
      command: PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      serviceId: (req.query.serviceId as string) || null,
      signature: (req.query.signature as string) || null,
      nonce: (req.query.nonce as string) || null,
      since: (req.query.since as string) || undefined,
      authorization: req.headers?.authorization,
      caller: req.caller
    }

    const response = await new ServiceGetStreamableLogsHandler(req.oceanNode).handle(task)
    if (response.stream) {
      res.status(response.status.httpStatus)
      res.set(response.status.headers)
      response.stream.pipe(res)
    } else {
      const body =
        response.status.error ??
        (response.status.httpStatus === 404
          ? 'Service not found or not running'
          : 'Error')
      res.status(response.status.httpStatus).send(body)
    }
  } catch (error) {
    logRouteError('serviceStreamableLogs', error)
    res.status(500).send('Internal Server Error')
  }
})

// A numeric query param, undefined when absent. An empty or non-numeric value becomes NaN so
// the handler rejects it instead of reading it as 0 (Number('') === 0); parseInt() is not used
// because it accepts trailing garbage ("1abc").
function queryNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') return NaN
  return Number(value)
}

// zip of a service's /data/outputs: an archived one (index[, offset]) or the live container's
computeRoutes.get(`${SERVICES_API_BASE_PATH}/serviceResult`, async (req, res) => {
  try {
    // the query carries the consumer's signature and nonce: log ids only
    HTTP_LOGGER.debug(
      `serviceResult request: service=${sanitizeLogValue(req.query.serviceId ?? '-')} consumer=${sanitizeLogValue(req.query.consumerAddress ?? '-')} index=${sanitizeLogValue(req.query.index ?? '-')} live=${req.query.live === 'true'}`
    )
    const task: ServiceGetResultCommand = {
      command: PROTOCOL_COMMANDS.SERVICE_GET_RESULT,
      node: (req.query.node as string) || null,
      consumerAddress: (req.query.consumerAddress as string) || null,
      serviceId: (req.query.serviceId as string) || null,
      index: queryNumber(req.query.index),
      offset: queryNumber(req.query.offset),
      live: req.query.live === 'true',
      signature: (req.query.signature as string) || null,
      nonce: (req.query.nonce as string) || null,
      authorization: req.headers?.authorization,
      caller: req.caller
    }

    const response = await new ServiceGetResultHandler(req.oceanNode).handle(task)
    if (response.stream) {
      res.status(response.status.httpStatus)
      res.set(response.status.headers)
      // pipeline, not pipe: a live zip fails mid-stream when its container goes away, and an
      // unhandled error on the source would take the node down; a client that disconnects
      // must also release the container's archive stream instead of leaving it stalled.
      pipeline(response.stream as Readable, res, (err) => {
        // mid-stream: the client went away or the container stopped
        if (err)
          HTTP_LOGGER.debug(
            `serviceResult ${task.serviceId}: download aborted: ${errorSummary(err)}`
          )
      })
    } else {
      logRouteError('serviceResult', null, response.status)
      res.status(response.status.httpStatus).send(response.status.error)
    }
  } catch (error) {
    logRouteError('serviceResult', error)
    res.status(500).send('Internal Server Error')
  }
})
