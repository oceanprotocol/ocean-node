import type { OceanNodeConfig, OceanNodeDBConfig } from '../../@types/OceanNode.js'
import type { C2DClusterInfo, C2DDockerConfig } from '../../@types/C2D/C2D.js'
import type { RPCS } from '../../@types/blockchain.js'
import type { FeeTokens } from '../../@types/Fees.js'
import { C2DClusterType } from '../../@types/C2D/C2D.js'
import { DEFAULT_SERVICE_HOST_PORT_RANGE } from '../../@types/C2D/ServiceOnDemand.js'
// import { privateKeyFromRaw } from '@libp2p/crypto/keys'
// import { peerIdFromPrivateKey } from '@libp2p/peer-id'
// import { Wallet } from 'ethers'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { computeCodebaseHash } from '../attestation.js'

import {
  getOceanArtifactsAdresses,
  OCEAN_ARTIFACTS_ADDRESSES_PER_CHAIN
} from '../address.js'
import { create256Hash } from '../crypt.js'
import { dbConfigurationProblem } from '../database.js'
import { CONFIG_LOGGER } from '../logging/common.js'
import { redactUrls, safeStringify } from '../logging/redact.js'
import { OceanNodeConfigSchema } from './schemas.js'
import { booleanFromString } from './transforms.js'
import { ENV_TO_CONFIG_MAPPING } from './constants.js'
import { isPolicyServerConfigured } from '../config.js'
import { registerP2PBudgetConfig } from '../../components/P2P/timeouts.js'
import { fileURLToPath } from 'url'
import lodash from 'lodash'

let previousConfiguration: OceanNodeConfig = null

// SQLite keeps its files in the node folder, so connection values have no effect on it
function withoutUnusedConnection(dbConfig: OceanNodeDBConfig): OceanNodeDBConfig {
  if (dbConfig.dbType !== 'sqlite') {
    return dbConfig
  }
  if (dbConfig.url) {
    CONFIG_LOGGER.warn(
      'DB_URL is ignored: DB_TYPE is sqlite. Set DB_TYPE to postgresql or elasticsearch to use it'
    )
  }
  return { dbType: 'sqlite' }
}

function mapEnvToConfig(
  env: NodeJS.ProcessEnv,
  mapping: Record<string, string>
): Record<string, any> {
  const result: Record<string, any> = {}
  for (const [envKey, configKey] of Object.entries(mapping)) {
    const value = env[envKey]
    if (value !== undefined && value !== 'undefined') {
      lodash.set(result, configKey, value)
    }
  }
  return result
}

function preprocessConfigData(data: any): void {
  if (data.INTERFACES) {
    try {
      const interfaces = JSON.parse(data.INTERFACES).map((i: string) => i.toUpperCase())
      if (interfaces.length > 0) {
        data.hasHttp = interfaces.includes('HTTP')
        data.hasP2P = interfaces.includes('P2P')
      }
    } catch (error) {
      CONFIG_LOGGER.error(`Failed to parse INTERFACES: ${error.message}`)
    }
    delete data.INTERFACES
  }

  // Transform DB_* env vars to dbConfig. Only the variables that are set override the
  // config file, so a file can hold the URL and the environment only the password.
  const dbOverrides = lodash.omitBy(
    {
      dbType: data.DB_TYPE,
      url: data.DB_URL,
      username: data.DB_USERNAME,
      password: data.DB_PASSWORD
    },
    // an empty value (`DB_TYPE=${DB_TYPE}` in a compose file) is not a setting
    (value) => value === undefined || value === ''
  )
  // a `dbConfig` in the file that is not an object fails the validation
  if (data.dbConfig === undefined || lodash.isPlainObject(data.dbConfig)) {
    // no default and no guess from DB_URL: with no DB_TYPE the validation fails
    data.dbConfig = { ...data.dbConfig, ...dbOverrides }
  }
  delete data.DB_TYPE
  delete data.DB_URL
  delete data.DB_USERNAME
  delete data.DB_PASSWORD

  // Transform FEE_* env vars to feeStrategy
  if (data.FEE_AMOUNT && data.FEE_TOKENS) {
    try {
      const feeAmount = JSON.parse(data.FEE_AMOUNT)
      const tokens = JSON.parse(data.FEE_TOKENS)
      const feeTokens = Object.keys(tokens).map((key) => ({
        chain: key,
        token: tokens[key]
      }))
      data.feeStrategy = { feeAmount, feeTokens }
    } catch (error) {
      CONFIG_LOGGER.error(`Failed to parse fee strategy: ${error.message}`)
    }
    delete data.FEE_AMOUNT
    delete data.FEE_TOKENS
  }
}

