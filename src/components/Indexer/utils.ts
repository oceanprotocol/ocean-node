import { Signer, ethers, getAddress, FallbackProvider } from 'ethers'
import ERC721Factory from '@oceanprotocol/contracts/artifacts/contracts/ERC721Factory.sol/ERC721Factory.json' with { type: 'json' }
import ERC721Template from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC721Template.sol/ERC721Template.json' with { type: 'json' }
import {
  EVENT_HASHES,
  ESCROW_EVENTS,
  SUBSIDY_EVENT_SIGNATURES,
  getSubsidyGetLogsAddressBatchSize,
  isDefined
} from '../../utils/index.js'
import { NetworkEvent } from '../../@types/blockchain.js'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { INDEXER_LOGGER } from '../../utils/logging/common.js'
import { errorSummary, redactUrls } from '../../utils/logging/redact.js'
import ERC20Template from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC20TemplateEnterprise.sol/ERC20TemplateEnterprise.json' with { type: 'json' }
import {
  getEscrowAddressForChain,
  getSubsidyAddressesForChain,
  getOceanArtifactsAdressesByChainId
} from '../../utils/address.js'
import { CommandStatus, JobStatus } from '../../@types/commands.js'
import { create256Hash } from '../../utils/crypt.js'
import Dispenser from '@oceanprotocol/contracts/artifacts/contracts/pools/dispenser/Dispenser.sol/Dispenser.json' with { type: 'json' }
import FixedRateExchange from '@oceanprotocol/contracts/artifacts/contracts/pools/fixedRate/FixedRateExchange.sol/FixedRateExchange.json' with { type: 'json' }
import { ServicePrice } from '../../@types/IndexedMetadata.js'
import { DDOManager, VersionedDDO, deriveDidCandidates } from '@oceanprotocol/ddo-js'
import FactoryRouter from '@oceanprotocol/contracts/artifacts/contracts/pools/FactoryRouter.sol/FactoryRouter.json' with { type: 'json' }

// a database error while the node stores or counts orders: the order and its count must not
// be lost, so it counts as a provider error: the crawler retries the block range and the
// reindex queue keeps the task
export class IndexerRetryError extends Error {}

/**
 * Distinguishes a transient provider/RPC failure (destroyed provider, network error, timeout,
 * cancelled in-flight request) from a legitimate business outcome, so contract-call catches can
 * rethrow provider errors instead of swallowing them and letting the crawl loop advance the
 * cursor past an asset it never stored.
 */
export function isProviderError(err: any): boolean {
  if (err instanceof IndexerRetryError) return true
  const code = err?.code
  const msg = String(err?.message ?? err ?? '')
  return (
    code === 'NETWORK_ERROR' ||
    code === 'SERVER_ERROR' ||
    code === 'TIMEOUT' ||
    (code === 'UNSUPPORTED_OPERATION' && /provider destroyed/i.test(msg)) ||
    /provider destroyed/i.test(msg) ||
    /cancelled request/i.test(msg)
  )
}

export const getContractAddress = (chainId: number, contractName: string): string => {
  const addressFile = getOceanArtifactsAdressesByChainId(chainId)
  if (addressFile && contractName in addressFile) {
    return getAddress(addressFile[contractName])
  }
  return ''
}

export const isValidFreContract = async (
  address: string,
  chainId: number,
  signer: Signer
) => {
  const router = getContractAddress(chainId, 'Router')
  const routerContract = new ethers.Contract(router, FactoryRouter.abi, signer)
  try {
    return await routerContract.isFixedRateContract(address)
  } catch (e) {
    if (isProviderError(e)) throw e
    INDEXER_LOGGER.error(`Could not fetch FRE contract status: ${e.message}`)
  }
}

export const isValidDispenserContract = async (
  address: string,
  chainId: number,
  signer: Signer
) => {
  const router = getContractAddress(chainId, 'Router')
  const routerContract = new ethers.Contract(router, FactoryRouter.abi, signer)
  try {
    return await routerContract.isDispenserContract(address)
  } catch (e) {
    if (isProviderError(e)) throw e
    INDEXER_LOGGER.error(`Could not fetch dispenser contract status: ${e.message}`)
  }
}

