import { Service, DDOManager, DDO } from '@oceanprotocol/ddo-js'
import type { Dispatcher } from 'undici'
import { PRIVATE_URL_ERROR } from './safeUrl.js'
import { CORE_LOGGER } from './logging/common.js'
import { errorSummary, safeStringify } from './logging/redact.js'
import { createHash } from 'crypto'
import { ethers, Signer } from 'ethers'
import { KNOWN_CONFIDENTIAL_EVMS } from './address.js'
import ERC20Template from '@oceanprotocol/contracts/artifacts/contracts/interfaces/IERC20Template.sol/IERC20Template.json' with { type: 'json' }
import ERC20Template4 from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC20Template4.sol/ERC20Template4.json' with { type: 'json' }
import { getContractAddress, getNFTFactory } from '../components/Indexer/utils.js'
import { HeadersObject } from '../@types/fileObject.js'
import { fetchHeadersTimeout } from './http.js'

/**
 * Binds a decrypted files object to the DDO/service it is being consumed under. The
 * decrypted payload carries the `nftAddress` + `datatokenAddress` it was published with
 * (inside the ECIES ciphertext, so an attacker cannot alter them); this rejects any blob
 * whose addresses do not match the DDO + service actually being accessed. It is the single
 * defence against replaying one asset's encrypted files into another asset (download AND
 * compute). Fails closed: a missing identifier on either side is a non-match, never a pass.
 */
export function validateFilesStructure(
  ddo: DDO,
  service: Service,
  decryptedFileObject: any
): boolean {
  const decNft = decryptedFileObject?.nftAddress?.toLowerCase()
  const decDatatoken = decryptedFileObject?.datatokenAddress?.toLowerCase()
  // Resolve the DDO's nftAddress through the version-aware accessor: on v5 DDOs it lives under
  // `credentialSubject`, so reading `ddo.nftAddress` directly is undefined and would fail-close
  // every v5 asset (download AND compute). Mirrors how startCompute resolves it. Fall back to the
  // raw top-level field only when the DDO class cannot be resolved (e.g. a minimal unit stub).
  let ddoNft: string | undefined
  try {
    ddoNft = DDOManager.getDDOClass(ddo).getDDOFields()?.nftAddress?.toLowerCase()
  } catch {
    ddoNft = undefined
  }
  if (!ddoNft) {
    ddoNft = ddo?.nftAddress?.toLowerCase()
  }
  const serviceDatatoken = service?.datatokenAddress?.toLowerCase()
  // Reject when ANY binding identifier is absent: a decrypted blob without binding fields,
  // or a malformed DDO/service, must never be treated as a match (closes the
  // `undefined === undefined` gap that optional chaining alone would allow).
  if (!decNft || !decDatatoken || !ddoNft || !serviceDatatoken) {
    return false
  }
  if (decNft !== ddoNft || decDatatoken !== serviceDatatoken) {
    return false
  }
  return true
}

/**
 * undici wraps connector failures as TypeError('fetch failed', { cause }); walk the chain
 * and return a plain Error with the SSRF guard's message when that is what failed.
 */
function findBlockedUrlError(error: unknown): Error | null {
  let current: any = error
  for (let depth = 0; current && depth < 5; depth++) {
    if (
      typeof current.message === 'string' &&
      current.message.includes(PRIVATE_URL_ERROR)
    ) {
      return new Error(current.message)
    }
    current = current.cause
  }
  return null
}

export async function fetchFileMetadata(
  url: string,
  method: string,
  forceChecksum: boolean,
  headers?: HeadersObject,
  options: { dispatcher?: Dispatcher } = {}
): Promise<{ contentLength: string; contentType: string; contentChecksum: string }> {
  let contentType: string = ''
  let contentLength: number = 0
  const contentChecksum = createHash('sha256')
  const maxLengthInt = parseInt(process.env.MAX_CHECKSUM_LENGTH, 10)
  const maxLength = isNaN(maxLengthInt) ? 10 * 1024 * 1024 : maxLengthInt

  try {
    const response = await fetchHeadersTimeout(
      url,
      { method: method || 'GET', headers, dispatcher: options.dispatcher },
      30000
    )
    if (!response.ok) {
      // axios threw on non-2xx before hashing — avoid checksumming an error page.
      // cancel the undrained body so undici releases the socket back to the pool.
      await response.body?.cancel().catch(() => {})
      throw new Error(`Request failed with status code ${response.status} (${url})`)
    }
    contentType = response.headers.get('content-type') ?? ''
    let totalSize = 0
    // web ReadableStream is async-iterable in Node 22; chunks are Uint8Array.
    // break invokes the iterator's return() which cancels + releases the socket.
    for await (const chunk of response.body ?? []) {
      totalSize += chunk.length
      contentChecksum.update(chunk)
      if (totalSize > maxLength && !forceChecksum) {
        contentLength = 0
        break
      }
    }
    contentLength = totalSize
  } catch (error) {
    CORE_LOGGER.error(`fetchFileMetadata failed: ${errorSummary(error)}`)
    // network errors are swallowed (caller gets empty metadata), but a URL refused by the
    // SSRF guard is a client error worth reporting as such, with the reason
    const blocked = findBlockedUrlError(error)
    if (blocked) {
      throw blocked
    }
  }

  return {
    contentLength: contentLength.toString(),
    contentType,
    contentChecksum: contentChecksum.digest('hex')
  }
}

