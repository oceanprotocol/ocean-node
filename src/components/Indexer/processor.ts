import { ethers, Signer, FallbackProvider, Interface, getAddress } from 'ethers'
import { BlocksEvents, ProcessingEvents } from '../../@types/blockchain.js'
import { EVENTS } from '../../utils/constants.js'
import { INDEXER_LOGGER } from '../../utils/logging/common.js'
import { LOG_LEVELS_STR } from '../../utils/logging/Logger.js'
import { fetchEventFromTransaction } from '../../utils/util.js'
import {
  BaseEventProcessor,
  MetadataEventProcessor,
  MetadataStateEventProcessor,
  OrderStartedEventProcessor,
  OrderReusedEventProcessor,
  DispenserCreatedEventProcessor,
  DispenserActivatedEventProcessor,
  DispenserDeactivatedEventProcessor,
  ExchangeCreatedEventProcessor,
  ExchangeActivatedEventProcessor,
  ExchangeDeactivatedEventProcessor,
  ExchangeRateChangedEventProcessor,
  NewAccessListEventProcessor,
  AddressAddedEventProcessor,
  AddressRemovedEventProcessor,
  EscrowEventProcessor,
  SubsidyEventProcessor,
  ProcessorConstructor
} from './processors/index.js'
import { findEventByKey } from './utils.js'
import { getSubsidyAddressesForChain } from '../../utils/address.js'
import ERC721Template from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC721Template.sol/ERC721Template.json' with { type: 'json' }
import AccessListContract from '@oceanprotocol/contracts/artifacts/contracts/accesslists/AccessList.sol/AccessList.json' with { type: 'json' }
import { OceanNodeConfig } from '../../@types/OceanNode.js'

export const EVENT_PROCESSOR_MAP: Record<string, ProcessorConstructor> = {
  [EVENTS.METADATA_CREATED]: MetadataEventProcessor,
  [EVENTS.METADATA_UPDATED]: MetadataEventProcessor,
  [EVENTS.METADATA_STATE]: MetadataStateEventProcessor,
  [EVENTS.ORDER_STARTED]: OrderStartedEventProcessor,
  [EVENTS.ORDER_REUSED]: OrderReusedEventProcessor,
  [EVENTS.DISPENSER_CREATED]: DispenserCreatedEventProcessor,
  [EVENTS.DISPENSER_ACTIVATED]: DispenserActivatedEventProcessor,
  [EVENTS.DISPENSER_DEACTIVATED]: DispenserDeactivatedEventProcessor,
  [EVENTS.EXCHANGE_CREATED]: ExchangeCreatedEventProcessor,
  [EVENTS.EXCHANGE_ACTIVATED]: ExchangeActivatedEventProcessor,
  [EVENTS.EXCHANGE_DEACTIVATED]: ExchangeDeactivatedEventProcessor,
  [EVENTS.EXCHANGE_RATE_CHANGED]: ExchangeRateChangedEventProcessor,
  [EVENTS.NEW_ACCESS_LIST]: NewAccessListEventProcessor,
  [EVENTS.ADDRESS_ADDED]: AddressAddedEventProcessor,
  [EVENTS.ADDRESS_REMOVED]: AddressRemovedEventProcessor,
  [EVENTS.ESCROW_AUTH]: EscrowEventProcessor,
  [EVENTS.ESCROW_LOCK]: EscrowEventProcessor,
  [EVENTS.ESCROW_RELOCK]: EscrowEventProcessor,
  [EVENTS.ESCROW_CLAIMED]: EscrowEventProcessor,
  [EVENTS.ESCROW_CANCELED]: EscrowEventProcessor,
  [EVENTS.ESCROW_DEPOSIT]: EscrowEventProcessor,
  [EVENTS.ESCROW_WITHDRAW]: EscrowEventProcessor,
  [EVENTS.ESCROW_SUBSIDIZED]: EscrowEventProcessor,
  [EVENTS.ESCROW_LOCK_SPONSORED]: EscrowEventProcessor,
  [EVENTS.ESCROW_SPONSOR_REFUNDED]: EscrowEventProcessor,
  // Single logical type for ALL subsidy-provider events. It is reached by the address
  // short-circuit in processChunkLogs (dispatch-by-address), NOT by a topic0 lookup — no
  // subsidy topic0 is registered in EVENT_HASHES. One processor handles every subsidy event.
  [EVENTS.SUBSIDY]: SubsidyEventProcessor
}

const processorInstances = new Map<string, BaseEventProcessor>()

