import { expect } from 'chai'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { getAddress } from 'ethers'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { getConfiguration, loadConfigFromFile } from '../../utils/config.js'
import {
  OverrideEnvConfig,
  TEST_ENV_CONFIG_PATH,
  buildEnvOverrideConfig,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'
import { ENVIRONMENT_VARIABLES, EnvVariable, JobType } from '../../utils/constants.js'
import {
  DEFAULT_DB_INIT_MAX_ATTEMPTS,
  DEFAULT_DB_INIT_MAX_RETRY_DELAY,
  DEFAULT_DB_INIT_RETRY_DELAY
} from '../../utils/config/constants.js'
import { OceanNode } from '../../OceanNode.js'
import { KeyManager } from '../../components/KeyManager/index.js'

let config: OceanNodeConfig
describe('Should validate configuration from JSON', () => {
  let envOverrides: OverrideEnvConfig[]
  before(async () => {
    envOverrides = buildEnvOverrideConfig(
      [
        ENVIRONMENT_VARIABLES.DB_TYPE,
        ENVIRONMENT_VARIABLES.DB_URL,
        ENVIRONMENT_VARIABLES.DB_USERNAME,
        ENVIRONMENT_VARIABLES.DB_PASSWORD
      ],
      ['elasticsearch', 'http://127.0.0.1:9200', 'elastic', 'changeme']
    )
    envOverrides = await setupEnvironment(TEST_ENV_CONFIG_PATH, envOverrides)
    config = await getConfiguration(true)
  })

  it('should get indexer networks from config', () => {
    expect(Object.keys(config.indexingNetworks).length).to.be.equal(1)
    expect(config.indexingNetworks['8996']).to.not.equal(undefined)
    expect(config.indexingNetworks['8996'].chainId).to.be.equal(8996)
    expect(config.indexingNetworks['8996'].rpc).to.be.equal('http://127.0.0.1:8545')
    expect(config.indexingNetworks['8996'].network).to.be.equal('development')
    expect(config.indexingNetworks['8996'].chunkSize).to.be.equal(100)
  })

  it('should have indexer', () => {
    expect(config.hasIndexer).to.be.equal(true)
    // the database comes from the env vars: the config file has no database section
    expect(config.dbConfig.dbType).to.be.equal('elasticsearch')
    expect(config.dbConfig.url).to.be.equal('http://127.0.0.1:9200')
  })

  it('should have HTTP', () => {
    expect(config.hasHttp).to.be.equal(true)
    expect(config.httpPort).to.be.equal(8001)
  })

  it('should default trustProxy to false when unset', () => {
    // Secure default: X-Forwarded-For is not trusted unless the operator opts in.
    expect(config.trustProxy).to.be.equal(false)
  })

  it('should have P2P', () => {
    expect(config.hasP2P).to.be.equal(true)
    expect(config.p2pConfig).to.not.be.equal(null)
    expect(config.p2pConfig.bootstrapNodes).to.not.be.equal(null)
    expect(config.p2pConfig.bootstrapNodes.length).to.be.equal(0)
  })
  it('should have defaults set', () => {
    expect(config.isBootstrap).to.be.equal(false)
    expect(config.validateUnsignedDDO).to.be.equal(true)
  })
  after(async () => {
    // the database type must not stay selected for the tests that come after
    await tearDownEnvironment(envOverrides)
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})

describe('Should validate database init retry configuration', () => {
  // returns the config built with the given DB_INIT_* values, or the thrown error
  async function configWith(values: {
    attempts?: string
    delay?: string
    maxDelay?: string
  }): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const envVars: EnvVariable[] = []
    const envValues: string[] = []
    if (values.attempts !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.DB_INIT_MAX_ATTEMPTS)
      envValues.push(values.attempts)
    }
    if (values.delay !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.DB_INIT_RETRY_DELAY)
      envValues.push(values.delay)
    }
    if (values.maxDelay !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.DB_INIT_MAX_RETRY_DELAY)
      envValues.push(values.maxDelay)
    }
    // setupEnvironment() reloads the configuration itself, so an invalid value already throws
    // there — it must be inside the try. The override array records the original values as it
    // goes, so it is still usable for the teardown after a throw.
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('should apply the documented defaults when the variables are not set', async () => {
    const { config: conf, error } = await configWith({})
    expect(error).to.be.equal(undefined)
    expect(conf.dbInitMaxAttempts).to.be.equal(DEFAULT_DB_INIT_MAX_ATTEMPTS)
    expect(conf.dbInitRetryDelay).to.be.equal(DEFAULT_DB_INIT_RETRY_DELAY)
    expect(conf.dbInitMaxRetryDelay).to.be.equal(DEFAULT_DB_INIT_MAX_RETRY_DELAY)
  })

  it('should coerce the environment variables to numbers', async () => {
    const { config: conf, error } = await configWith({
      attempts: '3',
      delay: '500',
      maxDelay: '5000'
    })
    expect(error).to.be.equal(undefined)
    expect(conf.dbInitMaxAttempts).to.be.equal(3)
    expect(conf.dbInitRetryDelay).to.be.equal(500)
    expect(conf.dbInitMaxRetryDelay).to.be.equal(5000)
  })

  // 0 attempts would never enter the retry loop, so Database.init() would not be called at
  // all and the node would silently boot without any database
  it('should refuse to start when the number of attempts is zero or negative', async () => {
    for (const attempts of ['0', '-1']) {
      const { config: conf, error } = await configWith({ attempts })
      expect(conf, `attempts=${attempts} should not produce a config`).to.be.equal(
        undefined
      )
      expect(error?.message).to.be.equal('Configuration validation failed')
    }
  })

  it('should refuse to start on a non-numeric value', async () => {
    const { config: conf, error } = await configWith({ attempts: 'abc' })
    expect(conf).to.be.equal(undefined)
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  it('should refuse to start when a delay is zero', async () => {
    const { config: conf, error } = await configWith({ delay: '0' })
    expect(conf).to.be.equal(undefined)
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})

describe('Should select the database from DB_TYPE', () => {
  const ELASTIC_URL = 'http://localhost:9200'
  const POSTGRES_URL = 'postgresql://localhost:5432/ocean'
  const TEST_CONFIG_FILE = '$HOME/config.json'
  let configPathWithDb: string

  before(() => {
    // the test config file has no database section; this copy selects Elasticsearch
    const withDb = {
      ...loadConfigFromFile(TEST_CONFIG_FILE),
      dbConfig: {
        dbType: 'elasticsearch',
        url: ELASTIC_URL,
        username: 'elastic',
        password: 'changeme'
      }
    }
    configPathWithDb = path.join(os.tmpdir(), `ocean-config-db-${process.pid}.json`)
    fs.writeFileSync(configPathWithDb, JSON.stringify(withDb))
  })

  // returns the config built with the given variables, or the thrown error
  async function configWith(
    vars: { type?: string; url?: string; username?: string; password?: string },
    configPath?: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const overrides = buildEnvOverrideConfig(
      [
        ENVIRONMENT_VARIABLES.DB_TYPE,
        ENVIRONMENT_VARIABLES.DB_URL,
        ENVIRONMENT_VARIABLES.DB_USERNAME,
        ENVIRONMENT_VARIABLES.DB_PASSWORD,
        ...(configPath ? [ENVIRONMENT_VARIABLES.CONFIG_PATH] : [])
      ],
      [
        vars.type,
        vars.url,
        vars.username,
        vars.password,
        ...(configPath ? [configPath] : [])
      ]
    )
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('should refuse to start with no DB_TYPE, also when DB_URL is set', async () => {
    for (const vars of [
      {},
      { url: ELASTIC_URL, username: 'ocean', password: 'secret' },
      { url: POSTGRES_URL, username: 'ocean', password: 'secret' }
    ]) {
      const { config: conf, error } = await configWith(vars)
      expect(conf).to.be.equal(undefined)
      expect(error?.message).to.be.equal('Configuration validation failed')
    }
  })

  it('should use SQLite when DB_TYPE is sqlite, and ignore DB_URL', async () => {
    const { config: conf, error } = await configWith({ type: 'sqlite', url: ELASTIC_URL })
    expect(error).to.be.equal(undefined)
    expect(conf.dbConfig).to.deep.equal({ dbType: 'sqlite' })
  })

  it('should refuse a database section of the config file that is not an object', async () => {
    const file = path.join(os.tmpdir(), `ocean-config-bad-db-${process.pid}.json`)
    const config = { ...loadConfigFromFile(TEST_CONFIG_FILE), dbConfig: POSTGRES_URL }
    fs.writeFileSync(file, JSON.stringify(config))
    const { config: conf, error } = await configWith({}, file)
    fs.rmSync(file, { force: true })
    expect(conf).to.be.equal(undefined)
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  it('should refuse an unknown DB_TYPE', async () => {
    const { config: conf, error } = await configWith({ type: 'mongo' })
    expect(conf).to.be.equal(undefined)
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  for (const [type, url] of [
    ['elasticsearch', ELASTIC_URL],
    ['postgresql', POSTGRES_URL]
  ]) {
    it(`should build the ${type} configuration when all three values are set`, async () => {
      const { config: conf, error } = await configWith({
        type,
        url,
        username: 'ocean',
        password: 'secret'
      })
      expect(error).to.be.equal(undefined)
      expect(conf.dbConfig).to.deep.equal({
        dbType: type,
        url,
        username: 'ocean',
        password: 'secret'
      })
    })

    it(`should refuse to start on ${type} when DB_URL is empty`, async () => {
      const { config: conf, error } = await configWith({
        type,
        url: '',
        username: 'ocean',
        password: 'secret'
      })
      expect(conf).to.be.equal(undefined)
      expect(error?.message).to.be.equal('Configuration validation failed')
    })

    it(`should refuse to start on ${type} when DB_PASSWORD is empty`, async () => {
      const { config: conf, error } = await configWith({
        type,
        url,
        username: 'ocean',
        password: ''
      })
      expect(conf).to.be.equal(undefined)
      expect(error?.message).to.be.equal('Configuration validation failed')
    })
  }

  it('should keep the config file values for the DB_* variables that are empty', async () => {
    // `DB_TYPE=${DB_TYPE}` in a compose file gives an empty value
    const { config: conf, error } = await configWith(
      { type: '', url: '', username: '', password: '' },
      configPathWithDb
    )
    expect(error).to.be.equal(undefined)
    expect(conf.dbConfig.dbType).to.be.equal('elasticsearch')
    expect(conf.dbConfig.url).to.be.equal(ELASTIC_URL)
  })

  it('should not check the DB_URL scheme: the driver connects to it as given', async () => {
    const { config: conf, error } = await configWith({
      type: 'postgresql',
      url: 'localhost:5432',
      username: 'ocean',
      password: 'secret'
    })
    expect(error).to.be.equal(undefined)
    expect(conf.dbConfig.url).to.be.equal('localhost:5432')
  })

  it('should keep the config file values for the DB_* variables that are not set', async () => {
    const { config: conf, error } = await configWith(
      { password: 'secret' },
      configPathWithDb
    )
    expect(error).to.be.equal(undefined)
    expect(conf.dbConfig).to.deep.equal({
      dbType: 'elasticsearch',
      url: ELASTIC_URL,
      username: 'elastic',
      password: 'secret'
    })
  })

  after(() => {
    fs.rmSync(configPathWithDb, { force: true })
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})

describe('Should validate P2P config from environment variables', () => {
  let config: OceanNodeConfig
  let envOverrides: OverrideEnvConfig[]

  before(async () => {
    envOverrides = buildEnvOverrideConfig(
      [
        ENVIRONMENT_VARIABLES.P2P_ipV4BindAddress,
        ENVIRONMENT_VARIABLES.P2P_ipV4BindTcpPort,
        ENVIRONMENT_VARIABLES.P2P_ipV6BindAddress,
        ENVIRONMENT_VARIABLES.P2P_MIN_CONNECTIONS,
        ENVIRONMENT_VARIABLES.P2P_MAX_CONNECTIONS
      ],
      ['127.0.0.1', '9999', '::2', '5', '500']
    )
    envOverrides = await setupEnvironment(TEST_ENV_CONFIG_PATH, envOverrides)
    config = await getConfiguration(true)
  })

  it('should override P2P config values from environment variables', () => {
    expect(config.p2pConfig).to.not.be.equal(null)
    expect(config.p2pConfig.ipV4BindAddress).to.be.equal('127.0.0.1')
    expect(config.p2pConfig.ipV4BindTcpPort).to.be.equal(9999)
    expect(config.p2pConfig.ipV6BindAddress).to.be.equal('::2')
    expect(config.p2pConfig.minConnections).to.be.equal(5)
    expect(config.p2pConfig.maxConnections).to.be.equal(500)
  })

  it('should maintain non-overridden P2P config values from config.json', () => {
    expect(config.p2pConfig.enableIPV4).to.be.equal(true)
    expect(config.p2pConfig.enableIPV6).to.be.equal(true)
    expect(config.p2pConfig.upnp).to.be.equal(true)
    expect(config.p2pConfig.autoNat).to.be.equal(true)
    expect(config.p2pConfig.bootstrapNodes).to.not.be.equal(null)
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
    delete process.env[ENVIRONMENT_VARIABLES.P2P_ipV4BindAddress.name]
    delete process.env[ENVIRONMENT_VARIABLES.P2P_ipV4BindTcpPort.name]
    delete process.env[ENVIRONMENT_VARIABLES.P2P_ipV6BindAddress.name]
    delete process.env[ENVIRONMENT_VARIABLES.P2P_MIN_CONNECTIONS.name]
    delete process.env[ENVIRONMENT_VARIABLES.P2P_MAX_CONNECTIONS.name]
  })
})

describe('Should validate PERSISTENT_STORAGE_QUOTA_ENFORCED override', () => {
  // Builds config with a persistentStorage section that sets quotaEnforced to `configEnforced`,
  // plus an optional PERSISTENT_STORAGE_QUOTA_ENFORCED env override, and returns the resulting
  // quotaEnforced. The override must accept explicit true/false forms case-insensitively and must
  // NOT silently disable an enforced config on an unrecognized value (fail-open of a safety gate).
  async function enforcedWith(
    configEnforced: boolean,
    override?: string
  ): Promise<boolean | undefined> {
    const envVars: EnvVariable[] = [ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE]
    const envValues: string[] = [
      JSON.stringify({
        enabled: true,
        type: 'localfs',
        quotaEnforced: configEnforced,
        options: { folder: '/tmp/ocean-ps-qe-test' }
      })
    ]
    if (override !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE_QUOTA_ENFORCED)
      envValues.push(override)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    // For the no-override case, an env value inherited from the test process would override the
    // config and make the assertion read that instead of the configured value. setupEnvironment
    // only manages the variables it is given, so clear this one explicitly and restore it after.
    const qeName = ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE_QUOTA_ENFORCED.name
    const savedQe = override === undefined ? process.env[qeName] : undefined
    if (override === undefined) delete process.env[qeName]
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      const cfg = await getConfiguration(true)
      return (cfg.persistentStorage as { quotaEnforced?: boolean } | undefined)
        ?.quotaEnforced
    } finally {
      await tearDownEnvironment(overrides)
      // getConfiguration caches in a module global; the config was last built with qeName deleted.
      // After restoring it, force a reload so the cached config matches process.env again and a
      // later suite's non-forced read does not pick up the stale, var-deleted configuration.
      if (override === undefined && savedQe !== undefined) {
        process.env[qeName] = savedQe
        await getConfiguration(true)
      }
    }
  }

  it('keeps an enforced config under an uppercase TRUE override (not silently disabled)', async () => {
    expect(await enforcedWith(true, 'TRUE')).to.equal(true)
  })

  it('accepts explicit false forms (case-insensitive) to disable enforcement', async () => {
    expect(await enforcedWith(true, 'FALSE')).to.equal(false)
    expect(await enforcedWith(true, 'No')).to.equal(false)
    expect(await enforcedWith(true, '0')).to.equal(false)
  })

  it('accepts explicit true forms (case-insensitive) to enable enforcement', async () => {
    expect(await enforcedWith(false, 'True')).to.equal(true)
    expect(await enforcedWith(false, 'YES')).to.equal(true)
    expect(await enforcedWith(false, '1')).to.equal(true)
  })

  it('keeps the configured value when the override is unrecognized', async () => {
    expect(await enforcedWith(true, 'maybe')).to.equal(true)
    expect(await enforcedWith(false, 'garbage')).to.equal(false)
  })

  it('keeps the configured value when there is no override', async () => {
    expect(await enforcedWith(true)).to.equal(true)
    expect(await enforcedWith(false)).to.equal(false)
  })
})

describe('JobType enum', () => {
  // The numeric values are part of the on-chain claim ABI, so a silent renumbering here would
  // change which subsidy path a job resolves to on-chain. Pin them.
  it('has stable numeric values NONE=0, COMPUTE=1, SERVICE=2', () => {
    expect(JobType.NONE).to.be.equal(0)
    expect(JobType.COMPUTE).to.be.equal(1)
    expect(JobType.SERVICE).to.be.equal(2)
  })
})

describe('Should validate SUBSIDY_PROVIDERS configuration', () => {
  // Mixed/lower-case inputs — the schema must normalize these to EIP-55 checksummed form.
  const ADDR_A_LOWER = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238'
  const ADDR_B_LOWER = '0x0000000000000000000000000000000000000abc'

  // Build a config with a given SUBSIDY_PROVIDERS value (or without the var when undefined),
  // returning the parsed config or the thrown error.
  async function configWith(
    subsidyProviders?: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const envVars: EnvVariable[] = []
    const envValues: string[] = []
    if (subsidyProviders !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDERS)
      envValues.push(subsidyProviders)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('parses a valid per-chain map into a checksummed list', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '8996': [ADDR_A_LOWER, ADDR_B_LOWER] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.not.be.equal(null)
    expect(conf.subsidyProviders['8996']).to.deep.equal([
      getAddress(ADDR_A_LOWER),
      getAddress(ADDR_B_LOWER)
    ])
    // normalized, not the raw lower-case input
    expect(conf.subsidyProviders['8996'][0]).to.not.be.equal(ADDR_A_LOWER)
  })

  it('defaults to null when unset', async () => {
    const { config: conf, error } = await configWith()
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.be.equal(null)
  })

  it('collapses an invalid address to null rather than throwing', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '8996': ['0xnot-an-address'] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.be.equal(null)
  })

  it('collapses malformed JSON to null rather than throwing', async () => {
    const { config: conf, error } = await configWith('{ this is not json ]')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.be.equal(null)
  })

  it('collapses a non-canonical chain-id key to null rather than storing it', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '0x2105': [ADDR_A_LOWER] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.be.equal(null)
  })

  it('applies the env var value (env overrides config.json)', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '137': [ADDR_A_LOWER] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders['137']).to.deep.equal([getAddress(ADDR_A_LOWER)])
  })

  it('de-duplicates a chain list (escrow counts unique sponsors)', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '8996': [ADDR_A_LOWER, ADDR_A_LOWER, ADDR_B_LOWER] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders['8996']).to.deep.equal([
      getAddress(ADDR_A_LOWER),
      getAddress(ADDR_B_LOWER)
    ])
  })

  it('collapses to null when a chain exceeds the per-lock unique-sponsor cap', async () => {
    // 11 unique valid addresses > MAX_SUBSIDY_PROVIDERS_PER_LOCK (10)
    const many = Array.from(
      { length: 11 },
      (_, i) => '0x' + String(i + 1).padStart(40, '0')
    )
    const { config: conf, error } = await configWith(JSON.stringify({ '8996': many }))
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviders).to.be.equal(null)
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
    delete process.env[ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDERS.name]
  })
})

describe('Should validate SUBSIDY_PROVIDER_ALLOWED_IMAGES configuration', () => {
  const ADDR_LOWER = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238'
  const IMAGE_TAG = 'oceanprotocol/algo:1.0'
  const IMAGE_DIGEST = 'oceanprotocol/algo@sha256:' + 'a'.repeat(64)

  // Build a config with a given SUBSIDY_PROVIDER_ALLOWED_IMAGES value (or without the var when
  // undefined), returning the parsed config or the thrown error.
  async function configWith(
    allowedImages?: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const envVars: EnvVariable[] = []
    const envValues: string[] = []
    if (allowedImages !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDER_ALLOWED_IMAGES)
      envValues.push(allowedImages)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('defaults to null when unset', async () => {
    const { config: conf, error } = await configWith()
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages).to.be.equal(null)
  })

  it('parses {} (zero keys) as an empty map, not null (means "no restrictions")', async () => {
    const { config: conf, error } = await configWith('{}')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages).to.deep.equal({})
  })

  it('parses a populated map, checksumming the address keys and keeping image refs as-is', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ [ADDR_LOWER]: [IMAGE_TAG, IMAGE_DIGEST] })
    )
    expect(error).to.be.equal(undefined)
    const map = conf.subsidyProviderAllowedImages
    expect(map).to.not.be.equal(null)
    expect(Object.keys(map)).to.deep.equal([getAddress(ADDR_LOWER)])
    expect(map[getAddress(ADDR_LOWER)]).to.deep.equal([IMAGE_TAG, IMAGE_DIGEST])
    // key normalized, not the raw lower-case input
    expect(map[ADDR_LOWER]).to.be.equal(undefined)
  })

  it('collapses malformed JSON to null rather than throwing', async () => {
    const { config: conf, error } = await configWith('{ not json ]')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages).to.be.equal(null)
  })

  it('collapses an invalid address key to null', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ '0xnot-an-address': [IMAGE_TAG] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages).to.be.equal(null)
  })

  it('collapses a malformed value (image list is not an array) to null', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ [ADDR_LOWER]: 'oceanprotocol/algo:1.0' })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages).to.be.equal(null)
  })

  it('trims image entries and drops empty strings', async () => {
    const { config: conf, error } = await configWith(
      JSON.stringify({ [ADDR_LOWER]: ['  ' + IMAGE_TAG + '  ', '', '   '] })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderAllowedImages[getAddress(ADDR_LOWER)]).to.deep.equal([
      IMAGE_TAG
    ])
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
    delete process.env[ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDER_ALLOWED_IMAGES.name]
  })
})