export const getDeployedContractBlock = (network: number) => {
  let deployedBlock: number
  const addressFile = getOceanArtifactsAdressesByChainId(network)
  if (addressFile) {
    deployedBlock = addressFile.startBlock
  }

  return deployedBlock
}

export const getNetworkHeight = async (provider: FallbackProvider) => {
  const networkHeight = await provider.getBlockNumber()

  return networkHeight
}

// Escrow events are emitted only by the Escrow singleton, but their signatures
// (e.g. Deposit(address,address,uint256) / Withdraw(address,address,uint256)) are
// generic enough to collide with unrelated contracts across a busy chain. We split
// the escrow topic hashes out so they can be fetched with an `address` filter, while
// the rest (emitted by dynamically-deployed data NFTs/datatokens) stay topic-only.
const ESCROW_EVENT_HASHES = Object.entries(EVENT_HASHES)
  .filter(([, value]) => ESCROW_EVENTS.includes(value.type))
  .map(([hash]) => hash)
const NON_ESCROW_EVENT_HASHES = Object.keys(EVENT_HASHES).filter(
  (hash) => !ESCROW_EVENT_HASHES.includes(hash)
)

// topic0 of each subsidy-provider event, derived from the canonical signatures (checked against
// the shipped OPF/OneTime ABIs in a unit test). Used ONLY as the `topics` filter of the
// address-scoped subsidy getLogs query below — NOT for dispatch (that is by emitting address, see
// processChunkLogs). De-duplicated because the OPF/OneTime `Withdraw` shares a topic0 with each
// other (and with the Escrow `Withdraw`); a duplicate topic in the filter array is harmless but
// we keep it clean. These hashes are intentionally NOT added to EVENT_HASHES.
export const SUBSIDY_EVENT_HASHES = Array.from(
  new Set(SUBSIDY_EVENT_SIGNATURES.map((sig) => ethers.id(sig)))
)

export const retrieveChunkEvents = async (
  signer: Signer,
  provider: FallbackProvider,
  network: number,
  lastIndexedBlock: number,
  count: number,
  isEnterprise: boolean = false,
  config?: OceanNodeConfig
): Promise<ethers.Log[]> => {
  const startIndex = lastIndexedBlock + 1
  const toBlock = lastIndexedBlock + count
  try {
    INDEXER_LOGGER.debug(`Retrieving events from block ${startIndex} to ${toBlock}`)

    const queries: Array<Promise<ethers.Log[]>> = [
      provider.getLogs({
        fromBlock: startIndex,
        toBlock,
        topics: [NON_ESCROW_EVENT_HASHES]
      })
    ]

    // Only query escrow events from the known Escrow contract address (EnterpriseEscrow on
    // enterprise nodes). When it is not deployed on this chain the escrow processor would
    // drop every event anyway, so we skip the query entirely (this also avoids logging
    // unrelated Deposit/Withdraw txs).
    const escrowAddress = getEscrowAddressForChain(network, isEnterprise)
    if (escrowAddress) {
      queries.push(
        provider.getLogs({
          fromBlock: startIndex,
          toBlock,
          address: escrowAddress,
          topics: [ESCROW_EVENT_HASHES]
        })
      )
    }

    // Core queries (datatoken/NFT/... + escrow). A failure here MUST propagate so the caller
    // retries the range instead of advancing the cursor past unindexed assets.
    //
    // Subsidy-provider events are fetched SEPARATELY by retrieveSubsidyChunkEvents, driven by the
    // ChainIndexer's own retryable subsidy cursor. They are deliberately NOT part of this core
    // chunk: a subsidy getLogs failure (e.g. the discovered-provider address array exceeding an
    // RPC's filter/body limit) must never fail the core chunk, which would hold the shared core
    // cursor and stall indexing of every other event type on the chain.
    const coreLogs = (await Promise.all(queries)).flat()

    // De-duplicate by (txHash, logIndex) — defensive: should a log ever be returned by two of the
    // core queries it is processed once — then preserve chain order (block, then log index) so
    // downstream sees the same sequence a single getLogs call would.
    const byId = new Map<string, ethers.Log>()
    for (const log of coreLogs) {
      byId.set(`${log.transactionHash}-${log.index}`, log)
    }
    const blockLogs = Array.from(byId.values())
    blockLogs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)
    return blockLogs
  } catch (error) {
    // the caller logs the failed range at error; the stack is kept here for debugging
    INDEXER_LOGGER.debug(
      `Error retrieving events from block ${startIndex} to ${toBlock}: ${redactUrls(
        error?.stack ?? errorSummary(error)
      )}`
    )
    throw new Error(` Error processing chunk of blocks events ${error.message}`)
  }
}