/** Drop cached processors so they are recreated with the current config (tests, new indexer, etc.). */
export function clearEventProcessorCache(): void {
  processorInstances.clear()
}

function getEventProcessor(
  eventType: string,
  chainId: number,
  config: OceanNodeConfig
): BaseEventProcessor {
  const cacheKey = `${eventType}-${chainId}`

  if (!processorInstances.has(cacheKey)) {
    const ProcessorClass = EVENT_PROCESSOR_MAP[eventType]
    if (!ProcessorClass) {
      throw new Error(`No processor found for event type: ${eventType}`)
    }
    INDEXER_LOGGER.debug(
      'Creating new Processor for event ' + eventType + ' with key ' + cacheKey
    )
    processorInstances.set(cacheKey, new ProcessorClass(chainId, config))
  }
  return processorInstances.get(cacheKey)
}

export const processChunkLogs = async (
  logs: readonly ethers.Log[],
  signer: Signer,
  provider: FallbackProvider,
  chainId: number,
  config: OceanNodeConfig
): Promise<BlocksEvents> => {
  const storeEvents: BlocksEvents = {}
  if (logs.length > 0) {
    const { allowedValidators, allowedValidatorsList } = config //  getAllowedValidators()
    const checkMetadataValidated =
      allowedValidators.length > 0 ||
      (allowedValidatorsList && Object.keys(allowedValidatorsList).length > 0)

    // Subsidy-provider addresses this node knows on this chain (config + address book +
    // discovered), lower-cased, resolved once per chunk. Used for the address-first dispatch
    // below; empty when the node indexes no subsidy providers here (then the short-circuit is
    // a no-op and nothing changes).
    const subsidyAddressSet = new Set(getSubsidyAddressesForChain(chainId, config))

    for (const log of logs) {
      // SUBSIDY ROUTING (address-first, NOT topic0): a log emitted by a known subsidy-provider
      // contract is owned by the SubsidyEventProcessor regardless of its event name. This is
      // intentional — subsidy events may share a signature (and thus topics[0]) with escrow
      // events (e.g. `Withdraw(address,address,uint256)`, emitted by BOTH the Escrow and the
      // subsidy providers); routing by the emitting address instead of topics[0] means those
      // collisions are harmless and we never fan one log out to two processors. Subsidy
      // addresses are disjoint from Escrow/datatoken/NFT addresses, so this short-circuit can
      // never steal a non-subsidy log. It runs BEFORE findEventByKey so a colliding topic0 is
      // never resolved to the escrow mapping for a subsidy-emitted log.
      if (
        subsidyAddressSet.size > 0 &&
        subsidyAddressSet.has(log.address.toLowerCase())
      ) {
        INDEXER_LOGGER.debug(
          `-- ${EVENTS.SUBSIDY} -- (address-routed) triggered for ${log.transactionHash}`
        )
        const subsidyProcessor = getEventProcessor(EVENTS.SUBSIDY, chainId, config)
        storeEvents[EVENTS.SUBSIDY] = await subsidyProcessor.processEvent(
          log,
          chainId,
          signer,
          provider,
          EVENTS.SUBSIDY
        )
        continue // do NOT fall through to the topic0 dispatch
      }

      const event = findEventByKey(log.topics[0])

      if (event && Object.values(EVENTS).includes(event.type)) {
        // only log & process the ones we support
        INDEXER_LOGGER.debug(`-- ${event.type} -- triggered for ${log.transactionHash}`)
        if (
          event.type === EVENTS.METADATA_CREATED ||
          event.type === EVENTS.METADATA_UPDATED ||
          event.type === EVENTS.METADATA_STATE
        ) {
          // ref: https://github.com/oceanprotocol/ocean-node/issues/257
          if (checkMetadataValidated) {
            const txReceipt = await provider.getTransactionReceipt(log.transactionHash)
            const metadataProofs = fetchEventFromTransaction(
              txReceipt,
              'MetadataValidated',
              new Interface(ERC721Template.abi),
              log.address
            )
            if (!metadataProofs) {
              INDEXER_LOGGER.debug(
                `No MetadataValidated proof for tx ${log.transactionHash}, event skipped`
              )
              continue
              // do not process this one
            }
            const validators: string[] = metadataProofs.map((metadataProof) =>
              getAddress(metadataProof.args[0].toString())
            )
            // ALLOWED_VALIDATORS CHECK
            const allowed = allowedValidators.filter(
              (allowedValidator) => validators.indexOf(allowedValidator) !== -1
            )
            if (!allowed.length) {
              if (allowedValidators.length === 0) {
                // only ALLOWED_VALIDATORS_LIST is set: every metadata event ends up here
                INDEXER_LOGGER.throttled(
                  `metadata-validators-${chainId}`,
                  LOG_LEVELS_STR.LEVEL_WARN,
                  `Chain ${chainId}: metadata event skipped (tx ${log.transactionHash}), ALLOWED_VALIDATORS is empty but ALLOWED_VALIDATORS_LIST is set`
                )
              } else {
                INDEXER_LOGGER.debug(
                  `Metadata Proof validators list is empty. Block/event for tx ${log.transactionHash} was NOT processed due to no allowed validators.`
                )
              }
              continue
              // do not process this one
            }
            // ALLOWED_VALIDATORS_LIST
            // by default it is OK
            let isAllowed = true
            if (allowedValidatorsList && validators.length > 0) {
              // need to check then
              isAllowed = false
              // check accessList
              const chainsListed = Object.keys(allowedValidatorsList)
              const chain = String(chainId)
              // check the access lists for this chain
              if (chainsListed.length > 0 && chainsListed.includes(chain)) {
                for (const accessListAddress of allowedValidatorsList[chain]) {
                  // instantiate contract and check balanceOf
                  const accessListContract = new ethers.Contract(
                    accessListAddress,
                    AccessListContract.abi,
                    signer
                  )
                  for (const metaproofValidator of validators) {
                    // if has at least 1 token than it is authorized
                    // its enough one validator on the list
                    const balance = await accessListContract.balanceOf(metaproofValidator)
                    if (Number(balance) <= 0) {
                      INDEXER_LOGGER.debug(
                        `Metadata validator: ${metaproofValidator} is NOT part of the access list group: ${accessListAddress}.`
                      )
                    } else {
                      isAllowed = true
                      break
                    }
                  }
                }
              } else {
                isAllowed = true // no rules for this specific chain, so ignore this
              }
              // move on to the next (do not process this event)
              if (isAllowed === false) {
                INDEXER_LOGGER.debug(
                  `Block/event for tx ${log.transactionHash} was NOT processed because none of the metadata validators are part of the access list group(s) for chain ${chainId}.`
                )
                continue
              }
            } // end if (allowedValidatorsList) {
          } // end if if (checkMetadataValidated) {
        }
        if (event.type === EVENTS.TOKEN_URI_UPDATE) {
          storeEvents[event.type] = 'TOKEN_URI_UPDATE'
        } else {
          const processor = getEventProcessor(event.type, chainId, config)
          storeEvents[event.type] = await processor.processEvent(
            log,
            chainId,
            signer,
            provider,
            event.type
          )
        }
      }
    }

    return storeEvents
  }

  return {}
}

