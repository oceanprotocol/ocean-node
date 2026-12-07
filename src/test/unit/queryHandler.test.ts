import { expect } from 'chai'
import sinon from 'sinon'
import { Readable } from 'stream'
import {
  QueryDdoStateHandler,
  QueryHandler
} from '../../components/core/handler/queryHandler.js'
import {
  ElasticsearchDdoDatabase,
  ElasticsearchEscrowDatabase,
  ElasticsearchOrderDatabase
} from '../../components/database/ElasticSearchDatabase.js'
import { DDO_FIELDS, assetConditions } from '../../components/database/assetQuery.js'
import { EscrowEventsHandler } from '../../components/core/handler/escrowHandler.js'
import { PROTOCOL_COMMANDS } from '../../utils/constants.js'
import { streamToString } from '../../utils/util.js'
import { DATABASE_LOGGER } from '../../utils/logging/common.js'

const SCHEMAS = [{ index: 'op_ddo_v4.1.0' }, { index: 'op_ddo_v5.0.0' }]
const DDO = { id: 'did:op:1' }
const LOCKS = ['3', '5', '7'].map((amount, i) => ({ id: `e${i}`, amount }))

describe('Query handler', () => {
  let ddoFind: sinon.SinonStub
  let ddoGroups: sinon.SinonStub
  let orderFind: sinon.SinonStub
  let ddoStateFind: sinon.SinonStub
  let escrowSearch: sinon.SinonStub
  let node: any

  beforeEach(() => {
    ddoFind = sinon.stub().resolves({ results: [DDO], totalResults: 7 })
    ddoGroups = sinon.stub().resolves([{ value: '8996', count: 2, orders: 5 }])
    orderFind = sinon.stub().resolves({ results: [{ id: '0xorder' }], totalResults: 1 })
    ddoStateFind = sinon.stub().resolves([{ id: 'did:op:1' }])
    escrowSearch = sinon.stub().resolves({ results: LOCKS, totalResults: 3 })
    const database = {
      ddo: { find: ddoFind, groups: ddoGroups, getSchemas: () => SCHEMAS },
      order: { find: orderFind },
      ddoState: { find: ddoStateFind },
      escrow: { search: escrowSearch }
    }
    node = {
      getRequestMap: () => new Map(),
      getConfig: () => ({ rateLimit: 1000 }),
      getDatabase: () => Promise.resolve(database)
    }
  })

  const run = async (query: unknown) => {
    const response = await new QueryHandler(node).handle({
      command: PROTOCOL_COMMANDS.QUERY,
      query,
      caller: '127.0.0.1'
    })
    const body = response.stream
      ? JSON.parse(await streamToString(response.stream as Readable))
      : undefined
    return { status: response.status, body }
  }

  it('searches the assets: conditions, sort and page; answers results and total', async () => {
    const { status, body } = await run({
      filter: { chainIds: [8996], types: ['dataset'] },
      sort: { by: 'orders', order: 'asc' },
      page: 2,
      size: 5
    })
    expect(status.httpStatus).to.equal(200)
    expect(body).to.deep.equal({ results: [DDO], totalResults: 7 })
    const [conditions, sort, page] = ddoFind.firstCall.args
    expect(conditions).to.deep.include({
      paths: ['chainId', 'credentialSubject.chainId'],
      anyOf: [8996]
    })
    expect(sort).to.deep.equal([
      { paths: ['indexedMetadata.stats.orders'], order: 'asc' }
    ])
    expect(page).to.deep.equal({ offset: 5, limit: 5 })
  })

  it('searches the orders of a consumer', async () => {
    const { body } = await run({ type: 'orders', filter: { consumer: '0xC' }, size: 10 })
    expect(body).to.deep.equal({ results: [{ id: '0xorder' }], totalResults: 1 })
    expect(orderFind.firstCall.args).to.deep.equal([
      [{ paths: ['consumer'], anyOf: ['0xC'] }],
      { offset: 0, limit: 10 }
    ])
    expect(ddoFind.called).to.equal(false)
  })

  it('gives the tags of the assets that match, ranked as asked', async () => {
    const { body } = await run({ type: 'tags', filter: { chainIds: [1] }, size: 50 })
    expect(body).to.deep.equal({
      results: [{ tag: '8996', count: 2, orders: 5 }],
      totalResults: 1
    })
    const [paths, , size, by] = ddoGroups.firstCall.args
    expect(paths).to.deep.equal(DDO_FIELDS.tags)
    expect([size, by]).to.deep.equal([50, 'assets'])
  })

  it('escrow events: the store filters, the amount range is checked here', async () => {
    const { body } = await run({
      type: 'escrowEvents',
      filter: { payer: '0xPAYER', ranges: { amount: { min: '5' } } },
      page: 1,
      size: 10
    })
    expect(body).to.deep.equal({ results: [LOCKS[1], LOCKS[2]], totalResults: 2 })
    const [conditions, sort] = escrowSearch.firstCall.args
    expect(conditions).to.deep.equal([{ paths: ['payer'], anyOf: ['0xpayer'] }])
    expect(sort).to.deep.equal([{ paths: ['block'], order: 'desc' }])
    const total = await run({
      type: 'escrowEvents',
      filter: { ranges: { amount: { min: '5' } } },
      size: 0
    })
    expect(total.body).to.deep.equal({ results: [], totalResults: 2 })
    const bad = await run({ type: 'escrowEvents', filter: { eventType: 'Nope' } })
    expect(bad.status.httpStatus).to.equal(400)
  })

  it('escrow events: more rows than the amount scan reads give 400, not a low total', async () => {
    escrowSearch.resolves({ results: LOCKS, totalResults: 2001 })
    const ranges = { amount: { min: '5' } }
    const capped = await run({ type: 'escrowEvents', filter: { ranges } })
    expect(capped.status.httpStatus).to.equal(400)
    // the legacy command has no total: it keeps its capped answer
    const response = await new EscrowEventsHandler(node).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      ranges,
      caller: '127.0.0.1'
    } as any)
    expect(response.status.httpStatus).to.equal(200)
    const answer = JSON.parse(await streamToString(response.stream as Readable))
    expect(answer).to.deep.equal([LOCKS[1], LOCKS[2]])
  })

  it('the escrow events command answers an array, the newest block first', async () => {
    const response = await new EscrowEventsHandler(node).handle({
      command: PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      chainId: 8996,
      offset: 250,
      size: 250,
      caller: '127.0.0.1'
    } as any)
    const answer = JSON.parse(await streamToString(response.stream as Readable))
    expect(answer).to.deep.equal(LOCKS)
    expect(escrowSearch.firstCall.args).to.deep.equal([
      [{ paths: ['chainId'], anyOf: [8996] }],
      [{ paths: ['block'], order: 'desc' }],
      { offset: 250, limit: 250 }
    ])
  })

  it('answers 400 for an Elasticsearch body, an unknown filter and a deep page', async () => {
    for (const query of [
      { query: { match_all: {} } },
      { filter: { color: 'red' } },
      { page: 101, size: 100 },
      'not an object'
    ]) {
      const { status } = await run(query)
      expect(status.httpStatus).to.equal(400)
    }
    expect(ddoFind.called).to.equal(false)
  })

  it('answers 500 for another error', async () => {
    ddoFind.rejects(new Error('database is down'))
    const { status } = await run({})
    expect(status.httpStatus).to.equal(500)
  })

  it('the DDO state query gives the key to the store', async () => {
    const response = await new QueryDdoStateHandler(node).handle({
      command: PROTOCOL_COMMANDS.QUERY,
      query: { txId: '0xtx' }
    })
    expect(response.status.httpStatus).to.equal(200)
    expect(ddoStateFind.firstCall.args[0]).to.deep.equal({ txId: '0xtx' })
  })
})