/**
 * The subsidy-provider events over [lastIndexedBlock+1, lastIndexedBlock+count], ADDRESS-FILTERED
 * to the subsidy providers this node knows on `network` (config + address book + discovered).
 * ethers accepts an array for `address`; because it is address-scoped this never returns a log
 * from an unrelated contract, and a subsidy event whose signature collides with an escrow event
 * (e.g. `Withdraw`) is still unambiguously a subsidy log here. Returns [] when the node knows no
 * providers on this chain.
 *
 * Decoupled from retrieveChunkEvents on purpose and driven by the ChainIndexer's own retryable
 * subsidy cursor: this THROWS on a getLogs failure so the caller holds its subsidy cursor and
 * re-sweeps the range later, instead of silently advancing past it (a failed range would otherwise
 * drop every subsidy event in it). A subsidy failure must never fail the core chunk. (Dispatch of
 * these logs is by emitting address, not topic0 — see processChunkLogs/SubsidyEventProcessor.)
 */
export const retrieveSubsidyChunkEvents = async (
  provider: FallbackProvider,
  network: number,
  lastIndexedBlock: number,
  count: number,
  config?: OceanNodeConfig
): Promise<ethers.Log[]> => {
  const subsidyAddresses = getSubsidyAddressesForChain(network, config)
  if (subsidyAddresses.length === 0) return []
  const startIndex = lastIndexedBlock + 1
  const toBlock = lastIndexedBlock + count

  // Split the address set into batches and fetch each with its own getLogs, so the combined set
  // (config + address book + discovered) can exceed any single RPC's address-filter/body limit
  // without the request being rejected. Batch size is tunable per RPC
  // (SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE). A single batch (the common case) is one getLogs call, as
  // before. Any batch failure rejects the whole call (Promise.all) so the caller holds its subsidy
  // cursor and re-sweeps the range — a partial result must never be mistaken for the full range.
  const batchSize = getSubsidyGetLogsAddressBatchSize()
  const batches: string[][] = []
  for (let i = 0; i < subsidyAddresses.length; i += batchSize) {
    batches.push(subsidyAddresses.slice(i, i + batchSize))
  }

  const perBatch = await Promise.all(
    batches.map((address) =>
      provider.getLogs({
        fromBlock: startIndex,
        toBlock,
        address,
        topics: [SUBSIDY_EVENT_HASHES]
      })
    )
  )

  // De-duplicate by (txHash, logIndex) — defensive: address batches are disjoint so no log should
  // appear twice, but this keeps processing idempotent regardless. Then chain order (block, then
  // log index) so characteristics/config events apply oldest-first.
  const byId = new Map<string, ethers.Log>()
  for (const log of perBatch.flat()) {
    byId.set(`${log.transactionHash}-${log.index}`, log)
  }
  const logs = Array.from(byId.values())
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)
  return logs
}

export function findEventByKey(keyToFind: string): NetworkEvent {
  for (const [key, value] of Object.entries(EVENT_HASHES)) {
    if (key === keyToFind) {
      return value
    }
  }
  return null
}

