import AccessListJson from '@oceanprotocol/contracts/artifacts/contracts/accesslists/AccessList.sol/AccessList.json' with { type: 'json' }
import { ethers, Signer } from 'ethers'
import { CORE_LOGGER } from './logging/common.js'
import { LOG_LEVELS_STR } from './logging/Logger.js'
import { errorSummary } from './logging/redact.js'
import { AccessList } from '../@types/AccessList.js'
import { OceanNode } from '../OceanNode.js'

/**
 * @param accessList the access list contract address
 * @param chainId the chain id to check
 * @param addressToCheck the account address to check on the access list
 * @param signer signer for the contract part
 * @returns true if the account has balanceOf > 0 OR if the accessList is empty OR does not contain info for this chain, false otherwise
 */
export async function checkAddressOnAccessListWithSigner(
  accessListContractAddress: string,
  addressToCheck: string,
  signer: Signer,
  // When true, a transient RPC/lookup failure is RE-THROWN instead of being collapsed to `false`
  // ("not on the list"). Admission-time callers want fail-closed (false = deny on error); the
  // running-time bucket re-check (C10) must tell a real revocation from an RPC blip, so it passes
  // true and keeps the workload running on anything that is not a definite on-chain denial.
  throwOnError = false
): Promise<boolean> {
  // Fail closed: an empty/invalid contract address must never grant access. ("No list
  // configured = open" is decided by the callers, before they get here.)
  if (!accessListContractAddress || !ethers.isAddress(accessListContractAddress)) {
    return false
  }
  const accessListContract = new ethers.Contract(
    accessListContractAddress,
    AccessListJson.abi,
    signer
  )
  try {
    // if has at least 1 token than is is authorized
    const balance = await accessListContract.balanceOf(addressToCheck)
    CORE_LOGGER.resetThrottle(`accessList:${accessListContractAddress}`)
    if (Number(balance) > 0) {
      return true
    } else {
      CORE_LOGGER.debug(
        `Account ${addressToCheck} is not on access list ${accessListContractAddress}`
      )
      return false
    }
  } catch (error) {
    CORE_LOGGER.throttled(
      `accessList:${accessListContractAddress}`,
      LOG_LEVELS_STR.LEVEL_ERROR,
      `Failed to check access list ${accessListContractAddress}: ${errorSummary(error)}`
    )
    if (throwOnError) throw error
    return false
  }
}

export async function checkAddressOnAccessList(
  consumerAddress: string,
  access: AccessList[],
  oceanNode: OceanNode,
  // See checkAddressOnAccessListWithSigner: when true, a transient RPC/lookup failure propagates
  // (so the caller can tell "inconclusive" from "denied") instead of being swallowed as `false`.
  throwOnError = false
): Promise<boolean> {
  if (!access || access.length === 0) {
    return false
  }
  const config = oceanNode.getConfig()
  const { supportedNetworks } = config
  for (const accessListMap of access) {
    if (!accessListMap) continue
    for (const chain of Object.keys(accessListMap)) {
      const network = supportedNetworks?.[chain]
      if (!network) {
        CORE_LOGGER.warn(
          `Access list references chain ${chain}, which is not a supported network, skipping`
        )
        continue
      }
      const { chainId } = network
      try {
        const blockchain = oceanNode.getBlockchain(chainId)
        if (!blockchain) {
          CORE_LOGGER.warn(
            `Blockchain instance not available for chain ${chainId}, skipping access list check`
          )
          continue
        }
        const signer = await blockchain.getSigner()
        for (const accessListAddress of accessListMap[chain] ?? []) {
          // An empty/invalid entry must never grant access (the signer-level helper treats a
          // falsy contract address as "no restriction"), so skip anything that is not an address.
          if (
            typeof accessListAddress !== 'string' ||
            !ethers.isAddress(accessListAddress)
          ) {
            CORE_LOGGER.warn(
              `Ignoring invalid access list entry "${accessListAddress}" on chain ${chain}`
            )
            continue
          }
          const hasAccess = await checkAddressOnAccessListWithSigner(
            accessListAddress,
            consumerAddress,
            signer,
            throwOnError
          )
          if (hasAccess) {
            return true
          }
        }
      } catch (error) {
        CORE_LOGGER.error(
          `Failed to check access lists on chain ${chain}: ${errorSummary(error)}`
        )
        // In strict mode a transient failure (RPC down, signer/blockchain unavailable) is
        // inconclusive, not a denial: propagate so the running-time re-check keeps the workload
        // running instead of stopping it on an RPC blip.
        if (throwOnError) throw error
      }
    }
  }

  return false
}
