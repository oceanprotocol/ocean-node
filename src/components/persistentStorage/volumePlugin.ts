import Dockerode from 'dockerode'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import type { C2DDockerConfig } from '../../@types/C2D/C2D.js'
import type { PersistentStorageS3Options } from '../../@types/PersistentStorage.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'

/**
 * Default Docker volume-plugin driver name used to mount S3 buckets into compute (Phase 3). This is
 * the registered driver name (the `--alias` given at install), NOT the install image — `docker
 * volume create -d <name>` needs the alias. We document installing with `--alias rclone`, so the
 * default is `rclone`.
 */
export const DEFAULT_VOLUME_PLUGIN = 'rclone'

/**
 * Transport (socket) timeout for the temporary probe clients that gate a PROPOSED config's daemons.
 * Matches assertVolumePluginAvailable's default listPlugins deadline so a stalled daemon's request
 * is cancelled rather than left pending (the Promise.race deadline alone cannot cancel it).
 */
const VOLUME_PLUGIN_PROBE_TIMEOUT_MS = 15000

/** The install image + command we point operators at when the plugin is missing. */
const VOLUME_PLUGIN_INSTALL_HINT =
  'docker plugin install rclone/docker-volume-rclone:amd64 --alias rclone ' +
  '--grant-all-permissions args="-v --allow-other"'

/** The configured volume-plugin name for the S3 backend, or the default when unset. */
export function getConfiguredVolumePlugin(config: OceanNodeConfig): string {
  const options = config?.persistentStorage?.options as
    PersistentStorageS3Options | undefined
  const name = options?.volumePlugin
  return typeof name === 'string' && name.trim() ? name.trim() : DEFAULT_VOLUME_PLUGIN
}

/**
 * Normalize a plugin reference the way Docker resolves a volume driver: lowercase/trim, and default
 * the tag to `latest` when absent — treating a `:` as a tag separator ONLY when it comes after the
 * last `/` (so a `registry:port/name` port is not mistaken for a tag). Returns '' for an empty ref.
 */
function normalizePluginRef(ref: string): string {
  const v = (ref || '').trim().toLowerCase()
  if (!v) return ''
  const lastSlash = v.lastIndexOf('/')
  const lastColon = v.lastIndexOf(':')
  return lastColon > lastSlash ? v : `${v}:latest`
}

/**
 * Whether an installed plugin name refers to the configured plugin. Docker resolves a volume driver
 * by its **normalized reference** — the install `--alias` (e.g. `rclone`) or the full `repo[:tag]`,
 * with an absent tag defaulting to `:latest` — NOT by a repository-path segment. So matching is an
 * exact comparison of the normalized references. Consequences: the documented `--alias rclone`
 * install (`rclone:latest`) satisfies the default `rclone` (→ `rclone:latest`); a **non-alias**
 * install (`rclone/docker-volume-rclone:amd64`) does NOT satisfy the default `rclone`, and because
 * the tag is significant it also does not match an untagged `rclone/docker-volume-rclone`
 * (→ `:latest`) — the operator must set `volumePlugin` to the exact name `docker plugin ls` shows,
 * including its tag. Otherwise the gate would pass while `docker volume create -d <name>` later
 * fails to resolve the driver.
 */
export function pluginNameMatches(installed: string, configured: string): boolean {
  const a = normalizePluginRef(installed)
  const b = normalizePluginRef(configured)
  return Boolean(a) && Boolean(b) && a === b
}

/** Minimal shape of the Docker client used here (keeps the plugin check unit-testable). */
export interface DockerLikePluginClient {
  listPlugins(): Promise<Array<{ Name: string; Enabled: boolean }>>
}

