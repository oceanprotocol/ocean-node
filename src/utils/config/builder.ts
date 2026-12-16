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

// Config fields that are secrets and must NEVER be returned by the admin config commands
// (fetchConfig / pushConfig responses). Matched by exact key name at any depth, so nested
// occurrences (keys.privateKey, dbConfig.password, ...) are all covered. Deliberately does
// NOT include ambiguous names like "token" (a payment token is not a secret).
const CONFIG_SECRET_KEYS = new Set([
  'privateKey',
  'jwtSecret',
  'gcpKmsConfig',
  'password',
  'username',
  // flat DB_* keys an operator may put directly in config.json (buildMergedConfig honours them,
  // and fetchConfig redacts the raw file, so the nested dbConfig.* names alone are not enough)
  'DB_PASSWORD',
  'DB_USERNAME',
  // S3 persistent-storage credentials (schemas.ts persistentStorage options)
  'accessKeyId',
  'secretAccessKey',
  // RGW admin credentials for the S3 realBucket layout (schemas.ts persistentStorage options)
  'adminAccessKeyId',
  'adminSecretAccessKey',
  // docker registry auth: base64(user:pass) (schemas.ts dockerRegistrysAuth.*.auth)
  'auth',
  // env vars the operator injects into every C2D container - may carry API keys/tokens under
  // operator-chosen names, so the whole map is redacted (a key-name denylist can't see inside)
  'passContainerEnvs'
])
// Keys whose string value is a URL that may embed `user:pass@` credentials (dbConfig.url, the
// flat DB_URL an operator may set directly in config.json, each network's `rpc`). The userinfo is
// stripped; the host/port/path - useful, non-secret - is kept.
const CONFIG_URL_KEYS = new Set(['url', 'DB_URL', 'rpc'])
// Keys whose value is an ARRAY of URL strings (e.g. a network's `fallbackRPCs`). Each element is
// run through stripUrlUserinfo.
const CONFIG_URL_ARRAY_KEYS = new Set(['fallbackRPCs'])
// Keys whose value may be a JSON STRING (env-sourced: DOCKER_REGISTRY_AUTH, PERSISTENT_STORAGE,
// DOCKER_COMPUTE_ENVIRONMENTS) wrapping secrets (registry `auth`, S3 keys, passContainerEnvs). A
// key-name walk cannot see inside a string, so these are parsed, redacted and re-serialized.
const CONFIG_JSON_STRING_KEYS = new Set([
  'dockerRegistrysAuth',
  'persistentStorage',
  'dockerComputeEnvironments',
  // network maps the schema also accepts as a JSON string (jsonFromString(RPCSSchema) in
  // schemas.ts). Each network carries an `rpc` (and `fallbackRPCs`) that may embed user:pass@.
  // In object form the walk already recurses and strips those via CONFIG_URL(_ARRAY)_KEYS; the
  // string form is opaque to a key walk, so parse/redact/re-serialize it here too.
  'supportedNetworks',
  'indexingNetworks'
])
export const REDACTED_PLACEHOLDER = '[*** HIDDEN CONTENT ***]'