/**
 * Process a batch of subsidy-provider logs (already address-filtered to known providers) through
 * the SubsidyEventProcessor. Returns false if a subsidy WRITE failed (processEvent returns false
 * only in that case; a skip returns null), so the caller — the ChainIndexer subsidy sweep — can
 * hold its cursor and re-sweep the range (idempotently) instead of advancing past a lost event.
 * A provider/RPC error is rethrown by processEvent and propagates here, which the caller also
 * treats as "do not advance". Driven by ChainIndexer's independent subsidy cursor, so a failure
 * here never touches the core cursor.
 */
export const processSubsidyLogs = async (
  logs: readonly ethers.Log[],
  signer: Signer,
  provider: FallbackProvider,
  chainId: number,
  config: OceanNodeConfig
): Promise<boolean> => {
  const processor = getEventProcessor(EVENTS.SUBSIDY, chainId, config)
  for (const log of logs) {
    const outcome = await processor.processEvent(
      log,
      chainId,
      signer,
      provider,
      EVENTS.SUBSIDY
    )
    if (outcome === false) return false
  }
  return true
}

export const processBlocks = async (
  blockLogs: ethers.Log[],
  signer: Signer,
  provider: FallbackProvider,
  network: number,
  lastIndexedBlock: number,
  count: number,
  config: OceanNodeConfig
): Promise<ProcessingEvents> => {
  try {
    const events: any[] | BlocksEvents =
      blockLogs && blockLogs.length > 0
        ? await processChunkLogs(blockLogs, signer, provider, network, config)
        : []

    return {
      lastBlock: lastIndexedBlock + count,
      foundEvents: events
    }
  } catch (error) {
    throw new Error(`Error processing chunk of blocks events ${error.message}`)
  }
}
