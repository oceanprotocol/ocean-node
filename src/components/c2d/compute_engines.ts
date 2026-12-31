import {
  C2DClusterInfo,
  C2DClusterType,
  ComputeEnvironment
} from '../../@types/C2D/C2D.js'
import { C2DEngine } from './compute_engine_base.js'
import { C2DEngineDocker } from './compute_engine_docker.js'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { C2DDatabase } from '../database/C2DDatabase.js'
import { Escrow } from '../core/utils/escrow.js'
import { KeyManager } from '../KeyManager/index.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import type {
  ServiceTemplate,
  ServiceTemplatePublic
} from '../../@types/C2D/ServiceOnDemand.js'
import { loadServiceTemplates } from '../core/service/templateLoader.js'
import { jobBucketMounts } from './bucketPolicy.js'

export class C2DEngines {
  public engines: C2DEngine[]
  private config: OceanNodeConfig
  public constructor(
    config: OceanNodeConfig,
    db: C2DDatabase,
    escrow: Escrow,
    keyManager: KeyManager
  ) {
    this.config = config
    const crons = {
      imageCleanup: false,
      scanDBUpdate: false
    }
    if (config && config.c2dClusters) {
      this.engines = []
      for (const cluster of config.c2dClusters) {
        if (cluster.type === C2DClusterType.DOCKER) {
          // do some checks
          const limit = 6
          const claimDurationTimeout = escrow.getMinLockTime(0)
          if (cluster.connection.paymentClaimInterval * limit > claimDurationTimeout) {
            CORE_LOGGER.error(
              `Cannot create engine ${cluster.connection.hash}: paymentClaimInterval (${cluster.connection.paymentClaimInterval}) x ${limit} exceeds claimDurationTimeout (${claimDurationTimeout}); decrease the interval or increase config.claimDurationTimeout`
            )
          } else {
            const cfg = JSON.parse(JSON.stringify(cluster)) as C2DClusterInfo
            // make sure that crons are running only on one docker engine
            if (crons.imageCleanup) {
              // already running, set cron to null for this engine
              cfg.connection.imageCleanupInterval = null
            } else {
              // not running yet, set the defaults
              cfg.connection.imageCleanupInterval =
                cfg.connection.imageCleanupInterval || 86400 // 24 hours
              crons.imageCleanup = true
            }
            if (crons.scanDBUpdate) {
              cfg.connection.scanImageDBUpdateInterval = null
            } else {
              if (cfg.connection.scanImages) {
                // set the defaults
                cfg.connection.scanImageDBUpdateInterval =
                  cfg.connection.scanImageDBUpdateInterval || 43200 // 12 hours
                crons.scanDBUpdate = true
              } else {
                // image scanning disabled for this engine
                cfg.connection.scanImageDBUpdateInterval = null
              }
            }
            this.engines.push(new C2DEngineDocker(cfg, db, escrow, keyManager, config))
          }
        }
      }
    }
  }

  getAllEngines() {
    return this.engines
  }

  /**
   * True if `bucketId` is currently mounted (ro or rw, incl. as an output bucket) by any RUNNING
   * compute job or active service job across every engine. The expired-bucket sweep calls this so it
   * never deletes a bucket's backing data out from under a live container — it defers the delete to a
   * later run, once the job has ended. Fail-safe: a per-engine query error means the engine's mount
   * state is UNKNOWN, so we must NOT let the sweep proceed to an irreversible delete — we return
   * `true` ("treat as in use") and defer. The sweep re-checks each run, so a transient error just
   * postpones reclamation rather than losing data.
   */
  async isBucketInUse(bucketId: string): Promise<boolean> {
    for (const engine of this.engines) {
      try {
        const [computeJobs, serviceJobs] = await Promise.all([
          engine.db.getRunningJobs(),
          engine.db.getRunningServiceJobs()
        ])
        for (const job of [...computeJobs, ...serviceJobs]) {
          if (jobBucketMounts(job).some((m) => m.bucketId === bucketId)) return true
        }
      } catch (e: any) {
        CORE_LOGGER.error(
          `isBucketInUse: could not list running jobs on an engine (${e?.message ?? e}); treating bucket ${bucketId} as in use so the sweep defers its irreversible delete`
        )
        // Unknown engine state must never authorize deletion — defer.
        return true
      }
    }
    return false
  }

  async startAllEngines(): Promise<void> {
    for (const engine of this.engines) {
      await engine.start()
    }
    return null
  }

  async stopAllEngines(): Promise<void> {
    for (const engine of this.engines) {
      await engine.stop()
    }
    return null
  }

  async getExactComputeEnv(
    id: string,
    chainId: number
  ): Promise<ComputeEnvironment | null> {
    for (const engine of this.engines) {
      const environments = await engine.getComputeEnvironments(chainId)
      for (const environment of environments) {
        if (environment.id === id) {
          return environment
        }
      }
    }
    return null
  }

  async getC2DByHash(clusterHash: string): Promise<C2DEngine> {
    /**
     * Searches the config by c2d engine hash and returns C2D Class. Throws error if not found
     *
     * @param clusterHash - C2D Engine hash
     *
     */
    for (const engine of this.engines) {
      const engineConfig = await engine.getC2DConfig()
      if (engineConfig.hash === clusterHash) return engine
    }
    // Diagnostic: this path previously threw silently (callers that did not catch+fall back
    // surfaced an opaque 500). Log what was asked vs. what exists so a mismatch — e.g. a caller
    // passing a bare jobId instead of the `${clusterHash}-${jobId}` form — is visible.
    const liveHashes = await Promise.all(
      this.engines.map(async (e) => (await e.getC2DConfig()).hash)
    )
    CORE_LOGGER.error(
      `getC2DByHash: no engine matched '${clusterHash}'. ` +
        `${this.engines.length} engine(s), live hashes: [${liveHashes.join(', ')}]`
    )
    throw new Error(`C2D Engine not found by hash: ${clusterHash}`)
  }

  async getC2DByEnvId(envId: string): Promise<C2DEngine> {
    /**
     * Searches all envs and returns engine class
     *
     * @param envId - Environment Id
     *
     */
    const { engines } = this
    for (const i of engines) {
      const environments = await i.getComputeEnvironments()
      for (const env of environments) {
        if (env.id === envId) return i
      }
    }
    throw new Error(`C2D Engine not found by id: ${envId}`)
  }

  // Called by SERVICE_GET_TEMPLATES handler. Loads + validates templates from the
  // serviceTemplatesPath folder and returns them sanitized (envVars values stripped to keys).
  // Choosing a compatible compute environment is the client's responsibility — the node
  // exposes environments + their resources via GET_COMPUTE_ENVIRONMENTS.
  async fetchServiceTemplates(): Promise<ServiceTemplatePublic[]> {
    const templates: ServiceTemplate[] = await loadServiceTemplates(
      this.config?.serviceTemplatesPath
    )
    return templates.map((tmpl) => {
      const { envVars, ...rest } = tmpl
      return {
        ...rest,
        ...(envVars ? { envVarKeys: Object.keys(envVars) } : {})
      }
    })
  }

  async fetchEnvironments(
    chainId?: number,
    engine?: C2DEngine
  ): Promise<ComputeEnvironment[]> {
    /**
     * Returns environments for a specific chainId from all engines or from specific engine
     *
     * @param chainId - cluster config
     * @param engine - optional engine
     *
     */
    const response: ComputeEnvironment[] = []
    let { engines } = this
    if (engine) engines = [engine]
    for (const i of engines) {
      const environments = await i.getComputeEnvironments(chainId)
      response.push(...environments)
    }
    return response
  }
}
