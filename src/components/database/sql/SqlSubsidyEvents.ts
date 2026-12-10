import type { SubsidyEvent } from '../../../@types/Subsidy.js'
import type { OceanNodeDBConfig } from '../../../@types/OceanNode.js'
import { AbstractSubsidyEventDatabase } from '../BaseDatabase.js'
import { escrowConditions, escrowPage } from '../escrowSearch.js'
import type { SqlClient } from './SqlClient.js'
import { SqlDocuments } from './SqlDocuments.js'
import { orNull } from './orNull.js'

// the indexed subsidy-provider events; id = the event id (`${txHash}-${logIndex}`). Stored in
// the same generic document store as escrow, with subsidy's own collection.
export class SqlSubsidyEventDatabase extends AbstractSubsidyEventDatabase {
  private events: SqlDocuments

  constructor(config: OceanNodeDBConfig, db: SqlClient) {
    super(config)
    this.events = new SqlDocuments(db, 'subsidy_events')
  }

  init(): Promise<void> {
    return this.events.init()
  }

  create(event: SubsidyEvent) {
    return orNull(`Error when creating subsidy event ${event.id}`, async () => {
      await this.events.put(event.id, event)
      return event
    })
  }

  retrieve(id: string) {
    return orNull(`Error when retrieving subsidy event ${id}`, () => this.events.get(id))
  }

  // a filter value is an equality value or a range on a number field
  search(filters: Record<string, any>, offset?: number, size?: number) {
    const page = escrowPage(offset, size)
    return orNull('Error when searching subsidy events', async () => {
      const { results } = await this.events.find(escrowConditions(filters), [], {
        offset: page.from,
        limit: page.limit
      })
      return results
    })
  }

  delete(id: string) {
    return orNull(`Error when deleting subsidy event ${id}`, async () =>
      (await this.events.delete(id)) ? { id } : null
    )
  }
}