export const getNFTContract = (signer: Signer, address: string): ethers.Contract => {
  address = getAddress(address)
  return getContract(signer, 'ERC721Template', address)
}

export const getDtContract = (signer: Signer, address: string): ethers.Contract => {
  address = getAddress(address)
  return getContract(signer, 'ERC20Template', address)
}

export const getNFTFactory = (signer: Signer, address: string): ethers.Contract => {
  address = getAddress(address)
  return getContract(signer, 'ERC721Factory', address)
}
function getContract(
  signer: Signer,
  contractName: string,
  address: string
): ethers.Contract {
  const abi = getContractDefinition(contractName)
  return new ethers.Contract(getAddress(address), abi, signer)
}

function getContractDefinition(contractName: string): any {
  switch (contractName) {
    case 'ERC721Factory':
      return ERC721Factory.abi
    case 'ERC721Template':
      return ERC721Template.abi
    case 'ERC20Template':
      return ERC20Template.abi
    default:
      return ERC721Factory.abi
  }
}

/**
 * Checks if a given NFT address was deployed by our NFT Factory on the specific chain
 * @param chainId chain id as number
 * @param signer the signer account
 * @param dataNftAddress the deployed nft address
 * @returns true or false
 */
export async function wasNFTDeployedByOurFactory(
  chainId: number,
  signer: Signer,
  dataNftAddress: string
): Promise<boolean> {
  const nftFactoryAddress = getContractAddress(chainId, 'ERC721Factory')
  const nftFactoryContract = await getNFTFactory(signer, nftFactoryAddress)

  const nftAddressFromFactory = await nftFactoryContract.erc721List(dataNftAddress)

  return (
    getAddress(dataNftAddress)?.toLowerCase() ===
    getAddress(nftAddressFromFactory)?.toLowerCase()
  )
}

// default in seconds
const DEFAULT_INDEXER_CRAWLING_INTERVAL = 1000 * 30 // 30 seconds
export const getCrawlingInterval = (): number => {
  if (isDefined(process.env.INDEXER_INTERVAL)) {
    const number: any = process.env.INDEXER_INTERVAL
    if (!isNaN(number) && number > 0) {
      return number
    }
  }
  return DEFAULT_INDEXER_CRAWLING_INTERVAL
}

// when we send an admin command, we also get a job id back in the reponse
// we can use it later to get the status of the job execution (if not immediate)
export function buildJobIdentifier(command: string, extra: string[]): JobStatus {
  const now = new Date().getTime().toString()
  return {
    command, // which command
    timestamp: now, // when was delivered
    jobId: command + '_' + now, // job id
    status: CommandStatus.DELIVERED,
    hash: create256Hash(extra.join(''))
  }
}

export function doesDispenserAlreadyExist(
  dispenserAddress: string,
  prices: ServicePrice[]
): [boolean, ServicePrice?] {
  for (const price of prices) {
    if (dispenserAddress.toLowerCase() === price.contract.toLowerCase()) {
      return [true, price]
    }
  }
  return [false, null]
}

export function doesFreAlreadyExist(
  exchangeId: ethers.BytesLike,
  prices: ServicePrice[]
): [boolean, ServicePrice?] {
  for (const price of prices) {
    if (exchangeId === price.exchangeId) {
      return [true, price]
    }
  }
  return [false, null]
}

