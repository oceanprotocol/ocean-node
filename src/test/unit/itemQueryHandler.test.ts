import { expect } from 'chai'
import sinon from 'sinon'
import { PassThrough, Readable } from 'stream'
import {
  ItemQueryHandler,
  QUERY_ITEM_COMMANDS
} from '../../components/core/handler/itemQueryHandler.js'
import {
  ElasticsearchAccessListDatabase,
  ElasticsearchDdoDatabase,
  ElasticsearchEscrowDatabase,
  ElasticsearchOrderDatabase
} from '../../components/database/ElasticSearchDatabase.js'
import { DDO_FIELDS, assetConditions } from '../../components/database/assetQuery.js'
import type { QueryItem } from '../../components/database/itemQuery.js'
import { queryRoutes } from '../../components/httpRoutes/query.js'
import { streamToString } from '../../utils/util.js'

const DDO = { id: 'did:op:1' }
const LOCKS = ['3', '5', '7'].map((amount, i) => ({ id: `e${i}`, amount }))
const LIST = { chainId: 8996, contractAddress: '0xlist', users: [] as any[] }

describe('Query items', () => {
  let ddoQuery: sinon.SinonStub
  let orderQuery: sinon.SinonStub
  let escrowQuery: sinon.SinonStub
  let accessListQuery: sinon.SinonStub
  let node: any

  beforeEach(() => {
    ddoQuery = sinon.stub().resolves({ results: [DDO], totalResults: 7 })
    orderQuery = sinon.stub().resolves({ results: [{ id: '0xorder' }], totalResults: 1 })
    escrowQuery = sinon.stub().resolves({ results: LOCKS, totalResults: 3 })
    accessListQuery = sinon.stub().resolves({ results: [LIST], totalResults: 1 })
    const database = {
      ddo: { query: ddoQuery },
      order: { query: orderQuery },
      escrow: { query: escrowQuery },
      accessList: { query: accessListQuery }
    }
    node = {
      getRequestMap: () => new Map(),
      getConfig: () => ({ rateLimit: 1000 }),
      getDatabase: () => Promise.resolve(database)
    }
  })

  const run = async (item: QueryItem, query: unknown) => {
    const response = await new ItemQueryHandler(node, item).handle({
      command: QUERY_ITEM_COMMANDS[item],
      query: query as Record<string, any>,
      caller: '127.0.0.1'
    })
    const body = response.stream
      ? JSON.parse(await streamToString(response.stream as Readable))
      : undefined
    return { status: response.status, body }
  }

  it('orders and access lists: the store of the item, with the page', async () => {
    const orders = await run('orders', { filter: { consumer: '0xC' }, size: 1 })
    expect(orders.body).to.deep.equal({ results: [{ id: '0xorder' }], totalResults: 1 })
    expect(orderQuery.firstCall.args[1]).to.deep.equal({ offset: 0, limit: 1 })
    const lists = await run('accessLists', {
      filter: { wallet: '0xA' },
      page: 2,
      size: 10
    })
    expect(lists.body).to.deep.equal({ results: [LIST], totalResults: 1 })
    expect(accessListQuery.firstCall.args[1]).to.deep.equal({ offset: 10, limit: 10 })
  })

  it('escrow events: the store filters, the amount range is checked here', async () => {
    const { body } = await run('escrowEvents', {
      filter: {
        payer: '0xPAYER',
        contract: '0xAbC',
        txId: '0xDeF',
        ranges: { amount: { min: '5' } }
      },
      size: 10
    })
    expect(body).to.deep.equal({ results: [LOCKS[1], LOCKS[2]], totalResults: 2 })
    const [conditions, sort, scan] = escrowQuery.firstCall.args
    expect(conditions).to.deep.equal([
      { paths: ['payer'], anyOf: ['0xpayer'] },
      { paths: ['contract'], anyOf: ['0xabc'] },
      { paths: ['txHash'], anyOf: ['0xdef'] }
    ])
    expect(sort).to.deep.equal([{ paths: ['block'], order: 'desc' }])
    // the range scan reads the first rows, not the page that was asked
    expect(scan).to.deep.equal({ offset: 0, limit: 2001 })
    const field = await run('escrowEvents', { filter: { ranges: { payer: { min: 1 } } } })
    expect(field.status.httpStatus).to.equal(400)
  })

  it('escrow events: more rows than the amount scan reads give 400, not a low total', async () => {
    const ranges = { amount: { min: '5' } }
    // the rows decide, not a total from another statement
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `e${i}` }))
    escrowQuery.resolves({ results: rows(2000), totalResults: 0 })
    expect(
      (await run('escrowEvents', { filter: { ranges } })).status.httpStatus
    ).to.equal(200)
    escrowQuery.resolves({ results: rows(2001), totalResults: 0 })
    expect(
      (await run('escrowEvents', { filter: { ranges } })).status.httpStatus
    ).to.equal(400)
  })

  it('answers 400 for a request that is not valid, and reads nothing', async () => {
    const { status } = await run('assets', { filter: { color: 'red' } })
    expect(status.httpStatus).to.equal(400)
    expect(ddoQuery.called).to.equal(false)
  })

  it('answers 500 for another error, 503 with no database', async () => {
    ddoQuery.rejects(new Error('database is down at 10.0.0.5'))
    const { status } = await run('assets', {})
    expect(status.httpStatus).to.equal(500)
    expect(status.error).to.equal('Internal Server Error')
    node.getDatabase = () => Promise.resolve(null)
    expect((await run('assets', {})).status.httpStatus).to.equal(503)
  })
})

