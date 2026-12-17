import {
  PROTOCOL_COMMANDS,
  SUPPORTED_PROTOCOL_COMMANDS
} from '../../../utils/constants.js'
import { OCEAN_NODE_LOGGER } from '../../../utils/logging/common.js'
import {
  GetDdoHandler,
  FindDdoHandler,
  DecryptDdoHandler,
  ValidateDDOHandler
} from './ddoHandler.js'
import { DownloadHandler } from './downloadHandler.js'
import { FileInfoHandler } from './fileInfoHandler.js'
import {
  PolicyServerPassthroughHandler,
  PolicyServerInitializeHandler
} from './policyServer.js'
import { EncryptHandler, EncryptFileHandler } from './encryptHandler.js'
import { FeesHandler } from './feesHandler.js'
import { BaseHandler, CommandHandler } from './handler.js'
import { NonceHandler } from './nonceHandler.js'
import { QueryHandler } from './queryHandler.js'
import { ItemQueryHandler, QUERY_ITEM_COMMANDS } from './itemQueryHandler.js'
import type { QueryItem } from '../../database/itemQuery.js'
import { DetailedStatusHandler, StatusHandler } from './statusHandler.js'
import { OceanNode } from '../../../OceanNode.js'
import { Command } from '../../../@types/commands.js'
import {
  ComputeGetEnvironmentsHandler,
  PaidComputeStartHandler,
  FreeComputeStartHandler,
  ComputeStopHandler,
  ComputeGetStatusHandler,
  ComputeGetResultHandler,
  ComputeInitializeHandler,
  ComputeGetStreamableLogsHandler
} from '../compute/index.js'
import { StopNodeHandler } from '../admin/stopNodeHandler.js'
import { SetMaintenanceHandler } from '../admin/setMaintenanceHandler.js'
import { StopJobHandler } from '../admin/stopJob.js'
import { ReindexTxHandler } from '../admin/reindexTxHandler.js'
import { ReindexChainHandler } from '../admin/reindexChainHandler.js'
import { IndexingThreadHandler } from '../admin/IndexingThreadHandler.js'
import { CollectFeesHandler } from '../admin/collectFeesHandler.js'
import { FetchConfigHandler } from '../admin/fetchConfigHandler.js'
import { PushConfigHandler } from '../admin/pushConfigHandler.js'
import { GetLogsHandler } from '../admin/getLogsHandler.js'
import { AdminCommandHandler } from '../admin/adminHandler.js'
import {
  GetP2PPeerHandler,
  GetP2PPeersHandler,
  GetP2PNetworkStatsHandler,
  FindPeerHandler
} from './p2p.js'
import { GetNodeMetricsHandler, GetNodeMetricsHistoryHandler } from './nodeMetrics.js'
import {
  CreateAuthTokenHandler,
  InvalidateAuthTokenHandler,
  ValidateAuthTokenHandler
} from './authHandler.js'
import { GetJobsHandler } from './getJobs.js'
import {
  PersistentStorageCreateBucketHandler,
  PersistentStorageDeleteFileHandler,
  PersistentStorageDownloadFileHandler,
  PersistentStorageGetBucketsHandler,
  PersistentStorageGetFileObjectHandler,
  PersistentStorageListFilesHandler,
  PersistentStorageUpdateBucketHandler,
  PersistentStorageUploadFileHandler
} from './persistentStorage.js'
import {
  PersistentStorageInitializePaymentHandler,
  PersistentStoragePayBucketHandler,
  PersistentStorageListPacksHandler
} from './persistentStoragePayment.js'
import { GetAccessListHandler, SearchAccessListHandler } from './accessListHandler.js'
import { EscrowEventsHandler } from './escrowHandler.js'
import { SubsidyEventsHandler, SubsidyProvidersHandler } from './subsidyHandler.js'
import {
  ServiceGetTemplatesHandler,
  ServiceStartHandler,
  ServiceStopHandler,
  ServiceExtendHandler,
  ServiceRestartHandler,
  ServiceGetStatusHandler,
  GetServicesHandler,
  ServiceGetStreamableLogsHandler,
  ServiceGetResultHandler
} from '../service/index.js'

export type HandlerRegistry = {
  handlerName: string // name of the handler
  handlerImpl: BaseHandler // class that implements it
}

// we can use this factory class to create adittional handlers
// and then register them on the Ocean Node instance
export class HandlerFactory {
  static buildHandlerForTask(task: Command, impl: BaseHandler): HandlerRegistry {
    if (!task || !impl) {
      const msg = 'Invalid task/handler parameters!'
      OCEAN_NODE_LOGGER.error(msg)
      throw new Error(msg)
    } else if (SUPPORTED_PROTOCOL_COMMANDS.includes(task.command)) {
      return {
        handlerName: task.command,
        handlerImpl: impl
      }
    } else {
      const msg = `Invalid handler "${task.command}". No known associated protocol command!`
      OCEAN_NODE_LOGGER.error(msg)
      throw new Error(msg)
    }
  }
}

// this should be used as singleton
export class CoreHandlersRegistry {
  private static instance: CoreHandlersRegistry
  // map of handlers registered
  private coreHandlers: Map<string, BaseHandler> = new Map<string, BaseHandler>()