export async function getPricesByDt(
  datatoken: ethers.Contract,
  signer: Signer
): Promise<ServicePrice[]> {
  let dispensers = []
  let fixedRates = []
  let prices: ServicePrice[] = []
  try {
    dispensers = await datatoken.getDispensers()
  } catch (e) {
    if (isProviderError(e)) throw e
    INDEXER_LOGGER.error(
      `Failed to get dispensers for datatoken ${datatoken.target}: ${errorSummary(e)}`
    )
  }
  try {
    fixedRates = await datatoken.getFixedRates()
  } catch (e) {
    if (isProviderError(e)) throw e
    INDEXER_LOGGER.error(
      `Failed to get fixed rate exchanges for datatoken ${datatoken.target}: ${errorSummary(e)}`
    )
  }
  if (dispensers.length === 0 && fixedRates.length === 0) {
    prices = []
  } else {
    if (dispensers) {
      for (const dispenser of dispensers) {
        const dispenserContract = new ethers.Contract(dispenser, Dispenser.abi, signer)
        try {
          const [isActive, ,] = await dispenserContract.status(
            await datatoken.getAddress()
          )
          if (isActive === true) {
            prices.push({
              type: 'dispenser',
              price: '0',
              contract: dispenser,
              token: await datatoken.getAddress()
            })
          }
        } catch (e) {
          if (isProviderError(e)) throw e
          INDEXER_LOGGER.error(
            `Failed to get status of dispenser ${dispenser} for datatoken ${datatoken.target}: ${errorSummary(e)}`
          )
        }
      }
    }

    if (fixedRates) {
      for (const fixedRate of fixedRates) {
        const fixedRateContract = new ethers.Contract(
          fixedRate[0],
          FixedRateExchange.abi,
          signer
        )
        try {
          const [, , , baseTokenAddress, , pricing, isActive, , , , , ,] =
            await fixedRateContract.getExchange(fixedRate[1])
          if (isActive === true) {
            prices.push({
              type: 'fixedrate',
              price: ethers.formatEther(pricing),
              token: baseTokenAddress,
              contract: fixedRate[0],
              exchangeId: fixedRate[1]
            })
          }
        } catch (e) {
          if (isProviderError(e)) throw e
          INDEXER_LOGGER.error(
            `Failed to get status of exchange ${fixedRate[1]} for datatoken ${datatoken.target}: ${errorSummary(e)}`
          )
        }
      }
    }
  }
  return prices
}

export async function getPricingStatsForDddo(
  ddo: VersionedDDO,
  signer: Signer
): Promise<VersionedDDO> {
  if (!ddo.getAssetFields().indexedMetadata) {
    ddo.getDDOData().indexedMetadata = {}
  }

  if (!Array.isArray(ddo.getAssetFields().indexedMetadata.stats)) {
    ddo.getDDOData().indexedMetadata.stats = []
  }

  const stats = ddo.getAssetFields().indexedMetadata?.stats || []

  for (const service of ddo.getDDOFields().services) {
    const datatoken = new ethers.Contract(
      service.datatokenAddress,
      ERC20Template.abi,
      signer
    )
    let dispensers = []
    let fixedRates = []
    const prices: ServicePrice[] = []
    try {
      dispensers = await datatoken.getDispensers()
    } catch (e) {
      if (isProviderError(e)) throw e
      INDEXER_LOGGER.error(
        `Failed to get dispensers for datatoken ${service.datatokenAddress}: ${errorSummary(e)}`
      )
    }
    try {
      fixedRates = await datatoken.getFixedRates()
    } catch (e) {
      if (isProviderError(e)) throw e
      INDEXER_LOGGER.error(
        `Failed to get fixed rate exchanges for datatoken ${service.datatokenAddress}: ${errorSummary(e)}`
      )
    }
    if (dispensers.length === 0 && fixedRates.length === 0) {
      stats.push({
        datatokenAddress: service.datatokenAddress,
        name: await datatoken.name(),
        symbol: await datatoken.symbol(),
        serviceId: service.id,
        orders: 0,
        prices: []
      })
    } else {
      if (dispensers) {
        for (const dispenser of dispensers) {
          const dispenserContract = new ethers.Contract(dispenser, Dispenser.abi, signer)
          try {
            const [isActive, ,] = await dispenserContract.status(
              await datatoken.getAddress()
            )
            if (isActive === true) {
              prices.push({
                type: 'dispenser',
                price: '0',
                contract: dispenser,
                token: service.datatokenAddress
              })
              stats.push({
                datatokenAddress: service.datatokenAddress,
                name: await datatoken.name(),
                symbol: await datatoken.symbol(),
                serviceId: service.id,
                orders: 0,
                prices
              })
            }
          } catch (e) {
            if (isProviderError(e)) throw e
            INDEXER_LOGGER.error(
              `Failed to get status of dispenser ${dispenser} for datatoken ${service.datatokenAddress}: ${errorSummary(e)}`
            )
          }
        }
      }
    }

    if (fixedRates) {
      for (const fixedRate of fixedRates) {
        const fixedRateContract = new ethers.Contract(
          fixedRate[0],
          FixedRateExchange.abi,
          signer
        )
        try {
          const [, , , baseTokenAddress, , pricing, isActive, , , , , ,] =
            await fixedRateContract.getExchange(fixedRate[1])
          if (isActive === true) {
            prices.push({
              type: 'fixedrate',
              price: ethers.formatEther(pricing),
              token: baseTokenAddress,
              contract: fixedRate[0],
              exchangeId: fixedRate[1]
            })
            stats.push({
              datatokenAddress: service.datatokenAddress,
              name: await datatoken.name(),
              symbol: await datatoken.symbol(),
              serviceId: service.id,
              orders: 0, // just created
              prices
            })
          }
        } catch (e) {
          if (isProviderError(e)) throw e
          INDEXER_LOGGER.error(
            `Failed to get status of exchange ${fixedRate[1]} for datatoken ${service.datatokenAddress}: ${errorSummary(e)}`
          )
        }
      }
    }
  }

  ddo.updateFields({ indexedMetadata: { stats } })
  return ddo
}

