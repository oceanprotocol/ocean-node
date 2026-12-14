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
import {
  OceanNodeConfigSchema,
  PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES
} from './schemas.js'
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
  const baseConfig = loadConfigFromFile()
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

  // PERSISTENT_STORAGE_QUOTA_ENFORCED overrides persistentStorage.quotaEnforced (bool).
  // Parse strictly and case-insensitively: the shared booleanFromString only matches lowercase
  // `true`/`1`/`yes`, so `TRUE` would resolve to false and SILENTLY DISABLE an enforced config —
  // a fail-open for a security control. An unrecognized value must not override the configured
  // value either; log it and keep whatever the config file set.
  if (config.PERSISTENT_STORAGE_QUOTA_ENFORCED !== undefined) {
    if (config.persistentStorage) {
      const raw = String(config.PERSISTENT_STORAGE_QUOTA_ENFORCED).trim().toLowerCase()
      if (['true', '1', 'yes'].includes(raw)) {
        config.persistentStorage.quotaEnforced = true
      } else if (['false', '0', 'no'].includes(raw)) {
        config.persistentStorage.quotaEnforced = false
      } else if (raw !== '') {
        CONFIG_LOGGER.error(
          `PERSISTENT_STORAGE_QUOTA_ENFORCED="${config.PERSISTENT_STORAGE_QUOTA_ENFORCED}" is not a ` +
            `recognized boolean; keeping the configured value (${config.persistentStorage.quotaEnforced === true})`
        )
      }
    }
    delete config.PERSISTENT_STORAGE_QUOTA_ENFORCED
  }

  // PERSISTENT_STORAGE_MAX_BUCKET_SIZE overrides persistentStorage.maxBucketSizeBytes (bytes).
  if (config.PERSISTENT_STORAGE_MAX_BUCKET_SIZE !== undefined) {
    if (config.persistentStorage) {
      const raw = config.PERSISTENT_STORAGE_MAX_BUCKET_SIZE
      // An empty / whitespace-only override counts as "unset" and must NOT clobber a configured
      // value: Number('') is 0, which would silently drop a positive maxBucketSizeBytes to 0 (no
      // quota). An explicit '0' stays valid so an operator can deliberately disable the quota.
      if (typeof raw !== 'string' || raw.trim() !== '') {
        const parsed = Number(raw)
        // Require a nonnegative safe integer (bytes). Do NOT floor: this runs after schema
        // validation, so flooring a fractional value like 0.5 would silently become 0 (no quota)
        // and reconcile would then clear existing kernel caps. Reject it and keep the config value.
        // A positive value must also clear the minimum (see PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES):
        // this override bypasses the schema refine, and a sub-512-byte limit rounds down to
        // "unlimited" on XFS — reject it rather than silently leave buckets uncapped.
        if (
          Number.isSafeInteger(parsed) &&
          parsed >= 0 &&
          (parsed === 0 || parsed >= PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES)
        ) {
          config.persistentStorage.maxBucketSizeBytes = parsed
        } else {
          CONFIG_LOGGER.error(
            `PERSISTENT_STORAGE_MAX_BUCKET_SIZE="${raw}" is not 0 or a byte count >= ` +
              `${PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES} (1 MiB); keeping the configured value`
          )
        }
      }
    }
    delete config.PERSISTENT_STORAGE_MAX_BUCKET_SIZE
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
  // Runs on every (re)build, so a forced reload re-registers the fresh p2pConfig.
  registerP2PBudgetConfig(config.p2pConfig as Record<string, unknown> | null)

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

export async function printCurrentConfig() {
  const conf = await getConfiguration(true)
  CONFIG_LOGGER.debug(
    `Current configuration: ${safeStringify(maskConfigSecrets(conf), { maxLength: 0 })}`
  )
}
