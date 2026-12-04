import { assert, expect } from 'chai'
import { JsonRpcProvider, Signer, ethers, parseUnits } from 'ethers'
import { Readable } from 'stream'
import OceanToken from '@oceanprotocol/contracts/artifacts/contracts/utils/OceanToken.sol/OceanToken.json' with { type: 'json' }
import EscrowJson from '@oceanprotocol/contracts/artifacts/contracts/escrow/Escrow.sol/Escrow.json' with { type: 'json' }
import { Database } from '../../components/database/index.js'
import { OceanIndexer } from '../../components/Indexer/index.js'
import { OceanNode } from '../../OceanNode.js'
import { RPCS } from '../../@types/blockchain.js'
import { EscrowEventsHandler } from '../../components/core/handler/escrowHandler.js'
import { streamToString } from '../../utils/util.js'
import {
  DEVELOPMENT_CHAIN_ID,
  getOceanArtifactsAdresses,
  getOceanArtifactsAdressesByChainId,
  getEscrowAddressForChain
} from '../../utils/address.js'
import {
  ENVIRONMENT_VARIABLES,
  EVENTS,
  JobType,
  PROTOCOL_COMMANDS
} from '../../utils/constants.js'
import {
  DEFAULT_TEST_TIMEOUT,
  OverrideEnvConfig,
  buildEnvOverrideConfig,
  getMockSupportedNetworks,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'
import { waitForCondition } from './testUtils.js'
import { getConfiguration } from '../../utils/config.js'
import { homedir } from 'os'
import { escrowConditions } from '../../components/database/escrowSearch.js'

describe('Indexer stores Escrow contract events', () => {
  let database: Database
  let oceanNode: OceanNode
  let indexer: OceanIndexer
  let provider: JsonRpcProvider
  let publisherAccount: Signer // payee that creates/claims locks
  let consumerAccount: Signer // payer that deposits/authorizes
  let payerAddress: string
  let payeeAddress: string
  let paymentToken: string
  let escrowAddress: string
  let tokenContract: any
  let escrowContract: any

  const chainId = DEVELOPMENT_CHAIN_ID
  const depositAmount = parseUnits('100', 18)
  const lockAmount = parseUnits('10', 18)
  const jobId = BigInt(Date.now())
  const expiry = 7200

  let depositTxHash: string
  let authTxHash: string
  let lockTxHash: string

  const mockSupportedNetworks: RPCS = getMockSupportedNetworks()
  let previousConfiguration: OverrideEnvConfig[]

  // the events that match a filters map, in the order of their id
  const searchEvents = async (filters: Record<string, any>, offset = 0, size = 250) =>
    (await database.escrow.search(escrowConditions(filters), [], { offset, limit: size }))
      .results

  // searchEvents() returns [] (truthy) when empty, which would make waitForCondition
  // resolve on the first poll; return null until a matching row is indexed.
  const waitForEscrowEvents = (filters: Record<string, any>) =>
    waitForCondition(
      async () => {
        const found = await searchEvents(filters)
        return found.length ? found : null
      },
      DEFAULT_TEST_TIMEOUT * 3 - 5000
    )

  before(async () => {
    previousConfiguration = await setupEnvironment(
      null,
      buildEnvOverrideConfig(
        [
          ENVIRONMENT_VARIABLES.RPCS,
          ENVIRONMENT_VARIABLES.INDEXER_NETWORKS,
          ENVIRONMENT_VARIABLES.PRIVATE_KEY,
          ENVIRONMENT_VARIABLES.ADDRESS_FILE
        ],
        [
          JSON.stringify(mockSupportedNetworks),
          JSON.stringify([DEVELOPMENT_CHAIN_ID]),
          '0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58',
          `${homedir}/.ocean/ocean-contracts/artifacts/address.json`
        ]
      )
    )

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
    // Transact through the same escrow the indexer tracks: enterprise nodes
    // (isEnterprise) resolve to EnterpriseEscrow, otherwise plain Escrow. Hardcoding
    // Escrow here would mismatch an enterprise indexer and leave events unindexed.
    escrowAddress =
      getEscrowAddressForChain(DEVELOPMENT_CHAIN_ID, config.isEnterprise) ??
      artifactsAddresses?.Escrow
    paymentToken = artifactsAddresses?.Ocean

    provider = new JsonRpcProvider('http://127.0.0.1:8545')
    publisherAccount = (await provider.getSigner(0)) as Signer
    consumerAccount = (await provider.getSigner(1)) as Signer
    payerAddress = await consumerAccount.getAddress()
    payeeAddress = await publisherAccount.getAddress()

    const headBlock = await provider.getBlockNumber()
    await database.indexer.update(chainId, headBlock)

    indexer = new OceanIndexer(database, config, oceanNode.blockchainRegistry)
    oceanNode.addIndexer(indexer)

    if (escrowAddress && paymentToken) {
      tokenContract = new ethers.Contract(paymentToken, OceanToken.abi, publisherAccount)
      escrowContract = new ethers.Contract(escrowAddress, EscrowJson.abi, consumerAccount)
    }
  })

  after(async () => {
    await oceanNode.tearDownAll()
    await tearDownEnvironment(previousConfiguration)
  })

  it('escrow database is available', function () {
    if (!escrowAddress || !paymentToken) {
      // Escrow not deployed on this chain — nothing to index.
      this.skip()
    }
    assert(database.escrow, 'escrow database should be initialized')
  })

  it('indexes a Deposit event', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 3)

    let balance = await tokenContract.balanceOf(payerAddress)
    if (BigInt(balance.toString()) < depositAmount) {
      const mintTx = await tokenContract.mint(payerAddress, depositAmount)
      await mintTx.wait()
      balance = await tokenContract.balanceOf(payerAddress)
    }
    await (
      await tokenContract.connect(consumerAccount).approve(escrowAddress, depositAmount)
    ).wait()
    const tx = await escrowContract.deposit(paymentToken, depositAmount)
    const receipt = await tx.wait()
    depositTxHash = receipt.hash

    const events = await waitForEscrowEvents({
      txHash: depositTxHash,
      eventType: EVENTS.ESCROW_DEPOSIT
    })
    assert(events && events.length > 0, 'Deposit event should be indexed')
    const event = events[0]
    expect(event.eventType).to.equal(EVENTS.ESCROW_DEPOSIT)
    expect(event.payer).to.equal(payerAddress.toLowerCase())
    expect(event.token).to.equal(paymentToken.toLowerCase())
    expect(event.amount).to.equal(depositAmount.toString())
    expect(event.chainId).to.equal(chainId)
  })

  it('indexes an Auth event', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 3)

    const tx = await escrowContract.authorize(
      paymentToken,
      payeeAddress,
      depositAmount,
      expiry,
      10,
      0 // expiryTimestamp: 0 = indefinite (Escrow v2)
    )
    const receipt = await tx.wait()
    authTxHash = receipt.hash

    const events = await waitForEscrowEvents({
      txHash: authTxHash,
      eventType: EVENTS.ESCROW_AUTH
    })
    assert(events && events.length > 0, 'Auth event should be indexed')
    const event = events[0]
    expect(event.payer).to.equal(payerAddress.toLowerCase())
    expect(event.payee).to.equal(payeeAddress.toLowerCase())
    expect(event.token).to.equal(paymentToken.toLowerCase())
    expect(event.maxLockedAmount).to.equal(depositAmount.toString())
    expect(event.maxLockCounts).to.equal('10')
    // Escrow v2: authorize was called with expiryTimestamp 0 (indefinite)
    expect(event.expiryTimestamp).to.equal('0')
  })

  it('indexes a Lock event', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 3)

    const tx = await escrowContract
      .connect(publisherAccount)
      // Escrow v2: + jobType (0 = NONE) + subsidyProviders ([] = plain payer-funded lock)
      .createLock(jobId, paymentToken, payerAddress, lockAmount, expiry, 0, [])
    const receipt = await tx.wait()
    lockTxHash = receipt.hash

    const events = await waitForEscrowEvents({
      txHash: lockTxHash,
      eventType: EVENTS.ESCROW_LOCK
    })
    assert(events && events.length > 0, 'Lock event should be indexed')
    const event = events[0]
    expect(event.payer).to.equal(payerAddress.toLowerCase())
    expect(event.payee).to.equal(payeeAddress.toLowerCase())
    expect(event.jobId).to.equal(jobId.toString())
    expect(event.amount).to.equal(lockAmount.toString())
    expect(event.token).to.equal(paymentToken.toLowerCase())
  })

  it('indexes a ReLock event', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 3)

    // reLock adjusts the amount/expiry of the lock created in the previous test for the same
    // jobId. The new expiry is a duration-from-now capped by (lock.startTime + maxLockSeconds).
    // Deriving that duration from the real on-chain lock + authorization — instead of a blind
    // `expiry/2` relative to the createLock parameter — keeps the call deterministic: the old
    // approach intermittently overshot the ceiling and reverted at estimateGas when the local
    // chain's block.timestamp drifted ahead of wall clock between createLock and reLock.
    const newLockAmount = parseUnits('20', 18)

    const locks = await escrowContract.getLocks(paymentToken, payerAddress, payeeAddress)
    const lock = Array.from(locks).find(
      (l: any) => l.jobId.toString() === jobId.toString()
    ) as any
    assert(lock, 'createLock should have left an on-chain lock for this jobId')

    const auths = await escrowContract.getAuthorizations(
      paymentToken,
      payerAddress,
      payeeAddress
    )
    const maxLockSeconds = Number((auths[0] as any).maxLockSeconds)
    const startTime = Number(lock.startTime)
    const nowTs = Number((await provider.getBlock('latest'))?.timestamp)
    // Width of the still-valid window: the new expiry must land in (now, startTime + maxLockSeconds].
    const remainingWindow = startTime + maxLockSeconds - nowTs
    // If the whole window has already elapsed on-chain there is nothing valid to reLock into —
    // skip rather than flake (shouldn't happen with maxLockSeconds=7200 and seconds between txs).
    if (!Number.isFinite(remainingWindow) || remainingWindow <= 2) this.skip()
    // Sit in the middle of the window: a valid duration-from-now, comfortably below the ceiling.
    const reLockExpiry = Math.max(1, Math.floor(remainingWindow / 2))

    const tx = await escrowContract
      .connect(publisherAccount)
      // Escrow v2: + jobType (0 = NONE) + subsidyProviders ([] = plain payer-funded lock)
      .reLock(jobId, paymentToken, payerAddress, newLockAmount, reLockExpiry, 0, [])
    const receipt = await tx.wait()
    const reLockTxHash = receipt.hash

    const events = await waitForEscrowEvents({
      txHash: reLockTxHash,
      eventType: EVENTS.ESCROW_RELOCK
    })
    assert(events && events.length > 0, 'ReLock event should be indexed')
    const event = events[0]
    expect(event.payer).to.equal(payerAddress.toLowerCase())
    expect(event.payee).to.equal(payeeAddress.toLowerCase())
    expect(event.jobId).to.equal(jobId.toString())
    expect(event.oldAmount).to.equal(lockAmount.toString())
    expect(event.newAmount).to.equal(newLockAmount.toString())
    expect(event.token).to.equal(paymentToken.toLowerCase())
    // expiry is emitted as an absolute timestamp; just assert it is populated
    assert(event.newExpiry, 'newExpiry should be populated')
  })

  // Subsidy Providers claim-with-subsidy flow. This is gated on the republished
  // @oceanprotocol/contracts (the new claim ABI carrying jobType + subsidyProviders) AND a
  // Barge deployment that ships a MockSubsidyProvider address in the artifacts file. Until both
  // are present the test self-skips, so it stays green against the current escrow while
  // documenting the intended end-to-end assertion. Once the contracts are bumped, drop the
  // guards below and fund/register the MockSubsidyProvider in `before()`.
  it('indexes a Subsidized event on a claim carrying a subsidy provider', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 3)

    // Guard 1: the installed escrow ABI must be the new one (claimLock takes jobType +
    // subsidyProviders, i.e. 7 inputs). The pre-subsidy ABI has 6.
    let claimFragment: any
    try {
      claimFragment = escrowContract.interface.getFunction('claimLock')
    } catch {
      claimFragment = null
    }
    if (!claimFragment || claimFragment.inputs.length < 7) {
      this.skip()
    }

    // Guard 2: Barge must ship a deployed MockSubsidyProvider we can name as a provider.
    let artifactsAddresses = getOceanArtifactsAdressesByChainId(DEVELOPMENT_CHAIN_ID)
    if (!artifactsAddresses) {
      artifactsAddresses = getOceanArtifactsAdresses().development
    }
    const subsidyProvider =
      artifactsAddresses?.MockSubsidyProvider ?? artifactsAddresses?.SubsidyProvider
    if (!subsidyProvider) {
      this.skip()
    }

    // Payee (publisher) claims the lock created for `jobId` earlier, naming the subsidy
    // provider and a COMPUTE jobType. A contributing provider makes the escrow emit Subsidized.
    const tx = await escrowContract
      .connect(publisherAccount)
      .claimLock(
        jobId,
        paymentToken,
        payerAddress,
        lockAmount,
        ethers.toUtf8Bytes('subsidy-proof'),
        JobType.COMPUTE,
        [subsidyProvider]
      )
    const receipt = await tx.wait()
    const claimTxHash = receipt.hash

    const events = await waitForEscrowEvents({
      txHash: claimTxHash,
      eventType: EVENTS.ESCROW_SUBSIDIZED
    })
    assert(events && events.length > 0, 'Subsidized event should be indexed')
    const event = events[0]
    expect(event.payee).to.equal(payeeAddress.toLowerCase())
    expect(event.payer).to.equal(payerAddress.toLowerCase())
    expect(event.jobId).to.equal(jobId.toString())
    expect(event.token).to.equal(paymentToken.toLowerCase())
    expect(event.provider).to.equal(subsidyProvider.toLowerCase())
    assert(event.subsidyAmount !== undefined, 'subsidyAmount should be populated')
    assert(event.bonusAmount !== undefined, 'bonusAmount should be populated')

    // And it is queryable through the getEscrowEvents command.
    const response = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      eventType: EVENTS.ESCROW_SUBSIDIZED,
      payer: payerAddress,
      caller: '127.0.0.1'
    })
    expect(response.status.httpStatus).to.equal(200)
    const result = JSON.parse(await streamToString(response.stream as Readable))
    assert(
      result.some((e: any) => e.txHash === claimTxHash),
      'query should return the indexed Subsidized event'
    )
    const queried = result.find((e: any) => e.txHash === claimTxHash)
    expect(queried.provider).to.equal(subsidyProvider.toLowerCase())
    expect(queried.subsidyAmount).to.equal(event.subsidyAmount)
    expect(queried.bonusAmount).to.equal(event.bonusAmount)
  })

  it('returns indexed events through the EscrowEventsHandler (query command)', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)

    const response = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      eventType: EVENTS.ESCROW_DEPOSIT,
      payer: payerAddress,
      caller: '127.0.0.1'
    })
    expect(response.status.httpStatus).to.equal(200)
    assert(response.stream, 'handler should return a stream')
    const result = JSON.parse(await streamToString(response.stream as Readable))
    assert(Array.isArray(result), 'result should be an array')
    assert(
      result.some((e: any) => e.txHash === depositTxHash),
      'query should return the indexed Deposit event'
    )
  })

  it('respects offset and size pagination', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    // Deposit, Auth, Lock and ReLock are all indexed for this chain by now (>= 2 rows).
    const page = await searchEvents({ chainId }, 0, 2)
    assert(page.length === 2, 'size should cap the page to 2 rows')

    const next = await searchEvents({ chainId }, 1, 1)
    assert(next.length === 1, 'offset + size should return a single row')
    expect(next[0].id).to.not.equal(page[0].id) // offset advanced past the first row
  })

  it('filters by a native block range (store-side)', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)

    const all = await searchEvents({ chainId }, 0, 250)
    assert(all.length > 0, 'there should be indexed events')
    const minBlock = Math.min(...all.map((e: any) => Number(e.block)))

    // direct DB search with a range-object value
    const fromMin = await searchEvents({ chainId, block: { min: minBlock } }, 0, 250)
    assert(fromMin.length === all.length, 'min=lowest block returns all rows')
    assert(
      fromMin.every((e: any) => Number(e.block) >= minBlock),
      'every row is at or above the lower bound'
    )

    // a lower bound above every block returns nothing
    const maxBlock = Math.max(...all.map((e: any) => Number(e.block)))
    const none = await searchEvents({ chainId, block: { min: maxBlock + 1 } }, 0, 250)
    assert(none.length === 0, 'min above max block returns no rows')

    // and the same range is reachable through the command via `ranges`
    const response = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      ranges: { block: { min: minBlock, max: maxBlock } },
      caller: '127.0.0.1'
    })
    expect(response.status.httpStatus).to.equal(200)
    const result = JSON.parse(await streamToString(response.stream as Readable))
    assert(
      result.length > 0 &&
        result.every(
          (e: any) => Number(e.block) >= minBlock && Number(e.block) <= maxBlock
        ),
      'command range filter returns rows within [min,max]'
    )
  })

  it('filters by a client-side uint256 amount range (subsidyAmount)', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)

    const subsidized = await searchEvents(
      { chainId, eventType: EVENTS.ESCROW_SUBSIDIZED },
      0,
      250
    )
    if (subsidized.length === 0) this.skip()
    const target = subsidized[0].subsidyAmount as string

    // a range that includes the target value returns it
    const included = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      eventType: EVENTS.ESCROW_SUBSIDIZED,
      ranges: { subsidyAmount: { min: target, max: target } },
      caller: '127.0.0.1'
    })
    expect(included.status.httpStatus).to.equal(200)
    const inResult = JSON.parse(await streamToString(included.stream as Readable))
    assert(
      inResult.some((e: any) => e.subsidyAmount === target),
      'range [target,target] returns the matching event'
    )

    // an exclusive lower bound at the target value filters it out
    const excluded = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      eventType: EVENTS.ESCROW_SUBSIDIZED,
      ranges: { subsidyAmount: { gt: target } },
      caller: '127.0.0.1'
    })
    expect(excluded.status.httpStatus).to.equal(200)
    const exResult = JSON.parse(await streamToString(excluded.stream as Readable))
    assert(
      !exResult.some((e: any) => e.subsidyAmount === target),
      'exclusive bound gt=target excludes the matching event'
    )
  })

  it('rejects an unsupported range field with 400', async function () {
    if (!escrowAddress || !paymentToken) this.skip()
    const response = await new EscrowEventsHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId,
      ranges: { payer: { min: 1 } } as any,
      caller: '127.0.0.1'
    })
    expect(response.status.httpStatus).to.equal(400)
  })
})
