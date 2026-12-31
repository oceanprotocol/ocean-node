import { OceanNode } from '../../OceanNode.js'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import type { BucketRegistry } from '../database/BucketRegistry.js'

import type { PersistentStorageFactory } from './PersistentStorageFactory.js'
import { PersistentStorageLocalFS } from './PersistentStorageLocalFS.js'
import { PersistentStorageS3 } from './PersistentStorageS3.js'

// `configOverride` lets a caller build a backend bound to a CANDIDATE config (its endpoint/creds/
// options snapshot) instead of the node's live config — used by admin pushConfig to construct and
// validate the proposed backend BEFORE it is published, so a bad configuration is rejected without
// ever going live. When omitted the backend snapshots the live config, as normal.
export function createPersistentStorage(
  node: OceanNode,
  buckets: BucketRegistry | undefined,
  configOverride?: OceanNodeConfig
): PersistentStorageFactory {
  const config = (configOverride ?? node.getConfig()).persistentStorage
  if (!config?.enabled) {
    throw new Error('Persistent storage is disabled')
  }
  if (!buckets) {
    throw new Error(
      'Persistent storage is enabled but the database is not available: the bucket registry is stored in the database'
    )
  }

  switch (config.type) {
    case 'localfs':
      return new PersistentStorageLocalFS(node, buckets, configOverride)
    case 's3':
      return new PersistentStorageS3(node, buckets, configOverride)
    default:
      throw new Error(
        `Unsupported persistent storage type: ${(config as { type?: string })?.type}`
      )
  }
}
