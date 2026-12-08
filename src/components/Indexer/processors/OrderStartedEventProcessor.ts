import { DDOManager } from '@oceanprotocol/ddo-js'
import { ethers, Signer, FallbackProvider } from 'ethers'
import { EVENTS } from '../../../utils/constants.js'
import { INDEXER_LOGGER } from '../../../utils/logging/common.js'
import { getDtContract, retrieveDdoByNft, getPricesByDt } from '../utils.js'
import { BaseEventProcessor, IndexerRetryError } from './BaseProcessor.js'
import ERC20Template from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC20TemplateEnterprise.sol/ERC20TemplateEnterprise.json' with { type: 'json' }

export class OrderStartedEventProcessor extends BaseEventProcessor {
  async processEvent(
    event: ethers.Log,
    chainId: number,
    signer: Signer,
    provider: FallbackProvider
  ): Promise<any> {
    const decodedEventData = await this.getEventData(
      provider,
      event.transactionHash,
      ERC20Template.abi,
      EVENTS.ORDER_STARTED
    )
    const serviceIndex = parseInt(decodedEventData.args[3].toString())
    const timestamp = parseInt(decodedEventData.args[4].toString())
    const consumer = decodedEventData.args[0].toString()
    const payer = decodedEventData.args[1].toString()
    INDEXER_LOGGER.debug(
      `Processed new order for service index ${serviceIndex} at ${timestamp}`
    )
    const datatokenContract = getDtContract(signer, event.address)

    const nftAddress = await datatokenContract.getERC721Address()
    try {
      const { ddo: ddoDatabase, order: orderDatabase } = await this.getDatabase()
      const { did, ddo } = await retrieveDdoByNft(ddoDatabase, nftAddress, chainId)
      if (!ddo) {
        INDEXER_LOGGER.debug(
          `Detected OrderStarted changed for ${did}, but it does not exists.`
        )
        return
      }
      const ddoInstance = DDOManager.getDDOClass(ddo)
      // a replayed order is not stored twice; it only repairs a wrong count
      const replayed = await orderDatabase.retrieve(event.transactionHash)
      if (!replayed) {
        const created = await orderDatabase.create(
          event.transactionHash,
          'startOrder',
          timestamp,
          consumer,
          payer,
          event.address,
          nftAddress,
          did
        )
        if (!created) {
          throw new IndexerRetryError(`order ${event.transactionHash} was not stored`)
        }
      }
      const orders = await this.orderCount(did, event.address)
      if (!ddoInstance.getAssetFields().indexedMetadata) {
        ddoInstance.updateFields({ indexedMetadata: {} })
      }

      if (!Array.isArray(ddoInstance.getAssetFields().indexedMetadata.stats)) {
        ddoInstance.updateFields({ indexedMetadata: { stats: [] } })
      }

      const { stats } = ddoInstance.getAssetFields().indexedMetadata
      const stat = stats.find(
        (s) => s.datatokenAddress.toLowerCase() === event.address?.toLowerCase()
      )
      if (replayed && stat?.orders === orders) return ddo

      // only the datatoken of the ordered service counts: any contract can emit the event
      const ordered =
        ddoInstance
          .getDDOFields()
          .services[serviceIndex]?.datatokenAddress?.toLowerCase() ===
        event.address?.toLowerCase()
      if (ordered && stat) {
        stat.orders = orders
      } else if (ordered) {
        const existingStats = ddoInstance.getAssetFields().indexedMetadata.stats
        existingStats.push({
          datatokenAddress: event.address,
          name: await datatokenContract.name(),
          symbol: await datatokenContract.symbol(),
          serviceId: ddoInstance.getDDOFields().services[serviceIndex].id,
          orders,
          prices: await getPricesByDt(datatokenContract, signer)
        })

        ddoInstance.updateFields({ indexedMetadata: { stats: existingStats } })
      }
      INDEXER_LOGGER.debug(`Found did ${did} for order starting on network ${chainId}`)
      const savedDDO = await this.createOrUpdateDDO(ddoInstance, EVENTS.ORDER_STARTED)
      return savedDDO
    } catch (err) {
      this.rethrowIfProviderError(err)
      INDEXER_LOGGER.error(`Error retrieving DDO: ${err}`)
    }
  }
}