describe('Elasticsearch DDO store: one search over all DDO indices', () => {
  let search: sinon.SinonStub
  let ddoDb: ElasticsearchDdoDatabase

  beforeEach(() => {
    search = sinon.stub().resolves({
      _shards: { failed: 0 },
      hits: { hits: [{ _id: 'did:op:1', _source: {} }], total: { value: 42 } },
      aggregations: {
        values0: { buckets: [{ key: 'weather', doc_count: 2, orders: { value: 3 } }] },
        values1: {
          buckets: [
            { key: 'weather', doc_count: 1, orders: { value: 4 } },
            { key: 'ml', doc_count: 1, orders: { value: 9 } }
          ]
        }
      }
    })
    // the constructor only keeps the config; create() would connect to Elasticsearch
    ddoDb = new (ElasticsearchDdoDatabase as any)({ dbType: 'elasticsearch' })
    sinon.stub(ddoDb as any, 'client').resolves({ search })
  })

  afterEach(() => sinon.restore())

  it('searches the DDO indices only, with the page as a document offset', async () => {
    const found = await ddoDb.find([], [], { offset: 40, limit: 20 })
    expect(found).to.deep.equal({ results: [{ id: 'did:op:1' }], totalResults: 42 })
    const request = search.firstCall.args[0]
    expect(request.index).to.deep.equal(ddoDb.getSchemas().map((s) => s.index))
    expect(request).to.include({ from: 40, size: 20, track_total_hits: true })
    expect(request.query).to.deep.equal({ match_all: {} })
  })

  it('sorts by the key, then by id; an exact value of a dynamic field uses .keyword', async () => {
    await ddoDb.find(
      [{ paths: ['indexedMetadata.nft.owner'], anyOf: ['0xabc'] }],
      [{ paths: ['indexedMetadata.stats.symbol'], order: 'asc' }],
      { offset: 0, limit: 1 }
    )
    const request = search.firstCall.args[0]
    expect(request.sort).to.deep.equal([
      {
        'indexedMetadata.stats.symbol.keyword': {
          order: 'asc',
          missing: '_last',
          unmapped_type: 'keyword'
        }
      },
      { id: { order: 'asc' } }
    ])
    expect(request.query.bool.filter[0]).to.deep.equal({
      terms: { 'indexedMetadata.nft.owner.keyword': ['0xabc'] }
    })
  })

  it('fails when a DDO index fails the search, in place of a partial answer', async () => {
    search.resolves({ _shards: { failed: 1 }, hits: { hits: [], total: { value: 0 } } })
    const error = await ddoDb.find([], [], { offset: 0, limit: 1 }).catch((e: Error) => e)
    expect(error).to.be.instanceOf(Error)
    const groups = await ddoDb.groups(DDO_FIELDS.tags, [], 10, 'assets').catch((e) => e)
    expect(groups).to.be.instanceOf(Error)
  })

  it('the order and escrow stores also fail on a partial answer', async () => {
    search.resolves({ _shards: { failed: 1 }, hits: { hits: [], total: { value: 0 } } })
    const orders = new (ElasticsearchOrderDatabase as any)({ dbType: 'elasticsearch' })
    const escrow = new (ElasticsearchEscrowDatabase as any)({ dbType: 'elasticsearch' })
    for (const store of [orders, escrow]) sinon.stub(store, 'client').resolves({ search })
    const page = { offset: 0, limit: 1 }
    expect(await orders.find([], page).catch((e: Error) => e)).to.be.instanceOf(Error)
    expect(await escrow.search([], [], page).catch((e: Error) => e)).to.be.instanceOf(
      Error
    )
  })

  it('scores the text search: the words go in must, the name and symbol have a boost', async () => {
    await ddoDb.find(assetConditions({ text: 'weather data' }), [], {
      offset: 0,
      limit: 1
    })
    const { bool } = search.firstCall.args[0].query
    expect(bool.filter).to.have.length(2)
    expect(bool.must).to.have.length(1)
    const words = bool.must[0].bool.should[0].bool.must
    expect(words.map((word: any) => word.multi_match.query)).to.deep.equal([
      'weather',
      'data'
    ])
    expect(words[0].multi_match.fields).to.include.members([
      'metadata.name^10',
      'credentialSubject.metadata.name^10',
      'indexedMetadata.stats.symbol^5'
    ])
  })

  it('adds the groups of the v4 and v5 fields together', async () => {
    expect(await ddoDb.groups(DDO_FIELDS.tags, [], 10, 'assets')).to.deep.equal([
      { value: 'weather', count: 3, orders: 7 },
      { value: 'ml', count: 1, orders: 9 }
    ])
    expect(await ddoDb.groups(DDO_FIELDS.tags, [], 10, 'orders')).to.deep.equal([
      { value: 'ml', count: 1, orders: 9 },
      { value: 'weather', count: 3, orders: 7 }
    ])
    // the values each aggregation keeps are the top of the same rank
    const order = (call: number) => search.getCall(call).args[0].aggs.values0.terms.order
    expect([order(0), order(1)]).to.deep.equal([{ _count: 'desc' }, { orders: 'desc' }])
  })

  it('logs an error for a DDO index that keeps the price as text', async () => {
    const price = (type: string) => ({
      mappings: {
        'indexedMetadata.stats.prices.price': { mapping: { price: { type } } }
      }
    })
    const getFieldMapping = sinon.stub().resolves({
      'op_ddo_v4.1.0': price('double'),
      'op_ddo_v5.0.0': price('text'),
      op_ddo_short: { mappings: {} }
    })
    ;(ddoDb as any).client.resolves({ indices: { getFieldMapping } })
    const error = sinon.stub(DATABASE_LOGGER, 'error')
    await (ddoDb as any).checkPriceMapping()
    expect(error.calledOnce).to.equal(true)
    const message = error.firstCall.args[0]
    expect(message).to.contain('op_ddo_v5.0.0, op_ddo_short')
    expect(message).to.not.contain('op_ddo_v4.1.0')
    expect(message).to.contain('docs/database.md')
  })
})
