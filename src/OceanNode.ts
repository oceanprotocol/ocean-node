import os from 'os'
import { OceanP2P } from './components/P2P/index.js'
import { OceanProvider } from './components/Provider/index.js'
import { OceanIndexer } from './components/Indexer/index.js'
import {
  AccessListContract,
  OceanNodeConfig,
  P2PCommandResponse
} from './@types/OceanNode.js'
import { ValidateChainId } from './@types/commands.js'

import { Database } from './components/database/index.js'
import { Escrow } from './components/core/utils/escrow.js'
import { CoreHandlersRegistry } from './components/core/handler/coreHandlersRegistry.js'
import { OCEAN_NODE_LOGGER } from './utils/logging/common.js'
import { errorSummary } from './utils/logging/redact.js'
import { BaseHandler } from './components/core/handler/handler.js'
import { C2DEngines } from './components/c2d/compute_engines.js'
import { Auth } from './components/Auth/index.js'
import { KeyManager } from './components/KeyManager/index.js'
import { BlockchainRegistry } from './components/BlockchainRegistry/index.js'
import { Blockchain } from './utils/blockchain.js'
import { createPersistentStorage } from './components/persistentStorage/createPersistentStorage.js'
import { PersistentStorageFactory } from './components/persistentStorage/PersistentStorageFactory.js'
import { isAddress, FallbackProvider, ethers } from 'ethers'
import { create256Hash } from './utils/crypt.js'
import { isPolicyServerConfigured } from './utils/config.js'
import {
  MAINTENANCE_MODE_CONFIG_KEY,
  SUPPORTED_PROTOCOL_COMMANDS
} from './utils/constants.js'

export interface RequestLimiter {
  requester: string | string[] // IP address or peer ID
  lastRequestTime: number // time of the last request done (in miliseconds)
  numRequests: number // number of requests done in the specific time period
}

export interface RequestDataCheck {
  valid: boolean
  updatedRequestData: RequestLimiter
}
export class OceanNode {
  private static instance: OceanNode
  // In-flight teardown of the previous instance (set by getInstance). A newly-created
  // OceanIndexer awaits this before crawling, so it never overlaps a dying indexer on
  // the same DB/chain while that instance's provider is being destroyed.
  private static pendingTeardown: Promise<void> | null = null
  // handlers
  private coreHandlers: CoreHandlersRegistry
  // compute engines
  private c2dEngines: C2DEngines
  // escrow
  public escrow: Escrow
  // requester
  private remoteCaller: string | string[]
  private requestMap: Map<string, RequestLimiter>
  private auth: Auth
  private persistentStorage: PersistentStorageFactory
  private database: Database
  // In-memory cache of the maintenance (drain) flag so the hot path (every compute/service
  // start) does not hit the DB per request. Source of truth is the config DB; this is
  // loaded from it at startup (loadMaintenanceMode) and kept in sync on every toggle.
  private maintenanceMode = false
  // Serializes maintenance toggles so a DB write and its cache update are atomic relative to
  // any concurrent toggle (prevents DB/cache divergence under overlapping calls).
  private maintenanceWriteLock: Promise<unknown> = Promise.resolve()
  // HA instances share one PRIVATE_KEY (so one peer id); per-instance state is keyed by this
  private instanceId: string

  private constructor(
    private config: OceanNodeConfig,
    private db?: Database,
    private node?: OceanP2P,
    private provider?: OceanProvider,
    private indexer?: OceanIndexer,
    public keyManager?: KeyManager,
    public blockchainRegistry?: BlockchainRegistry
  ) {
    this.keyManager = keyManager
    this.blockchainRegistry = blockchainRegistry
    this.coreHandlers = CoreHandlersRegistry.getInstance(this, true)
    this.requestMap = new Map<string, RequestLimiter>()
    this.config = config
    this.database = db
    // the peer id stays when a container is made again; nodes that share one key (HA)
    // set INSTANCE_ID each
    this.instanceId =
      this.config?.instanceId || keyManager?.getPeerIdString() || os.hostname()

    if (this.db?.authToken) {
      this.auth = new Auth(this.db.authToken, config)
    }
    if (node) {
      node.setCoreHandlers(this.coreHandlers)
    }
    if (this.config) {
      this.escrow = new Escrow(
        this.config.supportedNetworks,
        this.config.claimDurationTimeout,
        this.blockchainRegistry,
        this.config.subsidyProviders,
        this.config.escrowEmptyTx,
        this.config.isEnterprise
      )
      if (this.config.persistentStorage?.enabled) {
        OCEAN_NODE_LOGGER.info(
          `Persistent storage enabled (type: ${this.config.persistentStorage.type})`
        )
        this.persistentStorage = createPersistentStorage(this, this.db?.buckets)
      } else {
        OCEAN_NODE_LOGGER.info('Persistent storage disabled')
        this.persistentStorage = null
      }
    }
    this.addIndexer(indexer)
  }