/** Reject if `p` has not settled within `ms` (0 disables). Keeps a stalled daemon from hanging. */
async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  if (!ms || ms <= 0) return p
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Throw a clear, operator-facing error unless `pluginName` is installed AND enabled on the daemon
 * reachable through `docker`. Used to gate S3 persistent storage at startup. `context` (e.g. the
 * engine's socket/host) is woven into the failure so a multi-daemon setup names the bad daemon;
 * `timeoutMs` bounds the `listPlugins` call so a stalled daemon fails fast instead of hanging boot.
 */
export async function assertVolumePluginAvailable(
  docker: DockerLikePluginClient,
  pluginName: string,
  opts: { context?: string; timeoutMs?: number } = {}
): Promise<void> {
  const { context, timeoutMs = 15000 } = opts
  const where = context ? ` on ${context}` : ''
  let plugins: Array<{ Name: string; Enabled: boolean }>
  try {
    plugins = await withTimeout(
      docker.listPlugins(),
      timeoutMs,
      `timed out after ${timeoutMs}ms`
    )
  } catch (e: any) {
    throw new Error(
      `Cannot verify the Docker volume plugin '${pluginName}' required for S3 persistent storage` +
        `${where}: the Docker daemon is unreachable (${e?.message ?? e}). Install the plugin and ` +
        `ensure the node can reach the Docker socket, or disable S3 persistent storage.`
    )
  }
  const match = (plugins ?? []).find((p) => pluginNameMatches(p.Name, pluginName))
  if (!match) {
    // Only suggest the rclone install command when the default plugin is the one missing; for a
    // custom-configured plugin, naming an rclone command would be misleading. For the default,
    // also point at the common case of an already-installed plugin under a non-matching name.
    const hint =
      pluginName === DEFAULT_VOLUME_PLUGIN
        ? ` Install it, e.g. '${VOLUME_PLUGIN_INSTALL_HINT}', or if it is already installed under ` +
          `a different name set persistentStorage.options.volumePlugin to that exact name.`
        : ' Install and enable it on the Docker daemon.'
    throw new Error(
      `S3 persistent storage requires the Docker volume plugin '${pluginName}'${where}, which is ` +
        `not installed.${hint}`
    )
  }
  if (!match.Enabled) {
    throw new Error(
      `S3 persistent storage requires the Docker volume plugin '${match.Name}'${where}, which is ` +
        `installed but disabled. Enable it with 'docker plugin enable ${match.Name}'.`
    )
  }
  CORE_LOGGER.info(
    `S3 persistent storage: Docker volume plugin '${match.Name}' is installed and enabled${where}.`
  )
}

/**
 * Human-readable endpoint for a Docker cluster connection, for failure diagnostics. It mirrors the
 * client `C2DEngineDocker` actually builds: a TCP connection (`host`+`port`) OVERWRITES a socket
 * client in the engine constructor, so when both are present the TCP endpoint is the one in use and
 * is reported here; otherwise the socket path. Returns undefined when neither is set.
 */
export function dockerDaemonEndpoint(connection: any): string | undefined {
  if (!connection || typeof connection !== 'object') return undefined
  if (connection.host && connection.port) return `${connection.host}:${connection.port}`
  if (typeof connection.socketPath === 'string' && connection.socketPath) {
    return connection.socketPath
  }
  return undefined
}

/** Resolve a Docker socket path from the first Docker C2D cluster, else the daemon default. */
function resolveDockerSocketPath(config: OceanNodeConfig): string {
  const clusters =
    (config?.c2dClusters as Array<{ connection?: { socketPath?: string } }>) ?? []
  for (const cluster of clusters) {
    const socketPath = cluster?.connection?.socketPath
    if (typeof socketPath === 'string' && socketPath) return socketPath
  }
  return '/var/run/docker.sock'
}

/** A Docker daemon to gate: its live plugin client plus a label for diagnostics. */
export interface VolumePluginDaemon {
  docker: DockerLikePluginClient
  label?: string
}

/**
 * Build one plugin-check client per Docker daemon described by a config's `dockerComputeEnvironments`.
 * Mirrors the client `C2DEngineDocker` constructs — a TCP `protocol+host+port` client when all three
 * are set (which the engine uses in preference to a socket), else the `socketPath` client — so the
 * gate checks the SAME daemon the engine will later mount through. Used to validate the PROPOSED
 * daemons of a pushConfig before it is committed, without waiting for the engines to be rebuilt (so a
 * newly added or migrated daemon is covered). Entries with neither a usable TCP triple nor a socket
 * path are skipped.
 */
export function buildVolumePluginDaemonsFromConfig(
  dockerComputeEnvironments?: C2DDockerConfig[]
): VolumePluginDaemon[] {
  const daemons: VolumePluginDaemon[] = []
  for (const env of dockerComputeEnvironments ?? []) {
    if (!env) continue
    let docker: DockerLikePluginClient | undefined
    // Finite socket timeout so a daemon that accepts the connection but never responds does not
    // leave listPlugins() requests/sockets pending: assertVolumePluginAvailable's withTimeout race
    // rejects but cannot cancel the underlying request, and the admin pushConfig caller keeps the
    // node running — so without this, repeated rejected pushes would retain pending requests. The
    // transport timeout lets docker-modem destroy the stalled socket, cancelling the request.
    if (env.protocol && env.host && env.port) {
      docker = new Dockerode({
        protocol: env.protocol as 'https' | 'http' | 'ssh',
        host: env.host,
        port: env.port,
        timeout: VOLUME_PLUGIN_PROBE_TIMEOUT_MS
      }) as unknown as DockerLikePluginClient
    } else if (env.socketPath) {
      docker = new Dockerode({
        socketPath: env.socketPath,
        timeout: VOLUME_PLUGIN_PROBE_TIMEOUT_MS
      }) as unknown as DockerLikePluginClient
    }
    if (!docker) continue
    const endpoint = dockerDaemonEndpoint(env)
    daemons.push({
      docker,
      label: endpoint ? `docker engine ${endpoint}` : undefined
    })
  }
  return daemons
}

/**
 * Startup gate: when S3 persistent storage is enabled, require its Docker volume plugin to be
 * installed+enabled. Throws otherwise (the node then refuses to enable S3 persistent storage).
 * No-op for a disabled or non-S3 persistent-storage configuration.
 *
 * Preferred form: pass the live Docker clients of the built C2D engines (`daemons`). Each is then
 * checked with the exact client it mounts through, so every daemon — unix socket OR TCP/TLS — is
 * covered without re-deriving its connection here. When no engine clients are available (e.g. the
 * check runs before engines are built, or C2D is disabled), it falls back to a one-off probe of the
 * resolved Docker socket.
 */
export async function checkVolumePluginForConfig(
  config: OceanNodeConfig,
  daemons?: VolumePluginDaemon[]
): Promise<void> {
  if (!config?.persistentStorage?.enabled || config.persistentStorage.type !== 's3') {
    return
  }
  const pluginName = getConfiguredVolumePlugin(config)
  const usable = (daemons ?? []).filter((d) => d && d.docker)
  if (usable.length > 0) {
    for (const d of usable) {
      await assertVolumePluginAvailable(d.docker, pluginName, { context: d.label })
    }
    return
  }
  // Fallback: no live engine clients → one-off probe of the resolved socket. The finite `timeout`
  // means a stalled daemon surfaces as the unreachable error instead of hanging the node boot.
  const socketPath = resolveDockerSocketPath(config)
  const docker = new Dockerode({
    socketPath,
    timeout: 10000
  }) as unknown as DockerLikePluginClient
  await assertVolumePluginAvailable(docker, pluginName, { context: socketPath })
}
