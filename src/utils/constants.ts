import { Hashes } from '../@types/blockchain'
// leaf module with no imports of its own, so importing it here cannot create a cycle
import { ENV_TO_CONFIG_MAPPING } from './config/constants.js'

// Add all the supported commands
export const PROTOCOL_COMMANDS = {
  DOWNLOAD: 'download',
  ENCRYPT: 'encrypt',
  ENCRYPT_FILE: 'encryptFile',
  DECRYPT_DDO: 'decryptDDO',
  GET_DDO: 'getDDO',
  // deprecated; kept as in 6.0.0: the query items replace it
  QUERY: 'query',
  QUERY_ASSETS: 'queryAssets',
  QUERY_ORDERS: 'queryOrders',
  QUERY_TAGS: 'queryTags',
  QUERY_OWNERS: 'queryOwners',
  QUERY_STATS: 'queryStats',
  QUERY_ESCROW_EVENTS: 'queryEscrowEvents',
  QUERY_ACCESS_LISTS: 'queryAccessLists',
  NONCE: 'nonce',
  STATUS: 'status',
  DETAILED_STATUS: 'detailedStatus',
  FIND_DDO: 'findDDO',
  GET_FEES: 'getFees',
  FILE_INFO: 'fileInfo',
  VALIDATE_DDO: 'validateDDO',
  COMPUTE_GET_ENVIRONMENTS: 'getComputeEnvironments',
  COMPUTE_START: 'startCompute',
  FREE_COMPUTE_START: 'freeStartCompute',
  COMPUTE_STOP: 'stopCompute',
  COMPUTE_GET_STATUS: 'getComputeStatus',
  COMPUTE_GET_STREAMABLE_LOGS: 'getComputeStreamableLogs',
  COMPUTE_GET_RESULT: 'getComputeResult',
  COMPUTE_INITIALIZE: 'initializeCompute',
  STOP_NODE: 'stopNode',
  STOP_JOB: 'stopJob',
  REINDEX_TX: 'reindexTx',
  REINDEX_CHAIN: 'reindexChain',
  HANDLE_INDEXING_THREAD: 'handleIndexingThread',
  COLLECT_FEES: 'collectFees',
  POLICY_SERVER_PASSTHROUGH: 'PolicyServerPassthrough',
  POLICY_SERVER_INITIALIZE: 'PolicyServerInitialize',
  GET_P2P_PEER: 'getP2PPeer',
  GET_P2P_PEERS: 'getP2PPeers',
  GET_P2P_NETWORK_STATS: 'getP2PNetworkStats',
  GET_NODE_METRICS: 'getNodeMetrics',
  GET_NODE_METRICS_HISTORY: 'getNodeMetricsHistory',
  FIND_PEER: 'findPeer',
  CREATE_AUTH_TOKEN: 'createAuthToken',
  INVALIDATE_AUTH_TOKEN: 'invalidateAuthToken',
  VALIDATE_AUTH_TOKEN: 'validateAuthToken',
  FETCH_CONFIG: 'fetchConfig',
  PUSH_CONFIG: 'pushConfig',
  GET_LOGS: 'getLogs',
  JOBS: 'jobs',
  PERSISTENT_STORAGE_CREATE_BUCKET: 'persistentStorageCreateBucket',
  PERSISTENT_STORAGE_UPDATE_BUCKET: 'persistentStorageUpdateBucket',
  PERSISTENT_STORAGE_GET_BUCKETS: 'persistentStorageGetBuckets',
  PERSISTENT_STORAGE_LIST_FILES: 'persistentStorageListFiles',
  PERSISTENT_STORAGE_UPLOAD_FILE: 'persistentStorageUploadFile',
  PERSISTENT_STORAGE_GET_FILE_OBJECT: 'persistentStorageGetFileObject',
  PERSISTENT_STORAGE_DELETE_FILE: 'persistentStorageDeleteFile',
  PERSISTENT_STORAGE_DOWNLOAD_FILE: 'persistentStorageDownloadFile',
  // Paid buckets: escrow-backed billing (create/extend) + an escrow-auth preview.
  PERSISTENT_STORAGE_INITIALIZE_PAYMENT: 'persistentStorageInitializePayment',
  PERSISTENT_STORAGE_PAY_BUCKET: 'persistentStoragePayBucket',
  PERSISTENT_STORAGE_LIST_PACKS: 'persistentStorageListPacks',
  // deprecated; kept as in 6.0.0: queryAccessLists and queryEscrowEvents replace them
  GET_ACCESS_LIST: 'getAccessList',
  SEARCH_ACCESS_LIST: 'searchAccessList',
  GET_ESCROW_EVENTS: 'getEscrowEvents',
  GET_SUBSIDY_EVENTS: 'getSubsidyEvents',
  GET_SUBSIDY_PROVIDERS: 'getSubsidyProviders',
  SERVICE_GET_TEMPLATES: 'serviceGetTemplates',
  SERVICE_START: 'serviceStart',
  SERVICE_STOP: 'serviceStop',
  SERVICE_RESTART: 'serviceRestart',
  SERVICE_GET_STATUS: 'serviceGetStatus',
  SERVICE_LIST: 'serviceList',
  SERVICE_EXTEND: 'serviceExtend',
  SERVICE_GET_STREAMABLE_LOGS: 'serviceGetStreamableLogs',
  SERVICE_GET_RESULT: 'serviceGetResult',
  SET_MAINTENANCE: 'setMaintenance'
}
// more visible, keep then close to make sure we always update both
export const SUPPORTED_PROTOCOL_COMMANDS: string[] = [
  PROTOCOL_COMMANDS.DOWNLOAD,
  PROTOCOL_COMMANDS.ENCRYPT,
  PROTOCOL_COMMANDS.ENCRYPT_FILE,
  PROTOCOL_COMMANDS.NONCE,
  PROTOCOL_COMMANDS.DECRYPT_DDO,
  PROTOCOL_COMMANDS.GET_DDO,
  PROTOCOL_COMMANDS.QUERY,
  PROTOCOL_COMMANDS.QUERY_ASSETS,
  PROTOCOL_COMMANDS.QUERY_ORDERS,
  PROTOCOL_COMMANDS.QUERY_TAGS,
  PROTOCOL_COMMANDS.QUERY_OWNERS,
  PROTOCOL_COMMANDS.QUERY_STATS,
  PROTOCOL_COMMANDS.QUERY_ESCROW_EVENTS,
  PROTOCOL_COMMANDS.QUERY_ACCESS_LISTS,
  PROTOCOL_COMMANDS.STATUS,
  PROTOCOL_COMMANDS.DETAILED_STATUS,
  PROTOCOL_COMMANDS.FIND_DDO,
  PROTOCOL_COMMANDS.GET_FEES,
  PROTOCOL_COMMANDS.FILE_INFO,
  PROTOCOL_COMMANDS.VALIDATE_DDO,
  PROTOCOL_COMMANDS.COMPUTE_GET_ENVIRONMENTS,
  PROTOCOL_COMMANDS.COMPUTE_START,
  PROTOCOL_COMMANDS.FREE_COMPUTE_START,
  PROTOCOL_COMMANDS.COMPUTE_STOP,
  PROTOCOL_COMMANDS.COMPUTE_GET_STATUS,
  PROTOCOL_COMMANDS.COMPUTE_GET_RESULT,
  PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS,
  PROTOCOL_COMMANDS.COMPUTE_INITIALIZE,
  PROTOCOL_COMMANDS.STOP_NODE,
  PROTOCOL_COMMANDS.STOP_JOB,
  PROTOCOL_COMMANDS.REINDEX_TX,
  PROTOCOL_COMMANDS.REINDEX_CHAIN,
  PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
  PROTOCOL_COMMANDS.COLLECT_FEES,
  PROTOCOL_COMMANDS.POLICY_SERVER_PASSTHROUGH,
  PROTOCOL_COMMANDS.POLICY_SERVER_INITIALIZE,
  PROTOCOL_COMMANDS.GET_P2P_PEER,
  PROTOCOL_COMMANDS.GET_P2P_PEERS,
  PROTOCOL_COMMANDS.GET_P2P_NETWORK_STATS,
  PROTOCOL_COMMANDS.GET_NODE_METRICS,
  PROTOCOL_COMMANDS.GET_NODE_METRICS_HISTORY,
  PROTOCOL_COMMANDS.FIND_PEER,
  PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.VALIDATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.FETCH_CONFIG,
  PROTOCOL_COMMANDS.PUSH_CONFIG,
  PROTOCOL_COMMANDS.GET_LOGS,
  PROTOCOL_COMMANDS.JOBS,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPDATE_BUCKET,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DOWNLOAD_FILE,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_INITIALIZE_PAYMENT,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_PAY_BUCKET,
  PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_PACKS,
  PROTOCOL_COMMANDS.GET_ACCESS_LIST,
  PROTOCOL_COMMANDS.SEARCH_ACCESS_LIST,
  PROTOCOL_COMMANDS.GET_ESCROW_EVENTS,
  PROTOCOL_COMMANDS.GET_SUBSIDY_EVENTS,
  PROTOCOL_COMMANDS.GET_SUBSIDY_PROVIDERS,
  PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES,
  PROTOCOL_COMMANDS.SERVICE_START,
  PROTOCOL_COMMANDS.SERVICE_STOP,
  PROTOCOL_COMMANDS.SERVICE_RESTART,
  PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
  PROTOCOL_COMMANDS.SERVICE_LIST,
  PROTOCOL_COMMANDS.SERVICE_EXTEND,
  PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS,
  PROTOCOL_COMMANDS.SERVICE_GET_RESULT,
  PROTOCOL_COMMANDS.SET_MAINTENANCE
]

