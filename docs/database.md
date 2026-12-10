# Ocean Node Database Configuration

Ocean Node keeps all its data in one database. You must select the database with `DB_TYPE`:
a node with no `DB_TYPE` does not start. The node does not get the type from `DB_URL`, and it
does not check the URL: the driver of `DB_TYPE` connects to it as given.

| `DB_TYPE`       | When to use it                                | What the node needs                                |
| --------------- | --------------------------------------------- | -------------------------------------------------- |
| `sqlite`        | One node instance. No database container.     | Nothing. The files are in the `databases/` folder. |
| `postgresql`    | Several node instances on one database.       | `DB_URL`, `DB_USERNAME`, `DB_PASSWORD`             |
| `elasticsearch` | Several node instances, or a large catalogue. | `DB_URL`, `DB_USERNAME`, `DB_PASSWORD`             |

There is no mode that runs without a database. The node tries to open its database a few
times at start (`DB_INIT_MAX_ATTEMPTS`), then stops.

The database holds two groups of data:

- **Index data**, which the indexer reads from the chains: DDOs, DDO states, orders, access
  lists, escrow events, and the last indexed block of each chain. The node can make this
  data again from the chains. The logs are in the database too when `LOG_DB` is on; the
  node cannot make them again.
- **Node state**: compute jobs, service jobs, Docker image records, service locks, nonces,
  auth tokens, node settings, persistent-storage buckets and node metrics.

## Database Configuration

### SQLite

Set `DB_TYPE="sqlite"`. The node makes these files in `databases/` (next to `p2p-store`, the libp2p
datastore):

| File                       | Content                                                  |
| -------------------------- | -------------------------------------------------------- |
| `c2dDatabase.sqlite`       | compute jobs, service jobs, image records, service locks |
| `nonceDatabase.sqlite`     | nonces                                                   |
| `authTokenDatabase.sqlite` | auth tokens                                              |
| `config.sqlite`            | node settings                                            |
| `persistentStorage.sqlite` | persistent-storage buckets                               |
| `nodeMetrics.sqlite`       | node metrics history                                     |
| `index.sqlite`             | the index data and the logs                              |

One `databases/` folder is for one node instance. Two instances must not use the same folder.
In Docker, mount a volume on `/usr/src/app/databases`, or the data is lost when the container
is replaced.

### PostgreSQL

```bash
DB_TYPE="postgresql"
DB_URL="postgresql://localhost:5432/ocean"   # host, port and database name
DB_USERNAME="ocean"
DB_PASSWORD="changeme"
```

The node makes its tables in the database of the URL. Several instances can use one database.
For local development, `docker-compose -f postgresql-compose.yml up -d` starts PostgreSQL
with these values.

### Elasticsearch

```bash
DB_TYPE="elasticsearch"
DB_URL="http://localhost:9200"
DB_USERNAME="elastic"
DB_PASSWORD="changeme"
```

The node makes its indices: the DDO indices (`op_ddo_*`), `indexer`, `logs`, `order`,
`ddo_state`, `access_list`, `escrow`, and the node state indices `nonce`, `node_config`,
`auth_tokens`, `buckets`, `node_metrics_samples`, `node_metrics_hourly`, `c2d_jobs`,
`service_jobs`, `docker_images` and `service_locks`. For local development,
`docker-compose -f elasticsearch-compose.yml up -d` starts Elasticsearch with these values.
Barge starts one too:

```bash
./start_ocean.sh --no-aquarius --no-provider --no-dashboard --with-c2d
```

## Do not publish the database

The database holds the node state, and the database user of the node has full access. Do not
publish the port of PostgreSQL or Elasticsearch to the internet: only the node must reach it.
`scripts/ocean-node-quickstart.sh` makes a compose file where the database has no published
port, and a random database password for each new deployment. The development compose files
bind the port to `127.0.0.1` and use the password `changeme`.

A database server reads its password only when it creates its data. To use your own password,
change it for the node and for the database before the first start. For the same reason,
remove the data volume of a database before you select that database again in the quickstart
script: the script makes a new password, and the old volume keeps the old one.

Frontends read DDOs through the node: `POST /api/query/{item}` (or the command of the item)
to search, and `GET /api/ddo/:did` (or the `getDDO` command) for one DDO.

## DDO search