  // Singleton instance
  public static getInstance(
    config?: OceanNodeConfig,
    db?: Database,
    node?: OceanP2P,
    provider?: OceanProvider,
    indexer?: OceanIndexer,
    keyManager?: KeyManager,
    blockchainRegistry?: BlockchainRegistry,
    newInstance: boolean = false
  ): OceanNode {
    if (!OceanNode.instance || newInstance) {
      if (!keyManager || !blockchainRegistry) {
        if (!config) {
          throw new Error('KeyManager and BlockchainRegistry are required')
        }
        if (!keyManager) keyManager = new KeyManager(config)
        if (!blockchainRegistry)
          blockchainRegistry = new BlockchainRegistry(keyManager, config)
      }
      // Teardown the old instance if needed, and retain the promise so a newly-created
      // OceanIndexer can await it before crawling (see awaitPendingTeardown). Chain onto any
      // still-pending teardown from an earlier replacement instead of overwriting it, so the
      // barrier keeps covering every outstanding teardown, not just the most recent one.
      const previousTeardown = OceanNode.pendingTeardown
      const instanceToTearDown = this.instance
      OceanNode.pendingTeardown = (async () => {
        if (previousTeardown) {
          await previousTeardown
        }
        if (instanceToTearDown) {
          try {
            await instanceToTearDown.tearDownAll()
          } catch (err: unknown) {
            OCEAN_NODE_LOGGER.error(
              `Failed to tear down previous OceanNode instance: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          }
        }
      })()
      OCEAN_NODE_LOGGER.debug('Creating new OceanNode instance')
      this.instance = new OceanNode(
        config,
        db,
        node,
        provider,
        indexer,
        keyManager,
        blockchainRegistry
      )
    }
    return this.instance
  }

  /**
   * Await a previous instance's in-flight teardown (set by getInstance) so callers such as a
   * freshly-constructed OceanIndexer don't start crawling while the old instance is still
   * shutting down its indexer and destroying its provider. No-op when nothing is pending.
   */
  public static async awaitPendingTeardown(): Promise<void> {
    const pending = OceanNode.pendingTeardown
    if (pending) {
      await pending
      // Only clear if a newer teardown didn't replace it while we were awaiting.
      if (OceanNode.pendingTeardown === pending) {
        OceanNode.pendingTeardown = null
      }
    }
  }

  // in the future we should remove these 'add' methods as well
  public addProvider(_provider: OceanProvider) {
    this.provider = _provider
  }

  public addIndexer(_indexer: OceanIndexer) {
    const previous = this.indexer
    this.indexer = _indexer
    // Only stop a genuinely DIFFERENT previous indexer. The constructor's `private indexer`
    // parameter property has already assigned this.indexer to the passed instance before the
    // constructor body calls addIndexer(indexer), so here `previous === _indexer`. Without this
    // guard, construction immediately stops the just-created indexer — and because stop() now
    // cancels in-flight starts by generation, that permanently aborts its startup crawl (the node
    // then never indexes anything). A real replacement (tests, a new OceanNode instance) passes a
    // different instance and still stops the old one.
    if (previous && previous !== _indexer) {
      previous.stop().catch((err: unknown) => {
        OCEAN_NODE_LOGGER.error(
          `Failed to stop replaced indexer: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }
  }

  public async tearDownAll() {
    if (this.c2dEngines) {
      await this.c2dEngines.stopAllEngines()
      this.c2dEngines = null
    }
    if (this.indexer) {
      await this.indexer.stop()
      this.indexer = null
    }
    if (this.blockchainRegistry) {
      this.blockchainRegistry.stop()
      this.blockchainRegistry = null
    }
    if (OceanNode.instance === this) {
      OceanNode.instance = null
    }
    OCEAN_NODE_LOGGER.debug('OceanNode instance stopped & cleared')
  }

  public async addC2DEngines() {
    if (this.c2dEngines) {
      await this.c2dEngines.stopAllEngines()
    }
    if (this.config && this.config.c2dClusters) {
      if (!this.db || !this.db.c2d) {
        OCEAN_NODE_LOGGER.error('C2DDatabase is mandatory for compute engines!')
        return
      }
      this.c2dEngines = new C2DEngines(
        this.config,
        this.db.c2d,
        this.escrow,
        this.keyManager
      )
      await this.c2dEngines.startAllEngines()
    }
  }

  public getP2PNode(): OceanP2P | undefined {
    return this.node
  }

  public getProvider(): OceanProvider | undefined {
    return this.provider
  }

  public getIndexer(): OceanIndexer | undefined {
    return this.indexer
  }

  public getC2DEngines(): C2DEngines | undefined {
    return this.c2dEngines
  }

  public getCoreHandlers(): CoreHandlersRegistry {
    return this.coreHandlers
  }

  public getRequestMapSize(): number {
    return this.requestMap.size
  }

  public getRequestMap(): Map<string, RequestLimiter> {
    return this.requestMap
  }

  public getAuth(): Auth {
    return this.auth
  }

  public getKeyManager(): KeyManager {
    return this.keyManager
  }

  public getBlockchainRegistry(): BlockchainRegistry {
    return this.blockchainRegistry
  }

  public getPersistentStorage(): PersistentStorageFactory | null {
    return this.persistentStorage
  }

  /**
   * Rebuild the persistent-storage backend from the CURRENT (already reloaded) config and eagerly
   * validate it before it goes live. The running backend captures its options (S3 endpoint +
   * credentials) at construction and caches its client, so a pushConfig that changes those would
   * otherwise keep using the OLD credentials until a full restart. init() validates the new backend
   * (S3: HeadBucket); the previous backend is only replaced AFTER that succeeds, so a configuration
   * that cannot authenticate leaves the working backend in place and the caller can reject it.
   */
  public async reloadPersistentStorage(): Promise<void> {
    if (!this.config?.persistentStorage?.enabled) {
      this.persistentStorage = null
      return
    }
    const next = createPersistentStorage(this, this.db?.buckets)
    await next.init()
    // Reconcile quotas on the NEW backend BEFORE it goes live, mirroring startup. `init()` is a no-op
    // for localfs, so without this the replacement would start with an EMPTY quarantine set: a bucket
    // that startup could not cap (and quarantined) would silently lose its quarantine across the swap,
    // and the next owner upload would take the "dir exists → skip" fast path and write UNCAPPED.
    // reconcileQuotas() re-applies each bucket's cap from its recorded size and re-quarantines any it
    // cannot cap (localfs), and re-applies RGW quotas (s3) — so write-denial is preserved for every
    // bucket that cannot be capped. A throw here (e.g. enforced + reconcile could not run) propagates
    // so the pushConfig caller rolls the swap back rather than going live with an uncapped backend.
    await next.reconcileQuotas()
    this.persistentStorage = next
  }

  /**
   * Build + validate + reconcile a persistent-storage backend bound to a CANDIDATE config, WITHOUT
   * making anything live. Returns the ready backend (or null when the candidate disables storage) so
   * the caller (admin pushConfig) can PUBLISH the config and SWAP the backend together via
   * activatePersistentStorage. This closes the race where setConfig() publishes the candidate config
   * before the backend reload finishes: PersistentStorageFactory pricing reads use the LIVE config, so
   * in that window a concurrent bucket create would price against the candidate while the OLD backend
   * is still serving — and a later reload failure would strand the mis-priced bucket. Preparing first
   * means a failed prepare never publishes anything, and there is no live-config-vs-backend gap.
   * Throws on failure (build / init / reconcile), so the caller rejects before publishing.
   */
  public async preparePersistentStorage(
    candidateConfig: OceanNodeConfig
  ): Promise<PersistentStorageFactory | null> {
    if (!candidateConfig?.persistentStorage?.enabled) return null
    const next = createPersistentStorage(this, this.db?.buckets, candidateConfig)
    await next.init()
    // VALIDATION ONLY — deliberately NOT reconcileQuotas() here. reconcileQuotas() mutates shared live
    // filesystem state (localfs kernel project quotas on the real bucket dirs / S3 RGW quotas), so
    // applying it pre-commit would change the live caps before the config is saved — and a failed save
    // would then leave the OLD backend serving buckets capped to the candidate, with no clean rollback.
    // The quota apply is therefore deferred until AFTER the config is committed and this backend is
    // activated (admin pushConfig calls reconcileQuotas() on the now-live backend). We still probe the
    // ONE thing that would make that post-commit reconcile THROW — an unreadable bucket registry — so a
    // registry failure is rejected before publish, exactly as before. The deferred reconcile then only
    // applies caps; a per-bucket apply failure QUARANTINES that bucket (fail-closed), it does not throw.
    await next.dbListAllBuckets()
    return next
  }

  /**
   * Swap in a backend prepared by preparePersistentStorage. MUST be called synchronously right after
   * setConfig (no await between) so the live config and the live backend change in the same tick. The
   * caller then applies per-bucket disk quotas by awaiting `next.reconcileQuotas()` — POST-commit, so
   * no shared filesystem cap is mutated before the config is persisted (see preparePersistentStorage).
   */
  public activatePersistentStorage(next: PersistentStorageFactory | null): void {
    this.persistentStorage = next
  }

  /**
   * Build a persistent-storage backend bound to a CANDIDATE config and validate it (S3: init() =
   * SSRF + HeadBucket/ListBuckets + layout; localfs: folder) WITHOUT making anything live. Used by
   * admin pushConfig as a pre-commit gate: a configuration whose backend cannot be validated is
   * rejected before the config is published, so a rejected push never goes live during validation.
   * Throws on failure. Read-only — it does not reconcile/apply quotas (that happens on the live swap
   * in reloadPersistentStorage).
   */
  public async validatePersistentStorageConfig(
    candidateConfig: OceanNodeConfig
  ): Promise<void> {
    if (!candidateConfig?.persistentStorage?.enabled) return
    const candidate = createPersistentStorage(this, this.db?.buckets, candidateConfig)
    await candidate.init()
  }

  /**
   * Get a Blockchain instance for the given chainId.
   * Delegates to BlockchainRegistry.
   */
  public getBlockchain(chainId: number): Blockchain | null {
    return this.blockchainRegistry.getBlockchain(chainId)
  }

  public setConfig(config: OceanNodeConfig) {
    this.config = config
    if (this.config) {
      this.escrow = new Escrow(
        this.config.supportedNetworks,
        this.config.claimDurationTimeout,
        this.blockchainRegistry,
        this.config.subsidyProviders,
        this.config.escrowEmptyTx,
        this.config.isEnterprise
      )
    }
  }

  public getConfig(): OceanNodeConfig {
    this.config.isPSConfigured = isPolicyServerConfigured()
    return this.config
  }

  public getInstanceId(): string {
    return this.instanceId
  }

  /**
   * Whether the node is in maintenance (drain) mode. Hot-path read of the in-memory cache.
   */
  public isInMaintenance(): boolean {
    return this.maintenanceMode
  }

  /**
   * Toggle maintenance mode. Persists the flag to the config DB (durable, sticky across
   * restarts) and only THEN updates the in-memory cache, so a failed write never leaves the
   * cache claiming a drain that was not persisted (it would silently revert on reboot). Calls
   * are serialized on a promise chain so two overlapping toggles cannot end with the DB and the
   * cache disagreeing. Throws if the write fails — the admin handler maps that to a 500.
   */
  public setMaintenanceMode(enabled: boolean): Promise<void> {
    // Serialize: chain onto the previous write so DB-write + cache-assignment are atomic
    // relative to any concurrent toggle. Keep the chain alive even if an op throws.
    const run = this.maintenanceWriteLock.then(() => this.applyMaintenanceMode(enabled))
    this.maintenanceWriteLock = run.catch(() => {})
    return run
  }

  private async applyMaintenanceMode(enabled: boolean): Promise<void> {
    const db = await this.getDatabase()
    if (db?.config) {
      // createOrUpdateConfig swallows DB errors and returns null; treat that as a failure and
      // do NOT update the cache, so the node never reports an un-persisted drain.
      const result = await db.config.createOrUpdateConfig(
        MAINTENANCE_MODE_CONFIG_KEY,
        enabled ? 'true' : 'false'
      )
      if (result === null) {
        throw new Error('Failed to persist maintenance mode flag to the config DB')
      }
    } else {
      OCEAN_NODE_LOGGER.warn(
        'Maintenance mode set without a config DB: the flag will NOT persist across restarts'
      )
    }
    this.maintenanceMode = enabled
    OCEAN_NODE_LOGGER.info(`Maintenance mode ${enabled ? 'ENABLED' : 'DISABLED'}`)
  }

  /**
   * Load the persisted maintenance flag into the in-memory cache at startup. If the
   * MAINTENANCE_MODE env var is set it wins at boot and is written through to the DB, so the
   * persisted state stays consistent with the env override. Guards for a missing config DB.
   */
  public async loadMaintenanceMode(): Promise<void> {
    const envValue = process.env.MAINTENANCE_MODE
    const db = await this.getDatabase()
    const configDb = db?.config
    // Env override wins at boot and is written through to the DB (per design). Only the exact
    // strings "true"/"false" are honored; any other non-empty value (a typo, "1", "yes") is
    // IGNORED with a warning, so a leftover malformed env var cannot silently clear a drain.
    if (envValue !== undefined && envValue.trim() !== '') {
      const normalized = envValue.trim().toLowerCase()
      if (normalized !== 'true' && normalized !== 'false') {
        OCEAN_NODE_LOGGER.warn(
          `Ignoring invalid MAINTENANCE_MODE value "${envValue}" (expected "true" or "false"); falling back to the persisted flag`
        )
      } else {
        const enabled = normalized === 'true'
        this.maintenanceMode = enabled
        if (configDb) {
          const result = await configDb.createOrUpdateConfig(
            MAINTENANCE_MODE_CONFIG_KEY,
            enabled ? 'true' : 'false'
          )
          if (result === null) {
            OCEAN_NODE_LOGGER.warn(
              'MAINTENANCE_MODE env override could not be persisted to the config DB; it applies for this process only'
            )
          }
        }
        OCEAN_NODE_LOGGER.info(
          `Maintenance mode ${enabled ? 'ENABLED' : 'DISABLED'} from MAINTENANCE_MODE env var`
        )
        return
      }
    }
    if (!configDb) {
      return
    }
    try {
      const stored = await configDb.retrieveValue(MAINTENANCE_MODE_CONFIG_KEY)
      // Distinguish a FAILED query from a confirmed-absent key: ConfigDatabase
      // .retrieveValue returns null on a DB error, but { value: null } when the key simply
      // isn't there (never toggled).
      if (stored === null) {
        // The read FAILED — we cannot confirm the node isn't supposed to be draining. Fail
        // CLOSED (stay in maintenance) rather than silently resume accepting work, which is
        // exactly the "restarts mid-drain and silently accepts work again" failure the
        // persisted flag exists to prevent. An admin resumes with setMaintenance{enabled:false}
        // once the config DB is healthy.
        this.maintenanceMode = true
        OCEAN_NODE_LOGGER.error(
          'Could not read the maintenance mode flag from the config DB; staying in MAINTENANCE (fail-closed) until it can be confirmed'
        )
        return
      }
      if (stored.value === null || stored.value === undefined) {
        // Confirmed absent (never toggled): normal, default OFF.
        OCEAN_NODE_LOGGER.warn(
          'Maintenance mode flag not present in the config DB; defaulting to OFF'
        )
        this.maintenanceMode = false
        return
      }
      this.maintenanceMode = stored.value === 'true'
      if (this.maintenanceMode) {
        OCEAN_NODE_LOGGER.warn(
          'Node started in MAINTENANCE mode (persisted flag): new compute/service requests are rejected until an admin sends setMaintenance { enabled: false }'
        )
      }
    } catch (error) {
      // retrieveValue does not throw today, but if it ever does, fail CLOSED too rather than
      // silently resume accepting work.
      this.maintenanceMode = true
      OCEAN_NODE_LOGGER.error(
        `Failed to load maintenance mode flag; staying in MAINTENANCE (fail-closed): ${errorSummary(
          error
        )}`
      )
    }
  }

  /**
   * v3: Direct protocol command handler - no P2P, just call handler directly
   * Returns {status, stream} without buffering
   * @param message - JSON command string
   * @param caller - trusted caller supplied by the transport (HTTP request IP, P2P peer id).
   *   When provided it is stamped over any `caller` present in the message body, so the
   *   handler-level rate limiter (which keys on task.caller) cannot be evaded by putting a
   *   fresh/forged caller in the request body. Never trust a body-supplied caller.
   */
  async handleDirectProtocolCommand(
    message: string,
    caller?: string | string[]
  ): Promise<P2PCommandResponse> {
    let command: string | undefined
    try {
      const task = JSON.parse(message)
      // Override any client-supplied caller with the trusted transport value.
      if (caller !== undefined) {
        task.caller = caller
      }
      // only known command names are logged: a raw, caller-supplied string could embed
      // control characters and forge extra log lines (CWE-117)
      command = SUPPORTED_PROTOCOL_COMMANDS.includes(task?.command)
        ? task.command
        : 'unknown'
      OCEAN_NODE_LOGGER.debug(`Direct command: ${command}`)
      const handler: BaseHandler = this.coreHandlers.getHandler(task.command)

      if (!handler) {
        return {
          stream: null,
          status: {
            httpStatus: 501,
            error: 'Unknown command or missing handler for: ' + task.command
          }
        }
      }

      // Return response directly without buffering
      return await handler.handle(task)
    } catch (err) {
      OCEAN_NODE_LOGGER.error(
        `Direct command ${command ?? '(unparsed)'} failed: ${errorSummary(err)}`
      )

      return {
        stream: null,
        status: { httpStatus: 500, error: err.message }
      }
    }
  }

  getAdminAddresses(): { addresses: string[]; accessLists: any } {
    const ret = {
      addresses: [] as string[],
      accessLists: undefined as AccessListContract | undefined
    }

    if (this.config.allowedAdmins && this.config.allowedAdmins.length > 0) {
      for (const admin of this.config.allowedAdmins) {
        if (isAddress(admin) === true) {
          ret.addresses.push(admin)
        }
      }
    }
    ret.accessLists = this.config.allowedAdminsList
    return ret
  }

  checkSupportedChainId(chainId: number): ValidateChainId {
    if (!chainId || !(`${chainId.toString()}` in this.config.supportedNetworks)) {
      OCEAN_NODE_LOGGER.debug(`Chain ID ${chainId} is not supported`)
      return {
        validation: false,
        networkRpc: ''
      }
    }
    return {
      validation: true,
      networkRpc: this.config.supportedNetworks[chainId.toString()].rpc
    }
  }

  async getJsonRpcProvider(chainId: number): Promise<FallbackProvider> {
    const checkResult = this.checkSupportedChainId(chainId)
    if (!checkResult.validation) {
      return null
    }
    const blockchain = this.getBlockchain(chainId)
    if (!blockchain) return null
    return await blockchain.getProvider()
  }

  hasP2PInterface() {
    return this.config.hasP2P || false
  }

  private dbInitPromise: Promise<Database> | null = null
  async getDatabase(forceReload: boolean = false): Promise<Database> {
    if (!this.database || forceReload) {
      if (!this.dbInitPromise || forceReload) {
        this.dbInitPromise = Database.init(this.config.dbConfig).then((db) => {
          this.database = db
          return db
        })
      }
      return await this.dbInitPromise
    }
    return this.database
  }

  async getValidationSignature(ddo: string): Promise<any> {
    try {
      const hashedDDO = create256Hash(ddo)
      const providerWallet = await this.keyManager.getEthWallet()
      const messageHash = ethers.solidityPackedKeccak256(
        ['bytes'],
        [ethers.hexlify(ethers.toUtf8Bytes(hashedDDO))]
      )
      const signed32Bytes = await providerWallet.signMessage(
        new Uint8Array(ethers.toBeArray(messageHash))
      )
      const signatureSplitted = ethers.Signature.from(signed32Bytes)
      const v = signatureSplitted.v <= 1 ? signatureSplitted.v + 27 : signatureSplitted.v
      const r = ethers.hexlify(signatureSplitted.r) // 32 bytes
      const s = ethers.hexlify(signatureSplitted.s)
      return { hash: hashedDDO, publicKey: providerWallet.address, r, s, v }
    } catch (error) {
      OCEAN_NODE_LOGGER.error(`Validation signature error: ${errorSummary(error)}`)
      return { hash: '', publicKey: '', r: '', s: '', v: '' }
    }
  }
}