// ──────────────────────────────────────────────────────────────────────────────────────────
// Scoped auth tokens (plan §5.3 / §15.2 / §16 / §18.1)
// ──────────────────────────────────────────────────────────────────────────────────────────

// Commands that may NOT appear in an auth-token `scope`. A client scoping to one of these is
// rejected at creation (§5.3). This is a client-UX / belt-and-suspenders gate — the real
// protection for DECRYPT_DDO and mutating-admin is TOKEN_INELIGIBLE_COMMANDS below.
//
// NOTE: the mirror of this list lives in ocean.js (`TOKEN_SCOPE_DISALLOWED`). There is no shared
// package, so the two are kept in sync by hand — change both together.
//
// fetchConfig / getLogs are the two READ-ONLY admin commands and are intentionally NOT here:
// they are scopable (an admin can mint `[getLogs, fetchConfig]` for a monitoring tool); the
// ALLOWED_ADMINS gate still applies at consumption.
export const DISALLOWED_TOKEN_SCOPE_COMMANDS: string[] = [
  // per-resource ON-02 signature model, never a reusable bearer grant
  PROTOCOL_COMMANDS.DECRYPT_DDO,
  // mutating admin — destructive / fund-moving / config-changing
  PROTOCOL_COMMANDS.STOP_NODE,
  PROTOCOL_COMMANDS.STOP_JOB,
  PROTOCOL_COMMANDS.REINDEX_TX,
  PROTOCOL_COMMANDS.REINDEX_CHAIN,
  PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
  PROTOCOL_COMMANDS.COLLECT_FEES,
  PROTOCOL_COMMANDS.PUSH_CONFIG,
  PROTOCOL_COMMANDS.SET_MAINTENANCE,
  // auth-management: a token must not be able to mint / revoke / validate tokens
  PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
  PROTOCOL_COMMANDS.VALIDATE_AUTH_TOKEN
]

// HIGH (§18.1): commands for which a bearer auth token is NEVER accepted at consumption, even an
// UNRESTRICTED token (no scope claim). DECRYPT_DDO must keep its per-resource ON-02 signature
// binding; the mutating-admin commands must require a fresh single-use nonce-bound signature.
// Enforced centrally in `Auth.validateAuthenticationOrToken`. DISALLOWED_TOKEN_SCOPE_COMMANDS is
// the scope-time belt; this set is the consumption-time suspenders.
export const TOKEN_INELIGIBLE_COMMANDS: string[] = [
  PROTOCOL_COMMANDS.DECRYPT_DDO,
  PROTOCOL_COMMANDS.STOP_NODE,
  PROTOCOL_COMMANDS.STOP_JOB,
  PROTOCOL_COMMANDS.REINDEX_TX,
  PROTOCOL_COMMANDS.REINDEX_CHAIN,
  PROTOCOL_COMMANDS.HANDLE_INDEXING_THREAD,
  PROTOCOL_COMMANDS.COLLECT_FEES,
  PROTOCOL_COMMANDS.PUSH_CONFIG,
  PROTOCOL_COMMANDS.SET_MAINTENANCE
]

// Creation-time list caps for a scoped token (bounds token size and signing cost, plan §5.3).
export const MAX_TOKEN_AUDIENCE_ENTRIES = 16
export const MAX_TOKEN_SCOPE_ENTRIES = 32

// Max whole-bucket mounts a single compute job / service may declare in `buckets[]`
// (flooding / mount-count DoS guard). See validateBucketMounts.
export const MAX_BUCKET_MOUNTS = 8

// Maintenance (drain) mode. When enabled, the node refuses NEW commitment (compute/service
// starts, initialize, extend) but keeps serving already-committed work. The flag persists in
// the config DB under this key and is cached in memory on the OceanNode singleton.
export const MAINTENANCE_MODE_CONFIG_KEY = 'maintenanceMode'
// Stable machine-readable code clients discriminate on. 503 is already reused in these handlers
// for "subsystem unavailable" (e.g. "Compute engines not configured"), so the status alone is
// NOT enough — clients must branch on this `code`.
export const MAINTENANCE_MODE_CODE = 'MAINTENANCE_MODE'
// Stable human-readable rejection message.
export const MAINTENANCE_MODE_ERROR =
  'Node is in maintenance mode; not accepting new compute or service requests'

export const MetadataStates = {
  ACTIVE: 0,
  END_OF_LIFE: 1,
  DEPRECATED: 2,
  REVOKED: 3,
  ORDERING_DISABLED: 4,
  UNLISTED: 5
}

/**
 * The nft.state values at which an asset is no longer discoverable and its DHT advertisement
 * must not exist (issue #1658). Mirrors the indexer's own "non-visible" definition
 * (END_OF_LIFE deletes the asset; REVOKED/DEPRECATED hide it). ORDERING_DISABLED and UNLISTED
 * are deliberately excluded: the asset stays resolvable by DID. Shared by the indexer (decides
 * when to cancel) and the P2P layer (refuses to advertise a DID born in one of these states).
 */
export const NON_DISCOVERABLE_STATES: number[] = [
  MetadataStates.END_OF_LIFE,
  MetadataStates.DEPRECATED,
  MetadataStates.REVOKED
]

/** Whether a DID in this nft.state should be advertised on the DHT. A missing/undefined state
 * (events that carry no nft record) is treated as discoverable, preserving prior behavior. */
export function isDiscoverableState(state: number | undefined | null): boolean {
  return state === undefined || state === null || !NON_DISCOVERABLE_STATES.includes(state)
}