/**
 * Finds the DDO of an NFT. Contract events only give the NFT address and chain id,
 * so the DDO is looked up under both DIDs it may be indexed as: v4 (`did:op:`)
 * and v5 (`did:ope:`). Republishing an NFT with the other DDO version indexes it
 * under the other DID and leaves the old record in place, so when both exist the
 * one published at the later block is returned (v5 on a tie or missing block).
 * @returns The DDO and the DID it was found under. When neither is indexed, `ddo`
 * is null and `did` is the v4 DID.
 */
export async function retrieveDdoByNft(
  ddoDatabase: { retrieve(did: string): Promise<Record<string, any> | null> },
  nftAddress: string,
  chainId: number
): Promise<{ did: string; ddo: Record<string, any> | null }> {
  const candidates = deriveDidCandidates(nftAddress, chainId)
  const found = (
    await Promise.all(
      candidates.map(async (did) => ({ did, ddo: await ddoDatabase.retrieve(did) }))
    )
  ).filter((candidate) => candidate.ddo)
  if (found.length === 0) return { did: candidates[0], ddo: null }

  const publishedAt = (ddo: Record<string, any>): number => {
    const block = Number(ddo.indexedMetadata?.event?.block)
    return Number.isFinite(block) ? block : -1
  }
  // candidates are ordered v4 then v5, so >= lets the v5 record win a tie
  return found.reduce((latest, candidate) =>
    publishedAt(candidate.ddo) >= publishedAt(latest.ddo) ? candidate : latest
  )
}

/**
 * Builds the short DDO stored when an asset's metadata state leaves Active (revoked,
 * deprecated, ...)
 */
export function buildShortDdoRecord(
  ddo: Record<string, any>,
  chainId: number,
  state: number
): Record<string, any> {
  const indexedMetadata: Record<string, any> = { nft: { state } }
  if (ddo.indexedMetadata?.event) indexedMetadata.event = ddo.indexedMetadata.event
  // v5 keeps nftAddress under credentialSubject; the versioned accessor reads both
  const { nftAddress } = DDOManager.getDDOClass(ddo).getDDOFields()
  return {
    id: ddo.id,
    version: 'deprecated',
    chainId,
    nftAddress,
    indexedMetadata
  }
}

export async function withRetrial<T>(
  fn: () => Promise<T>,
  maxRetries: number = 5,
  delay: number = 2000
): Promise<T> {
  let lastError: Error

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error

      if (attempt === maxRetries - 1) {
        throw lastError
      }

      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  throw lastError
}
