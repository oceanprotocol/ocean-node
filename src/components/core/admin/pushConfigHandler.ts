import { AdminCommandHandler } from './adminHandler.js'
import { AdminPushConfigCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import {
  ValidateParams,
  buildInvalidParametersResponse,
  buildInvalidRequestMessage
} from '../../httpRoutes/validateCommands.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { ReadableString } from '../../P2P/handleProtocolCommands.js'
import {
  getConfiguration,
  getConfigFilePath,
  hasUnresolvedPersistentStorageSecret,
  redactPersistentStorageSecrets,
  restorePersistentStorageSecrets
} from '../../../utils/config/index.js'
import { OceanNodeConfigSchema } from '../../../utils/config/schemas.js'
import { assertNoOverlappingServiceHostPortRanges } from '../../../utils/config/builder.js'
import {
  buildVolumePluginDaemonsFromConfig,
  checkVolumePluginForConfig
} from '../../persistentStorage/volumePlugin.js'
import fs from 'fs'

export class PushConfigHandler extends AdminCommandHandler {
  // Serialize every pushConfig execution process-wide. handle() reads the on-disk and live config,
  // merges, writes the file, reloads the config, and reloads the storage backend as one unit; two
  // overlapping pushes would interleave those steps and could leave the disk config, live config,
  // and storage backend inconsistent. Each push waits on this shared chain until the previous one
  // has fully committed or rolled back before it reads its own snapshots.
  private static pushLock: Promise<unknown> = Promise.resolve()

  async validate(command: AdminPushConfigCommand): Promise<ValidateParams> {
    const baseValidation = await super.validate(command)
    if (!baseValidation.valid) {
      return baseValidation
    }

    if (!command.config || typeof command.config !== 'object') {
      return buildInvalidRequestMessage('Config must be a valid object')
    }

    // Pre-validate the config fields using Zod schema
    try {
      const currentConfig = this.getOceanNode().getConfig()
      const mergedConfig = { ...currentConfig, ...command.config }

      const parsedConfig = OceanNodeConfigSchema.parse(mergedConfig)

      // Overlap is enforced at config build (buildC2DClusters), which runs AFTER the handler has
      // already written the file — so a config that passes the Zod schema but has overlapping
      // service host-port ranges would be persisted and then crash the next startup. Run the same
      // check here, before any save, so a bad push is rejected and the on-disk config is left
      // intact. Field name mirrors builder.ts (OceanNodeConfig.dockerComputeEnvironments).
      assertNoOverlappingServiceHostPortRanges(
        (mergedConfig as any).dockerComputeEnvironments
      )

      // isEnterprise picks the escrow contract. Core would switch on reload, but the running
      // indexers keep tracking the old one, and jobs locked on it would be claimed on the new
      // one, so it only changes with a restart.
      if (Boolean(parsedConfig.isEnterprise) !== Boolean(currentConfig.isEnterprise)) {
        return buildInvalidRequestMessage(
          'isEnterprise cannot be changed at runtime; update the config and restart the node'
        )
      }
    } catch (error) {
      if (error.name === 'ZodError') {
        const issues = error.issues
          .map((issue: any) => `${issue.path.join('.')}: ${issue.message}`)
          .join(', ')
        return buildInvalidRequestMessage(`Config validation failed: ${issues}`)
      }
      return buildInvalidRequestMessage(`Config validation error: ${error.message}`)
    }

    return { valid: true }
  }

  handle(task: AdminPushConfigCommand): Promise<P2PCommandResponse> {
    // Run under the process-wide lock (see pushLock) so overlapping pushes cannot interleave their
    // read-modify-write of the config and storage backend. Keep the chain alive on rejection so one
    // failed push does not break serialization for the next.
    const run = PushConfigHandler.pushLock.then(() => this.doHandle(task))
    PushConfigHandler.pushLock = run.catch(() => {})
    return run
  }

  private async doHandle(task: AdminPushConfigCommand): Promise<P2PCommandResponse> {
    const validation = await this.validate(task)
    if (!validation.valid) {
      return new Promise<P2PCommandResponse>((resolve) => {
        resolve(buildInvalidParametersResponse(validation))
      })
    }

    try {
      const configPath = getConfigFilePath()
      const configContent = await fs.promises.readFile(configPath, 'utf-8')
      const currentConfig = JSON.parse(configContent)

      const mergedConfig = { ...currentConfig, ...task.config }
      mergedConfig.isEnterprise = this.getOceanNode().getConfig().isEnterprise
      // a client that echoed an older pushConfig/fetchConfig response back may push the masked S3
      // credential placeholders; restore the real values from the on-disk config so the write does
      // not clobber them (explicitly changed credentials are not the placeholder and pass through).
      restorePersistentStorageSecrets(mergedConfig, currentConfig)
      // If a placeholder could not be restored (no stored credential to restore from, e.g. S3 set
      // only via the PERSISTENT_STORAGE env var), refuse the push rather than persist the mask as a
      // credential — which would break S3 auth on the next restart.
      if (hasUnresolvedPersistentStorageSecret(mergedConfig)) {
        return new Promise<P2PCommandResponse>((resolve) => {
          resolve({
            status: {
              httpStatus: 400,
              error:
                'persistentStorage S3 credentials are redacted placeholders and could not be ' +
                'restored from the current config; resend the real accessKeyId/secretAccessKey, ' +
                'or omit persistentStorage from the pushed config'
            },
            stream: null
          })
        })
      }
      // a client that echoed an older pushConfig response back may have saved `over` - a
      // copy of the raw private key - into the file; this write drops it
      delete mergedConfig.over
      await this.saveConfigToFile(mergedConfig)

      const previousConfig = this.getOceanNode().getConfig()
      const newConfig = await getConfiguration(true, false)
      this.getOceanNode().setConfig(newConfig)

      // Diffs are computed on the EFFECTIVE, normalized config (getConfiguration has applied env
      // overrides such as PERSISTENT_STORAGE / DOCKER_COMPUTE_ENVIRONMENTS), not the raw file merge,
      // so a change that only takes effect through an env var is still seen here.
      const persistentStorageChanged =
        JSON.stringify(previousConfig?.persistentStorage ?? null) !==
        JSON.stringify(newConfig?.persistentStorage ?? null)
      const dockerEnvsChanged =
        JSON.stringify(previousConfig?.dockerComputeEnvironments ?? null) !==
        JSON.stringify(newConfig?.dockerComputeEnvironments ?? null)

      // Gate the Docker volume plugin that S3 persistent storage needs to mount buckets into compute,
      // as the startup path does (src/index.ts). The reload below runs init()/HeadBucket, which proves
      // only that S3 is reachable, not that the plugin is present. Validate the PROPOSED daemons built
      // from the effective newConfig.dockerComputeEnvironments (NOT the outgoing engines), so a newly
      // added or migrated daemon is covered, and key it off the EFFECTIVE S3-enabled state so that S3
      // enabled only through the PERSISTENT_STORAGE env var is still gated. Run it whenever S3 is
      // enabled and either the storage settings or the compute daemons changed. This runs before the
      // backend swap and addC2DEngines, so on failure restoring the file + live config is a complete
      // rollback and the previous configuration stays active.
      const newPS = newConfig?.persistentStorage as any
      if (
        newPS?.enabled === true &&
        newPS?.type === 's3' &&
        (persistentStorageChanged || dockerEnvsChanged)
      ) {
        try {
          await checkVolumePluginForConfig(
            newConfig,
            buildVolumePluginDaemonsFromConfig(
              (newConfig as any).dockerComputeEnvironments
            )
          )
        } catch (error) {
          CORE_LOGGER.error(
            `Admin pushConfig: Docker volume plugin check failed, rolling back: ${error.message}`
          )
          await this.saveConfigToFile(currentConfig)
          this.getOceanNode().setConfig(previousConfig)
          return new Promise<P2PCommandResponse>((resolve) => {
            resolve({
              status: {
                httpStatus: 400,
                error:
                  'persistentStorage configuration was rejected: the Docker volume plugin required ' +
                  `to mount S3 buckets into compute is not available (${error.message}). No changes ` +
                  'were applied.'
              },
              stream: null
            })
          })
        }
      }

      // Reload the persistent-storage backend when its config changed, so new S3 credentials/endpoint
      // take effect immediately. The running backend captured the old options at construction (and
      // caches its S3 client), so without this the handler would return 200 while bucket ops and new
      // compute jobs keep using the OLD credentials until a restart. Validate eagerly: if the new
      // backend cannot authenticate / reach its bucket, roll the push back (on-disk file + live
      // config) and reject, rather than go live with a broken storage backend. addC2DEngines runs
      // AFTER this so a failed reload has nothing else to undo.
      if (persistentStorageChanged) {
        try {
          await this.getOceanNode().reloadPersistentStorage()
        } catch (error) {
          CORE_LOGGER.error(
            `Admin pushConfig: persistent storage reload failed, rolling back: ${error.message}`
          )
          await this.saveConfigToFile(currentConfig)
          this.getOceanNode().setConfig(previousConfig)
          return new Promise<P2PCommandResponse>((resolve) => {
            resolve({
              status: {
                httpStatus: 400,
                error:
                  'persistentStorage configuration was rejected: the storage backend could not be ' +
                  `initialized with the new settings (${error.message}). No changes were applied.`
              },
              stream: null
            })
          })
        }
      }

      await this.getOceanNode().addC2DEngines()

      const responseConfig = structuredClone(newConfig)
      responseConfig.keys.privateKey = '[*** HIDDEN CONTENT ***]'
      // Never echo persistent-storage S3 credentials back (parity with privateKey).
      redactPersistentStorageSecrets(responseConfig)
      CORE_LOGGER.info(`Admin pushed config: saved to ${configPath} and reloaded`)
      CORE_LOGGER.debug(`Pushed config keys: ${Object.keys(task.config).join(', ')}`)

      return new Promise<P2PCommandResponse>((resolve) => {
        resolve({
          status: { httpStatus: 200 },
          stream: new ReadableString(JSON.stringify(responseConfig))
        })
      })
    } catch (error) {
      CORE_LOGGER.error(`Error pushing config: ${error.message}`)
      return new Promise<P2PCommandResponse>((resolve) => {
        resolve({
          status: { httpStatus: 500, error: `Error pushing config: ${error.message}` },
          stream: null
        })
      })
    }
  }

  private async saveConfigToFile(config: Record<string, any>): Promise<void> {
    const configPath = getConfigFilePath()
    const content = JSON.stringify(config, null, 4)
    await fs.promises.writeFile(configPath, content, 'utf-8')
    CORE_LOGGER.debug(`Config saved to: ${configPath}`)
  }
}