// jobType passed to the Escrow claim functions so a Subsidy Provider can gate on the kind of
// job being settled. The numeric values are part of the on-chain claim ABI — the escrow and any
// Subsidy Provider contract read them directly, so they MUST NOT be renumbered. Future features
// add their own id.
/* eslint-disable no-unused-vars */
export enum JobType {
  NONE = 0,
  COMPUTE = 1, // C2D compute jobs
  SERVICE = 2, // service-on-demand
  STORAGE = 3 // paid persistent-storage buckets
}
/* eslint-enable no-unused-vars */

export const EVENTS = {
  METADATA_CREATED: 'MetadataCreated',
  METADATA_UPDATED: 'MetadataUpdated',
  METADATA_STATE: 'MetadataState',
  // Not an on-chain event: an internal signal on INDEXER_DDO_EVENT_EMITTER telling the P2P
  // layer to cancel the DHT advertisement of a DID that is no longer discoverable (became
  // non-visible via a state change, or was deleted). See issue #1658. Paired with the
  // METADATA_CREATED advertise listener in src/components/P2P/index.ts.
  METADATA_UNADVERTISE: 'MetadataUnadvertise',
  ORDER_STARTED: 'OrderStarted',
  ORDER_REUSED: 'OrderReused',
  TOKEN_URI_UPDATE: 'TokenURIUpdate',
  EXCHANGE_CREATED: 'ExchangeCreated',
  EXCHANGE_RATE_CHANGED: 'ExchangeRateChanged',
  DISPENSER_CREATED: 'DispenserCreated',
  DISPENSER_ACTIVATED: 'DispenserActivated',
  DISPENSER_DEACTIVATED: 'DispenserDeactivated',
  EXCHANGE_ACTIVATED: 'ExchangeActivated',
  EXCHANGE_DEACTIVATED: 'ExchangeDeactivated',
  ADDRESS_ADDED: 'AddressAdded',
  ADDRESS_REMOVED: 'AddressRemoved',
  NEW_ACCESS_LIST: 'NewAccessList',
  // Escrow contract events. Values must equal the on-chain event name.
  ESCROW_AUTH: 'Auth',
  ESCROW_LOCK: 'Lock',
  ESCROW_RELOCK: 'ReLock',
  ESCROW_CLAIMED: 'Claimed',
  ESCROW_CANCELED: 'Canceled',
  ESCROW_DEPOSIT: 'Deposit',
  ESCROW_WITHDRAW: 'Withdraw',
  ESCROW_SUBSIDIZED: 'Subsidized',
  // Escrow v2 lock-time ("prepaid") sponsorship events.
  ESCROW_LOCK_SPONSORED: 'LockSponsored',
  ESCROW_SPONSOR_REFUNDED: 'SponsorRefunded',
  // Subsidy-provider contracts (OPFSubsidyProvider / OneTimeSubsidyProvider). A SINGLE logical
  // type used as the address-routing dispatch key (see processChunkLogs): every log emitted by a
  // known subsidy-provider address resolves to this type and the SubsidyEventProcessor. The
  // concrete on-chain event name is read from the decoded log and stored as the record's
  // `eventType` — it is NOT enumerated here, and these events are deliberately kept OUT of
  // EVENT_HASHES so a subsidy event that shares a signature/topic0 with an escrow event (e.g.
  // `Withdraw(address,address,uint256)`) is routed by its emitting address, not by topic0.
  SUBSIDY: 'Subsidy'
}

export const ESCROW_EVENTS = [
  EVENTS.ESCROW_AUTH,
  EVENTS.ESCROW_LOCK,
  EVENTS.ESCROW_RELOCK,
  EVENTS.ESCROW_CLAIMED,
  EVENTS.ESCROW_CANCELED,
  EVENTS.ESCROW_DEPOSIT,
  EVENTS.ESCROW_WITHDRAW,
  EVENTS.ESCROW_SUBSIDIZED,
  EVENTS.ESCROW_LOCK_SPONSORED,
  EVENTS.ESCROW_SPONSOR_REFUNDED
]

// On-chain event names emitted by the subsidy-provider contracts that we index. Used by the
// getSubsidyEvents command to validate an `eventType` filter. These are the decoded event
// NAMES (what lands in a SubsidyEvent.eventType), NOT dispatch keys — dispatch is by address.
export const SUBSIDY_EVENT_NAMES = [
  'SubsidyGranted',
  'SubsidyLocked',
  'SubsidyRefunded',
  'SubsidyModeConfigSet',
  'TokenLimitsSet',
  'TokenConfigSet',
  'UserCreditSet',
  'UserCreditUnset',
  'UserReset',
  'AllUsersReset',
  'Withdraw'
]

// Canonical event signatures emitted by the subsidy-provider contracts. The topic0 of each is
// derived from these via `ethers.id(sig)` in src/components/Indexer/utils.ts (SUBSIDY_EVENT_HASHES)
// and used ONLY as the `topics` filter of the address-scoped subsidy getLogs query — never for
// dispatch/identification (that is by emitting address). A unit test asserts each hash equals the
// topic0 computed from the shipped OPF/OneTime ABIs, so these are checked, not hand-trusted.
// NOTE: `Withdraw(address,address,uint256)` is byte-identical to the Escrow `Withdraw` signature,
// so the two share a topic0 — exactly why subsidy dispatch is address-based.
export const SUBSIDY_EVENT_SIGNATURES = [
  // OPFSubsidyProvider SubsidyGranted (rolling-window: day/week/month indices)
  'SubsidyGranted(address,address,address,address,uint256,uint256,uint256,uint256)',
  // OneTimeSubsidyProvider SubsidyGranted (per-round)
  'SubsidyGranted(address,address,address,address,uint256,uint256)',
  'SubsidyLocked(address,bytes32,address,address,address,uint256)',
  'SubsidyRefunded(address,bytes32,address,address,uint256)',
  'SubsidyModeConfigSet(uint8)',
  'TokenLimitsSet(address,uint256,uint256,uint256,uint256,bool)',
  'TokenConfigSet(address,uint256,uint256,bool)',
  'UserCreditSet(address,address,uint256)',
  'UserCreditUnset(address,address)',
  'UserReset(address,uint256)',
  'AllUsersReset(uint256)',
  'Withdraw(address,address,uint256)'
]

export const INDEXER_CRAWLING_EVENTS = {
  CRAWLING_STARTED: 'crawlingStarted',
  REINDEX_QUEUE_POP: 'popFromQueue', // this is for reindex tx, not chain
  // use same names as the corresponding commands for these events
  REINDEX_CHAIN: PROTOCOL_COMMANDS.REINDEX_CHAIN,
  REINDEX_TX: PROTOCOL_COMMANDS.REINDEX_TX
}

export const INDEXER_MESSAGES = {
  REINDEX_TX: PROTOCOL_COMMANDS.REINDEX_TX, // use the same names, no need to add different strings all the time
  REINDEX_CHAIN: PROTOCOL_COMMANDS.REINDEX_CHAIN,
  START_CRAWLING: 'start-crawling',
  STOP_CRAWLING: 'stop-crawling'
}