  // private readonly node: OceanP2P
  private constructor(node: OceanNode) {
    // implement core handlers
    this.registerCoreHandler(PROTOCOL_COMMANDS.DOWNLOAD, new DownloadHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.DECRYPT_DDO, new DecryptDdoHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.NONCE, new NonceHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.ENCRYPT, new EncryptHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.ENCRYPT_FILE, new EncryptFileHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.GET_DDO, new GetDdoHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.QUERY, new QueryHandler(node))
    for (const [item, command] of Object.entries(QUERY_ITEM_COMMANDS)) {
      this.registerCoreHandler(command, new ItemQueryHandler(node, item as QueryItem))
    }
    this.registerCoreHandler(PROTOCOL_COMMANDS.STATUS, new StatusHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.DETAILED_STATUS,
      new DetailedStatusHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.FIND_DDO, new FindDdoHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.GET_FEES, new FeesHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.FILE_INFO, new FileInfoHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.POLICY_SERVER_PASSTHROUGH,
      new PolicyServerPassthroughHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.POLICY_SERVER_INITIALIZE,
      new PolicyServerInitializeHandler(node)
    )

    this.registerCoreHandler(PROTOCOL_COMMANDS.VALIDATE_DDO, new ValidateDDOHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_GET_ENVIRONMENTS,
      new ComputeGetEnvironmentsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_START,
      new PaidComputeStartHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.FREE_COMPUTE_START,
      new FreeComputeStartHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.COMPUTE_STOP, new ComputeStopHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_GET_STATUS,
      new ComputeGetStatusHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_GET_RESULT,
      new ComputeGetResultHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS,
      new ComputeGetStreamableLogsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.COMPUTE_INITIALIZE,
      new ComputeInitializeHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES,
      new ServiceGetTemplatesHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_START,
      new ServiceStartHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.SERVICE_STOP, new ServiceStopHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_EXTEND,
      new ServiceExtendHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_RESTART,
      new ServiceRestartHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
      new ServiceGetStatusHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.SERVICE_LIST, new GetServicesHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS,
      new ServiceGetStreamableLogsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SERVICE_GET_RESULT,
      new ServiceGetResultHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.STOP_NODE, new StopNodeHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SET_MAINTENANCE,
      new SetMaintenanceHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.STOP_JOB, new StopJobHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.REINDEX_TX, new ReindexTxHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.REINDEX_CHAIN,
      new ReindexChainHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
      new IndexingThreadHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.COLLECT_FEES, new CollectFeesHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.GET_P2P_PEER, new GetP2PPeerHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_P2P_PEERS,
      new GetP2PPeersHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_P2P_NETWORK_STATS,
      new GetP2PNetworkStatsHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.FIND_PEER, new FindPeerHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_NODE_METRICS,
      new GetNodeMetricsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_NODE_METRICS_HISTORY,
      new GetNodeMetricsHistoryHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN,
      new CreateAuthTokenHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
      new InvalidateAuthTokenHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.VALIDATE_AUTH_TOKEN,
      new ValidateAuthTokenHandler(node)
    )
    this.registerCoreHandler(PROTOCOL_COMMANDS.FETCH_CONFIG, new FetchConfigHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.PUSH_CONFIG, new PushConfigHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.GET_LOGS, new GetLogsHandler(node))
    this.registerCoreHandler(PROTOCOL_COMMANDS.JOBS, new GetJobsHandler(node))
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
      new PersistentStorageCreateBucketHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPDATE_BUCKET,
      new PersistentStorageUpdateBucketHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS,
      new PersistentStorageGetBucketsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES,
      new PersistentStorageListFilesHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE,
      new PersistentStorageUploadFileHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT,
      new PersistentStorageGetFileObjectHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE,
      new PersistentStorageDeleteFileHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
      new PersistentStorageDownloadFileHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
      new PersistentStorageInitializePaymentHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET,
      new PersistentStoragePayBucketHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_PACKS,
      new PersistentStorageListPacksHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_ACCESS_LIST,
      new GetAccessListHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.SEARCH_ACCESS_LIST,
      new SearchAccessListHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
      new EscrowEventsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_SUBSIDY_EVENTS,
      new SubsidyEventsHandler(node)
    )
    this.registerCoreHandler(
      PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS,
      new SubsidyProvidersHandler(node)
    )
  }

  public static getInstance(
    node: OceanNode,
    newInstance: boolean = false
  ): CoreHandlersRegistry {
    if (!CoreHandlersRegistry.instance || newInstance) {
      this.instance = new CoreHandlersRegistry(node)
    }
    return this.instance
  }

  // private method for registering the core handlers
  private registerCoreHandler(handlerName: string, handlerObj: BaseHandler) {
    if (!this.coreHandlers.has(handlerName)) {
      this.coreHandlers.set(handlerName, handlerObj)
    }
  }

  // any new Handlers just need to call this method
  public registerHandler(handler: HandlerRegistry) {
    if (
      !this.coreHandlers.has(handler.handlerName) &&
      handler.handlerImpl instanceof BaseHandler
    ) {
      this.coreHandlers.set(handler.handlerName, handler.handlerImpl)
    }
  }

  // pass the handler name from the SUPPORTED_PROTOCOL_COMMANDS keys
  public getHandler(handlerName: string): any {
    if (!SUPPORTED_PROTOCOL_COMMANDS.includes(handlerName)) {
      OCEAN_NODE_LOGGER.debug(
        `Invalid handler "${handlerName}". No known associated protocol command!`
      )
      return null
    } else if (!this.coreHandlers.has(handlerName)) {
      // TODO: we can also just log the warning and create a new handler ourselfes here
      OCEAN_NODE_LOGGER.error(
        `No handler registered for "${handlerName}". Did you forgot to call "registerHandler()" ?`
      )
      return null
    }
    return this.coreHandlers.get(handlerName)
  }

  public getHandlerForTask(task: Command): CommandHandler | AdminCommandHandler | null {
    return this.getHandler(task.command)
  }

  public hasHandlerFor(handlerName: string): boolean {
    return this.coreHandlers.has(handlerName)
  }

  public getRegisteredCommands(): string[] {
    return Array.from(this.coreHandlers.keys())
  }
}
