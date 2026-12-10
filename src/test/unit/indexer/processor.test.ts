import { expect } from 'chai'
import sinon from 'sinon'
import { AbiCoder, Interface, ethers } from 'ethers'
import ERC721Template from '@oceanprotocol/contracts/artifacts/contracts/templates/ERC721Template.sol/ERC721Template.json' with { type: 'json' }
import { processChunkLogs } from '../../../components/Indexer/processor.js'
import {
  MetadataEventProcessor,
  OrderStartedEventProcessor
} from '../../../components/Indexer/processors/index.js'
import { IndexerRetryError, isProviderError } from '../../../components/Indexer/utils.js'
import { EVENTS } from '../../../utils/constants.js'
import { OceanNodeConfig } from '../../../@types/OceanNode.js'
import { DDOManager } from '@oceanprotocol/ddo-js'
import { DDOExample } from '../../data/ddo.js'

describe('Indexer processor MetadataValidated check', () => {
  const chainId = 8996
  const nftAddress = '0x1111111111111111111111111111111111111111'
  const validator = '0x2222222222222222222222222222222222222222'
  const erc721Interface = new Interface(ERC721Template.abi)
  let processEventStub: sinon.SinonStub

  beforeEach(() => {
    processEventStub = sinon
      .stub(MetadataEventProcessor.prototype, 'processEvent')
      .resolves('processed')
  })

  afterEach(() => {
    sinon.restore()
  })

  it('processes a metadata event whose MetadataValidated proof comes from an allowed validator', async () => {
    const metadataCreated = erc721Interface.encodeEventLog(
      erc721Interface.getEvent('MetadataCreated'),
      [validator, 0, 'http://decryptor', '0x', '0x', ethers.ZeroHash, 0, 1]
    )
    const metadataValidated = erc721Interface.encodeEventLog(
      erc721Interface.getEvent('MetadataValidated'),
      [validator, ethers.ZeroHash, 27, ethers.ZeroHash, ethers.ZeroHash]
    )
    const logs = [
      {
        topics: metadataCreated.topics,
        data: metadataCreated.data,
        address: nftAddress,
        transactionHash: '0xaaa'
      }
    ] as unknown as ethers.Log[]
    const provider = {
      getTransactionReceipt: () =>
        Promise.resolve({
          logs: [
            {
              topics: metadataValidated.topics,
              data: metadataValidated.data,
              address: nftAddress
            }
          ]
        })
    }
    const config = {
      allowedValidators: [validator],
      allowedValidatorsList: undefined
    } as unknown as OceanNodeConfig

    const storeEvents = await processChunkLogs(
      logs,
      {} as ethers.Signer,
      provider as unknown as ethers.FallbackProvider,
      chainId,
      config
    )
    expect(processEventStub.calledOnce).to.equal(true)
    expect(storeEvents[EVENTS.METADATA_CREATED]).to.equal('processed')
  })
})

describe('Indexer processor: the order counts of new stats', () => {
  afterEach(() => sinon.restore())

  it('sets the count of each datatoken from the order store, on its first entry', async () => {
    const processor = new MetadataEventProcessor(8996, {} as OceanNodeConfig)
    const counts: Record<string, number> = { '0xaa': 3, '0xbb': 5 }
    const query = sinon.stub().callsFake((conditions: any[]) => {
      const datatoken = conditions.find((c) => c.paths[0] === 'datatokenAddress')
      return Promise.resolve({
        results: [],
        totalResults: counts[datatoken.anyOf[0].toLowerCase()]
      })
    })
    sinon.stub(processor, 'getDatabase').resolves({ order: { query } } as any)
    const stats = ['0xAA', '0xaa', '0xBB'].map((datatokenAddress) => ({
      datatokenAddress,
      orders: 0
    }))
    const ddo = DDOManager.getDDOClass({
      ...DDOExample,
      indexedMetadata: { stats }
    } as any)
    await (processor as any).setOrderCounts(ddo)
    const orders = ddo
      .getAssetFields()
      .indexedMetadata.stats.map((stat: any) => stat.orders)
    // a second entry of one datatoken (another exchange) keeps 0: the sum stays right
    expect(orders).to.deep.equal([3, 0, 5])
    expect(query.firstCall.args[0]).to.deep.include({
      paths: ['did'],
      anyOf: [ddo.getDid()]
    })
    expect(query.firstCall.args[1]).to.deep.equal({ offset: 0, limit: 0 })
  })
})

describe('Indexer processor: OrderStarted', () => {
  afterEach(() => sinon.restore())

  const { datatokenAddress } = DDOExample.services[0]

  // an OrderStarted event of `contract` for the DDO, with the order write given
  const orderStarted = (contract: string, create: sinon.SinonStub) => {
    const processor = new OrderStartedEventProcessor(137, {} as OceanNodeConfig)
    // consumer, payer, amount, serviceIndex, timestamp
    sinon
      .stub(processor as any, 'getEventData')
      .resolves({ args: ['0xc', '0xp', 1, 0, 1] })
    const ddo = {
      ...DDOExample,
      indexedMetadata: { stats: [{ datatokenAddress, orders: 1 }] }
    }
    sinon.stub(processor, 'getDatabase').resolves({
      ddo: { retrieve: sinon.stub().resolves(ddo) },
      order: {
        retrieve: sinon.stub().resolves(null),
        create,
        query: sinon.stub().resolves({ results: [], totalResults: 1 })
      }
    } as any)
    const save = sinon.stub(processor as any, 'createOrUpdateDDO').resolves()
    // the contract tells the NFT of the DDO as its NFT
    const nft = AbiCoder.defaultAbiCoder().encode(['address'], [DDOExample.nftAddress])
    const signer = { call: sinon.stub().resolves(nft) }
    const done = processor.processEvent(
      { address: contract, transactionHash: '0xt' } as any,
      137,
      signer as any,
      {} as any
    )
    return { done, save }
  }

  it('adds no stat for a contract that is not the datatoken of the ordered service', async () => {
    const contract = '0x3333333333333333333333333333333333333333'
    const { done, save } = orderStarted(contract, sinon.stub().resolves({}))
    await done
    expect(save.calledOnce).to.equal(true)
    const { stats } = save.firstCall.args[0].getAssetFields().indexedMetadata
    expect(stats).to.deep.equal([{ datatokenAddress, orders: 1 }])
  })

  it('a failed order write is retried, not counted', async () => {
    const { done, save } = orderStarted(datatokenAddress, sinon.stub().resolves(null))
    expect(await done.catch((e: Error) => e)).to.be.instanceOf(IndexerRetryError)
    expect(save.called).to.equal(false)
  })
})

describe('Indexer processor: a database error in the order count', () => {
  afterEach(() => sinon.restore())

  it('is retried, not an invalid asset', async () => {
    const processor = new MetadataEventProcessor(8996, {} as OceanNodeConfig)
    const query = sinon.stub().rejects(new Error('a shard failed'))
    sinon.stub(processor, 'getDatabase').resolves({ order: { query } } as any)
    const ddo = DDOManager.getDDOClass({
      ...DDOExample,
      indexedMetadata: { stats: [{ datatokenAddress: '0xaa', orders: 0 }] }
    } as any)
    const error = await (processor as any).setOrderCounts(ddo).catch((e: Error) => e)
    expect(error).to.be.instanceOf(IndexerRetryError)
    // the processor catches throw it again, so the crawler keeps the block range
    expect(() => (processor as any).rethrowIfProviderError(error)).to.throw(
      IndexerRetryError
    )
    // the reindex queue keeps the task of the same error
    expect(isProviderError(error)).to.equal(true)
  })
})