export const EVENT_HASHES: Hashes = {
  '0x5463569dcc320958360074a9ab27e809e8a6942c394fb151d139b5f7b4ecb1bd': {
    type: EVENTS.METADATA_CREATED,
    text: 'MetadataCreated(address,uint8,string,bytes,bytes,bytes32,uint256,uint256)'
  },
  '0xe5c4cf86b1815151e6f453e1e133d4454ae3b0b07145db39f2e0178685deac84': {
    type: EVENTS.METADATA_UPDATED,
    text: 'MetadataUpdated(address,uint8,string,bytes,bytes,bytes32,uint256,uint256)'
  },
  '0xa8336411cc72db0e5bdc4dff989eeb35879bafaceffb59b54b37645c3395adb9': {
    type: EVENTS.METADATA_STATE,
    text: 'MetadataState(address,uint8,uint256,uint256)'
  },
  '0xe1c4fa794edfa8f619b8257a077398950357b9c6398528f94480307352f9afcc': {
    type: EVENTS.ORDER_STARTED,
    text: 'OrderStarted(address,address,uint256,uint256,uint256,address,uint256)'
  },
  '0x526e31449ea46e2aecf9b480c8d7dfa191348ef74ffdf75b445a6ab726daa6ff': {
    type: EVENTS.ORDER_REUSED,
    text: 'OrderReused(bytes32,address,uint256,uint256)'
  },
  '0x6de6cd3982065cbd31e789e3109106f4d76d1c8a46e85262045cf947fb3fd4ed': {
    type: EVENTS.TOKEN_URI_UPDATE,
    text: 'TokenURIUpdate(address,string,uint256,uint256,uint256)'
  },
  '0xeb7a353641f7d3cc54b497ef1553fdc292b64d9cc3be8587c23dfba01f310b19': {
    type: EVENTS.EXCHANGE_CREATED,
    text: 'ExchangeCreated(bytes32,address,address,address,uint256)'
  },
  '0xe50f9919fdc524004a4ee0cb934f4734f144bec0713a52e5483b753f5de0f08c': {
    type: EVENTS.EXCHANGE_RATE_CHANGED,
    text: 'ExchangeRateChanged(bytes32,address,uint256)'
  },
  '0x7d0aa581e6eb87e15f58588ff20c39ff6622fc796ec9bb664df6ed3eb02442c9': {
    type: EVENTS.DISPENSER_CREATED,
    text: 'DispenserCreated(address,address,uint256,uint256,address)'
  },
  '0xe9372084cb52c5392afee4b9d79d131e04b1e65676088d50a8f39fffb16a8745': {
    type: EVENTS.DISPENSER_ACTIVATED,
    text: 'DispenserActivated(address)'
  },
  '0x393f01061139648745ea000bb047bbe1785bd3a19d3a9c90f6747e1d2357d2b8': {
    type: EVENTS.DISPENSER_DEACTIVATED,
    text: 'DispenserDeactivated(address)'
  },
  '0xc7344c45124818d1d3a4c24ccb9b86d8b88d3bd05209b2a42b494cb32a503529': {
    type: EVENTS.EXCHANGE_ACTIVATED,
    text: 'ExchangeActivated(bytes32,address)'
  },
  '0x03da9148e1de78fba22de63c573465562ebf6ef878a1d3ea83790a560229984c': {
    type: EVENTS.EXCHANGE_DEACTIVATED,
    text: 'ExchangeDeactivated(bytes32,address)'
  },
  '0x9cc987676e7d63379f176ea50df0ae8d2d9d1141d1231d4ce15b5965f73c9430': {
    type: EVENTS.ADDRESS_ADDED,
    text: 'AddressAdded(address,uint256)'
  },
  '0xb1e731889e7185f2cc895a86c70cded99d77ab8ecea58ab5abe5d43b084f51ae': {
    type: EVENTS.ADDRESS_REMOVED,
    text: 'AddressRemoved(uint256)'
  },
  '0xd65bc8e3024bbad886df74eea79b6e118b7fbcffe1f3f98054e5a6b98dc83891': {
    type: EVENTS.NEW_ACCESS_LIST,
    text: 'NewAccessList(address,address)'
  },
  '0x47f2ef7a6a140df663e93e9dd0adaec413cb4dbe13624c53a5247c47eda35a45': {
    type: EVENTS.ESCROW_AUTH,
    text: 'Auth(address,address,address,uint256,uint256,uint256,uint256)'
  },
  '0xb746b0421b0b98debe76bb312ec9fb701603af22ddb107f7e639b0187e4ff880': {
    type: EVENTS.ESCROW_LOCK,
    text: 'Lock(address,address,uint256,uint256,uint256,address)'
  },
  '0x1ccec59cf72b2788d240da471a5a929af5babf4b9f1f5edafbe4ccb832d20211': {
    type: EVENTS.ESCROW_RELOCK,
    text: 'ReLock(address,address,uint256,uint256,uint256,uint256,address)'
  },
  '0x77aeb72af8b0efaf7fd8c746d2fb78653ae489dd88dea7a851cb354e4cdc4eed': {
    type: EVENTS.ESCROW_CLAIMED,
    text: 'Claimed(address,uint256,address,address,uint256,bytes)'
  },
  '0x5bcb66e310a3be233290f5d61fba34fe58a0e8045b4678714af2c7986f3a5e50': {
    type: EVENTS.ESCROW_CANCELED,
    text: 'Canceled(address,uint256,address,address,uint256)'
  },
  '0x5548c837ab068cf56a2c2479df0882a4922fd203edb7517321831d95078c5f62': {
    type: EVENTS.ESCROW_DEPOSIT,
    text: 'Deposit(address,address,uint256)'
  },
  '0x9b1bfa7fa9ee420a16e124f794c35ac9f90472acc99140eb2f6447c714cad8eb': {
    type: EVENTS.ESCROW_WITHDRAW,
    text: 'Withdraw(address,address,uint256)'
  },
  '0x04e202f6138ce0268067aab74c4038deaca9e8f15460867eff076939f0b06336': {
    type: EVENTS.ESCROW_SUBSIDIZED,
    text: 'Subsidized(address,address,uint256,address,address,uint256,uint256)'
  },
  '0xe7e10d1edd43df8fcf505863fbef6140798ab67b9d2a9bf0a84a1aa11c0d3825': {
    type: EVENTS.ESCROW_LOCK_SPONSORED,
    text: 'LockSponsored(address,address,uint256,address,address,uint256)'
  },
  '0x481f34587ff8179417e483b191c864eb16743e5d059e88b3f4e67f65ca23ab74': {
    type: EVENTS.ESCROW_SPONSOR_REFUNDED,
    text: 'SponsorRefunded(address,address,uint256,address,address,uint256,bool)'
  }
}

// this type should also move to the types folder (once we move command types)
export interface EnvVariable {
  name: string
  value: any
  required: boolean
}

// Every P2P_* env var is derived from ENV_TO_CONFIG_MAPPING (src/utils/config/constants.ts),
// which is the single source of truth for what the config system actually reads. Generating
// them instead of hand-listing means the two lists can no longer drift apart.
const P2P_ENVIRONMENT_VARIABLES: Record<string, EnvVariable> = Object.fromEntries(
  Object.keys(ENV_TO_CONFIG_MAPPING)
    .filter((envName) => envName.startsWith('P2P_'))
    .map((envName) => [
      envName,
      { name: envName, value: process.env[envName], required: false }
    ])
)