// Removes any `user:pass@` userinfo from a URL string, leaving the rest intact. Returns the
// input unchanged when it carries no credentials or cannot be parsed as a URL.
function stripUrlUserinfo(value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
      return url.toString()
    }
    return value
  } catch {
    // not a standard URL (bare host:port, sqlite path, ...): drop the userinfo up to the LAST
    // `@` of the authority (passwords may contain `@`), stopping before any path/query/fragment.
    return value.replace(/\/\/[^/?#\s]*@/, '//')
  }
}

// Decodes the JSON-string encodings the config schemas accept for fields like persistentStorage
// and dockerRegistrysAuth (schemas.ts: plain JSON, single-quoted JSON with ' -> ", and
// double-encoded JSON - a JSON string wrapping JSON). Returns the decoded object/array, or the
// input unchanged when it is not one of those forms. Redaction and restoration decode with this
// so they see the same structure the loader will, and a secret hidden by an accepted encoding is
// never leaked verbatim nor left unmatched.
function decodeConfigJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s)
    } catch {
      return undefined
    }
  }
  let parsed = tryParse(value) ?? tryParse(value.replace(/'/g, '"'))
  // double-encoded: the first decode yields another JSON string; decode once more.
  if (typeof parsed === 'string') {
    parsed = tryParse(parsed) ?? tryParse(parsed.replace(/'/g, '"'))
  }
  return parsed && typeof parsed === 'object' ? parsed : value
}

/**
 * True if `config` carries the redaction placeholder anywhere (any depth, incl. arrays and
 * inside JSON-string fields). A client that fetched a config (secrets redacted) and pushed it
 * back unchanged would otherwise shallow-merge those placeholders over the real secrets -
 * blanking DB credentials and turning jwtSecret into a publicly known literal. pushConfig
 * rejects such a payload.
 */
export function configContainsRedactedPlaceholder(config: unknown): boolean {
  if (typeof config === 'string') {
    // substring, not equality: the placeholder may sit inside a JSON-string field (e.g. a
    // string-encoded dockerRegistrysAuth) echoed back from a fetchConfig response.
    if (config.includes(REDACTED_PLACEHOLDER)) return true
    // The raw substring test is defeated when the placeholder is hidden by an encoding the config
    // schemas decode before saving: JSON unicode escapes ("[" for "["), double-encoded JSON
    // (a JSON string wrapping a JSON string), or single-quoted JSON (persistentStorage normalises
    // ' -> " ; schemas.ts). Decode the string the same way and re-check each layer recursively, so
    // an encoded placeholder cannot slip past and be written over real credentials.
    const tryParse = (s: string): unknown => {
      try {
        return JSON.parse(s)
      } catch {
        return undefined
      }
    }
    const decoded = tryParse(config) ?? tryParse(config.replace(/'/g, '"'))
    // A decoded string is a further encoding layer (double-encoded JSON): recurse, which re-runs
    // the substring test and attempts another decode. Each layer is strictly shorter, so this
    // terminates. A decoded object/array is walked for the placeholder as usual.
    if (typeof decoded === 'string') return configContainsRedactedPlaceholder(decoded)
    if (decoded && typeof decoded === 'object') {
      return configContainsRedactedPlaceholder(decoded)
    }
    return false
  }
  if (!config || typeof config !== 'object') return false
  if (Array.isArray(config)) return config.some(configContainsRedactedPlaceholder)
  return Object.values(config as Record<string, unknown>).some(
    configContainsRedactedPlaceholder
  )
}

/**
 * Deep-clones a config and replaces every secret-valued field (by key name, at any depth)
 * with a placeholder, and drops any `over` copy of the raw key. Use this before returning a
 * config from an admin command: a denylist-of-one (only `keys.privateKey`) previously leaked
 * `jwtSecret`, DB credentials and KMS config. Fails safe for new nestings of a known secret.
 */
export function redactConfigSecrets<T>(config: T): T {
  if (!config || typeof config !== 'object') return config
  const clone = structuredClone(config) as any
  // Redacts a value that may be a JSON-string wrapping an object/array of secrets: parse,
  // redact in place, re-serialize. A non-JSON string is returned unchanged.
  const redactJsonStringField = (value: string): string => {
    // Decode every encoding the loader accepts (plain, single-quoted, double-encoded JSON) before
    // redacting: a single JSON.parse would pass single-quoted or double-encoded credentials
    // through unmasked, leaking accessKeyId/secretAccessKey in the fetchConfig response.
    const decoded = decodeConfigJsonString(value)
    if (decoded && typeof decoded === 'object') {
      walk(decoded)
      return JSON.stringify(decoded)
    }
    // not one of the accepted JSON-string encodings: no structured secret to mask, leave as-is
    return value
  }
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    for (const key of Object.keys(node)) {
      if (CONFIG_SECRET_KEYS.has(key)) {
        node[key] = REDACTED_PLACEHOLDER
      } else if (CONFIG_URL_KEYS.has(key) && typeof node[key] === 'string') {
        node[key] = stripUrlUserinfo(node[key])
      } else if (CONFIG_URL_ARRAY_KEYS.has(key) && Array.isArray(node[key])) {
        node[key] = node[key].map((v: unknown) =>
          typeof v === 'string' ? stripUrlUserinfo(v) : v
        )
      } else if (CONFIG_JSON_STRING_KEYS.has(key) && typeof node[key] === 'string') {
        node[key] = redactJsonStringField(node[key])
      } else {
        walk(node[key])
      }
    }
  }
  walk(clone)
  // Always surface keys.privateKey as redacted when a keys object is present, even if the
  // source config did not carry it explicitly (the node's key usually comes from env/KMS, not
  // the file): preserves the "a key exists, hidden" signal clients rely on.
  if (clone.keys && typeof clone.keys === 'object') {
    clone.keys.privateKey = REDACTED_PLACEHOLDER
  }
  // the file/response can hold an `over` copy of the raw private key echoed back by a client
  delete clone.over
  return clone as T
}

/**
 * Inverse of {@link redactConfigSecrets}, used by pushConfig to make the fetch -> edit -> push
 * round-trip safe. A client (e.g. the dashboard) cannot know the node's real secrets, so the
 * config it pushes carries the redaction markers of its fetchConfig response: secret fields hold
 * the {@link REDACTED_PLACEHOLDER} literal, and credentialed URLs come back with their
 * `user:pass@` userinfo stripped (and NO placeholder marker at all). Shallow-merging either over
 * the live config would blank a real secret - the stripped URL silently so, because it looks like
 * an ordinary value.
 *
 * This walks `incoming` against `reference` (the live/on-disk config the markers came from) and,
 * wherever a leaf is still in its redacted form, restores the reference's real value:
 *  - a secret field equal to the placeholder -> the reference's value, or, when the reference has
 *    none (e.g. keys.privateKey, which fetchConfig surfaces as redacted even when the key lives in
 *    env/KMS, not the file), the field is dropped so the placeholder is never persisted;
 *  - a URL/URL-array field whose value equals the credential-stripped reference URL -> the
 *    reference's credentialed URL;
 *  - JSON-string fields (dockerRegistrysAuth, persistentStorage, dockerComputeEnvironments) are
 *    parsed, restored inside against the reference's parsed value, and re-serialized.
 *
 * A genuinely changed value (a new secret, a different URL) does not match the redacted form and
 * is kept as pushed. Returns a deep clone of `incoming`; `reference` is not mutated. Callers
 * should still run {@link configContainsRedactedPlaceholder} on the result as a safety net: a
 * placeholder that survives came from a path this cannot map and must not be written.
 */
export function restoreRedactedConfigValues<T>(incoming: T, reference: unknown): T {
  if (!incoming || typeof incoming !== 'object') return incoming
  const clone = structuredClone(incoming) as any

  const restoreJsonStringField = (value: string, ref: unknown): string => {
    const parsedValue = decodeConfigJsonString(value)
    if (!parsedValue || typeof parsedValue !== 'object') return value
    // Decode the reference independently of how it is stored (object or JSON string, any accepted
    // encoding), so the real secrets match whichever representation each side uses.
    walk(parsedValue, decodeConfigJsonString(ref))
    return JSON.stringify(parsedValue)
  }

  const walk = (node: any, ref: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], Array.isArray(ref) ? ref[i] : undefined)
      }
      return
    }
    const refObj =
      ref && typeof ref === 'object' && !Array.isArray(ref)
        ? (ref as Record<string, unknown>)
        : undefined
    for (const key of Object.keys(node)) {
      const refVal = refObj ? refObj[key] : undefined
      if (CONFIG_SECRET_KEYS.has(key)) {
        if (typeof node[key] === 'string' && node[key].includes(REDACTED_PLACEHOLDER)) {
          if (refVal !== undefined) {
            node[key] = refVal
          } else if (key === 'privateKey') {
            // keys.privateKey is the one secret fetchConfig surfaces as redacted even when it is
            // absent from the file (the key comes from env/KMS). It maps to no file value, so drop
            // it: the live config's key stands and the placeholder is never persisted.
            delete node[key]
          }
          // Any other secret placeholder with no reference value is left in place on purpose: it
          // came from a key the live config does not hold, so the caller's safety-net check
          // (configContainsRedactedPlaceholder) rejects the push rather than guess a secret.
        }
      } else if (CONFIG_URL_KEYS.has(key) && typeof node[key] === 'string') {
        if (typeof refVal === 'string' && node[key] === stripUrlUserinfo(refVal)) {
          node[key] = refVal
        }
      } else if (CONFIG_URL_ARRAY_KEYS.has(key) && Array.isArray(node[key])) {
        // Match each pushed URL to a reference endpoint by VALUE, not array position: a client may
        // reorder or drop entries, which would make a positional lookup compare against the wrong
        // reference and silently save a credential-free URL.
        const refUrls = Array.isArray(refVal)
          ? (refVal.filter((r) => typeof r === 'string') as string[])
          : []
        node[key] = node[key].map((v: unknown) => {
          if (typeof v !== 'string') return v
          // reference endpoints whose credential-stripped form equals this pushed value
          const matches = Array.from(
            new Set(refUrls.filter((r) => stripUrlUserinfo(r) === v))
          )
          if (matches.length === 1) return matches[0] // unambiguous: restore the credentialed URL
          // 0 matches: a genuinely new or already-clean URL - keep as pushed. >1 distinct matches:
          // the stripped form maps to several different credentialed endpoints, so we cannot tell
          // which credentials belong here - mark it redacted so the safety-net check rejects the
          // push rather than silently persist a credential-free URL.
          return matches.length === 0 ? v : REDACTED_PLACEHOLDER
        })
      } else if (CONFIG_JSON_STRING_KEYS.has(key)) {
        if (typeof node[key] === 'string') {
          node[key] = restoreJsonStringField(node[key], refVal)
        } else if (node[key] && typeof node[key] === 'object') {
          // Incoming is the normalized object form (e.g. a prior pushConfig response echoed back),
          // while the file may store this field as a JSON string. Decode the reference so its real
          // secrets match regardless of which representation each side uses.
          walk(node[key], decodeConfigJsonString(refVal))
        }
      } else {
        walk(node[key], refVal)
      }
    }
  }
  walk(clone, reference)
  return clone as T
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

  // realBucket mode (S3/Ceph) exists to hard-cap each bucket, so it needs a positive effective
  // maxBucketSizeBytes — else createNewBucket would provision UNCAPPED buckets (fail-open). This is
  // checked HERE, after the PERSISTENT_STORAGE_MAX_BUCKET_SIZE override above, so an env-supplied quota
  // counts: the schema refinement cannot see it (it runs on the parsed JSON before the override). The
  // backend constructor re-checks it as defence in depth.
  if (
    config.persistentStorage?.enabled &&
    (config.persistentStorage.options as any)?.mode === 'realBucket' &&
    !(
      typeof config.persistentStorage.maxBucketSizeBytes === 'number' &&
      config.persistentStorage.maxBucketSizeBytes > 0
    )
  ) {
    CONFIG_LOGGER.error(
      'persistentStorage.maxBucketSizeBytes must be a positive byte count when options.mode is ' +
        "'realBucket' (the per-bucket hard quota, settable via PERSISTENT_STORAGE or " +
        'PERSISTENT_STORAGE_MAX_BUCKET_SIZE); otherwise buckets would be created uncapped'
    )
    throw new Error('Configuration validation failed')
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

const PERSISTENT_STORAGE_SECRET_KEYS = [
  'secretAccessKey',
  'accessKeyId',
  'adminSecretAccessKey',
  'adminAccessKeyId'
] as const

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
