import { expect } from 'chai'
import { Readable } from 'stream'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { OceanNode } from '../../OceanNode.js'
import { Database } from '../../components/database/index.js'
import { KeyManager } from '../../components/KeyManager/index.js'
import { BlockchainRegistry } from '../../components/BlockchainRegistry/index.js'
import { ENVIRONMENT_VARIABLES, getConfiguration } from '../../utils/index.js'
import { PROTOCOL_COMMANDS } from '../../utils/constants.js'
import { StatusHandler } from '../../components/core/handler/statusHandler.js'
import type { OceanNodeStatus } from '../../@types/OceanNode.js'
import {
  OverrideEnvConfig,
  TEST_ENV_CONFIG_FILE,
  buildEnvOverrideConfig,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'

// The node announces its paid-storage pack catalogue in `status` so a client can discover pricing
// from the status it already fetches (same public data as the persistentStorageListPacks command).
describe('Persistent storage status — pack catalogue announcement', () => {
  let envOverrides: OverrideEnvConfig[]
  let oceanNode: OceanNode
  let db: Database
  let config: any
  let folder: string

  const TOKEN = '0x0000000000000000000000000000000000000001'
  const PRICING = {
    packs: {
      '8996': [
        {
          feeToken: TOKEN,
          packs: [{ id: '5gb-30d', sizeGB: 5, durationDays: 30, price: 5 }]
        }
      ]
    },
    deleteGraceDays: 7,
    maxValidityDays: 365
  }

  before(async () => {
    envOverrides = buildEnvOverrideConfig(
      [ENVIRONMENT_VARIABLES.PRIVATE_KEY, ENVIRONMENT_VARIABLES.RPCS],
      [
        '0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58',
        '{ "8996": "http://127.0.0.1:8545" }'
      ]
    )
    envOverrides = await setupEnvironment(TEST_ENV_CONFIG_FILE, envOverrides)
    config = await getConfiguration(true)
    folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-ps-status-'))
    // Mutating the in-memory config directly (as other suites do) — getPricing() reads it live,
    // and the status handler rebuilds the persistentStorage block on every request.
    config.persistentStorage = {
      enabled: true,
      type: 'localfs',
      accessLists: [],
      allowBucketSharing: false,
      options: { folder },
      pricing: PRICING
    }
    db = await Database.init(config.dbConfig)
    const keyManager = new KeyManager(config)
    const blockchainRegistry = new BlockchainRegistry(keyManager, config)
    oceanNode = OceanNode.getInstance(
      config,
      db,
      undefined,
      undefined,
      undefined,
      keyManager,
      blockchainRegistry,
      true
    )
  })

  after(async () => {
    if (folder) await fsp.rm(folder, { recursive: true, force: true })
    await tearDownEnvironment(envOverrides)
  })

  const statusBody = async (): Promise<OceanNodeStatus> => {
    const resp = await new StatusHandler(oceanNode).handle({
      command: PROTOCOL_COMMANDS.STATUS
    } as any)
    let out = ''
    for await (const chunk of resp.stream as Readable) out += chunk.toString()
    return JSON.parse(out) as OceanNodeStatus
  }

  it('announces paid=true and the full pack catalogue when pricing is configured', async () => {
    config.persistentStorage.pricing = PRICING
    const s = await statusBody()
    expect(s.persistentStorage?.paid).to.equal(true)
    expect(s.persistentStorage?.pricing?.packs?.['8996']?.[0]?.packs?.[0]?.id).to.equal(
      '5gb-30d'
    )
    expect(s.persistentStorage?.pricing?.packs?.['8996']?.[0]?.feeToken).to.equal(TOKEN)
    expect(s.persistentStorage?.pricing?.deleteGraceDays).to.equal(7)
    expect(s.persistentStorage?.pricing?.maxValidityDays).to.equal(365)
  })

  it('announces paid=false and no pricing in free mode', async () => {
    config.persistentStorage.pricing = undefined
    config.persistentStorage.maxBucketSizeBytes = undefined
    const s = await statusBody()
    expect(s.persistentStorage?.paid).to.equal(false)
    expect(s.persistentStorage?.pricing ?? null).to.equal(null)
  })

  // freeSizeGB lets a client that discovered a free-storage provider on the DHT verify its size
  // against status. It must be present only in free mode with a whole-GB quota, and must use the
  // SAME bytes->GB rounding the DHT announce uses, so the two never disagree.
  it('free mode with a whole-GB quota: reports freeSizeGB', async () => {
    config.persistentStorage.pricing = undefined
    config.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024 * 1024
    const s = await statusBody()
    expect(s.persistentStorage?.paid).to.equal(false)
    expect(s.persistentStorage?.freeSizeGB).to.equal(10)
  })

  it('free mode unlimited (no quota): freeSizeGB absent', async () => {
    config.persistentStorage.pricing = undefined
    config.persistentStorage.maxBucketSizeBytes = 0
    const s = await statusBody()
    expect(s.persistentStorage?.paid).to.equal(false)
    expect(s.persistentStorage?.freeSizeGB ?? null).to.equal(null)
  })

  it('free mode sub-1GB quota: freeSizeGB reported as 0 (a finite cap, not unlimited)', async () => {
    config.persistentStorage.pricing = undefined
    // 500 MB -> floor(0.48) = 0. A quota IS configured, so the field is PRESENT as 0 — the signal
    // "finite cap, below 1 GB". Only a truly-unlimited node (no quota) omits it. A client then reads
    // 0 as "offers <1GB" and never matches a sized request, instead of mistaking absence for unlimited.
    config.persistentStorage.maxBucketSizeBytes = 500 * 1024 * 1024
    const s = await statusBody()
    expect(s.persistentStorage?.freeSizeGB).to.equal(0)
  })

  it('paid mode: freeSizeGB absent even if a quota is set', async () => {
    config.persistentStorage.pricing = PRICING
    config.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024 * 1024
    const s = await statusBody()
    expect(s.persistentStorage?.paid).to.equal(true)
    expect(s.persistentStorage?.freeSizeGB ?? null).to.equal(null)
  })

  it('reports enabled=true while the backend is available', async () => {
    config.persistentStorage.pricing = undefined
    config.persistentStorage.maxBucketSizeBytes = 0
    const s = await statusBody()
    expect(s.persistentStorage?.enabled).to.equal(true)
  })

  // A config block that is present but disabled (enabled:false) leaves getPersistentStorage() null.
  // Status must report enabled:false and NOT a free offering — otherwise it is byte-identical to an
  // unlimited free node (paid:false, no freeSizeGB) and the DHT "absent freeSizeGB = unlimited" rule
  // would falsely confirm a stale discovery hit at a node that actually offers nothing.
  it('disabled storage: enabled=false and no freeSizeGB (not mistaken for unlimited free)', async () => {
    config.persistentStorage.pricing = undefined
    config.persistentStorage.maxBucketSizeBytes = 10 * 1024 * 1024 * 1024
    config.persistentStorage.enabled = false
    try {
      await oceanNode.reloadPersistentStorage() // drops the backend to null, as a real disable would
      const s = await statusBody()
      expect(s.persistentStorage?.enabled).to.equal(false)
      expect(s.persistentStorage?.freeSizeGB ?? null).to.equal(null)
    } finally {
      config.persistentStorage.enabled = true
      await oceanNode.reloadPersistentStorage() // restore for any later test / teardown
    }
  })
})