// usefull to keep track of what all the env variables we are using
// (faster to read than README and we can easily use the constants if needed)
// required means its not mandatory OR we have defaults
export const ENVIRONMENT_VARIABLES: Record<any, EnvVariable> = {
  HTTP_API_PORT: {
    name: 'HTTP_API_PORT',
    value: process.env.HTTP_API_PORT,
    required: false
  },
  CONFIG_PATH: {
    name: 'CONFIG_PATH',
    value: process.env.CONFIG_PATH,
    required: false
  },
  PRIVATE_KEY: { name: 'PRIVATE_KEY', value: process.env.PRIVATE_KEY, required: true }, // required for now as we support only raw private keys
  // used on test environments (ci)
  NODE1_PRIVATE_KEY: {
    name: 'NODE1_PRIVATE_KEY',
    value: process.env.NODE1_PRIVATE_KEY,
    required: false
  },
  NODE2_PRIVATE_KEY: {
    name: 'NODE2_PRIVATE_KEY',
    value: process.env.NODE2_PRIVATE_KEY,
    required: false
  },
  RPCS: { name: 'RPCS', value: process.env.RPCS, required: false },
  INDEXER_NETWORKS: {
    name: 'INDEXER_NETWORKS',
    value: process.env.INDEXER_NETWORKS,
    required: false
  },
  // sqlite (default), postgresql or elasticsearch; URL, username and password are for the
  // last two only
  DB_TYPE: { name: 'DB_TYPE', value: process.env.DB_TYPE, required: false },
  DB_URL: { name: 'DB_URL', value: process.env.DB_URL, required: false },
  DB_USERNAME: { name: 'DB_USERNAME', value: process.env.DB_USERNAME, required: false },
  DB_PASSWORD: { name: 'DB_PASSWORD', value: process.env.DB_PASSWORD, required: false },
  // these 2 bellow will change in the future (not required, just remove functionality)
  IPFS_GATEWAY: {
    name: 'IPFS_GATEWAY',
    value: process.env.IPFS_GATEWAY,
    required: false
  },
  ARWEAVE_GATEWAY: {
    name: 'ARWEAVE_GATEWAY',
    value: process.env.ARWEAVE_GATEWAY,
    required: false
  },
  LOAD_INITIAL_DDOS: {
    name: 'LOAD_INITIAL_DDOS',
    value: process.env.LOAD_INITIAL_DDOS,
    required: false
  },
  FEE_TOKENS: { name: 'FEE_TOKENS', value: process.env.FEE_TOKENS, required: false },
  FEE_AMOUNT: { name: 'FEE_AMOUNT', value: process.env.FEE_AMOUNT, required: false },
  ADDRESS_FILE: {
    name: 'ADDRESS_FILE',
    value: process.env.ADDRESS_FILE,
    required: false
  },
  // p2p specific - all of them, generated from ENV_TO_CONFIG_MAPPING (see above)
  ...P2P_ENVIRONMENT_VARIABLES,
  // node specific
  NODE_ENV: { name: 'NODE_ENV', value: process.env.NODE_ENV, required: false },
  AUTHORIZED_DECRYPTERS: {
    name: 'AUTHORIZED_DECRYPTERS',
    value: process.env.AUTHORIZED_DECRYPTERS,
    required: false
  },
  AUTHORIZED_DECRYPTERS_LIST: {
    name: 'AUTHORIZED_DECRYPTERS_LIST',
    value: process.env.AUTHORIZED_DECRYPTERS_LIST,
    required: false
  },
  OPERATOR_SERVICE_URL: {
    name: 'OPERATOR_SERVICE_URL',
    value: process.env.OPERATOR_SERVICE_URL,
    required: false // without provider we don't have it
  },
  INTERFACES: {
    name: 'INTERFACES',
    value: process.env.INTERFACES,
    required: false // without a value set, its both p2p2 and http
  },
  ALLOWED_VALIDATORS: {
    name: 'ALLOWED_VALIDATORS',
    value: process.env.ALLOWED_VALIDATORS,
    required: false
  },
  ALLOWED_VALIDATORS_LIST: {
    name: 'ALLOWED_VALIDATORS_LIST',
    value: process.env.ALLOWED_VALIDATORS_LIST,
    required: false
  },
  INDEXER_INTERVAL: {
    name: 'INDEXER_INTERVAL',
    value: process.env.INDEXER_INTERVAL,
    required: false // without a value set, it defaults to 30 secs
  },
  LOG_RETENTION_TIME: {
    // DB logs only: max age in ms (default 30 days)
    name: 'LOG_RETENTION_TIME',
    value: process.env.LOG_RETENTION_TIME,
    required: false
  },
  ALLOWED_ADMINS: {
    name: 'ALLOWED_ADMINS',
    value: process.env.ALLOWED_ADMINS,
    required: false
  },
  MAINTENANCE_MODE: {
    // boot the node directly into maintenance (drain) mode. "true" enables it; the value is
    // written through to the config DB and is STICKY across restarts — returning to
    // normal service requires an explicit `setMaintenance { enabled: false }` admin command
    // AND unsetting this env before the next restart.
    name: 'MAINTENANCE_MODE',
    value: process.env.MAINTENANCE_MODE,
    required: false
  },
  ALLOWED_ADMINS_LIST: {
    name: 'ALLOWED_ADMINS_LIST',
    value: process.env.ALLOWED_ADMINS_LIST,
    required: false
  },
  SUBSIDY_PROVIDERS: {
    // per-chain map of Subsidy Provider contract addresses passed to the escrow at claim time
    name: 'SUBSIDY_PROVIDERS',
    value: process.env.SUBSIDY_PROVIDERS,
    required: false
  },
  SUBSIDY_PROVIDER_FILTER: {
    // when ON, a user-supplied subsidy-provider list may only contain addresses already present
    // in this node's SUBSIDY_PROVIDERS whitelist for the request chain; anything else is rejected
    name: 'SUBSIDY_PROVIDER_FILTER',
    value: process.env.SUBSIDY_PROVIDER_FILTER,
    required: false
  },
  SUBSIDY_PROVIDER_ALLOWED_IMAGES: {
    // optional map `{ "<subsidyContractAddr>": ["image:tag", "image@sha256:.."] }` restricting a
    // subsidy contract to specific docker images run with no custom entrypoint/cmd; unset/`{}`
    // means no gating (see docs/subsidyProviders.md)
    name: 'SUBSIDY_PROVIDER_ALLOWED_IMAGES',
    value: process.env.SUBSIDY_PROVIDER_ALLOWED_IMAGES,
    required: false
  },
  MAX_DISCOVERED_SUBSIDY_PROVIDERS: {
    // optional positive integer; cap on runtime-discovered subsidy-provider addresses retained
    // per chain (default 1024). Config/address-book providers are not counted. See
    // getSubsidyAddressesForChain / addDiscoveredSubsidyProvider.
    name: 'MAX_DISCOVERED_SUBSIDY_PROVIDERS',
    value: process.env.MAX_DISCOVERED_SUBSIDY_PROVIDERS,
    required: false
  },
  SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE: {
    // optional positive integer; number of addresses per subsidy eth_getLogs request (default
    // 500). Tune to your RPC provider's address-filter limit. See retrieveSubsidyChunkEvents.
    name: 'SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE',
    value: process.env.SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE,
    required: false
  },
  ASSET_PURGATORY_URL: {
    name: 'ASSET_PURGATORY_URL',
    value: process.env.ASSET_PURGATORY_URL,
    required: false
  },
  ACCOUNT_PURGATORY_URL: {
    name: 'ACCOUNT_PURGATORY_URL',
    value: process.env.ACCOUNT_PURGATORY_URL,
    required: false
  },
  MAX_REQ_PER_MINUTE: {
    // rate limit per minute (MAX requests per minute for a given IP or peer ID)
    name: 'MAX_REQ_PER_MINUTE',
    value: process.env.MAX_REQ_PER_MINUTE,
    required: false
  },
  MAX_CONNECTIONS_PER_MINUTE: {
    // rate connections limit per minute (MAX requests per minute that the node will process)
    name: 'MAX_CONNECTIONS_PER_MINUTE',
    value: process.env.MAX_CONNECTIONS_PER_MINUTE,
    required: false
  },
  TRUST_PROXY: {
    // Express "trust proxy" setting controlling how the client IP is derived from
    // X-Forwarded-For. Default off (ignore the header, use the socket peer). Set to the
    // number of trusted proxy hops, 'loopback', or a comma-separated list of trusted
    // IPs/CIDRs when the node runs behind a reverse proxy. See docs/env.md.
    name: 'TRUST_PROXY',
    value: process.env.TRUST_PROXY,
    required: false
  },
  RATE_DENY_LIST: {
    // rate limit / deny list (peers and ips)
    name: 'RATE_DENY_LIST',
    value: process.env.RATE_DENY_LIST,
    required: false
  },
  MAX_CHECKSUM_LENGTH: {
    // c2d, maximum length for a file if checksum is required.
    name: 'MAX_CHECKSUM_LENGTH',
    value: process.env.MAX_CHECKSUM_LENGTH,
    required: false
  },
  LOG_LEVEL: {
    // console and DB log level (if not specified, "debug" for "development" and "info" otherwise)
    name: 'LOG_LEVEL',
    value: process.env.LOG_LEVEL,
    required: false
  },
  LOG_CONSOLE: {
    // log to console output? default true; "false" is ignored if there is no other output
    name: 'LOG_CONSOLE',
    value: process.env.LOG_CONSOLE,
    required: false
  },
  LOG_FILES: {
    // log to daily rotating files? default true unless LOG_DB=true. "false" disables all
    // disk logging (including the exceptions file and the fallback when the log DB is down)
    name: 'LOG_FILES',
    value: process.env.LOG_FILES,
    required: false
  },
  LOG_FILES_LEVEL: {
    // log files level, default "info"
    name: 'LOG_FILES_LEVEL',
    value: process.env.LOG_FILES_LEVEL,
    required: false
  },
  LOG_FILES_RETENTION_DAYS: {
    // days to keep log files, default 30
    name: 'LOG_FILES_RETENTION_DAYS',
    value: process.env.LOG_FILES_RETENTION_DAYS,
    required: false
  },
  LOG_FILES_MAX_SIZE: {
    // max size of a module's daily file before it splits (.1, .2...), e.g. 500k, 20m, 1g. default 20m
    name: 'LOG_FILES_MAX_SIZE',
    value: process.env.LOG_FILES_MAX_SIZE,
    required: false
  },
  LOG_FILES_DIR: {
    // log files directory, default "logs" (relative to the working directory)
    name: 'LOG_FILES_DIR',
    value: process.env.LOG_FILES_DIR,
    required: false
  },
  LOG_DB: {
    // log to the DB? default false. falls back to files when the
    // log DB is not available
    name: 'LOG_DB',
    value: process.env.LOG_DB,
    required: false
  },
  UNSAFE_URLS: {
    name: 'UNSAFE_URLS',
    value: process.env.UNSAFE_URLS,
    required: false
  },
  ALLOWED_PRIVATE_URL_RANGES: {
    // CIDRs / IPs that caller-supplied URLs may point at although they are private
    name: 'ALLOWED_PRIVATE_URL_RANGES',
    value: process.env.ALLOWED_PRIVATE_URL_RANGES,
    required: false
  },
  ALLOWED_DOCKER_REGISTRIES: {
    // ON-18: opt-in allow-list of Docker registry hosts (JSON array). Empty = any registry.
    name: 'ALLOWED_DOCKER_REGISTRIES',
    value: process.env.ALLOWED_DOCKER_REGISTRIES,
    required: false
  },
  C2D_BUCKET_SECCOMP_GUARD: {
    // When true, compute/service containers get a seccomp profile denying the project-id/flag
    // ioctls, so an rw-bucket workload cannot escape or forge its per-bucket kernel disk quota.
    // Defaults ON whenever HARD per-bucket quotas are in effect (quota runtime available AND a
    // positive PERSISTENT_STORAGE_MAX_BUCKET_SIZE) — independent of PERSISTENT_STORAGE_QUOTA_ENFORCED;
    // set to false to opt out.
    name: 'C2D_BUCKET_SECCOMP_GUARD',
    value: process.env.C2D_BUCKET_SECCOMP_GUARD,
    required: false
  },
  C2D_SECCOMP_BASE_PROFILE_PATH: {
    // Optional operator-supplied ALLOW-default seccomp profile whose rules are merged into the
    // guard profile. A deny-default base (e.g. Docker's default profile) cannot be layered and is
    // ignored with a warning — see components/c2d/seccomp.ts.
    name: 'C2D_SECCOMP_BASE_PROFILE_PATH',
    value: process.env.C2D_SECCOMP_BASE_PROFILE_PATH,
    required: false
  },
  C2D_SECCOMP_FILE_SETATTR_SUPPORTED: {
    // Operator assertion that the container runtime's libseccomp resolves file_setattr(2)
    // (>= 2.6.1, confirm with `runc --version`). On a Linux >= 6.17 host the quota guard denies
    // file_setattr by name; an older libseccomp silently skips that deny, so without this assertion
    // the node REFUSES read-write bucket mounts (which could otherwise escape their quota). Moot on
    // kernels < 6.17 (the syscall does not exist). See components/c2d/seccomp.ts.
    name: 'C2D_SECCOMP_FILE_SETATTR_SUPPORTED',
    value: process.env.C2D_SECCOMP_FILE_SETATTR_SUPPORTED,
    required: false
  },
  C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET: {
    // Operator assertion that an environment's OWN seccomp= SecurityOpt (C2D advanced config)
    // itself denies the project-id ioctls and file_setattr(2). When an environment supplies its own
    // seccomp=, the node cannot layer its bucket-quota guard on top (two profiles conflict), so by
    // default it REFUSES a job/service that mounts a writable bucket on that environment — an
    // unguarded rw mount could escape its per-bucket kernel quota. Set true to assert the operator's
    // profile already provides that protection and allow such mounts. Only relevant when hard
    // per-bucket quotas are in effect. See components/c2d/seccomp.ts and docs/persistentStorage.md.
    name: 'C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET',
    value: process.env.C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET,
    required: false
  },
  ALLOWED_DOCKER_REGISTRY_REALMS: {
    // ON-18: opt-in extra token-realm hosts trusted to receive registry credentials (JSON
    // array). Separate from ALLOWED_DOCKER_REGISTRIES so trusting a realm never enables the
    // registry allow-list. Built-in realms (Docker Hub, GitLab) are always trusted.
    name: 'ALLOWED_DOCKER_REGISTRY_REALMS',
    value: process.env.ALLOWED_DOCKER_REGISTRY_REALMS,
    required: false
  },
  FILEINFO_ALLOWED_HEADERS: {
    // ON-07: JSON array of extra request-header names allowed through to the upstream when a
    // caller supplies `file.headers` on the raw-`file` fileInfo path (the only path whose caller
    // headers are treated as untrusted and filtered). Extends the default allow-list (accept,
    // accept-encoding, range, content-type); everything else (authorization, cookie, x-* keys) is
    // dropped. DDO-sourced headers (download / compute / did+serviceId) are trusted, not filtered.
    name: 'FILEINFO_ALLOWED_HEADERS',
    value: process.env.FILEINFO_ALLOWED_HEADERS,
    required: false
  },
  FILEINFO_MAX_REQ_PER_MINUTE: {
    // ON-07: dedicated, stricter per-caller rate limit for the raw-`file` fileInfo path
    // (separate bucket from MAX_REQ_PER_MINUTE). 0 or unset = disabled.
    name: 'FILEINFO_MAX_REQ_PER_MINUTE',
    value: process.env.FILEINFO_MAX_REQ_PER_MINUTE,
    required: false
  },
  DB_INIT_MAX_ATTEMPTS: {
    name: 'DB_INIT_MAX_ATTEMPTS',
    value: process.env.DB_INIT_MAX_ATTEMPTS,
    required: false
  },
  DB_INIT_RETRY_DELAY: {
    name: 'DB_INIT_RETRY_DELAY',
    value: process.env.DB_INIT_RETRY_DELAY,
    required: false
  },
  DB_INIT_MAX_RETRY_DELAY: {
    name: 'DB_INIT_MAX_RETRY_DELAY',
    value: process.env.DB_INIT_MAX_RETRY_DELAY,
    required: false
  },
  CRON_DELETE_DB_LOGS: {
    name: 'CRON_DELETE_DB_LOGS',
    value: process.env.CRON_DELETE_DB_LOGS,
    required: false
  },
  CRON_CLEANUP_C2D_STORAGE: {
    name: 'CRON_CLEANUP_C2D_STORAGE',
    value: process.env.CRON_CLEANUP_C2D_STORAGE,
    required: false
  },
  // Cron expression for the expired paid-bucket deletion sweep (default every 10 min).
  CRON_CLEANUP_EXPIRED_BUCKETS: {
    name: 'CRON_CLEANUP_EXPIRED_BUCKETS',
    value: process.env.CRON_CLEANUP_EXPIRED_BUCKETS,
    required: false
  },
  DOCKER_COMPUTE_ENVIRONMENTS: {
    name: 'DOCKER_COMPUTE_ENVIRONMENTS',
    value: process.env.DOCKER_COMPUTE_ENVIRONMENTS,
    required: false
  },
  C2D_METRICS_INTERVAL_SECONDS: {
    name: 'C2D_METRICS_INTERVAL_SECONDS',
    value: process.env.C2D_METRICS_INTERVAL_SECONDS,
    required: false
  },
  GPU_METRICS: {
    name: 'GPU_METRICS',
    value: process.env.GPU_METRICS,
    required: false
  },
  DISK_HARD_CAP: {
    // C2D disk hard-cap operator escape hatch (false/0/off/no ⇒ monitor-only). Read from the
    // process environment at startup, so CHANGING IT REQUIRES RESTARTING THE NODE — the periodic
    // re-probe in compute_engine_docker.ts reacts to HOST capability changes (quotas added or
    // removed), not to an edited env var. See docs/diskQuota.md.
    name: 'DISK_HARD_CAP',
    value: process.env.DISK_HARD_CAP,
    required: false
  },
  OTEL_EXPORTER_OTLP_ENDPOINT: {
    name: 'OTEL_EXPORTER_OTLP_ENDPOINT',
    value: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    required: false
  },
  OTEL_EXPORTER_OTLP_HEADERS: {
    name: 'OTEL_EXPORTER_OTLP_HEADERS',
    value: process.env.OTEL_EXPORTER_OTLP_HEADERS,
    required: false
  },
  OTEL_METRIC_EXPORT_INTERVAL: {
    name: 'OTEL_METRIC_EXPORT_INTERVAL',
    value: process.env.OTEL_METRIC_EXPORT_INTERVAL,
    required: false
  },
  OTEL_SERVICE_NAME: {
    name: 'OTEL_SERVICE_NAME',
    value: process.env.OTEL_SERVICE_NAME,
    required: false
  },
  DEPLOYMENT_ENVIRONMENT: {
    name: 'DEPLOYMENT_ENVIRONMENT',
    value: process.env.DEPLOYMENT_ENVIRONMENT,
    required: false
  },
  TELEMETRY_ENABLED: {
    name: 'TELEMETRY_ENABLED',
    value: process.env.TELEMETRY_ENABLED,
    required: false
  },
  OCEAN_NETWORK_LABEL: {
    name: 'OCEAN_NETWORK_LABEL',
    value: process.env.OCEAN_NETWORK_LABEL,
    required: false
  },
  SERVICE_TEMPLATES_PATH: {
    name: 'SERVICE_TEMPLATES_PATH',
    value: process.env.SERVICE_TEMPLATES_PATH,
    required: false
  },
  SERVICE_HF_MIRROR_URL: {
    name: 'SERVICE_HF_MIRROR_URL',
    value: process.env.SERVICE_HF_MIRROR_URL,
    required: false
  },
  SERVICE_HF_CLIENT_PATCH: {
    name: 'SERVICE_HF_CLIENT_PATCH',
    value: process.env.SERVICE_HF_CLIENT_PATCH,
    required: false
  },
  PASS_CONTAINER_ENVS: {
    name: 'PASS_CONTAINER_ENVS',
    value: process.env.PASS_CONTAINER_ENVS,
    required: false
  },
  DOCKER_REGISTRY_AUTHS: {
    name: 'DOCKER_REGISTRY_AUTHS',
    value: process.env.DOCKER_REGISTRY_AUTHS,
    required: false
  },
  DOCKER_SOCKET_PATH: {
    name: 'DOCKER_SOCKET_PATH',
    value: process.env.DOCKER_SOCKET_PATH,
    required: false
  },
  DOCKER_PROTOCOL: {
    name: 'DOCKER_PROTOCOL',
    value: process.env.DOCKER_PROTOCOL,
    required: false
  },
  DOCKER_HOST: {
    name: 'DOCKER_HOST',
    value: process.env.DOCKER_HOST,
    required: false
  },
  DOCKER_PORT: {
    name: 'DOCKER_PORT',
    value: process.env.DOCKER_PORT,
    required: false
  },
  DOCKER_CA_PATH: {
    name: 'DOCKER_CA_PATH',
    value: process.env.DOCKER_CA_PATH,
    required: false
  },
  DOCKER_CERT_PATH: {
    name: 'DOCKER_CERT_PATH',
    value: process.env.DOCKER_CERT_PATH,
    required: false
  },
  DOCKER_KEY_PATH: {
    name: 'DOCKER_KEY_PATH',
    value: process.env.DOCKER_KEY_PATH,
    required: false
  },
  IS_BOOTSTRAP: {
    name: 'IS_BOOTSTRAP',
    value: process.env.IS_BOOTSTRAP,
    required: false
  },
  IS_ENTERPRISE: {
    name: 'IS_ENTERPRISE',
    value: process.env.IS_ENTERPRISE,
    required: false
  },
  ESCROW_EMPTY_TX: {
    name: 'ESCROW_EMPTY_TX',
    value: process.env.ESCROW_EMPTY_TX,
    required: false
  },
  AUTHORIZED_PUBLISHERS: {
    name: 'AUTHORIZED_PUBLISHERS',
    value: process.env.AUTHORIZED_PUBLISHERS,
    required: false
  },
  AUTHORIZED_PUBLISHERS_LIST: {
    name: 'AUTHORIZED_PUBLISHERS_LIST',
    value: process.env.AUTHORIZED_PUBLISHERS_LIST,
    required: false
  },
  POLICY_SERVER_URL: {
    name: 'POLICY_SERVER_URL',
    value: process.env.POLICY_SERVER_URL,
    required: false
  },
  NODE_OWNER_INFO: {
    name: 'NODE_OWNER_INFO',
    value: process.env.NODE_OWNER_INFO,
    required: false
  },
  VALIDATE_UNSIGNED_DDO: {
    name: 'VALIDATE_UNSIGNED_DDO',
    value: process.env.VALIDATE_UNSIGNED_DDO,
    required: false
  },
  HTTP_CERT_PATH: {
    name: 'HTTP_CERT_PATH',
    value: process.env.HTTP_CERT_PATH,
    required: false
  },
  HTTP_KEY_PATH: {
    name: 'HTTP_KEY_PATH',
    value: process.env.HTTP_KEY_PATH,
    required: false
  },
  PERSISTENT_STORAGE: {
    name: 'PERSISTENT_STORAGE',
    value: process.env.PERSISTENT_STORAGE,
    required: false
  },
  PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING: {
    name: 'PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING',
    value: process.env.PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING,
    required: false
  },
  PERSISTENT_STORAGE_QUOTA_ENFORCED: {
    name: 'PERSISTENT_STORAGE_QUOTA_ENFORCED',
    value: process.env.PERSISTENT_STORAGE_QUOTA_ENFORCED,
    required: false
  },
  PERSISTENT_STORAGE_MAX_BUCKET_SIZE: {
    name: 'PERSISTENT_STORAGE_MAX_BUCKET_SIZE',
    value: process.env.PERSISTENT_STORAGE_MAX_BUCKET_SIZE,
    required: false
  },
  C2D_DOWNLOAD_TIMEOUT: {
    name: 'C2D_DOWNLOAD_TIMEOUT',
    value: process.env.C2D_DOWNLOAD_TIMEOUT,
    required: false
  },
  NODE_METRICS_HISTORY_ENABLED: {
    name: 'NODE_METRICS_HISTORY_ENABLED',
    value: process.env.NODE_METRICS_HISTORY_ENABLED,
    required: false
  },
  NODE_METRICS_SAMPLE_CRON: {
    name: 'NODE_METRICS_SAMPLE_CRON',
    value: process.env.NODE_METRICS_SAMPLE_CRON,
    required: false
  },
  NODE_METRICS_RETENTION_DAYS: {
    name: 'NODE_METRICS_RETENTION_DAYS',
    value: process.env.NODE_METRICS_RETENTION_DAYS,
    required: false
  },
  INSTANCE_ID: {
    name: 'INSTANCE_ID',
    value: process.env.INSTANCE_ID,
    required: false
  },
  // Scoped auth tokens (plan §8)
  MAX_TOKEN_LIFETIME: {
    // hard cap on auth-token lifetime in SECONDS (default 86400 = 24h). No infinite tokens.
    name: 'MAX_TOKEN_LIFETIME',
    value: process.env.MAX_TOKEN_LIFETIME,
    required: false
  },
  TOKEN_REVOCATION_FALLBACK: {
    // 'closed' | 'cache' | 'open' — behaviour when a foreign token's issuer is unreachable.
    name: 'TOKEN_REVOCATION_FALLBACK',
    value: process.env.TOKEN_REVOCATION_FALLBACK,
    required: false
  },
  TOKEN_SOFTFAIL_GRACE: {
    // seconds; soft-fail grace window, consulted only in 'cache' mode. 0 = fail-closed.
    name: 'TOKEN_SOFTFAIL_GRACE',
    value: process.env.TOKEN_SOFTFAIL_GRACE,
    required: false
  },
  TOKEN_REVALIDATE_INTERVAL: {
    // seconds; how long a positive revocation verdict suppresses re-dialing. 0 = every request.
    name: 'TOKEN_REVALIDATE_INTERVAL',
    value: process.env.TOKEN_REVALIDATE_INTERVAL,
    required: false
  },
  ALLOW_CROSS_NODE_TOKENS: {
    // lever B master switch (default false): honor FOREIGN (other-issuer) tokens at all.
    name: 'ALLOW_CROSS_NODE_TOKENS',
    value: process.env.ALLOW_CROSS_NODE_TOKENS,
    required: false
  },
  TRUSTED_TOKEN_ISSUERS: {
    // JSON array of issuer peerIds; federation allowlist. Required non-empty if cross-node is on.
    name: 'TRUSTED_TOKEN_ISSUERS',
    value: process.env.TRUSTED_TOKEN_ISSUERS,
    required: false
  },
  STATUS_CHALLENGE_RATE_LIMIT: {
    // OJ-03: req/min/caller for the status challenge-signing path (separate bucket). 0 = disabled.
    name: 'STATUS_CHALLENGE_RATE_LIMIT',
    value: process.env.STATUS_CHALLENGE_RATE_LIMIT,
    required: false
  }
}
export const CONNECTION_HISTORY_DELETE_THRESHOLD = 300
// 1 minute
export const CONNECTIONS_RATE_INTERVAL = 60 * 1000
// page size for the client-side escrow range scan
export const ESCROW_SCAN_PAGE_SIZE = 250

