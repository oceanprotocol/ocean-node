import type { EscrowEvent } from '../../../@types/Escrow.js'
import type { OceanNodeDBConfig } from '../../../@types/OceanNode.js'
import {
  AbstractEscrowDatabase,
  Condition,
  Found,
  Page,
  SortSpec
} from '../BaseDatabase.js'
import { escrowConditions, escrowPage } from '../escrowSearch.js'
import type { SqlClient } from './SqlClient.js'
import { SqlDocuments } from './SqlDocuments.js'
import { orNull } from './orNull.js'

// the escrow events of the indexed chains: id = the event id
export class SqlEscrowDatabase extends AbstractEscrowDatabase {
  private events: SqlDocuments

  constructor(config: OceanNodeDBConfig, db: SqlClient) {
    super(config)
    this.events = new SqlDocuments(db, 'escrow')
  }

  init(): Promise<void> {
    return this.events.init()
  }

  create(event: EscrowEvent) {
    return orNull(`Error when creating escrow event ${event.id}`, async () => {
      await this.events.put(event.id, event)
      return event
    })
  }

  retrieve(id: string) {
    return orNull(`Error when retrieving escrow event ${id}`, () => this.events.get(id))
  }

  // a filter value is an equality value or a range on a number field
  search(filters: Record<string, any>, offset?: number, size?: number) {
    const page = escrowPage(offset, size)
    return orNull('Error when searching escrow events', async () => {
      const { results } = await this.events.find(escrowConditions(filters), [], {
        offset: page.from,
        limit: page.limit
      })
      return results
    })
  }

  query(conditions: Condition[], sort: SortSpec[], page: Page): Promise<Found> {
    return this.events.find(conditions, sort, page)
  }

  delete(id: string) {
    return orNull(`Error when deleting escrow event ${id}`, async () =>
      (await this.events.delete(id)) ? { id } : null
    )
  }
}
