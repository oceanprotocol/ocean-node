import { AdminCommandHandler } from './adminHandler.js'
import { AdminFetchConfigCommand } from '../../../@types/commands.js'
import { P2PCommandResponse } from '../../../@types/OceanNode.js'
import {
  ValidateParams,
  buildInvalidParametersResponse
} from '../../httpRoutes/validateCommands.js'
import { ReadableString } from '../../P2P/handleProtocolCommands.js'
import { loadConfigFromFile, redactConfigSecrets } from '../../../utils/config/index.js'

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
      // Redact ALL secrets (privateKey, jwtSecret, DB credentials, KMS config, and the S3
      // persistent-storage accessKeyId/secretAccessKey), not just the private key: a leaked
      // jwtSecret alone lets the holder forge auth tokens for any user, and the long-lived S3
      // credentials are high-value (all logical buckets live in one real S3 bucket). Also drops
      // any `over` copy of the raw key echoed back into the file by a client.
      const config = redactConfigSecrets(loadConfigFromFile())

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