// Upper bound on how many escrow rows the handler will scan from the store when a client-side
// (BigInt) range filter is active. Keeps deep pagination bounded; beyond this the result is
// whatever matched within the scanned window.
export const MAX_ESCROW_CLIENT_SCAN = 2000

// When a NEW subsidy provider is discovered mid-crawl (from an escrow `provider` field), the
// forward subsidy query for the range that revealed it has already run WITHOUT it — so subsidy
// events that provider emitted in the same tx (or shortly before) are not caught by the forward
// crawl. On first discovery we run a one-shot, BOUNDED backfill of that provider's own events over
// the last this-many blocks up to the discovery block. Bounded so discovery can never trigger an
// unbounded historical rescan; a full-history reindex of a provider is a separate operation.
export const SUBSIDY_BACKFILL_LOOKBACK_BLOCKS = 5000

// Default cap on how many runtime-DISCOVERED subsidy-provider addresses are retained per chain
// (config + address-book providers are never counted — see getSubsidyAddressesForChain). The cap
// bounds the discovered contribution to the subsidy getLogs `address` array; override with the
// MAX_DISCOVERED_SUBSIDY_PROVIDERS env var. Since the getLogs call is now address-batched
// (SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE), this is a memory/sanity bound, not an RPC-filter bound.
export const DEFAULT_MAX_DISCOVERED_SUBSIDY_PROVIDERS_PER_CHAIN = 1024

