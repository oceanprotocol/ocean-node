import { assert, expect } from 'chai'
import { HDNodeWallet, JsonRpcProvider, Signer, Wallet, ethers, parseUnits } from 'ethers'
import { Readable } from 'stream'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import OceanToken from '@oceanprotocol/contracts/artifacts/contracts/utils/OceanToken.sol/OceanToken.json' with { type: 'json' }
import EscrowJson from '@oceanprotocol/contracts/artifacts/contracts/escrow/Escrow.sol/Escrow.json' with { type: 'json' }

import { Database } from '../../components/database/index.js'
import { OceanNode } from '../../OceanNode.js'
import { RPCS } from '../../@types/blockchain.js'
import {
  PersistentStorageInitializePaymentHandler,
  PersistentStoragePayBucketHandler
} from '../../components/core/handler/persistentStoragePayment.js'
import { PersistentStorageUploadFileHandler } from '../../components/core/handler/persistentStorage.js'
import { streamToString } from '../../utils/util.js'
import {
  DEVELOPMENT_CHAIN_ID,
  getOceanArtifactsAdresses,
  getOceanArtifactsAdressesByChainId,
  getEscrowAddressForChain
} from '../../utils/address.js'
import { ENVIRONMENT_VARIABLES, PROTOCOL_COMMANDS } from '../../utils/constants.js'
import {
  DEFAULT_TEST_TIMEOUT,
  OverrideEnvConfig,
  buildEnvOverrideConfig,
  getMockSupportedNetworks,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'
import { createHashForSignature, safeSign } from '../utils/signature.js'
import { getConfiguration } from '../../utils/config.js'
import { homedir } from 'os'

/**
 * End-to-end paid-bucket flow against Barge: the node (payee) really creates and claims escrow
 * STORAGE locks against the owner's (payer's) authorization, extending the bucket's validity.
 *
 * Prerequisites: a running Barge chain on 8996 with OceanToken + Escrow deployed
 * (`./start_ocean.sh`). Skips itself when the escrow/token are not available.
 */
describe('Paid persistent-storage buckets — escrow pay flow (Barge)', () => {
  let database: Database
  let oceanNode: OceanNode
  let provider: JsonRpcProvider
  let funder: Signer // Barge account that funds the owner + node
  let owner: HDNodeWallet // bucket owner / escrow payer
  let nodeAddress: string // escrow payee = node signer
  let issuerPeerId: string
  let paymentToken: string
  let escrowAddress: string
  let tokenContract: any
  let storage: any
  let folder: string
  let bucketId: string

  const chainId = DEVELOPMENT_CHAIN_ID
  const sizeGB = 1
  const packId = 'basic'
  const packPrice = 1
  const depositAmount = parseUnits('100', 18)

  const mockSupportedNetworks: RPCS = getMockSupportedNetworks()
  let previousConfiguration: OverrideEnvConfig[]
  let chainReady = false // false when Barge/escrow is unreachable → the suite skips

  const available = () => Boolean(escrowAddress && paymentToken && storage && chainReady)

  // A freshly-signed owner command for the given protocol command.
  async function signedTask(command: string, extra: Record<string, unknown>) {
    const nonce = String(Date.now())
    const hash = createHashForSignature(owner.address, nonce, command, issuerPeerId)
    const signature = await safeSign(owner, hash)
    return { command, consumerAddress: owner.address, nonce, signature, ...extra }
  }

  before(async function () {
    this.timeout(DEFAULT_TEST_TIMEOUT * 4)
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-pay-it-'))

    provider = new JsonRpcProvider('http://127.0.0.1:8545')
    funder = (await provider.getSigner(0)) as Signer

    // Resolve the deployed addresses from the artifacts file. ADDRESS_FILE must be set BEFORE
    // reading them (getConfiguration sets it again later via the override).
    const addressFile = `${homedir()}/.ocean/ocean-contracts/artifacts/address.json`
    process.env.ADDRESS_FILE = addressFile
    let artifactsAddresses = getOceanArtifactsAdressesByChainId(DEVELOPMENT_CHAIN_ID)
    if (!artifactsAddresses) artifactsAddresses = getOceanArtifactsAdresses().development
    paymentToken = artifactsAddresses?.Ocean

    // One pack on the dev chain paid in OCEAN: 1 GB / 30 days / price 1.
    const pricing = {
      packs: {
        [String(chainId)]: [
          {
            feeToken: paymentToken,
            packs: [{ id: packId, sizeGB, durationDays: 30, price: packPrice }]
          }
        ]
      },
      deleteGraceDays: 7
    }
    const persistentStorageConfig = {
      enabled: true,
      type: 'localfs',
      options: { folder },
      pricing
    }

    previousConfiguration = await setupEnvironment(
      null,
      buildEnvOverrideConfig(
        [
          ENVIRONMENT_VARIABLES.RPCS,
          ENVIRONMENT_VARIABLES.INDEXER_NETWORKS,
          ENVIRONMENT_VARIABLES.PRIVATE_KEY,
          ENVIRONMENT_VARIABLES.ADDRESS_FILE,
          ENVIRONMENT_VARIABLES.PERSISTENT_STORAGE,
          ENVIRONMENT_VARIABLES.ESCROW_EMPTY_TX
        ],
        [
          JSON.stringify(mockSupportedNetworks),
          JSON.stringify([DEVELOPMENT_CHAIN_ID]),
          '0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58',
          addressFile,
          JSON.stringify(persistentStorageConfig),
          'false'
        ]
      )
    )

    const config = await getConfiguration(true)
    database = await Database.init(config.dbConfig)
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

    escrowAddress =
      getEscrowAddressForChain(DEVELOPMENT_CHAIN_ID, config.isEnterprise) ??
      artifactsAddresses?.Escrow
    storage = oceanNode.getPersistentStorage()
    issuerPeerId = oceanNode.getKeyManager().getPeerIdString()
    nodeAddress = oceanNode.getKeyManager().getEthAddress()

    if (!escrowAddress || !paymentToken || !storage) return

    // Decide SKIP-vs-FAIL with an explicit availability probe ONLY: is the chain reachable and are the
    // escrow + payment-token contracts actually deployed? If not, Barge is not running → skip. The
    // funding / mint / deposit / authorize operations BELOW run only when the chain IS up, so a failure
    // there is a real bug and MUST reject the hook — they are deliberately NOT wrapped in a
    // skip-on-error catch (which previously miscounted a genuine mint/deposit/authorize failure as
    // "Barge unavailable").
    try {
      await provider.getBlockNumber()
      const [escrowCode, tokenCode] = await Promise.all([
        provider.getCode(escrowAddress),
        provider.getCode(paymentToken)
      ])
      if (escrowCode === '0x' || tokenCode === '0x') {
        console.warn(
          'Paid-bucket integration skipped: escrow/payment-token contracts are not deployed (Barge unavailable)'
        )
        return
      }
    } catch (e) {
      console.warn(
        `Paid-bucket integration skipped: chain unreachable (Barge unavailable): ${
          e instanceof Error ? e.message : String(e)
        }`
      )
      return
    }

    // Chain + contracts are up — everything below is real setup; a failure is a bug, so it is NOT
    // caught (it rejects the hook instead of being miscounted as "Barge unavailable").
    // Owner wallet: funded with ETH (gas for deposit/authorize) and OCEAN (to deposit).
    owner = Wallet.createRandom().connect(provider)
    await (
      await funder.sendTransaction({ to: owner.address, value: parseUnits('1', 18) })
    ).wait()
    // Node signer needs ETH for the createLock/claimLock gas.
    await (
      await funder.sendTransaction({ to: nodeAddress, value: parseUnits('1', 18) })
    ).wait()

    tokenContract = new ethers.Contract(paymentToken, OceanToken.abi, funder)
    await (await tokenContract.mint(owner.address, depositAmount)).wait()

    // Owner deposits into escrow and authorizes the node (payee) to lock/claim.
    const escrowAsOwner = new ethers.Contract(escrowAddress, EscrowJson.abi, owner)
    await (
      await (tokenContract.connect(owner) as any).approve(escrowAddress, depositAmount)
    ).wait()
    await (await escrowAsOwner.deposit(paymentToken, depositAmount)).wait()
    await (
      await escrowAsOwner.authorize(
        paymentToken,
        nodeAddress,
        depositAmount, // maxLockedAmount
        // maxLockSeconds: deliberately SHORT (2h) — far below the 30-day billing period — to
        // prove a monthly purchase only needs a short lock authorization (the lock is claimed
        // immediately; the paid validity is tracked off-chain).
        2 * 60 * 60,
        100, // maxLockCounts
        0 // expiryTimestamp: indefinite
      )
    ).wait()
    chainReady = true

    // Chain + contracts are up. Bucket creation is APPLICATION logic — a failure here is a real bug,
    // so let it reject the hook (fail the suite) rather than be miscounted as "Barge unavailable".
    const created = await storage.createNewBucket(
      [],
      owner.address,
      'paid-it',
      undefined,
      sizeGB
    )
    bucketId = created.bucketId
  })

  after(async () => {
    if (oceanNode) await oceanNode.tearDownAll()
    if (previousConfiguration) await tearDownEnvironment(previousConfiguration)
    if (folder) await fsp.rm(folder, { recursive: true, force: true })
  })

  it('escrow + paid storage are available', function () {
    if (!available()) this.skip()
    assert(storage.isPaidMode(), 'node should be in paid mode')
  })

  it('rejects an upload to an unpaid bucket with 402', async function () {
    if (!available()) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)
    const handler = new PersistentStorageUploadFileHandler(oceanNode)
    const task: any = await signedTask(PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE, {
      bucketId,
      fileName: 'a.txt'
    })
    task.stream = Readable.from([Buffer.from('hello')])
    const res = await handler.handle(task)
    expect(res.status.httpStatus).to.equal(402)
  })

  it('initializePayment returns a non-zero escrow amount', async function () {
    if (!available()) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)
    const handler = new PersistentStorageInitializePaymentHandler(oceanNode)
    const res = await handler.handle(
      (await signedTask(PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT, {
        bucketId,
        chainId,
        feeToken: paymentToken,
        packId
      })) as any
    )
    expect(res.status.httpStatus).to.equal(200)
    const payload = JSON.parse(await streamToString(res.stream as Readable))
    expect(payload.cost).to.equal(packPrice)
    expect(payload.payee.toLowerCase()).to.equal(nodeAddress.toLowerCase())
    // `amount` is human-readable feeToken units (not wei), so compare as a number.
    expect(Number(payload.amount) > 0).to.equal(true)
  })

  it('pays the bucket: escrow lock+claim, expiresAt set, node paid', async function () {
    if (!available()) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 4)
    const nodeBalanceBefore = BigInt(
      (await tokenContract.balanceOf(nodeAddress)).toString()
    )
    const before = Date.now()
    const handler = new PersistentStoragePayBucketHandler(oceanNode)
    const res = await handler.handle(
      (await signedTask(PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET, {
        bucketId,
        chainId,
        feeToken: paymentToken,
        packId
      })) as any
    )
    expect(res.status.httpStatus, res.status.error || '').to.equal(200)
    const payload = JSON.parse(await streamToString(res.stream as Readable))
    expect(payload.claimTx).to.be.a('string')

    const row = await storage.getBucket(bucketId)
    const periodMs = 30 * 24 * 60 * 60 * 1000
    expect(row.expiresAt).to.be.greaterThanOrEqual(before + periodMs)

    // The node (payee) received the claimed funds.
    const nodeBalanceAfter = BigInt(
      (await tokenContract.balanceOf(nodeAddress)).toString()
    )
    expect(nodeBalanceAfter > nodeBalanceBefore).to.equal(true)
  })

  it('upload now succeeds on the paid bucket', async function () {
    if (!available()) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT)
    const handler = new PersistentStorageUploadFileHandler(oceanNode)
    const task: any = await signedTask(PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE, {
      bucketId,
      fileName: 'a.txt'
    })
    task.stream = Readable.from([Buffer.from('hello')])
    const res = await handler.handle(task)
    expect(res.status.httpStatus).to.equal(200)
  })

  it('a second payment extends validity further', async function () {
    if (!available()) this.skip()
    this.timeout(DEFAULT_TEST_TIMEOUT * 4)
    const first = (await storage.getBucket(bucketId)).expiresAt
    const handler = new PersistentStoragePayBucketHandler(oceanNode)
    const res = await handler.handle(
      (await signedTask(PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET, {
        bucketId,
        chainId,
        feeToken: paymentToken,
        packId
      })) as any
    )
    expect(res.status.httpStatus, res.status.error || '').to.equal(200)
    const second = (await storage.getBucket(bucketId)).expiresAt
    const periodMs = 30 * 24 * 60 * 60 * 1000
    expect(second - first).to.be.closeTo(periodMs, 5000)
  })
})