describe('Should validate SUBSIDY_PROVIDER_FILTER configuration', () => {
  async function configWith(
    filter?: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const envVars: EnvVariable[] = []
    const envValues: string[] = []
    if (filter !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDER_FILTER)
      envValues.push(filter)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('defaults to false when unset', async () => {
    const { config: conf, error } = await configWith()
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderFilter).to.be.equal(false)
  })

  it('parses "true" as true', async () => {
    const { config: conf, error } = await configWith('true')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderFilter).to.be.equal(true)
  })

  it('parses "1" as true', async () => {
    const { config: conf, error } = await configWith('1')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderFilter).to.be.equal(true)
  })

  it('parses an unrelated value as false', async () => {
    const { config: conf, error } = await configWith('off')
    expect(error).to.be.equal(undefined)
    expect(conf.subsidyProviderFilter).to.be.equal(false)
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
    delete process.env[ENVIRONMENT_VARIABLES.SUBSIDY_PROVIDER_FILTER.name]
  })
})

describe('Should resolve the instance id', () => {
  async function instanceIdWith(
    instanceId?: string
  ): Promise<{ id: string; peerId: string }> {
    const envVars: EnvVariable[] = []
    const envValues: string[] = []
    if (instanceId !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.INSTANCE_ID)
      envValues.push(instanceId)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      const conf = await getConfiguration(true)
      const keyManager = new KeyManager(conf)
      const node = OceanNode.getInstance(
        conf,
        null,
        null,
        null,
        null,
        keyManager,
        null,
        true
      )
      return { id: node.getInstanceId(), peerId: keyManager.getPeerIdString() }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  // the hostname of a container changes when the container is made again
  it('should use the peer id when INSTANCE_ID is not set', async () => {
    const { id, peerId } = await instanceIdWith()
    expect(id).to.be.equal(peerId)
  })

  it('should use INSTANCE_ID when it is set', async () => {
    expect((await instanceIdWith('node-a')).id).to.be.equal('node-a')
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})

describe('Should validate IS_ENTERPRISE configuration', () => {
  const DB_ENV_VARS = [ENVIRONMENT_VARIABLES.DB_TYPE, ENVIRONMENT_VARIABLES.DB_URL]
  const DB_ENV_VALUES = ['sqlite', 'http://localhost:8108/?apiKey=xyz']

  // IS_ENTERPRISE is always overridden, so a value inherited from the test process can not
  // leak in: undefined is stored as the string 'undefined', which the config builder treats
  // as unset
  async function configWith(
    isEnterprise?: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const overrides = buildEnvOverrideConfig(
      [...DB_ENV_VARS, ENVIRONMENT_VARIABLES.IS_ENTERPRISE],
      [...DB_ENV_VALUES, isEnterprise]
    )
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('defaults to false when unset', async () => {
    const { config: conf, error } = await configWith()
    expect(error).to.be.equal(undefined)
    expect(conf.isEnterprise).to.be.equal(false)
  })

  it('parses "true" as true', async () => {
    const { config: conf, error } = await configWith('true')
    expect(error).to.be.equal(undefined)
    expect(conf.isEnterprise).to.be.equal(true)
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
    delete process.env[ENVIRONMENT_VARIABLES.IS_ENTERPRISE.name]
  })
})

describe('Should validate persistent storage bucket sharing configuration', () => {
  const PERSISTENT_STORAGE_JSON = JSON.stringify({
    enabled: true,
    type: 'localfs',
    accessLists: [],
    options: { folder: '/tmp/ocean-ps-config-test' }
  })

  async function configWith(allowSharing?: string): Promise<OceanNodeConfig> {
    const envVars = [ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE]
    const envValues = [PERSISTENT_STORAGE_JSON]
    if (allowSharing !== undefined) {
      envVars.push(ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING)
      envValues.push(allowSharing)
    }
    const overrides = buildEnvOverrideConfig(envVars, envValues)
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return await getConfiguration(true)
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  it('should disable bucket sharing by default', async () => {
    const conf = await configWith()
    expect(conf.persistentStorage.allowBucketSharing).to.be.equal(false)
  })

  it('should disable bucket sharing from the environment variable', async () => {
    const conf = await configWith('false')
    expect(conf.persistentStorage.allowBucketSharing).to.be.equal(false)
    expect((conf as any).PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING).to.be.equal(undefined)
  })

  it('should enable bucket sharing from the environment variable', async () => {
    const conf = await configWith('true')
    expect(conf.persistentStorage.allowBucketSharing).to.be.equal(true)
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})

// Guards the DOCKER_COMPUTE_ENVIRONMENTS *environment-variable* entrypoint. Unlike the
// config.json path (which lands on the schema as an array and is validated directly), the
// env var arrives as a JSON string; the config schema must still run C2DDockerConfigSchema
// on the parsed value, otherwise an invalid compute config — e.g. a GPU missing its
// mandatory `memoryTotal` (VRAM) — would slip through buildMergedConfig unvalidated.
describe('Should validate DOCKER_COMPUTE_ENVIRONMENTS from the environment variable', () => {
  // Builds the config with DOCKER_COMPUTE_ENVIRONMENTS set to the given JSON string, and
  // returns the built config or the thrown error. Mirrors the retry-config helper above.
  async function configWithDockerEnv(
    dockerEnvJson: string
  ): Promise<{ config?: OceanNodeConfig; error?: Error }> {
    const overrides = buildEnvOverrideConfig(
      [ENVIRONMENT_VARIABLES.DOCKER_COMPUTE_ENVIRONMENTS],
      [dockerEnvJson]
    )
    try {
      await setupEnvironment(TEST_ENV_CONFIG_PATH, overrides)
      return { config: await getConfiguration(true) }
    } catch (error) {
      return { error }
    } finally {
      await tearDownEnvironment(overrides)
    }
  }

  const dockerEnvWithGpu = (gpuExtra: Record<string, unknown>) =>
    JSON.stringify([
      {
        socketPath: '/var/run/docker.sock',
        resources: [{ id: 'gpu0', kind: 'discrete', type: 'gpu', total: 1, ...gpuExtra }],
        environments: [
          {
            storageExpiry: 604800,
            maxJobDuration: 3600,
            minJobDuration: 60,
            resources: [{ id: 'cpu' }, { id: 'ram' }, { id: 'disk' }, { id: 'gpu0' }],
            fees: { '1': [{ feeToken: '0x123', prices: [{ id: 'gpu0', price: 5 }] }] }
          }
        ]
      }
    ])

  it('rejects a GPU missing memoryTotal supplied via the env var', async () => {
    const { config: conf, error } = await configWithDockerEnv(dockerEnvWithGpu({}))
    expect(conf, 'a GPU without memoryTotal must not produce a config').to.be.equal(
      undefined
    )
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  it('rejects a GPU with an unparseable memoryTotal supplied via the env var', async () => {
    const { config: conf, error } = await configWithDockerEnv(
      dockerEnvWithGpu({ memoryTotal: 'lots' })
    )
    expect(conf).to.be.equal(undefined)
    expect(error?.message).to.be.equal('Configuration validation failed')
  })

  it('accepts a GPU with a valid memoryTotal supplied via the env var', async () => {
    const { config: conf, error } = await configWithDockerEnv(
      dockerEnvWithGpu({ memoryTotal: '16 GiB' })
    )
    expect(error).to.be.equal(undefined)
    expect(conf.dockerComputeEnvironments[0].resources[0].memoryTotal).to.be.equal(
      '16 GiB'
    )
  })

  after(() => {
    delete process.env.CONFIG_PATH
    delete process.env.PRIVATE_KEY
  })
})
