import type {
  ServiceImagePullProgress,
  ServiceJob
} from '../../@types/C2D/ServiceOnDemand.js'
import { urlHost } from './serviceTls.js'

// How often the aggregated byte counts are pushed to the caller
const PULL_PROGRESS_EMIT_INTERVAL_MS = 1000

/**
 * Aggregates the Docker daemon's per-layer pull events into one byte/percentage view
 */
export class ImagePullTracker {
  private readonly layers = new Map<
    string,
    { current: number; total: number; done: boolean }
  >()

  private lastEmitAt = 0
  private maxPercent = 0
  private extracting = false

  constructor(private readonly emit: (progress: ServiceImagePullProgress) => void) {}

  onEvent(event: any): void {
    const id: string | undefined = typeof event?.id === 'string' ? event.id : undefined
    const status: string = typeof event?.status === 'string' ? event.status : ''
    if (!id || status.startsWith('Pulling from') || status.startsWith('Digest:')) return

    const layer = this.layers.get(id) ?? { current: 0, total: 0, done: false }
    const current = Number(event?.progressDetail?.current)
    const total = Number(event?.progressDetail?.total)

    if (status.startsWith('Downloading')) {
      if (Number.isFinite(current)) layer.current = current
      if (Number.isFinite(total) && total > 0) layer.total = total
    } else if (
      status.startsWith('Verifying Checksum') ||
      status === 'Download complete'
    ) {
      // The byte stream for this layer is over; the daemon stops reporting `current`.
      if (layer.total > 0) layer.current = layer.total
    } else if (status.startsWith('Extracting')) {
      this.extracting = true
      if (layer.total > 0) layer.current = layer.total
    } else if (status === 'Pull complete' || status === 'Already exists') {
      if (layer.total > 0) layer.current = layer.total
      layer.done = true
    }

    this.layers.set(id, layer)
    this.maybeEmit()
  }

  /** Pull finished — report 100% once, so a listener never sits on the last partial sample. */
  finish(): void {
    const snapshot = this.snapshot()
    this.emit({ ...snapshot, phase: 'complete', percent: 100, updatedAt: Date.now() })
  }

  private maybeEmit(): void {
    const now = Date.now()
    if (now - this.lastEmitAt < PULL_PROGRESS_EMIT_INTERVAL_MS) return
    this.lastEmitAt = now
    this.emit({ ...this.snapshot(), updatedAt: now })
  }

  private snapshot(): ServiceImagePullProgress {
    let downloadedBytes = 0
    let totalBytes = 0
    let layersDone = 0
    for (const layer of this.layers.values()) {
      downloadedBytes += layer.current
      totalBytes += layer.total
      if (layer.done) layersDone++
    }
    const raw = totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : 0
    this.maxPercent = Math.min(100, Math.max(this.maxPercent, raw))
    return {
      phase: this.extracting ? 'extracting' : 'downloading',
      downloadedBytes,
      totalBytes,
      percent: Math.round(this.maxPercent),
      layersTotal: this.layers.size,
      layersDone,
      updatedAt: Date.now()
    }
  }
}

// ── Readiness probe ───────────────────────────────────────────────────

// Before the first check, giving the container a moment to bind its port.
export const PROBE_INITIAL_DELAY_SECONDS = 5
// While warming up. The InternalLoop ticks faster than this, so the probe throttles itself.
export const PROBE_PERIOD_SECONDS = 5
// Once ready the check keeps running — to catch an engine that dies without its container exiting —
// but far more slowly: it is a liveness check at that point, not a wait.
export const READY_PROBE_PERIOD_SECONDS = 30
// Not ready this long after start: warn once per container.
export const READINESS_WARN_AFTER_SECONDS = 15 * 60
// A generically probed service that answers while its listed download is unfinished stays waiting,
// unless the download has made no progress for this long (a failed file the app runs without).
export const DOWNLOAD_STALL_SECONDS = 10 * 60
const PROBE_TIMEOUT_MS = 2000

export interface ReadinessProbeResult {
  ok: boolean
  /** The workload was reached but only answered with an auth challenge: neither ready nor not. */
  inconclusive?: boolean
  httpStatus?: number
  error?: string
  url: string
}

/**
 * The addresses worth trying to reach a service container on, best first.
 */
