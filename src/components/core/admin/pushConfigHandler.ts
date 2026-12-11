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
import { OceanNodeConfigSchema } from '../../../utils/config/schemas.js'
import {
  assertNoOverlappingServiceHostPortRanges,
  configContainsRedactedPlaceholder,
  redactConfigSecrets,
  restoreRedactedConfigValues
} from '../../../utils/config/builder.js'
import fs from 'fs'

export class PushConfigHandler extends AdminCommandHandler {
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

  async handle(task: AdminPushConfigCommand): Promise<P2PCommandResponse> {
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

      const mergedConfig = { ...currentConfig, ...restoredPush }
      mergedConfig.isEnterprise = this.getOceanNode().getConfig().isEnterprise
      // a client that echoed an older pushConfig response back may have saved `over` - a
      // copy of the raw private key - into the file; this write drops it
      delete mergedConfig.over
      await this.saveConfigToFile(mergedConfig)

      const newConfig = await getConfiguration(true, false)
      this.getOceanNode().setConfig(newConfig)
      await this.getOceanNode().addC2DEngines()

      // Redact ALL secrets from the echoed-back config, not just privateKey. The reloaded
      // config carries env-sourced secrets too (jwtSecret, DB credentials), so a one-field
      // denylist would leak them in the response.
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
