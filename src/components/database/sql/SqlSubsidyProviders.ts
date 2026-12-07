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

  retrieve(id: string) {
    return orNull(`Error when retrieving subsidy provider ${id}`, () =>
      this.providers.get(id)
    )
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
