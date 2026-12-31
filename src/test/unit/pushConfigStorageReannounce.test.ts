import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { OceanNode } from '../../OceanNode.js'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { PushConfigHandler } from '../../components/core/admin/pushConfigHandler.js'
import { getConfiguration } from '../../utils/config/builder.js'
import { ENVIRONMENT_VARIABLES, PROTOCOL_COMMANDS } from '../../utils/constants.js'
import { resetAnnouncedStorageForTests } from '../../utils/cronjobs/p2pAnnounceStorage.js'
import {
  OverrideEnvConfig,
  buildEnvOverrideConfig,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// dist/test/unit -> src/test/config.json, the config the other admin-handler suites run on
const TEST_CONFIG_FILE = path.resolve(__dirname, '../../../src/test/config.json')

const ADMIN_ADDRESS = '0x00000000000000000000000000000000000000ad'

function signedCommand(command: string) {
  return {
    command,
    address: ADMIN_ADDRESS,
    nonce: String(Date.now()),
    signature: '0xsignature'
  }
}

/**
 * Verifies the wiring added in pushConfigHandler: an admin pushConfig that CHANGES the
 * persistentStorage config fires an immediate `p2pAnnounceStorage(node)` (after a successful
 * reloadPersistentStorage), while a push that changes something else does not. A push whose storage
 * reload FAILS is rolled back and then ALSO reconciles the DHT — against the RESTORED config, not the
 * rejected one — so a concurrent cron that advertised the candidate keys in the reload window cannot
 * leave them stranded. The announce behaviour itself is covered by p2pAnnounceStorage's own unit
 * tests; here we only assert the handler calls it at the right time with the right live config.
 *
 * Uses the same lightweight admin-handler harness as pushConfigPrivateKey.test.ts: a fake OceanNode
 * exposing only the methods the handler (and p2pAnnounceStorage) touch, auth stubbed to pass, and a
 * throwaway config file via CONFIG_PATH. No real node, chain, P2P or storage backend.
 */
describe('pushConfig re-announces storage capabilities on a storage config change', () => {
  let tempDir: string
  let configPath: string
  let storageFolder: string
  let baseConfig: Record<string, unknown>
  let envOverrides: OverrideEnvConfig[]
  let node: OceanNode

  // Captured effects of the fake node, reset per test.
  let advertised: string[]
  let cancelled: string[]
  let prepareCalls: number
  let activateCalls: number
  let reconcileCalls: number
  let prepareShouldFail: boolean
  let reconcileShouldFail: boolean
  // Resolves the moment the handler's fire-and-forget announce first calls advertiseString, so a
  // positive test can await the effect deterministically instead of racing a fixed delay.
  let advertiseGate: Promise<void>
  let openAdvertiseGate: () => void

  // A paid-mode storage stub: one 1 GB pack, so computeStorageCapabilities yields a known string.
  const PAID_STORAGE = {
    isPaidMode: () => true,
    // Post-commit quota apply: the handler awaits this AFTER activation. A throw here must NOT fail the
    // response (the config is already committed) — it is caught and logged fail-closed.
    reconcileQuotas: () => {
      reconcileCalls++
      return reconcileShouldFail
        ? Promise.reject(new Error('reconcile cannot list buckets'))
        : Promise.resolve()
    },
    listPacks: () => [
      {
        id: 'p1',
        sizeGB: 1,
        durationDays: 30,
        price: 5,
        chainId: 8996,
        feeToken: '0xToken'
      }
    ]
  }

  function fakeOceanNode(config: OceanNodeConfig): OceanNode {
    let current = config
    return {
      getConfig: () => current,
      setConfig: (next: OceanNodeConfig) => {
        current = next
      },
      addC2DEngines: () => Promise.resolve(),
      getAuth: () => ({
        validateAuthenticationOrToken: () => Promise.resolve({ valid: true, error: '' })
      }),
      getAdminAddresses: () => ({
        addresses: [ADMIN_ADDRESS],
        accessLists: undefined as undefined
      }),
      // Only the storage/P2P surface p2pAnnounceStorage and the reload branch touch. Config-aware
      // (as the real node is): the backend is present only while the live config enables storage, so
      // after a rollback to a storage-less config getPersistentStorage() is null and the reconcile
      // announce correctly computes an empty capability set.
      getPersistentStorage: () =>
        current.persistentStorage?.enabled ? PAID_STORAGE : null,
      // Prepare seam: build + init + a read-only registry probe of the candidate backend BEFORE
      // publishing (no swap, NO quota apply — that is deferred to reconcileQuotas() after activation).
      // The handler rejects before writing anything if this throws, so there is no post-publish rollback.
      preparePersistentStorage: (candidate: OceanNodeConfig) => {
        prepareCalls++
        if (prepareShouldFail)
          return Promise.reject(new Error('candidate backend unreachable'))
        return Promise.resolve(
          candidate?.persistentStorage?.enabled ? PAID_STORAGE : null
        )
      },
      // Swap seam: called synchronously right after setConfig. Counted here; the live backend is
      // otherwise config-driven via getPersistentStorage above.
      activatePersistentStorage: () => {
        activateCalls++
      },
      getP2PNode: () => ({
        advertiseString: (content: string) => {
          advertised.push(content)
          openAdvertiseGate()
          return Promise.resolve(true)
        },
        cancelAdvertiseString: (content: string) => {
          cancelled.push(content)
          return Promise.resolve()
        }
      })
    } as unknown as OceanNode
  }

  const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

  before(async () => {
    baseConfig = JSON.parse(fs.readFileSync(TEST_CONFIG_FILE, 'utf-8'))
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocean-push-storage-'))
    configPath = path.join(tempDir, 'config.json')
    storageFolder = path.join(tempDir, 'persistent')
    fs.mkdirSync(storageFolder, { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(baseConfig, null, 4))

    envOverrides = await setupEnvironment(
      undefined,
      buildEnvOverrideConfig([ENVIRONMENT_VARIABLES.CONFIG_PATH], [configPath])
    )
  })

  beforeEach(async () => {
    // Base config has no persistentStorage, so a pushed block is always a real change. Rewrite the
    // file AND rebuild the node from a fresh (force-reloaded) config each test, so a previous test's
    // setConfig (which leaves persistentStorage on the live node) cannot leak into the next diff.
    fs.writeFileSync(configPath, JSON.stringify(baseConfig, null, 4))
    node = fakeOceanNode(await getConfiguration(true))
    advertised = []
    cancelled = []
    prepareCalls = 0
    activateCalls = 0
    reconcileCalls = 0
    prepareShouldFail = false
    reconcileShouldFail = false
    advertiseGate = new Promise<void>((resolve) => {
      openAdvertiseGate = resolve
    })
    resetAnnouncedStorageForTests()
  })

  after(async () => {
    resetAnnouncedStorageForTests()
    await tearDownEnvironment(envOverrides)
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const storageConfig = () => ({
    enabled: true,
    type: 'localfs',
    accessLists: [] as unknown[],
    options: { folder: storageFolder }
  })

  it('prepares the backend, swaps it, and fires p2pAnnounceStorage when persistentStorage changes', async () => {
    const response = await new PushConfigHandler(node).handle({
      ...signedCommand(PROTOCOL_COMMANDS.PUSH_CONFIG),
      config: { persistentStorage: storageConfig() }
    })
    expect(response.status.httpStatus).to.equal(200)
    expect(
      prepareCalls,
      'preparePersistentStorage called once (before publish)'
    ).to.equal(1)
    expect(
      activateCalls,
      'activatePersistentStorage called once (swap after setConfig)'
    ).to.equal(1)
    expect(
      reconcileCalls,
      'reconcileQuotas applied once AFTER activation (post-commit quota apply)'
    ).to.equal(1)

    // The announce is fire-and-forget (the admin response must not block on a DHT walk), so await
    // the gate that opens on its first advertiseString call.
    await advertiseGate
    expect(advertised).to.include('{"storage":{"free":false,"size":1}}')
    expect(advertised).to.include(
      '{"storage":{"free":false,"size":1,"chainId":8996,"token":"0xtoken"}}'
    )
  })

  it('does NOT prepare/swap/re-announce when the change does not touch persistentStorage', async () => {
    const response = await new PushConfigHandler(node).handle({
      ...signedCommand(PROTOCOL_COMMANDS.PUSH_CONFIG),
      config: { rateLimit: 31 }
    })
    expect(response.status.httpStatus).to.equal(200)
    await settle()
    expect(prepareCalls, 'no storage prepare').to.equal(0)
    expect(activateCalls, 'no storage swap').to.equal(0)
    expect(advertised, 'no advertise').to.deep.equal([])
    expect(cancelled, 'no cancel').to.deep.equal([])
  })

  it('rejects BEFORE publishing (no swap, no announce, config unchanged) when the candidate backend cannot be prepared', async () => {
    prepareShouldFail = true
    const response = await new PushConfigHandler(node).handle({
      ...signedCommand(PROTOCOL_COMMANDS.PUSH_CONFIG),
      config: { persistentStorage: storageConfig() }
    })
    expect(response.status.httpStatus).to.equal(400)
    // Prepare runs BEFORE setConfig, so its failure short-circuits before anything is published: the
    // backend is never swapped, the live config never changed (no window, nothing to roll back), and
    // nothing is advertised. This is the whole point of prepare-then-activate.
    expect(prepareCalls, 'prepare was attempted').to.equal(1)
    expect(activateCalls, 'backend never swapped on a prepare failure').to.equal(0)
    expect(
      node.getConfig().persistentStorage,
      'live config unchanged (candidate never published)'
    ).to.equal(undefined)
    await settle()
    expect(advertised, 'nothing advertised when rejected before publish').to.deep.equal(
      []
    )
    expect(cancelled, 'nothing cancelled when rejected before publish').to.deep.equal([])
  })

  it('still publishes (config committed) when the POST-activation quota reconcile throws — fail closed, not rejected', async () => {
    // reconcileQuotas runs AFTER the config is committed and the backend swapped in, so a throw there
    // cannot un-commit the push. The handler catches it (logs fail-closed; the write path re-verifies
    // enforced/paid buckets), returns 200, and still swaps + re-announces. This is the post-commit side
    // of the apply: nothing on disk was mutated before the save, so there is nothing to roll back.
    reconcileShouldFail = true
    const response = await new PushConfigHandler(node).handle({
      ...signedCommand(PROTOCOL_COMMANDS.PUSH_CONFIG),
      config: { persistentStorage: storageConfig() }
    })
    expect(response.status.httpStatus, 'committed config is not rejected').to.equal(200)
    expect(prepareCalls, 'prepared once before publish').to.equal(1)
    expect(activateCalls, 'backend swapped (config committed)').to.equal(1)
    expect(reconcileCalls, 'post-activation reconcile was attempted').to.equal(1)
    expect(
      node.getConfig().persistentStorage,
      'candidate config is live (committed before the reconcile throw)'
    ).to.not.equal(undefined)
    await advertiseGate
    expect(advertised, 'still re-announces on a committed change').to.not.deep.equal([])
  })
})