The node has one query route for each item, `POST /api/query/{item}`, and one P2P command
for each item (see [API.md](API.md#query-items)). The query is the same on all databases. It
has the searches that the markets use, and nothing more. Each database runs it with its own
fixed queries: there is no Elasticsearch query syntax, and an Elasticsearch body (with
`query`, `from` or `index`) gives HTTP 400.

### Query items

The items are `assets`, `orders`, `tags`, `owners`, `stats`, `escrowEvents` and
`accessLists`. Each item has its own request, and the node checks it before it runs the
query. The request has no `type`: the item is in the path.

`POST /api/query/assets`

```json
{
  "filter": { "chainIds": [8996], "types": ["dataset"], "text": "weather" },
  "sort": { "by": "created", "order": "desc" },
  "page": 1,
  "size": 21
}
```

The answer is `{ "results": [...], "totalResults": 42 }`. For `assets` it is one list for the
DDOs of all versions (v4 and v5), sorted and paged over all of them.

| Field    | Value                                                                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter` | `assets`: the asset filters below. `tags`, `owners` and `stats`: some of the asset filters, in their table below. `orders`, `escrowEvents` and `accessLists`: the filters of their sections below |
| `sort`   | `assets`: `by` is `created` (the event block), `orders`, `price`, `tokenSymbol` or `relevance`. `escrowEvents`: `by` is `block`. `order`: `asc` or `desc` (the default)                           |
| `by`     | `tags` and `owners`: the rank, `assets` or `orders`                                                                                                                                               |
| `page`   | Starts at 1. `page` × `size` is 10000 at most. Not with `tags`, `owners` and `stats`                                                                                                              |
| `size`   | 0 to 10000, 1000 when absent. With `tags` and `owners`: the largest number of entries, 1 to 10000                                                                                                 |

The asset filters. A filter that is not set adds no condition; all filters that are set must
hold. Each filter covers the field of a DDO v4 and of a DDO v5 (`credentialSubject.…`).

| Filter                                         | Matches                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `chainIds`                                     | `chainId` is one of the values                                                                                                 |
| `versions`                                     | the DDO `version` is one of the values, for example `"5.0.0"`                                                                  |
| `ids`, `excludeIds`                            | the DID is (is not) one of the values                                                                                          |
| `excludeNftAddresses`                          | `nftAddress` is not one of the values                                                                                          |
| `owners`                                       | `indexedMetadata.nft.owner` is one of the values                                                                               |
| `anyOf: [{ ids, owners, datatokenAddresses }]` | in each group, one of the lists matches (DID, owner, a service datatoken). All groups must hold                                |
| `types`                                        | `metadata.type`: `dataset`, `algorithm`                                                                                        |
| `serviceTypes`                                 | a service has the type: `access`, `compute`                                                                                    |
| `datatokenAddresses`                           | a service has one of the datatokens                                                                                            |
| `tags`                                         | `metadata.tags` has one of the values                                                                                          |
| `text`                                         | each word is in the name, description, author, tags, owner, or datatoken name, symbol or address; or the whole text is the DID |
| `nftStates`                                    | `indexedMetadata.nft.state` is one of the values                                                                               |
| `includeUnlisted`                              | `true` also gives the unlisted assets (state 5). Not set: they are hidden, also when `nftStates` has 5                         |
| `includePurgatory`                             | `true` also gives the assets in purgatory. Not set: they are hidden                                                            |
| `priceTypes`, `excludePriceTypes`              | `indexedMetadata.stats.prices.type` is (is not) one of the values                                                              |
| `createdAfter`                                 | `metadata.created` is at or after the ISO date                                                                                 |
| `ordersMin`                                    | a datatoken of the DDO has this number of orders or more (`indexedMetadata.stats.orders`)                                      |
| `priceMin`, `priceMax`                         | a price of the DDO (`indexedMetadata.stats.prices.price`) is in the range. One price must meet both bounds                     |
| `serviceEndpoints`                             | a service has one of the endpoints                                                                                             |
| `dataspace`                                    | `credentialSubject.dataspace` is the value                                                                                     |
| `trustedAlgorithm: { did, serviceId }`         | a compute service trusts the algorithm (`"*"`: all algorithms)                                                                 |
| `trustedAlgorithmPublisher`                    | a compute service trusts the publisher (`"*"`: all publishers)                                                                 |
| `indexedOnly`                                  | the DDO has `indexedMetadata`                                                                                                  |

`tags`, `owners` and `stats` take only the asset filters that their market views need. Each
filter has the meaning above, and a filter of another item gives HTTP 400. Unlisted assets
and assets in purgatory are not counted.

| Item     | Filters                                    |
| -------- | ------------------------------------------ |
| `tags`   | `chainIds`, `owners`, `types`, `ordersMin` |
| `owners` | `chainIds`, `types`, `ordersMin`           |
| `stats`  | `chainIds`, `owners`, `types`              |

`tags` answers the distinct tags of the assets that match the filter. Each entry has
the number of assets and the sum of their orders:
`{ "results": [{ "tag": "weather", "count": 2, "orders": 7 }], "totalResults": 1 }`.
`owners` answers the owners in the same form, with `owner` in place of `tag` and
`assets` in place of `count`. `by` sets the rank: `assets` (the default of `tags`) or
`orders` (the default of `owners`).
`stats` answers the number of assets and the sum of their orders for each chain:
`{ "results": [{ "chainId": 8996, "count": 4, "orders": 19 }], "totalResults": 1 }`. For
`tags`, `owners` and `stats`, `totalResults` is the number of entries in the answer, so `size`
limits it.

`orders` searches the orders, the newest first. The filter must have `consumer`,
`payer`, `dids` or `datatokenAddresses`, so a query cannot list all orders. An order has no
chain id. A DID is on one chain, but a datatoken or NFT address that two chains share gives
the orders of both chains. A filter with only `consumer` or `payer` gives the orders of all
chains.

| Filter                               | Matches                                                  |
| ------------------------------------ | -------------------------------------------------------- |
| `consumer`, `payer`                  | the account of the order                                 |
| `dids`                               | the DID of the asset is one of the values                |
| `datatokenAddresses`, `nftAddresses` | the datatoken (NFT) of the order is one of the values    |
| `types`                              | `startOrder`, `reuseOrder`                               |
| `after`                              | the order time is at or after the value, in Unix seconds |

`escrowEvents` searches the escrow events, with the filters of
[getEscrowEvents](API.md#get-escrow-events); the ranges are in one `ranges` object, for
example `{ "ranges": { "amount": { "min": "1000" } } }`. The addresses, the contract and
`txId` match in any letter case. When `sort` is not set, the newest block comes first. The
amounts, the expiry fields and the lock limits are uint256 values stored as text: with a
range on one of them, the node checks the range on at most 2000 events that match the other
filters. When more match, the query answers 400: narrow the filter with `chainId`,
`eventType` or a `block` range.

`accessLists` searches the access list contracts, the newest deployment first. Each result
is a list with its users.

| Filter              | Matches                                                |
| ------------------- | ------------------------------------------------------ |
| `wallet`            | a user of the list has this wallet, in any letter case |
| `chainIds`          | the chain of the list is one of the values             |
| `contractAddresses` | the contract address of the list is one of the values  |

An address (owner, datatoken, NFT, consumer, payer) matches in any letter case. The databases
differ in these points:

- `text`: on SQLite and PostgreSQL a word matches when a value contains it; on Elasticsearch
  it matches a word of a value, or the start of one, and the start of a tag.
- `relevance` sorts by the text score on Elasticsearch, then the newest first. The score of
  a word in the name has a boost of 10, and in the token symbol a boost of 5. SQLite and
  PostgreSQL have no score and give the newest first.
- The tags and owners of a `tags` or `owners` answer are in lower case on all databases, and
  a tag filter ignores the letter case. The other comparisons of SQLite and PostgreSQL also
  ignore the letter case; on Elasticsearch a type and an id must match exactly.

### `POST /api/query` (deprecated)

`POST /api/query` and the P2P command `query` keep the request and the answer of 6.0.0. The
request is `{ type, filter, sort, page, size }`:

- `type` is `assets` (the default), `orders` or `tags`.
- The asset filters are those above without `ordersMin`, `priceMin` and `priceMax`.
- The filter of `orders` is one `consumer` or one `payer`.
- `tags` answers `{ "tag", "count" }`, with no `by`.
- The text search only filters, so `relevance` gives the newest first on all databases.

On Elasticsearch, two answers of this route change: the tags of a `tags` answer are in lower
case and a tag filter ignores the letter case, as on SQLite and PostgreSQL, and the `price`
sort compares numbers. On all databases, a change of the metadata state keeps the other NFT
fields of a DDO, so an `owners` filter also finds a DDO after such a change.

These routes and commands are deprecated in the same way, and keep the answer of 6.0.0:
`GET /api/services/escrow/events` (`getEscrowEvents`), which `escrowEvents` replaces, and
`GET /api/services/accesslists` and `GET /api/services/accesslists/:chainId/:contractAddress`
(`searchAccessList`, `getAccessList`), which `accessLists` replaces.

## Upgrade from an older release, and a change of database

The older releases had no `DB_TYPE`. Add it to the compose file or `.env` of every node, or
the node does not start.

The older releases kept the node state in the SQLite files of `databases/` also when the
index data was in Elasticsearch. The node state does not move from these files to a database
server, and it does not move between databases. You have two choices:

- Keep the state: set `DB_TYPE=sqlite` (and remove `DB_URL`). The node makes the index data
  again in SQLite.
- Start with empty state on the database server: stop the node when it has no running jobs
  or services, then set `DB_TYPE` to `postgresql` or `elasticsearch`. The node does not use
  the SQLite files that stay in `databases/`. With no nonces, a signed request that the node
  accepted before can be accepted again, and the paid jobs in the SQLite files are not
  claimed.

A node that used Elasticsearch in an older release keeps its Elasticsearch, but three indices
changed: `state` is now `ddo_state`, `access_list` keeps `chainId` as a `long`, and
`op_ddo_v5.0.0` indexes the trusted algorithms of a compute service (the DDO search filters
on them). The node does not change an index that exists. Before the first start, delete the
indices `state`, `access_list` and `op_ddo_v5.0.0`. The `logs` index stays as it is, with
its logs. The node state
of the older release is in SQLite, so the node settings on Elasticsearch hold no index
version: at the first start the node indexes all chains again, and makes these indices
again.

The DDO search of the older releases took an Elasticsearch query body. It now takes the
query of the "DDO search" section on all databases, and answers `{ results, totalResults }`:
a client that sends an Elasticsearch body gets HTTP 400.

A compose file of an older release can have a `DB_URL` for Typesense, which the node no longer
supports. Remove the `DB_URL` line and the Typesense service, and set `DB_TYPE=sqlite`: the
node keeps its state in `databases/` and makes the index data again from the chains.

## Auth tokens

The node stores only the sha256 hash of each auth token, never the token itself. A daily cron job deletes expired and
invalidated tokens.

## Node metrics history

Node metrics history is kept per instance. The node keys its metrics by `INSTANCE_ID`, or by
its peer id when `INSTANCE_ID` is not set. A history request answers from the instance that
receives it. Instances that share one `PRIVATE_KEY` (HA) share one peer id, so each of them
sets its own `INSTANCE_ID` (see [env.md](env.md)). Retention runs per instance id, so the node
never sweeps the rows of a retired `INSTANCE_ID`: keep it stable.

## Metadata collections / indices

The metadata store (SQL tables on SQLite and PostgreSQL, or Elasticsearch indices, chosen by
`DB_TYPE`) holds the node's indexed state behind the `Abstract*Database` interfaces: DDOs,
`ddoState`, orders, logs, indexer cursor, access lists, and the escrow (`escrow`) events. Two
collections cover
subsidy-provider indexing (see [subsidyProviders.md](subsidyProviders.md) and [API.md](API.md)):

| Collection | Keyed by | Holds | Query command |
|---|---|---|---|
| `subsidy_events` | `${txHash}-${logIndex}` | one row per subsidy-provider event (`SubsidyGranted`, `SubsidyLocked`, `SubsidyRefunded`, `SubsidyModeConfigSet`, `TokenLimitsSet`, `TokenConfigSet`, credit events, `Withdraw`) | `getSubsidyEvents` |
| `subsidy_providers` | `${chainId}-${address}` | one row per provider — its characteristics (`mode`, `kind`, `version`, per-token limits/credit) | `getSubsidyProviders` |

Both are created automatically on first use (like the other collections) and need no migration.
`subsidy_events` is append-only (idempotent on its id); `subsidy_providers` rows are upserted as a
provider's config changes. The in-memory set of providers discovered at runtime is re-hydrated from
`subsidy_providers` when a chain's indexer starts, so a discovered provider survives a restart.

## Runtime metrics on C2D job records

While a compute job or Service-on-Demand container runs, the node periodically samples live
Docker (and, on NVIDIA hosts, NVML) metrics — CPU, RAM, disk usage vs quota, network, block
I/O, PID count, CPU throttling, memory peak, exit/OOM info, and per-GPU utilization/memory —
and stores the latest snapshot on the job record (inside the JSON `body` of the compute job
or service job). A **final** snapshot is written at termination
(publishing results, quota kill, service stop/restart, or unexpected container death) so
peak/exit metrics remain queryable after the container is gone. No schema migration is needed;
pre-upgrade records simply lack the field.

These snapshots are **owner-only**: they are stripped from the escrow claim proof and from every
response except the authenticated owner's own `COMPUTE_GET_STATUS` / `SERVICE_GET_STATUS` (where
they are included by default — see [API.md](API.md)). Sampling cadence is controlled by
`C2D_METRICS_INTERVAL_SECONDS` (`0` disables it) and GPU collection by `GPU_METRICS` — see
[env.md](env.md). When metrics are missing, [Logs.md](Logs.md#when-a-status-response-has-no-runtimemetrics)
covers how to inspect what is actually stored, and [compute.md](compute.md#troubleshooting-gpu-metrics)
covers the GPU-specific warnings.