export function getDefaultFeeTokens(supportedNetworks?: RPCS): FeeTokens[] {
  const nodeFeesTokens: FeeTokens[] = []
  let addressesData: any = getOceanArtifactsAdresses()
  if (!addressesData) {
    addressesData = OCEAN_ARTIFACTS_ADDRESSES_PER_CHAIN
  }

  const hasSupportedNetworks =
    supportedNetworks && Object.keys(supportedNetworks).length > 0

  Object.keys(addressesData).forEach((chain: any) => {
    const chainName = chain as string
    const { chainId, Ocean } = addressesData[chainName]

    if (hasSupportedNetworks) {
      const keyId: string = chainId as string
      const chainInfo: any = supportedNetworks[keyId]
      if (chainInfo) {
        nodeFeesTokens.push({
          chain: keyId,
          token: Ocean
        })
      }
    } else {
      nodeFeesTokens.push({
        chain: chainId as string,
        token: Ocean
      })
    }
  })
  return nodeFeesTokens
}

// Host-port reservations for Service-on-Demand live in ONE process-wide pool keyed by bare port
// number (see allocatedPorts in components/core/service/utils.ts). Two service-enabled docker
// daemons whose hostPortRanges overlap therefore interfere: a reservation on one blocks the same
// number on the other, and the per-daemon `usedHostPorts` snapshot that getComputeEnvironments
// advertises would include the other daemon's ports. So a per-daemon pool only holds when the
// ranges are DISJOINT. Enforce that here: refuse to boot on overlap rather than run with silent
// cross-daemon conflicts. Two daemons that both omit hostPortRange share the default range and so
// overlap. Non-service-enabled daemons reserve no host ports and are ignored.
export function assertNoOverlappingServiceHostPortRanges(
  dockerComputeEnvironments: C2DDockerConfig[]
): void {
  if (!dockerComputeEnvironments) return
  const ranges: { idx: number; range: [number, number] }[] = []
  dockerComputeEnvironments.forEach((daemon, idx) => {
    const sod = daemon?.serviceOnDemand
    if (!sod?.enabled) return
    ranges.push({ idx, range: sod.hostPortRange ?? DEFAULT_SERVICE_HOST_PORT_RANGE })
  })
  for (let i = 0; i < ranges.length; i++)
    for (let j = i + 1; j < ranges.length; j++) {
      const a = ranges[i]
      const b = ranges[j]
      // Inclusive ranges overlap iff each starts at or before the other ends.
      if (a.range[0] <= b.range[1] && b.range[0] <= a.range[1])
        throw new Error(
          `Service-on-Demand hostPortRange overlap between docker compute environments ` +
            `#${a.idx} [${a.range[0]}, ${a.range[1]}] and #${b.idx} [${b.range[0]}, ${b.range[1]}]. ` +
            `Host-port reservations share one process-wide pool, so overlapping ranges cause ` +
            `cross-daemon conflicts and an inaccurate usedHostPorts snapshot. Give each ` +
            `service-enabled daemon a disjoint hostPortRange (two daemons that both omit it share ` +
            `the default [${DEFAULT_SERVICE_HOST_PORT_RANGE[0]}, ${DEFAULT_SERVICE_HOST_PORT_RANGE[1]}]).`
        )
    }
}

export function buildC2DClusters(
  dockerComputeEnvironments: C2DDockerConfig[]
): C2DClusterInfo[] {
  assertNoOverlappingServiceHostPortRanges(dockerComputeEnvironments)
  const clusters: C2DClusterInfo[] = []
  let count = 0
  if (process.env.OPERATOR_SERVICE_URL) {
    try {
      const clustersURLS: string[] = JSON.parse(process.env.OPERATOR_SERVICE_URL)
      for (const theURL of clustersURLS) {
        clusters.push({
          connection: theURL,
          hash: create256Hash(String(count) + theURL),
          type: C2DClusterType.OPF_K8
        })
        count += 1
      }
    } catch (error) {
      CONFIG_LOGGER.error(`Failed to parse OPERATOR_SERVICE_URL: ${error.message}`)
    }
  }

  if (dockerComputeEnvironments) {
    for (const dockerC2d of dockerComputeEnvironments) {
      if (dockerC2d.socketPath || dockerC2d.host) {
        const hash = create256Hash(
          String(count) +
            JSON.stringify({
              socketPath: dockerC2d.socketPath,
              protocol: dockerC2d.protocol,
              host: dockerC2d.host,
              port: dockerC2d.port,
              caPath: dockerC2d.caPath,
              certPath: dockerC2d.certPath,
              keyPath: dockerC2d.keyPath
            })
        )
        clusters.push({
          connection: dockerC2d,
          hash,
          type: C2DClusterType.DOCKER,
          tempFolder: './c2d_storage/' // this is the base folder, each engine creates it's own subfolder
        })
        count += 1
      }
    }
  }

  return clusters
}