describe('Elasticsearch stores: the methods of the query items', () => {
  let search: sinon.SinonStub
  let ddoDb: ElasticsearchDdoDatabase
  const page = { offset: 0, limit: 1 }
  const partial = {
    _shards: { failed: 1 },
    hits: { hits: [] as any[], total: { value: 0 } }
  }

  const store = (Store: any) => {
    // the constructor only keeps the config; create() would connect to Elasticsearch
    const db = new Store({ dbType: 'elasticsearch' })
    sinon.stub(db, 'client').resolves({ search })
    return db
  }

  beforeEach(() => {
    search = sinon.stub().resolves({
      _shards: { failed: 0 },
      hits: { hits: [{ _id: 'did:op:1', _source: {} }], total: { value: 42 } }
    })
    ddoDb = store(ElasticsearchDdoDatabase)
  })

  afterEach(() => sinon.restore())

  it('query scores the text search with the boosts; find only filters, as in 6.0.0', async () => {
    const conditions = assetConditions({ text: 'weather data' })
    await ddoDb.query(conditions, [], page)
    const { bool } = search.firstCall.args[0].query
    expect(bool.filter).to.have.length(2)
    expect(bool.must).to.have.length(1)
    const words = bool.must[0].bool.should[0].bool.must
    const text = words[0].bool.should[0]
    expect(words.map((word: any) => word.bool.should[0].multi_match.query)).to.deep.equal(
      ['weather', 'data']
    )
    expect(text.multi_match.fields).to.include.members([
      'metadata.name^10',
      'credentialSubject.metadata.name^10',
      'indexedMetadata.stats.symbol^5'
    ])
    // in a filter Elasticsearch gives no score: find answers as in 6.0.0
    await ddoDb.find(conditions, [], page)
    const old = search.secondCall.args[0].query.bool
    expect(old.must).to.equal(undefined)
    expect(old.filter).to.have.length(3)
  })

  it('the query methods fail on a partial answer; find keeps its 6.0.0 answer', async () => {
    search.resolves(partial)
    const fails = async (promise: Promise<unknown>) =>
      expect(await promise.catch((e: Error) => e)).to.be.instanceOf(Error)
    await fails(ddoDb.query([], [], page))
    await fails(ddoDb.groups(DDO_FIELDS.tags, [], 10, 'assets'))
    await fails(store(ElasticsearchOrderDatabase).query([], page))
    await fails(store(ElasticsearchEscrowDatabase).query([], [], page))
    await fails(store(ElasticsearchAccessListDatabase).query([], page))
    expect(await ddoDb.find([], [], page)).to.deep.equal({ results: [], totalResults: 0 })
  })

  it('each aggregation of groups keeps the top values of the rank', async () => {
    await ddoDb.groups(DDO_FIELDS.tags, [], 10, 'assets')
    await ddoDb.groups(DDO_FIELDS.tags, [], 10, 'orders')
    const order = (call: number) => search.getCall(call).args[0].aggs.values0.terms.order
    expect([order(0), order(1)]).to.deep.equal([{ _count: 'desc' }, { orders: 'desc' }])
  })
})

describe('Query routes', () => {
  afterEach(() => sinon.restore())

  // the function of POST /api/query/:item, taken from its express router
  const post: any = queryRoutes.stack.find(
    (layer: any) => layer.route?.path === '/api/query/:item'
  ).route.stack[0].handle

  // a response that the route can pipe into, or send a text to
  const response = () => {
    const res: any = new PassThrough()
    res.statusCode = 200
    res.status = (code: number) => Object.assign(res, { statusCode: code })
    res.send = (body: unknown) => Object.assign(res, { body })
    res.type = () => res
    return res
  }

  const answer = (body: unknown) => ({
    stream: Readable.from(JSON.stringify(body)),
    status: { httpStatus: 200 }
  })

  it('POST /api/query/{item} runs the command of the item', async () => {
    const handle = sinon
      .stub(ItemQueryHandler.prototype, 'handle')
      .resolves(answer({ results: [], totalResults: 0 }))
    const res = response()
    await post(
      { params: { item: 'orders' }, body: { filter: { payer: '0xP' } }, caller: 'c' },
      res
    )
    expect(JSON.parse(await streamToString(res))).to.deep.equal({
      results: [],
      totalResults: 0
    })
    expect(handle.firstCall.args[0]).to.deep.equal({
      command: 'queryOrders',
      query: { filter: { payer: '0xP' } },
      caller: 'c'
    })
    const unknown = response()
    await post({ params: { item: 'x' } }, unknown)
    expect(unknown.statusCode).to.equal(404)
    // an unknown item runs no command
    expect(handle.calledOnce).to.equal(true)
    // an answer that is not 200 keeps its status, also with a text stream
    handle.resolves({
      stream: Readable.from('Rate limit exceeded'),
      status: { httpStatus: 403, error: 'Rate limit exceeded' }
    })
    const limited = response()
    await post({ params: { item: 'orders' }, body: {}, caller: 'c' }, limited)
    expect([limited.statusCode, limited.body]).to.deep.equal([403, 'Rate limit exceeded'])
  })
})
