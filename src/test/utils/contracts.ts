import { Contract, ethers, FallbackProvider, JsonRpcProvider, Signer } from 'ethers'
import { AccessListContract } from '../../@types'
import {
  getOceanArtifactsAdressesByChainId,
  DEVELOPMENT_CHAIN_ID,
  getOceanArtifactsAdresses
} from '../../utils/address.js'
import AccessListFactory from '@oceanprotocol/contracts/artifacts/contracts/accesslists/AccessListFactory.sol/AccessListFactory.json' with { type: 'json' }
import AccessList from '@oceanprotocol/contracts/artifacts/contracts/accesslists/AccessList.sol/AccessList.json' with { type: 'json' }

export const EXISTING_ACCESSLISTS: Map<string, AccessListContract> = new Map<
  string,
  AccessListContract
>()
/**
 * Returns a contract instance for the given address
 * @param {string} address - The address of the contract
 * @param {AbiItem[]} [abi] - The ABI of the contract
 * @returns {Contract} - The contract instance
 */
export function getContract(address: string, abi: any, signer: Signer): Contract {
  const contract = new ethers.Contract(address, abi, signer)
  return contract
}

export function getEventFromTx(txReceipt: { logs: any[] }, eventName: string) {
  return txReceipt?.logs?.filter((log) => {
    return log.fragment?.name === eventName
  })[0]
}
/**
 * Create new Access List Contract
 * @param {Signer} signer The signer of the transaction.
 * @param {string} contractFactoryAddress The AccessListFactory address.
 * @param {any} contractFactoryAbi The AccessListFactory ABI.
 * @param {string} nameAccessList The name for access list.
 * @param {string} symbolAccessList The symbol for access list.
 * @param {boolean} transferable Default false, to be soulbound.
 * @param {string} owner Owner of the access list.
 * @param {string[]} user Users of the access lists as addresses.
 * @param {string[]} tokenURI Token URIs list.
 * @return {Promise<string| null>} The transaction hash or null if no transaction
 */
export async function deployAccessListContract(
  signer: Signer,
  contractFactoryAddress: string,
  contractFactoryAbi: any,
  nameAccessList: string,
  symbolAccessList: string,
  transferable: boolean = false,
  owner: string,
  user: string[],
  tokenURI: string[]
): Promise<string | null> {
  if (!nameAccessList || !symbolAccessList) {
    throw new Error(`Access list symbol and name are required`)
  }
  const contract = getContract(contractFactoryAddress, contractFactoryAbi, signer)

  try {
    // Get the current nonce to ensure we're using the correct one
    const signerAddress = await signer.getAddress()
    // the node signer sits on a FallbackProvider (no send()), so use the RPC it wraps
    const rpc = (
      signer.provider instanceof FallbackProvider
        ? signer.provider.providerConfigs[0].provider
        : signer.provider
    ) as JsonRpcProvider
    const currentNonce = Number(
      await rpc.send('eth_getTransactionCount', [signerAddress, 'pending'])
    )

    const tx = await contract.deployAccessListContract(
      nameAccessList,
      symbolAccessList,
      transferable,
      owner,
      user,
      tokenURI,
      { nonce: currentNonce }
    )

    if (!tx) {
      const e = 'Tx for deploying new access list was not processed on chain.'
      console.error(e)
      throw e
    }
    const trxReceipt = await tx.wait(1)
    const events = getEventFromTx(trxReceipt, 'NewAccessList')
    return events.args[0]
  } catch (e) {
    console.error(`Creation of AccessList failed: ${e}`)
    return null
  }
}

// Revoke a member from an AccessList NFT by burning their token (balanceOf → 0, so the membership
// check in checkAddressOnAccessList then fails). Used to simulate an on-chain ACL revocation after a
// bucket has already been granted. Must be called by the access-list owner signer.
export async function revokeAccessListMember(
  accessListAddress: string,
  memberAddress: string,
  ownerSigner: Signer
): Promise<void> {
  const contract = getContract(accessListAddress, AccessList.abi, ownerSigner)
  const tokenId = await contract.tokenOfOwnerByIndex(memberAddress, 0)
  const tx = await contract.burn(tokenId)
  await tx.wait(1)
}

export async function deployAndGetAccessListConfig(
  owner: Signer,
  provider?: ethers.JsonRpcProvider,
  wallets?: ethers.Signer[]
): Promise<AccessListContract | null> {
  provider = provider || new JsonRpcProvider('http://127.0.0.1:8545')
  let networkArtifacts = getOceanArtifactsAdressesByChainId(DEVELOPMENT_CHAIN_ID)
  if (!networkArtifacts) {
    networkArtifacts = getOceanArtifactsAdresses().development
  }

  wallets = wallets || [
    (await provider.getSigner(0)) as Signer,
    (await provider.getSigner(1)) as Signer,
    (await provider.getSigner(2)) as Signer,
    (await provider.getSigner(3)) as Signer
  ]

  // Add small delay to ensure previous transactions are settled
  await new Promise((resolve) => setTimeout(resolve, 100))

  const txAddress = await deployAccessListContract(
    owner, // owner is first account
    networkArtifacts.AccessListFactory,
    AccessListFactory.abi,
    'AllowList',
    'ALLOW',
    false,
    await owner.getAddress(),
    [
      await wallets[0].getAddress(),
      await wallets[1].getAddress(),
      await wallets[2].getAddress(),
      await wallets[3].getAddress()
    ],
    [
      'https://oceanprotocol.com/nft/',
      'https://oceanprotocol.com/nft/',
      'https://oceanprotocol.com/nft/',
      'https://oceanprotocol.com/nft/'
    ]
  )

  if (!txAddress) {
    console.error('Failed to deploy AccessList - no address returned')
    return null
  }

  console.log('Successfully deployed AccessList at address: ', txAddress)

  const contractAcessList = getContract(txAddress, AccessList.abi, owner)
  if (contractAcessList) {
    const result: AccessListContract = {
      '8996': [txAddress]
    }
    return result
  }
  return null
}
