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
import { getConfiguration, getConfigFilePath } from '../../../utils/config/index.js'
import { p2pAnnounceStorage } from '../../../utils/cronjobs/p2pAnnounceStorage.js'
import { OceanNodeConfigSchema } from '../../../utils/config/schemas.js'
import {
  assertNoOverlappingServiceHostPortRanges,
  buildEffectiveConfigFromBase,
  configContainsRedactedPlaceholder,
  redactConfigSecrets,
  restoreRedactedConfigValues
} from '../../../utils/config/builder.js'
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
      // The dashboard fetches a config (secrets redacted, credentialed URLs stripped), edits a
      // few fields and pushes the whole thing back. Restore every still-redacted field from the
      // running config before validating, so the Zod check sees the real values rather than the
      // placeholder literals the client could not fill in. handle() does the same against the
      // on-disk file before it merges and saves.
      const restoredConfig = restoreRedactedConfigValues(command.config, currentConfig)
      const mergedConfig = { ...currentConfig, ...restoredConfig }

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

      // Restore every field the client pushed back still in its redacted form (placeholder
      // secrets, credential-stripped URLs) from the real on-disk config, so the fetch -> push
      // round-trip keeps the live secrets instead of blanking them. A genuinely changed value is
      // left as pushed. This is done against the file (not the in-memory config) because that is
      // the exact source fetchConfig redacted.
      const restoredPush = restoreRedactedConfigValues(task.config, currentConfig)

      // Safety net: after restoring, no placeholder should remain. One that survives maps to no
      // real value (an unknown path, or a literal the client invented) - refuse rather than write
      // the public placeholder over a secret.
      if (configContainsRedactedPlaceholder(restoredPush)) {
        return buildInvalidParametersResponse(
          buildInvalidRequestMessage(
            'Config still contains redacted placeholder values after restoring known secrets; ' +
              'replace them with the real values or omit those keys before pushing.'
          )
        )
      }

      // restoreRedactedConfigValues + configContainsRedactedPlaceholder above already restore the
      // masked S3 persistentStorage credentials (accessKeyId/secretAccessKey) from the on-disk
      // config and reject any placeholder that could not be mapped to a real value (e.g. S3 set
      // only via the PERSISTENT_STORAGE env var), so no persistentStorage-specific restore is
      // needed here.
      const mergedConfig = { ...currentConfig, ...restoredPush }
      mergedConfig.isEnterprise = this.getOceanNode().getConfig().isEnterprise
      // a client that echoed an older pushConfig response back may have saved `over` - a
      // copy of the raw private key - into the file; this write drops it
      delete mergedConfig.over

      const previousConfig = this.getOceanNode().getConfig()

      // Compute the EFFECTIVE config the push would produce (env overrides such as
      // PERSISTENT_STORAGE / DOCKER_COMPUTE_ENVIRONMENTS applied, normalized) WITHOUT publishing it:
      // no file write, no getConfiguration() cache update, no P2P budget re-registration. We validate
      // this candidate FIRST and only write + activate it once every pre-commit gate passes, so a
      // rejected push leaves the on-disk file, the live OceanNode config, the getConfiguration() cache
      // and the P2P budget registration all untouched — there is nothing to roll back, and no window
      // in which a concurrent request observes an unvalidated configuration.
      const candidateConfig = buildEffectiveConfigFromBase(mergedConfig)

      // Diffs are computed on the EFFECTIVE, normalized candidate (not the raw file merge), so a
      // change that only takes effect through an env var is still seen here.
      const persistentStorageChanged =
        JSON.stringify(previousConfig?.persistentStorage ?? null) !==
        JSON.stringify(candidateConfig?.persistentStorage ?? null)
      const dockerEnvsChanged =
        JSON.stringify(previousConfig?.dockerComputeEnvironments ?? null) !==
        JSON.stringify(candidateConfig?.dockerComputeEnvironments ?? null)

      // Gate the Docker volume plugin that S3 persistent storage needs to mount buckets into compute,
      // as the startup path does (src/index.ts). The reload below runs init()/HeadBucket, which proves
      // only that S3 is reachable, not that the plugin is present. Validate the PROPOSED daemons built
      // from the effective candidateConfig.dockerComputeEnvironments (NOT the outgoing engines), so a
      // newly added or migrated daemon is covered, and key it off the EFFECTIVE S3-enabled state so
      // that S3 enabled only through the PERSISTENT_STORAGE env var is still gated. Run it whenever S3
      // is enabled and either the storage settings or the compute daemons changed. This runs BEFORE
      // anything is published, so on failure we simply reject — nothing was written or activated and
      // the previous configuration stays fully in place.
      const newPS = candidateConfig?.persistentStorage as any
      if (
        newPS?.enabled === true &&
        newPS?.type === 's3' &&
        (persistentStorageChanged || dockerEnvsChanged)
      ) {
        try {
          await checkVolumePluginForConfig(
            candidateConfig,
            buildVolumePluginDaemonsFromConfig(
              (candidateConfig as any).dockerComputeEnvironments
            )
          )
        } catch (error) {
          CORE_LOGGER.error(
            `Admin pushConfig: Docker volume plugin check failed, rejecting: ${error.message}`
          )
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

      // PRE-COMMIT gate: when the persistent-storage config changed and the candidate enables storage,
      // validate a backend bound to the CANDIDATE config (S3: init() = SSRF + HeadBucket / ListBuckets
      // + layout; localfs: folder) BEFORE publishing. The validation builds the backend against the
      // candidate snapshot (not the live config), so it proves the proposed backend is reachable /
      // authorized without setting the config live — closing the window where a rejected push could
      // otherwise go live (setConfig) during validation and let a concurrent bucket op run against an
      // unvalidated configuration. On failure nothing is written or activated; the previous config stays.
      if (
        persistentStorageChanged &&
        (candidateConfig?.persistentStorage as any)?.enabled
      ) {
        try {
          await this.getOceanNode().validatePersistentStorageConfig(candidateConfig)
        } catch (error) {
          CORE_LOGGER.error(
            `Admin pushConfig: persistent storage validation failed, rejecting: ${error.message}`
          )
          return new Promise<P2PCommandResponse>((resolve) => {
            resolve({
              status: {
                httpStatus: 400,
                error:
                  'persistentStorage configuration was rejected: the proposed storage backend could ' +
                  `not be validated (${error.message}). No changes were applied.`
              },
              stream: null
            })
          })
        }
      }

      // All pre-commit gates passed — publish the configuration now: write the file, then rebuild the
      // live config from it (this updates the getConfiguration() cache and re-registers the P2P budget
      // config) and set it on the node.
      await this.saveConfigToFile(mergedConfig)
      const newConfig = await getConfiguration(true, false)
      this.getOceanNode().setConfig(newConfig)

      // Reload the persistent-storage backend when its config changed, so new S3 credentials/endpoint
      // take effect immediately. The running backend captured the old options at construction (and
      // caches its S3 client), so without this the handler would return 200 while bucket ops and new
      // compute jobs keep using the OLD credentials until a restart. Validate eagerly: if the new
      // backend cannot authenticate / reach its bucket, roll the push back COMPLETELY — restore the
      // file AND rebuild the live config from it (getConfiguration(true) resyncs both the cache and
      // the P2P budget registration) — and reject, rather than go live with a broken storage backend.
      // addC2DEngines runs AFTER this so a failed reload has nothing else to undo.
      if (persistentStorageChanged) {
        try {
          await this.getOceanNode().reloadPersistentStorage()
        } catch (error) {
          CORE_LOGGER.error(
            `Admin pushConfig: persistent storage reload failed, rolling back: ${error.message}`
          )
          await this.saveConfigToFile(currentConfig)
          const restoredConfig = await getConfiguration(true, false)
          this.getOceanNode().setConfig(restoredConfig)
          // Reconcile the DHT back to the restored config too: a concurrent cron announce could
          // have read the candidate config in the window above (the factory's pricing reads are
          // live) and advertised the rejected keys while cancelling the real ones. The success
          // path re-announces; the rollback path must as well, or the rejected keys linger (and
          // the real ones stay withdrawn) until the next REPUBLISH_INTERVAL_HOURS cron. Same
          // fire-and-forget guard as the success re-announce below.
          p2pAnnounceStorage(this.getOceanNode()).catch((err) => {
            CORE_LOGGER.error(
              `Admin pushConfig: storage re-announce after rollback failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          })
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
        // The storage config just changed and the backend reloaded successfully: re-advertise
        // the storage capabilities on the DHT immediately (a pack added/removed/retokened), so a
        // runtime change does not wait out the REPUBLISH_INTERVAL_HOURS cron. Fire-and-forget —
        // p2pAnnounceStorage guards its own body and never throws, but the extra catch keeps a
        // hypothetical rejection off the process-fatal unhandledRejection path, and the admin
        // response must not block on a DHT walk either way.
        p2pAnnounceStorage(this.getOceanNode()).catch((err) => {
          CORE_LOGGER.error(
            `Admin pushConfig: storage re-announce failed: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        })
      }

      await this.getOceanNode().addC2DEngines()

      // Redact ALL secrets from the echoed-back config, not just privateKey. The reloaded
      // config carries env-sourced secrets too (jwtSecret, DB credentials, S3 persistent-storage
      // accessKeyId/secretAccessKey), so a one-field denylist would leak them in the response.
      const responseConfig = redactConfigSecrets(newConfig)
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
