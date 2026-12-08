import { AdminCommandHandler } from './adminHandler.js'
import { AdminFetchConfigCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import {
  ValidateParams,
  buildInvalidParametersResponse
} from '../../httpRoutes/validateCommands.js'
import { ReadableString } from '../../P2P/handleProtocolCommands.js'
import {
  loadConfigFromFile,
  redactPersistentStorageSecrets
} from '../../../utils/config/index.js'

export class FetchConfigHandler extends AdminCommandHandler {
  // Read-only admin command: may be authorized by a bearer auth token (scopable), not only a
  // signature (plan §16.2). The ALLOWED_ADMINS gate still applies at consumption.
  protected readonly allowAuthToken: boolean = true

  async validate(command: AdminFetchConfigCommand): Promise<ValidateParams> {
    return await super.validate(command)
  }

  async handle(task: AdminFetchConfigCommand): Promise<P2PCommandResponse> {
    const validation = await this.validate(task)
    if (!validation.valid) {
      return new Promise<P2PCommandResponse>((resolve) => {
        resolve(buildInvalidParametersResponse(validation))
      })
    }

    try {
      const config = loadConfigFromFile()
      config.keys.privateKey = '[*** HIDDEN CONTENT ***]'
      // Persistent-storage S3 credentials are long-lived secrets; never echo them (parity with
      // privateKey). All logical buckets live in one real S3 bucket, so these keys are high-value.
      redactPersistentStorageSecrets(config)
      // the file can still hold an `over` copy of the raw private key, saved by a client
      // that echoed an older pushConfig response back
      delete (config as Record<string, any>).over

      return new Promise<P2PCommandResponse>((resolve) => {
        resolve({
          status: { httpStatus: 200 },
          stream: new ReadableString(JSON.stringify(config))
        })
      })
    } catch (error) {
      return new Promise<P2PCommandResponse>((resolve) => {
        resolve({
          status: { httpStatus: 500, error: `Error fetching config: ${error.message}` },
          stream: null
        })
      })
    }
  }
}
