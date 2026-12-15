import type { SubsidyProvider } from '../../../@types/Subsidy.js'
import type { OceanNodeDBConfig } from '../../../@types/OceanNode.js'
import { AbstractSubsidyProviderDatabase } from '../BaseDatabase.js'
import { escrowConditions, escrowPage } from '../escrowSearch.js'
import type { SqlClient } from './SqlClient.js'
import { SqlDocuments } from './SqlDocuments.js'
import { orNull } from './orNull.js'

// the subsidy-provider characteristics registry; id = `${chainId}-${address}`. `put` replaces
// the row (the processor merges the current classification before calling), so `upsert` is a
// single write and re-reading a provider is a single read.
export class SqlSubsidyProviderDatabase extends AbstractSubsidyProviderDatabase {
  private providers: SqlDocuments

  constructor(config: OceanNodeDBConfig, db: SqlClient) {
    super(config)
    this.providers = new SqlDocuments(db, 'subsidy_providers')
  }

  init(): Promise<void> {
    return this.providers.init()
  }

  upsert(providerRow: SubsidyProvider) {
    return orNull(`Error when upserting subsidy provider ${providerRow.id}`, async () => {
      await this.providers.put(providerRow.id, providerRow)
      return providerRow
    })
  }

  // NOT wrapped in orNull: a failed READ must propagate, not look like "no row". The processor
  // merges the current classification onto the retrieved row and upserts, so a false null here
  // would overwrite the stored characteristics with a reset row. `get` returns null when the row
  // is genuinely absent (the normal first-sight case), so only a real read error throws — matching
  // the Elasticsearch store, which returns null on a 404 and rethrows every other error.
  retrieve(id: string) {
    return this.providers.get(id)
  }

  search(filters: Record<string, any>, offset?: number, size?: number) {
    const page = escrowPage(offset, size)
    return orNull('Error when searching subsidy providers', async () => {
      const { results } = await this.providers.find(escrowConditions(filters), [], {
        offset: page.from,
        limit: page.limit
      })
      return results
    })
  }

  delete(id: string) {
    return orNull(`Error when deleting subsidy provider ${id}`, async () =>
      (await this.providers.delete(id)) ? { id } : null
    )
  }
}
