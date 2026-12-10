import { assert, expect } from 'chai'
import { JsonRpcProvider, Signer, ethers, parseUnits } from 'ethers'
import { Readable } from 'stream'
import OceanToken from '@oceanprotocol/contracts/artifacts/contracts/utils/OceanToken.sol/OceanToken.json' with { type: 'json' }
import EscrowJson from '@oceanprotocol/contracts/artifacts/contracts/escrow/Escrow.sol/Escrow.json' with { type: 'json' }
import OPFSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OPFSubsidyProvider.sol/OPFSubsidyProvider.json' with { type: 'json' }
import OneTimeSubsidyProvider from '@oceanprotocol/contracts/artifacts/contracts/subsidy/OneTimeSubsidyProvider.sol/OneTimeSubsidyProvider.json' with { type: 'json' }
import { Database } from '../../components/database/index.js'
import { OceanIndexer } from '../../components/Indexer/index.js'
import { OceanNode } from '../../OceanNode.js'
import { RPCS } from '../../@types/blockchain.js'
import {
  DEVELOPMENT_CHAIN_ID,
  getOceanArtifactsAdresses,
  getOceanArtifactsAdressesByChainId,
  getDiscoveredSubsidyProviders,
  clearDiscoveredSubsidyProviders
} from '../../utils/address.js'
import {
  ENVIRONMENT_VARIABLES,
  JobType,
  PROTOCOL_COMMANDS
} from '../../utils/constants.js'
import {
  SubsidyEventsHandler,
  SubsidyProvidersHandler
} from '../../components/core/handler/subsidyHandler.js'
import {
  DEFAULT_TEST_TIMEOUT,
  OverrideEnvConfig,
  buildEnvOverrideConfig,
  getMockSupportedNetworks,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'
import { streamToString } from '../../utils/util.js'
import { waitForCondition } from './testUtils.js'
import { getConfiguration } from '../../utils/config.js'
import { homedir } from 'os'

// End-to-end coverage for SUBSIDY-PROVIDER indexing. Drives the OPF (rolling-window) and OneTime
// provider contracts on the local chain and asserts the node's indexer:
//   - writes the providers' own events (SubsidyLocked / SubsidyGranted / TokenLimitsSet /
//     TokenConfigSet / SubsidyModeConfigSet) into the `subsidy_events` collection,
//   - classifies each provider in `subsidy_providers` (kind rolling-window vs one-time, mode,
//     version seeded via eth_call),
//   - returns both via getSubsidyEvents / getSubsidyProviders,
//   - discovers each provider's address from the escrow `provider` field.
//
// Providers are DEPLOYED BY THE TEST (Barge does not ship them) and registered with the indexer
// via `config.subsidyProviders` BEFORE the indexer starts, so every event they emit after the
// crawl head is address-routed to the subsidy processor. The suite skips when Escrow/Ocean are not
// deployed locally.
describe('Subsidy provider indexing (events + characteristics + query commands)', () => {
  const MODE_REFUND_ONLY = 1
  const MODE_PREPAID_ONLY = 2
  const jobType = JobType.COMPUTE

  let database: Database
  let oceanNode: OceanNode
  let indexer: OceanIndexer
  let provider: JsonRpcProvider
  let nodeAccount: Signer
  let payerAccount: Signer
  let nodeAddress: string
  let payerAddress: string
  let paymentToken: string
  let escrowAddress: string
  let tokenContract: any
  let escrowAsNode: any
  let opfProviderAddress: string | null = null
  let oneTimeProviderAddress: string | null = null

  const chainId = DEVELOPMENT_CHAIN_ID
  const LOCK_AMOUNT = parseUnits('1', 18)
  const LOCK_DURATION = 100000
  const FUND = parseUnits('100000', 18)
  const BIG = parseUnits('1000000', 18)
  let jobSeq = BigInt(Date.now())
  const nextJobId = () => (jobSeq += 1n)

  let previousConfiguration: OverrideEnvConfig[]
  const mockSupportedNetworks: RPCS = getMockSupportedNetworks()

  const waitForSubsidyEvents = (filters: Record<string, any>) =>
    waitForCondition(
      async () => {
        const found = await database.subsidyEvents.search(filters)
        return found && found.length ? found : null
      },
      DEFAULT_TEST_TIMEOUT * 3 - 5000
    )

  const waitForProviderRow = (id: string) =>
    waitForCondition(
      async () => {
        const row = await database.subsidyProviders.retrieve(id)
        return row || null
      },
      DEFAULT_TEST_TIMEOUT * 3 - 5000
    )

  async function deployProvider(artifact: any): Promise<string> {
    const factory = new ethers.ContractFactory(
      artifact.abi,
      artifact.bytecode,
      nodeAccount
    )
    const contract = await factory.deploy()
    await contract.waitForDeployment()
    return await contract.getAddress()
  }

  // Run a query command through its handler and return the parsed JSON body.
  async function callHandler(handler: any, command: any): Promise<any> {
    const result = await handler.handle(command)
    assert(
      result.stream,
      `handler returned no stream (status ${result.status?.httpStatus})`
    )
    return JSON.parse(await streamToString(result.stream as Readable))
  }

  before(async () => {
    // DB overrides: this harness points at whatever local metadata DB is running. As of
    // rc_6.0.0 the metadata backends are Elasticsearch (port 9200) and PostgreSQL — Typesense
    // was removed — so the default is Elasticsearch on 9200; override DB_URL/DB_TYPE (or the
    // TEST_DB_* knobs) in the environment for a different backend (e.g. postgresql).
    const dbUrl = process.env.TEST_DB_URL || process.env.DB_URL || 'http://localhost:9200'
    const dbType =
      process.env.TEST_DB_TYPE ||
      process.env.DB_TYPE ||
      (dbUrl.includes('5432') ? 'postgresql' : 'elasticsearch')
    previousConfiguration = await setupEnvironment(
      null,
      buildEnvOverrideConfig(
        [
          ENVIRONMENT_VARIABLES.RPCS,
          ENVIRONMENT_VARIABLES.INDEXER_NETWORKS,
          ENVIRONMENT_VARIABLES.PRIVATE_KEY,
          ENVIRONMENT_VARIABLES.ADDRESS_FILE,
          ENVIRONMENT_VARIABLES.DB_URL,
          ENVIRONMENT_VARIABLES.DB_TYPE
        ],
        [
          JSON.stringify(mockSupportedNetworks),
          JSON.stringify([DEVELOPMENT_CHAIN_ID]),
          '0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58',
          `${homedir()}/.ocean/ocean-contracts/artifacts/address.json`,
          dbUrl,
          dbType
        ]
      )
    )

    clearDiscoveredSubsidyProviders()
    const config = await getConfiguration(true)
    database = await Database.init(config.dbConfig)

    const oldIndexer = OceanNode.getInstance(config, database).getIndexer()
    if (oldIndexer) {
      await oldIndexer.stopAllChainIndexers()
    }
    oceanNode = OceanNode.getInstance(
      config,
      database,
      null,
      null,
      null,
      null,
      null,
      true
    )

    let artifactsAddresses = getOceanArtifactsAdressesByChainId(DEVELOPMENT_CHAIN_ID)
    if (!artifactsAddresses) {
      artifactsAddresses = getOceanArtifactsAdresses().development
    }
    escrowAddress = artifactsAddresses?.Escrow
    paymentToken = artifactsAddresses?.Ocean

    provider = new JsonRpcProvider('http://127.0.0.1:8545')
    nodeAccount = (await provider.getSigner(0)) as Signer
    payerAccount = (await provider.getSigner(1)) as Signer
    nodeAddress = await nodeAccount.getAddress()
    payerAddress = await payerAccount.getAddress()

    if (!escrowAddress || !paymentToken) {
      // leave head where it is; every test skips
      indexer = new OceanIndexer(database, config, oceanNode.blockchainRegistry)
      oceanNode.addIndexer(indexer)
      return
    }

    tokenContract = new ethers.Contract(paymentToken, OceanToken.abi, nodeAccount)
    escrowAsNode = new ethers.Contract(escrowAddress, EscrowJson.abi, nodeAccount)

    await (await tokenContract.mint(payerAddress, BIG)).wait()
    await (await tokenContract.connect(payerAccount).approve(escrowAddress, BIG)).wait()
    await (
      await new ethers.Contract(escrowAddress, EscrowJson.abi, payerAccount).deposit(
        paymentToken,
        parseUnits('1000', 18)
      )
    ).wait()
    await (
      await new ethers.Contract(escrowAddress, EscrowJson.abi, payerAccount).authorize(
        paymentToken,
        nodeAddress,
        BIG,
        BIG,
        1000,
        0
      )
    ).wait()

    // Deploy both providers (owned by nodeAccount), then register them with the node BEFORE the
    // indexer starts so their events are address-routed to the subsidy processor.
    opfProviderAddress = await deployProvider(OPFSubsidyProvider)
    oneTimeProviderAddress = await deployProvider(OneTimeSubsidyProvider)
    ;(config as any).subsidyProviders = {
      [String(chainId)]: [opfProviderAddress, oneTimeProviderAddress]
    }

    // Start the crawl from the current head so the config + flow events below are all indexed.
    const headBlock = await provider.getBlockNumber()
    await database.indexer.update(chainId, headBlock)

    indexer = new OceanIndexer(database, config, oceanNode.blockchainRegistry)
    oceanNode.addIndexer(indexer)
  })

  after(async () => {
    await oceanNode.tearDownAll()
    await tearDownEnvironment(previousConfiguration)
    clearDiscoveredSubsidyProviders()
  })

  async function configureProvider(
    kind: 'opf' | 'onetime',
    providerAddress: string,
    mode: number
  ) {
    const abi = kind === 'opf' ? OPFSubsidyProvider.abi : OneTimeSubsidyProvider.abi
    const c = new ethers.Contract(providerAddress, abi, nodeAccount)
    await (await tokenContract.mint(providerAddress, FUND)).wait()
    if (kind === 'opf') {
      await (await c.setTokenLimits(paymentToken, 10000, BIG, 0, BIG, true)).wait()
    } else {
      await (await c.setTokenConfig(paymentToken, 10000, BIG, true)).wait()
    }
    await (await c.setAllowedJobTypes([jobType])).wait()
    await (await c.setAuthorizedEscrow(escrowAddress, true)).wait()
    await (await c.setSubsidyMode(mode)).wait()
  }

  async function prepaidLock(providerAddress: string): Promise<string> {
    const jobId = nextJobId()
    await (
      await escrowAsNode.createLock(
        jobId,
        paymentToken,
        payerAddress,
        LOCK_AMOUNT,
        LOCK_DURATION,
        jobType,
        [providerAddress]
      )
    ).wait()
    return jobId.toString()
  }

  async function refundClaim(providerAddress: string): Promise<string> {
    const jobId = nextJobId()
    await (
      await escrowAsNode.createLock(
        jobId,
        paymentToken,
        payerAddress,
        LOCK_AMOUNT,
        LOCK_DURATION,
        jobType,
        []
      )
    ).wait()
    await (
      await escrowAsNode.claimLock(
        jobId,
        paymentToken,
        payerAddress,
        LOCK_AMOUNT,
        ethers.toUtf8Bytes('subsidy-proof'),
        jobType,
        [providerAddress]
      )
    ).wait()
    return jobId.toString()
  }

  it('OPF provider: config + prepaid lock → events indexed and classified rolling-window', async function () {
    if (!escrowAddress || !paymentToken || !opfProviderAddress) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 5)
    const opf = opfProviderAddress!.toLowerCase()

    await configureProvider('opf', opfProviderAddress!, MODE_PREPAID_ONLY)
    await prepaidLock(opfProviderAddress!)

    // the provider's own SubsidyLocked event (prepaid) is indexed
    const locked = await waitForSubsidyEvents({
      provider: opf,
      eventType: 'SubsidyLocked'
    })
    assert(locked && locked.length > 0, 'SubsidyLocked should be indexed')
    expect(locked[0].provider).to.equal(opf)
    assert(locked[0].amount !== undefined, 'locked amount populated')

    // config events landed too
    const limits = await waitForSubsidyEvents({
      provider: opf,
      eventType: 'TokenLimitsSet'
    })
    assert(limits && limits.length > 0, 'TokenLimitsSet should be indexed')
    expect(limits[0].daily).to.equal(BIG.toString())

    // characteristics row: rolling-window, prepaid, version seeded via eth_call
    const row = await waitForProviderRow(`${chainId}-${opf}`)
    assert(row, 'provider characteristics row should exist')
    expect(row.kind).to.equal('rolling-window')
    expect(row.mode).to.equal('prepaid')
    assert(row.version !== undefined && row.version !== null, 'version seeded')
  })

  it('OneTime provider: config + refund claim → events indexed and classified one-time', async function () {
    if (!escrowAddress || !paymentToken || !oneTimeProviderAddress) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 5)
    const one = oneTimeProviderAddress!.toLowerCase()

    await configureProvider('onetime', oneTimeProviderAddress!, MODE_REFUND_ONLY)
    await refundClaim(oneTimeProviderAddress!)

    // the provider's SubsidyGranted event (refund path) is indexed, with a round (per-round model)
    const granted = await waitForSubsidyEvents({
      provider: one,
      eventType: 'SubsidyGranted'
    })
    assert(granted && granted.length > 0, 'SubsidyGranted should be indexed')
    expect(granted[0].round).to.not.equal(undefined)

    const cfg = await waitForSubsidyEvents({ provider: one, eventType: 'TokenConfigSet' })
    assert(cfg && cfg.length > 0, 'TokenConfigSet should be indexed')

    const row = await waitForProviderRow(`${chainId}-${one}`)
    assert(row, 'provider characteristics row should exist')
    expect(row.kind).to.equal('one-time')
    expect(row.mode).to.equal('refund')
  })

  it('getSubsidyEvents / getSubsidyProviders return the indexed data with filters', async function () {
    if (!escrowAddress || !paymentToken || !opfProviderAddress) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 2)
    const opf = opfProviderAddress!.toLowerCase()

    const events = await callHandler(new SubsidyEventsHandler(oceanNode), {
      command: PROTOCOL_COMMANDS.GET_SUBSIDY_EVENTS,
      chainId,
      provider: opf,
      eventType: 'SubsidyLocked'
    })
    assert(Array.isArray(events) && events.length > 0, 'getSubsidyEvents returns rows')
    expect(events[0].provider).to.equal(opf)
    expect(events[0].eventType).to.equal('SubsidyLocked')

    const rollingProviders = await callHandler(new SubsidyProvidersHandler(oceanNode), {
      command: PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS,
      chainId,
      kind: 'rolling-window'
    })
    assert(
      Array.isArray(rollingProviders) &&
        rollingProviders.some((p: any) => p.address === opf),
      'getSubsidyProviders(kind=rolling-window) includes the OPF provider'
    )

    // invalid filter → 400
    const bad = await new SubsidyProvidersHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS,
      kind: 'not-a-kind'
    } as any)
    expect(bad.status.httpStatus).to.equal(400)
  })

  it('discovers a provider address from the escrow `provider` field (runtime, not pre-configured)', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 5)
    // Deploy a provider that is NOT registered in `config.subsidyProviders`, so the ONLY way it can
    // enter the subsidy set is runtime discovery: its prepaid LockSponsored names it in the escrow
    // `provider` field, EscrowEventProcessor validates subsidyKind() on-chain, then
    // addDiscoveredSubsidyProvider stores it. Configured / address-book ("static") providers are
    // intentionally excluded from the discovered set (they are always in getSubsidyAddressesForChain's
    // union regardless and are not bounded by the cap), so the discovered set is only a meaningful
    // signal for a provider that is NOT otherwise configured — hence this uses an unconfigured one.
    const discoveredProvider = await deployProvider(OPFSubsidyProvider)
    const lower = discoveredProvider.toLowerCase()
    expect(getDiscoveredSubsidyProviders(chainId)).to.not.include(lower)

    await configureProvider('opf', discoveredProvider, MODE_PREPAID_ONLY)
    await prepaidLock(discoveredProvider)

    await waitForCondition(() => {
      return Promise.resolve(
        getDiscoveredSubsidyProviders(chainId).includes(lower) ? lower : null
      )
    }, DEFAULT_TEST_TIMEOUT * 3)
    expect(getDiscoveredSubsidyProviders(chainId)).to.include(lower)
  })
})
