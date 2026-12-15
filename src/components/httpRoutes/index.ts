import express, { Response } from 'express'
import { p2pRoutes } from './getOceanPeers.js'
import { getProvidersForStringRoute, getProvidersForStringsRoute } from './dids.js'
import { directCommandRoute } from './commands.js'
import { logRoutes } from './logs.js'
import { providerRoutes } from './provider.js'
import { ddoRoutes } from './ddo.js'
import { rootEndpointRoutes } from './rootEndpoint.js'
import { fileInfoRoute } from './fileInfo.js'
import { computeRoutes } from './compute.js'
import { queueRoutes } from './queue.js'
import { jobsRoutes } from './jobs.js'
import { PolicyServerPassthroughRoute } from './policyServer.js'
import { authRoutes } from './auth.js'
import { adminConfigRoutes } from './adminConfig.js'
import { maintenanceRoutes } from './maintenance.js'
import { persistentStorageRoutes } from './persistentStorage.js'
import { accessListRoutes } from './accessList.js'
import { escrowRoutes } from './escrow.js'
import { queryRoutes } from './query.js'
import { subsidyRoutes } from './subsidy.js'
import { nodeMetricsRoutes } from './nodeMetrics.js'

export * from './getOceanPeers.js'
export * from './auth.js'

export const httpRoutes = express.Router()

export function sendMissingP2PResponse(res: Response) {
  res.status(400).send('Invalid or Non Existing P2P configuration')
}

// /p2pRoutes
httpRoutes.use(p2pRoutes)
// /getProvidersForDid
httpRoutes.use(getProvidersForStringRoute)
httpRoutes.use(getProvidersForStringsRoute)
// /directCommand
httpRoutes.use(directCommandRoute)
// /logs
// /log/:id
httpRoutes.use(logRoutes)
// /api/services/fileInfo
httpRoutes.use(fileInfoRoute)
// /api/services/decrypt
// /api/services/encrypt
// /api/services/download
// /api/services/initialize
// /api/services/nonce
httpRoutes.use(providerRoutes)
// /api/query/{item}
httpRoutes.use(queryRoutes)
// /api/query (deprecated)
// /api/ddo/state
// /api/ddo/validate
// /api/ddo/:did
httpRoutes.use(ddoRoutes)
httpRoutes.use(rootEndpointRoutes)
// /api/services/computeEnvironments
httpRoutes.use(computeRoutes)
// queue routes
httpRoutes.use(queueRoutes)
// running jobs
httpRoutes.use(jobsRoutes)
// policy server passthrough
httpRoutes.use(PolicyServerPassthroughRoute)
// auth routes
httpRoutes.use(authRoutes)
// admin config routes
httpRoutes.use(adminConfigRoutes)
// admin maintenance (drain) route: POST /api/admin/maintenance
httpRoutes.use(maintenanceRoutes)
// persistent storage routes
httpRoutes.use(persistentStorageRoutes)
// access list routes
httpRoutes.use(accessListRoutes)
// escrow events routes
// /api/services/escrow/events
httpRoutes.use(escrowRoutes)

// subsidy events + provider characteristics routes
// /api/query/subsidy/events , /api/query/subsidy/providers
httpRoutes.use(subsidyRoutes)
// node metrics routes
// /nodeMetrics
// /nodeMetrics/history
httpRoutes.use(nodeMetricsRoutes)