export function probeCandidates(
  job: ServiceJob,
  containerIps: string[],
  containerPort: number,
  path: string
): string[] {
  const endpoint =
    job.endpoints.find((ep) => ep.containerPort === containerPort) ?? job.endpoints[0]
  const hostPort = endpoint?.hostPort
  const urls: string[] = []
  for (const ip of containerIps) {
    if (ip) {
      urls.push(`http://${urlHost(ip)}:${containerPort}${path}`)
    }
  }
  // Caddy speaks only https, with a cert for nodeHost: only the public URL can work
  if (endpoint?.tls) {
    urls.push(`${endpoint.url}${path}`)
  } else if (hostPort) {
    urls.push(`http://127.0.0.1:${hostPort}${path}`)
    // Docker Desktop always, and Linux compose when the node declares `host-gateway`.
    urls.push(`http://host.docker.internal:${hostPort}${path}`)
    // The public URL handed to consumers — last, because it depends on NAT hairpinning.
    if (endpoint?.url) urls.push(`${endpoint.url}${path}`)
  }
  // De-duplicate while keeping order (nodeHost is often 'localhost', i.e. candidate 2 again).
  return [...new Set(urls)]
}

/**
 * Performs ONE readiness request. Never throws — a failure IS the result.
 */
export async function runReadinessProbe(
  url: string,
  expectStatus: number[]
): Promise<ReadinessProbeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: '*/*' },
      // Never chase a redirect: following one would send this request to an address the workload
      // chose rather than the container we are probing, and a 3xx is not the engine saying it can
      // serve. Returned as a response instead, it simply fails the expected-status check.
      redirect: 'manual'
    })
    // Drain, so the socket is not left hanging on either path.
    await response.body?.cancel().catch(() => {})
    if (!expectStatus.includes(response.status)) {
      return {
        ok: false,
        httpStatus: response.status,
        url,
        error: `unexpected status ${response.status}`
      }
    }
    return { ok: true, httpStatus: response.status, url }
  } catch (e: any) {
    return {
      ok: false,
      url,
      error: e?.name === 'AbortError' ? 'timeout' : String(e?.message)
    }
  } finally {
    clearTimeout(timer)
  }
}

// Paths a fronting auth gate conventionally leaves open and proxies to the app, then the root.
const GENERIC_PROBE_PATHS = ['/health', '/system_stats', '/']
const isAuthChallenge = (status: number | undefined) => status === 401 || status === 403

/**
 * Readiness of a workload the node has no profile for, from how its port answers.
 *
 * No answer, or a server error (a proxy's 502 for an app that is not up), is not ready. A success
 * or redirect is ready. A client error says only that this path is not the one to ask, so the next
 * is tried; once every path is asked, any client error other than an auth challenge means the app
 * is up. Auth challenges on every path are inconclusive: a gate in front of the app answers that
 * whether or not the app behind it is serving.
 */
export async function runGenericReadinessProbe(
  base: string
): Promise<ReadinessProbeResult> {
  let last: ReadinessProbeResult = { ok: false, url: base }
  let answered: ReadinessProbeResult | undefined
  for (const path of GENERIC_PROBE_PATHS) {
    last = await runReadinessProbe(`${base}${path}`, [])
    const status = last.httpStatus
    if (status === undefined || status >= 500) {
      return last
    }
    if (status < 400) {
      return { ok: true, httpStatus: status, url: last.url }
    }
    if (!answered && !isAuthChallenge(status)) {
      answered = last
    }
  }
  if (!answered) {
    return { ...last, inconclusive: true, error: 'auth challenge on every probe path' }
  }
  return { ok: true, httpStatus: answered.httpStatus, url: answered.url }
}

/**
 * Probes a service at `base` (scheme, host and port): with the engine's own request when it has a
 * profile, otherwise generically. An engine's request refused by an auth gate is inconclusive;
 * other paths would not show whether the engine has loaded its model.
 */
export async function runServiceProbe(
  base: string,
  probe: { path: string; expectStatus: number[] } | undefined
): Promise<ReadinessProbeResult> {
  if (!probe) {
    return runGenericReadinessProbe(base)
  }
  const result = await runReadinessProbe(`${base}${probe.path}`, probe.expectStatus)
  if (isAuthChallenge(result.httpStatus)) {
    return { ...result, inconclusive: true, error: 'auth challenge on the engine probe' }
  }
  return result
}
