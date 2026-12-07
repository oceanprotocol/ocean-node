import type { OceanNodeDBConfig } from '../../../@types/OceanNode.js'
import { AbstractIndexerDatabase } from '../BaseDatabase.js'
import type { SqlClient } from './SqlClient.js'
import { orNull } from './orNull.js'

// the last indexed block of each chain: id = the chain id
export class SqlIndexerDatabase extends AbstractIndexerDatabase {
  constructor(
    config: OceanNodeDBConfig,
    private db: SqlClient
  ) {
    super(config)
  }

  init(): Promise<void> {
    return this.db.exec(
      'CREATE TABLE IF NOT EXISTS indexer ("id" TEXT PRIMARY KEY, "lastIndexedBlock" BIGINT)'
    )
  }

  create(network: number, lastIndexedBlock: number) {
    const id = network.toString()
    return orNull(
      `Error when writing the indexer entry of network ${network}`,
      async () => {
        await this.db.run(
          `INSERT INTO indexer ("id", "lastIndexedBlock") VALUES (?, ?)
         ON CONFLICT ("id") DO UPDATE SET "lastIndexedBlock" = excluded."lastIndexedBlock"`,
          [id, lastIndexedBlock]
        )
        return { id, lastIndexedBlock }
      }
    )
  }

  // null for a chain that is not indexed yet
  retrieve(network: number) {
    return orNull(
      `Error when reading the indexer entry of network ${network}`,
      async () => {
        const row = await this.db.get<{ lastIndexedBlock: number }>(
          'SELECT "lastIndexedBlock" FROM indexer WHERE "id" = ?',
          [network.toString()]
        )
        return row ?? null
      }
    )
  }

  update(network: number, lastIndexedBlock: number) {
    return this.create(network, lastIndexedBlock)
  }

  // The subsidy sweep cursor is stored as an ordinary indexer row under a derived, non-numeric id
  // (`subsidy-<chainId>`) in the SAME table — so it needs no schema change and never collides with
  // a chain's own numeric-keyed row. Nothing iterates this table (only keyed reads), so the extra
  // row is invisible to the rest of the indexer.
  private subsidyId(network: number): string {
    return `subsidy-${network}`
  }

  // NOT wrapped in orNull: a read FAILURE must propagate, not be converted to null. null here means
  // "no cursor stored yet" (anchor to the core resume point); a false null on a transient DB error
  // would instead look like "no cursor" and skip an un-swept range. The caller (the subsidy sweep)
  // catches a thrown read error, leaves the cursor unset and retries on the next tick.
  async retrieveSubsidyCursor(network: number): Promise<number | null> {
    const row = await this.db.get<{ lastIndexedBlock: number }>(
      'SELECT "lastIndexedBlock" FROM indexer WHERE "id" = ?',
      [this.subsidyId(network)]
    )
    return row ? row.lastIndexedBlock : null
  }

  // Returns true only when the write persisted (orNull returns null on a swallowed DB error), so the
  // caller can establish the baseline before advancing and not adopt it in memory when it did not store.
  async updateSubsidyCursor(network: number, lastIndexedBlock: number): Promise<boolean> {
    const result = await orNull(
      `Error when writing the subsidy cursor of network ${network}`,
      async (): Promise<boolean> => {
        await this.db.run(
          `INSERT INTO indexer ("id", "lastIndexedBlock") VALUES (?, ?)
         ON CONFLICT ("id") DO UPDATE SET "lastIndexedBlock" = excluded."lastIndexedBlock"`,
          [this.subsidyId(network), lastIndexedBlock]
        )
        return true
      }
    )
    return result === true
  }

  delete(network: number) {
    const id = network.toString()
    return orNull(
      `Error when deleting the indexer entry of network ${network}`,
      async () => {
        const { changes } = await this.db.run('DELETE FROM indexer WHERE "id" = ?', [id])
        return changes === 1 ? { id } : null
      }
    )
  }
}