// Default number of addresses per subsidy getLogs request. The combined provider set (config +
// address book + discovered) is split into batches of this size, each fetched with its own
// `eth_getLogs`, so the set can grow past any single RPC's address-filter limit. Override with the
// SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE env var; tune it to your RPC provider's documented limit.
export const DEFAULT_SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE = 500

// Parse a positive-integer env var, falling back to `fallback` when unset, empty, non-numeric,
// zero or negative. Shared by the two subsidy tunables above so a bad value can never make the
// cap/batch non-positive (which would drop every address or loop forever).
export function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === null || raw === '') return fallback
  const parsed = parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function getMaxDiscoveredSubsidyProvidersPerChain(): number {
  return positiveIntEnv(
    'MAX_DISCOVERED_SUBSIDY_PROVIDERS',
    DEFAULT_MAX_DISCOVERED_SUBSIDY_PROVIDERS_PER_CHAIN
  )
}

export function getSubsidyGetLogsAddressBatchSize(): number {
  return positiveIntEnv(
    'SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE',
    DEFAULT_SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE
  )
}

// Sentinel recorded in place of a real tx hash (lockTx/claimTx) when the escrow amount is 0 and
// the node is configured to skip the on-chain transaction (ESCROW_EMPTY_TX off — the default).
// A zero-value lock/claim moves nothing on chain, so sending it only burns the node's gas; we
// short-circuit and store this string instead. It can never collide with a real 66-char `0x…`
// transaction hash. Toggle the real on-chain behaviour back on with ESCROW_EMPTY_TX=true.
export const ZERO_PAYMENT_TX = '0xempty'
export const isZeroPaymentTx = (tx: string | null | undefined): boolean =>
  tx === ZERO_PAYMENT_TX
export const DDO_IDENTIFIER_PREFIX = 'did:op:'
// global ocean node API services path
export const SERVICES_API_BASE_PATH = '/api/services'
// DDO routes: resolve, state, validate
export const DDO_API_BASE_PATH = '/api/ddo'
// the DDO, order and tag search: the path of the `query` command
export const QUERY_API_PATH = '/api/query'