export function getConfigFilePath(configPath?: string): string {
  if (!configPath) {
    configPath = process.env.CONFIG_PATH || path.join(process.cwd(), 'config.json')
  }
  return configPath
}

export function loadConfigFromFile(configPath?: string): OceanNodeConfig {
  configPath = getConfigFilePath(configPath)

  if (configPath.startsWith('$HOME')) {
    const home = process.env.HOME || os.homedir()
    if (!home) {
      throw new Error(
        'Config path contains $HOME but HOME is not set in the environment.'
      )
    }
    configPath = path.join(home, configPath.slice('$HOME'.length))
  }

  if (
    configPath !== path.join(process.cwd(), 'config.json') &&
    !path.isAbsolute(configPath)
  ) {
    throw new Error(`Config path must be absolute. Got: ${configPath}`)
  }

  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found at path: ${configPath}`)
  }

  const rawData = fs.readFileSync(configPath, 'utf-8')
  let config: OceanNodeConfig

  try {
    config = JSON.parse(rawData)
  } catch (err) {
    throw new Error(`Invalid JSON in config file: ${configPath}. Error: ${err.message}`)
  }

  return config
}

export function buildMergedConfig(): OceanNodeConfig {
  return buildConfigFromBaseConfig(loadConfigFromFile(), true)
}

// Build the effective, normalized config from an IN-MEMORY base-config object — the same
// transformation getConfiguration/buildMergedConfig apply to the on-disk file + env overrides — but
// WITHOUT publishing anything: it neither reads nor writes the config file, does not update the
// getConfiguration() cache (previousConfiguration), and does not re-register the P2P budget config.
// pushConfig uses this to validate a PROPOSED configuration (e.g. the Docker volume-plugin gate)
// before committing it, so a rejected push leaves the on-disk file, the live config, the cache and
// the P2P budget registration all untouched — nothing to roll back.
export function buildEffectiveConfigFromBase(
  baseConfig: OceanNodeConfig
): OceanNodeConfig {
  return buildConfigFromBaseConfig(baseConfig, false)
}

function buildConfigFromBaseConfig(
  baseConfig: OceanNodeConfig,
  registerBudget: boolean
): OceanNodeConfig {
  const privateKey = process.env.PRIVATE_KEY
  if (!privateKey || privateKey.length !== 66) {
    CONFIG_LOGGER.error(
      'Invalid or missing PRIVATE_KEY env variable. Must be 66 characters (0x + 64 hex chars).'
    )
    throw new Error('Invalid PRIVATE_KEY')
  }

  const envOverrides = mapEnvToConfig(process.env, ENV_TO_CONFIG_MAPPING)
  const merged = lodash.merge({}, baseConfig, envOverrides)
  delete merged.over

  preprocessConfigData(merged)
  const parsed = OceanNodeConfigSchema.safeParse(merged)

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
    CONFIG_LOGGER.error(`Invalid Ocean Node configuration: ${issues}`)
    throw new Error('Configuration validation failed')
  }

  const config = parsed.data as any
  const dbProblem = dbConfigurationProblem(config.dbConfig)
  if (dbProblem) {
    CONFIG_LOGGER.error(dbProblem)
    throw new Error('Configuration validation failed')
  }
  config.dbConfig = withoutUnusedConnection(config.dbConfig)

  // PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING overrides persistentStorage.allowBucketSharing.
  // Applied after parsing because PERSISTENT_STORAGE may still be a JSON string before it.
  if (config.PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING !== undefined) {
    if (config.persistentStorage) {
      config.persistentStorage.allowBucketSharing = booleanFromString.parse(
        config.PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING
      )
    }
    delete config.PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING
  }

  // Post-processing transformations
  if (!config.indexingNetworks) {
    config.indexingNetworks = config.supportedNetworks
  }

  if (Array.isArray(config.indexingNetworks) && config.supportedNetworks) {
    const filteredNetworks: RPCS = {}
    for (const chainId of config.indexingNetworks) {
      const chainIdStr = String(chainId)
      if (config.supportedNetworks[chainIdStr]) {
        filteredNetworks[chainIdStr] = config.supportedNetworks[chainIdStr]
      }
    }
    config.indexingNetworks = filteredNetworks
  }

  if (!config.feeStrategy) {
    config.feeStrategy = {
      feeAmount: { amount: 0, unit: 'MB' },
      feeTokens: getDefaultFeeTokens(config.supportedNetworks as RPCS)
    }
  }

  config.c2dClusters = buildC2DClusters(
    config.dockerComputeEnvironments as C2DDockerConfig[]
  )
  config.isPSConfigured = isPolicyServerConfigured()

  // Let the P2P budget getters fall back to values set only in config.json (env still wins).
  // Runs on every publishing (re)build, so a forced reload re-registers the fresh p2pConfig. Skipped
  // for a non-publishing preview build (buildEffectiveConfigFromBase) so that validating a PROPOSED
  // config does not mutate the live P2P budget registration.
  if (registerBudget) {
    registerP2PBudgetConfig(config.p2pConfig as Record<string, unknown> | null)
  }

  return config as OceanNodeConfig
}

export async function getConfiguration(
  forceReload: boolean = false,
  isStartup: boolean = false
): Promise<OceanNodeConfig> {
  if (!previousConfiguration || forceReload) {
    previousConfiguration = buildMergedConfig()
  }

  if (!previousConfiguration.codeHash) {
    const __filename = fileURLToPath(import.meta.url)
    const __dirname = path.dirname(__filename.replace('utils/config', 'utils'))
    previousConfiguration.codeHash = await computeCodebaseHash(__dirname)
  }

  if (isStartup) {
    // Insecure-default warning: with SUBSIDY_PROVIDER_FILTER off, the whitelist check in
    // resolveUserSubsidyProviders is skipped entirely, so an untrusted consumer may name ANY
    // sponsor address in a request and have this node lock/claim against it (an open,
    // sybil-drainable sponsorship program). This exposure is a property of the filter being
    // off, NOT of SUBSIDY_PROVIDERS being populated — a pure-default node (no providers set,
    // filter off) is the most exposed and least likely to have chosen it deliberately — so we
    // warn whenever the filter is off, regardless of whether any providers are configured.
    if (!previousConfiguration.subsidyProviderFilter) {
      CONFIG_LOGGER.warn(
        'SUBSIDY_PROVIDER_FILTER is OFF: any consumer may name ANY sponsor address through this node (open, sybil-drainable sponsorship). Set SUBSIDY_PROVIDER_FILTER=true to restrict callers to this node’s configured SUBSIDY_PROVIDERS.'
      )
    }
  }

  return previousConfiguration
}

const SECRET_CONFIG_KEY = /key|secret|password|token|auth/i

// copy of the config with secret-looking values masked and credentials stripped from URLs
function maskConfigSecrets(value: any, key: string = ''): any {
  if (Array.isArray(value)) return value.map((item) => maskConfigSecrets(item))
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) copy[k] = maskConfigSecrets(v, k)
    return copy
  }
  if (SECRET_CONFIG_KEY.test(key) && value !== undefined && value !== null) {
    return '[*** HIDDEN CONTENT ***]'
  }
  return typeof value === 'string' ? redactUrls(value) : value
}

// Placeholder written in place of a redacted secret in admin config echoes.
export const HIDDEN_SECRET_PLACEHOLDER = '[*** HIDDEN CONTENT ***]'

const PERSISTENT_STORAGE_SECRET_KEYS = ['secretAccessKey', 'accessKeyId'] as const

// Parse the string forms of `persistentStorage` that PersistentStorageConfigSchema accepts (a plain
// JSON object string, a double-encoded JSON string, and a single-quoted variant), to an object.
// Returns undefined when the value is not one of those.
function parsePersistentStorageString(val: string): any | undefined {
  const tryParse = (s: string): any => {
    try {
      return JSON.parse(s)
    } catch {
      return undefined
    }
  }
  const parsed = tryParse(val)
  if (parsed !== undefined) {
    // double-encoded JSON (e.g. "\"{...}\"") parses first to a string, then to the object
    if (typeof parsed === 'string') {
      const twice = tryParse(parsed)
      return twice && typeof twice === 'object' ? twice : undefined
    }
    return typeof parsed === 'object' ? parsed : undefined
  }
  // single-quoted JSON (a common docker-compose/shell mistake the schema also tolerates)
  const normalized = tryParse(val.replace(/'/g, '"'))
  return normalized && typeof normalized === 'object' ? normalized : undefined
}

// `persistentStorage` may be an object (config file) or a JSON string (the env-var form the schema
// also accepts, which can be saved back verbatim by pushConfig). This resolves its `options` to a
// mutable object either way and returns a `writeBack` that re-serializes a string form after
// mutation, so the secret helpers below cover both shapes (an object is mutated in place).
function accessPersistentStorageOptions(
  config: any
): { options: any; writeBack: () => void } | null {
  const ps = config?.persistentStorage
  if (ps && typeof ps === 'object') {
    return { options: ps.options, writeBack: () => {} }
  }
  if (typeof ps === 'string') {
    const parsed = parsePersistentStorageString(ps)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      options: parsed.options,
      writeBack: () => (config.persistentStorage = JSON.stringify(parsed))
    }
  }
  return null
}

// Redact persistent-storage S3 credentials in place. Used by the admin config-read/write
// endpoints, which echo the config back to the caller and must not leak long-lived secrets
// (parity with the privateKey redaction). Safe to call on any config shape, including the
// JSON-string form of `persistentStorage` (parsed, redacted, and re-serialized).
export function redactPersistentStorageSecrets(config: any): void {
  const access = accessPersistentStorageOptions(config)
  const options = access?.options
  if (!options || typeof options !== 'object') return
  let changed = false
  for (const key of PERSISTENT_STORAGE_SECRET_KEYS) {
    if (options[key]) {
      options[key] = HIDDEN_SECRET_PLACEHOLDER
      changed = true
    }
  }
  if (changed) access.writeBack()
}

// Undo an echoed redaction before a config is persisted. pushConfig may receive back a config that
// a client first read via fetchConfig, where the S3 credentials were masked with
// HIDDEN_SECRET_PLACEHOLDER — writing that placeholder would clobber the real credential (and the
// handler would then echo it back masked, hiding the corruption). For each secret still equal to
// the placeholder, restore the real value from `source` (the current on-disk config). A credential
// the caller actually changed is not the placeholder, so it passes through unchanged. Both
// `target` and `source` may carry `persistentStorage` as an object or a JSON string.
export function restorePersistentStorageSecrets(target: any, source: any): void {
  const tAccess = accessPersistentStorageOptions(target)
  const sAccess = accessPersistentStorageOptions(source)
  const t = tAccess?.options
  const s = sAccess?.options
  if (!t || typeof t !== 'object' || !s || typeof s !== 'object') return
  let changed = false
  for (const key of PERSISTENT_STORAGE_SECRET_KEYS) {
    // Only restore from a usable source credential. If the source value is missing or is itself the
    // placeholder, leave the placeholder in place so hasUnresolvedPersistentStorageSecret rejects the
    // push, instead of overwriting the credential with `undefined`/the mask — a poison value the
    // guard would NOT catch (it matches only the placeholder, not undefined).
    if (
      t[key] === HIDDEN_SECRET_PLACEHOLDER &&
      s[key] &&
      s[key] !== HIDDEN_SECRET_PLACEHOLDER
    ) {
      t[key] = s[key]
      changed = true
    }
  }
  if (changed) tAccess.writeBack()
}

// Whether any persistent-storage S3 secret is still the redaction placeholder — i.e. an echoed
// config whose masked credential could not be restored (no stored value to restore from, e.g. S3
// configured only through the PERSISTENT_STORAGE env var). Saving such a value would write the
// placeholder as the credential, so pushConfig rejects it rather than persist a poison value.
// Handles the object and JSON-string forms of `persistentStorage`.
export function hasUnresolvedPersistentStorageSecret(config: any): boolean {
  const options = accessPersistentStorageOptions(config)?.options
  if (!options || typeof options !== 'object') return false
  return PERSISTENT_STORAGE_SECRET_KEYS.some(
    (key) => options[key] === HIDDEN_SECRET_PLACEHOLDER
  )
}

export async function printCurrentConfig() {
  const conf = await getConfiguration(true)
  CONFIG_LOGGER.debug(
    `Current configuration: ${safeStringify(maskConfigSecrets(conf), { maxLength: 0 })}`
  )
}