export function deleteIndexedMetadataIfExists(ddo: DDO): DDO {
  const ddoCopy: DDO = structuredClone(ddo)
  if ('indexedMetadata' in ddoCopy) {
    delete ddoCopy.indexedMetadata
    return ddoCopy
  }
  return ddo
}

/**
 * Checks if the given network is a confidential evm (oasis mainnet and testnet for now)
 * @param network name or chain id
 * @returns true if confidential evm
 */
export function isConfidentialEVM(network: bigint): boolean {
  return KNOWN_CONFIDENTIAL_EVMS.includes(network)
}

export async function isERC20Template4Active(
  network: number,
  owner: Signer
): Promise<boolean> {
  try {
    const nftFactoryAddress = getContractAddress(network, 'ERC721Factory')
    const factoryERC721 = getNFTFactory(owner, nftFactoryAddress)
    const currentTokenCount = await factoryERC721.getCurrentTemplateCount()

    for (let i = 1; i <= currentTokenCount; i++) {
      const tokenTemplate = await factoryERC721.getTokenTemplate(i)

      const erc20Template: any = new ethers.Contract(
        tokenTemplate.templateAddress,
        ERC20Template.abi,
        owner
      )

      // check for ID
      const id = await erc20Template.connect(owner).getId()
      if (tokenTemplate.isActive && id.toString() === '4') {
        return true
      }
    }
  } catch (err) {
    CORE_LOGGER.error(
      `Error checking if ERCTemplate4 is active on chain ${network}: ${errorSummary(err?.shortMessage ?? err)}`
    )
  }

  return false
}

export async function isDataTokenTemplate4(
  templateAddress: string, // template address
  owner: Signer
): Promise<boolean> {
  try {
    const erc20Template: any = new ethers.Contract(
      templateAddress,
      ERC20Template.abi,
      owner
    )
    const id = await erc20Template.connect(owner).getId()
    return id.toString() === '4'
  } catch (err) {
    CORE_LOGGER.error(
      `Error checking if datatoken ${templateAddress} has id 4: ${errorSummary(err?.shortMessage ?? err)}`
    )
    return false
  }
}

export function isConfidentialChainDDO(ddoChain: bigint, ddoService: Service): boolean {
  const isConfidential = isConfidentialEVM(ddoChain)
  return isConfidential && (!ddoService.files || ddoService.files.length === 0)
}

/**
 * get files object from SC
 * @param serviceIndex service id
 * @param datatokenAddress data token address
 * @param signer provider wallet
 * @param consumerAddress consumer wallet address
 * @param consumerSignature signature
 * @param consumerData consumer data
 * @returns files object or null
 */
export async function getFilesObjectFromConfidentialEVM(
  serviceIndex: number,
  datatokenAddress: string,
  signer: Signer,
  consumerAddress: string,
  consumerSignature: string,
  consumerData: string
  // NOTE about signatures consume data:
  // ddo id + nonce (for downloading)
  // consumerAddress + datasets[0].documentId + nonce (for start/init compute)
): Promise<string> {
  try {
    const currentProviderAddress = await signer.getAddress()
    // now try to get the url
    const consumerMessage = ethers.hexlify(ethers.toUtf8Bytes(consumerData))

    const providerMessage = ethers.solidityPackedKeccak256(
      ['uint256', 'bytes'],
      [serviceIndex, consumerSignature]
    )

    const providerMessageHashBytes = ethers.toBeArray(providerMessage)
    const providerSignature = await signer.signMessage(providerMessageHashBytes)

    CORE_LOGGER.debug(
      `getFilesObject from confidential EVM (datatoken ${datatokenAddress})`
    )
    const contract = new ethers.Contract(datatokenAddress, ERC20Template4.abi, signer)

    // call smart contract to decrypt
    const bytesData = await contract.getFilesObject(
      serviceIndex,
      currentProviderAddress,
      providerSignature,
      consumerMessage,
      consumerSignature,
      consumerAddress
    )
    const filesObject: string = ethers.toUtf8String(bytesData)
    return filesObject
  } catch (err) {
    CORE_LOGGER.error(
      `Unable to decrypt files object from Template4 ${datatokenAddress}: ${errorSummary(err?.shortMessage ?? err)}`
    )
    return null
  }
}

export async function validateDDO(ddo: Record<string, any>): Promise<boolean> {
  const ddoInstance = DDOManager.getDDOClass(ddo)
  const ddoData = ddoInstance.getDDOData()
  if ('indexedMetadata' in ddoData && ddoData.indexedMetadata?.nft?.state !== 0) {
    // Skipping validation for short DDOs as it currently doesn't work
    // TODO: DDO validation needs to be updated to consider the fields required by the schema
    // See github issue: https://github.com/oceanprotocol/ocean-node/issues/256
    return true
  }

  const validation = await ddoInstance.validate()
  if (validation[0] === true) {
    CORE_LOGGER.debug(`Validation of DDO ${ddo.id} passed`)
    return true
  } else {
    CORE_LOGGER.debug(
      `Validation of DDO ${ddo.id} (version ${ddo.version}) failed: ${safeStringify(validation[1], { maxLength: 1000 })}`
    )
    return false
  }
}
