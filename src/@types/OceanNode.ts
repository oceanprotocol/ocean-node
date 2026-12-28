import { Stream } from 'stream'
import { RPCS } from './blockchain'
import { C2DClusterInfo, C2DDockerConfig } from './C2D/C2D'
import { FeeStrategy } from './Fees'
import type { DdoSchema } from '../components/database/index.js'
import { KeyProviderType } from './KeyManager'
import type {
  PersistentStorageConfig,
  PersistentStoragePricing
} from './PersistentStorage.js'
import type { AccessList } from './AccessList'

export const DATABASE_TYPES = ['sqlite', 'postgresql', 'elasticsearch'] as const
export type DatabaseType = (typeof DATABASE_TYPES)[number]

// url, username and password are set for postgresql and elasticsearch only
export interface OceanNodeDBConfig {
  dbType: DatabaseType
  url?: string
  username?: string
  password?: string
}

// deny list of peer ids and ips (for rate limiting purposes)
export interface DenyList {
  peers: string[]
  ips: string[]
}

export interface OceanNodeKeys {
  peerId: any
  publicKey: any
  privateKey: any
  ethAddress: string
  type?: KeyProviderType
  // Raw private key config (when type is 'raw')
  // GCP KMS config (when type is 'gcp-kms')
  gcpKmsConfig?: {
    projectId: string
    location: string
    keyRing: string
    keyName: string
    keyVersion?: string
  }
}
/* eslint-disable no-unused-vars */
export enum dhtFilterMethod {
  filterPrivate = 'filterPrivate', // default, remove all private addresses from DHT
  filterPublic = 'filterPublic', // remove all public addresses from DHT
  filterNone = 'filterNone' // do not remove all any addresses from DHT
}
export interface OceanNodeP2PConfig {
  bootstrapNodes: string[]
  bootstrapTimeout: number
  bootstrapTagName: string
  bootstrapTagValue: number
  bootstrapTTL: number
  enableIPV4: boolean
  enableIPV6: boolean
  ipV4BindAddress: string | null
  ipV4BindTcpPort: number | null
  ipV4BindWsPort: number | null
  ipV4BindWssPort: number | null
  ipV6BindAddress: string | null
  ipV6BindTcpPort: number | null
  ipV6BindWsPort: number | null
  dhtMaxInboundStreams: number
  dhtMaxOutboundStreams: number
  dhtFilter: dhtFilterMethod
  // When true, pass `clientMode: false` to kad-dht so this node is always a DHT server.
  // Left false, `clientMode` is omitted entirely so kad-dht registers its own auto-switch
  // listener and promotes/demotes based on whether this node currently has a public address.
  dhtForceServer: boolean
  mDNSInterval: number
  connectionsMaxParallelDials: number
  connectionsDialTimeout: number
  // libp2p's own default (`MAX_DIAL_QUEUE_LENGTH`) is 500; ocean-node did not expose it before.
  maxDialQueueLength: number
  announceAddresses: string[]
  filterAnnouncedAddresses: string[]
  autoNat: boolean
  upnp: boolean
  enableCircuitRelayServer: boolean
  enableCircuitRelayClient: boolean
  circuitRelays: number
  announcePrivateIp: boolean
  minConnections: number
  maxConnections: number
  autoDialPeerRetryThreshold: number
  autoDialConcurrency: number
  maxPeerAddrsToDial: number
  autoDialInterval: number
  enableNetworkStats: boolean
  // timeout / attempt budgets. These mirror the keys `OceanNodeP2PConfigSchema` already
  // declares (and `ENV_TO_CONFIG_MAPPING` already maps), so a config built by the schema always
  // carries them - they are `optional` here only so a hand-built config object (tests, fixtures)
  // stays assignable.
  //
  // Known seam: `src/components/P2P/timeouts.ts` still reads the `P2P_*` environment variables
  // directly rather than these fields, so a value set only in `config.json` reaches the
  // validated config and not the consuming code. Declaring the fields here is the type half of
  // closing that seam; the getter half belongs to `timeouts.ts`. The schema no longer blocks
  // that move - `OceanNodeP2PConfigSchema` now runs every one of these keys through the same
  // coercion rule the getters use, so a blank or malformed value falls back to the documented
  // default instead of becoming an instantly-expired `0`. What is still missing is a way for a
  // synchronous getter to reach an asynchronously-built config.
  findPeerTimeout?: number
  findProvidersTimeout?: number
  streamIdleTimeout?: number
  streamBodyTimeout?: number
  sendToResolveTimeout?: number
  sendToDialTimeout?: number
  sendToStreamTimeout?: number
  sendToTotalTimeout?: number
  sendToMaxAttempts?: number
  advertiseTimeout?: number
  peerStoreGetTimeout?: number
  discoveryDialTimeout?: number
  commandMaxInboundStreams?: number
  findDdoTimeout?: number
  findDdoProviderTimeout?: number
  ddoNotFoundCacheTimeout?: number
  resolveCacheTimeout?: number
  resolveNegativeCacheTimeout?: number
  sendToMaxConcurrency?: number
  readyMinRoutingPeers?: number
  initialQuerySelfTimeout?: number
  peerStoreMaxAddressAge?: number
  peerStoreMaxPeerAge?: number
}

export interface OceanNodeDockerConfig {
  socketPath?: string
  protocol?: string
  host?: string
  port?: number
  caPath?: string
  certPath?: string
  keyPath?: string
}

export interface AccessListContract {
  [chainId: string]: string[]
}

export interface dockerRegistryAuth {
  username?: string
  password?: string
  auth?: string
}
export interface dockerRegistrysAuth {
  [registry: string]: dockerRegistryAuth
}

export interface OceanNodeConfig {
  dockerComputeEnvironments: C2DDockerConfig[]
  serviceTemplatesPath?: string // folder of *.json service templates; defaults to 'databases/serviceTemplates/'
  // Service-on-Demand Hugging Face mirror (docs/services.md). serviceHfMirrorUrl is undefined
  // when unset or invalid; serviceHfClientPatch undefined means "on when a mirror is set".
  serviceHfMirrorUrl?: string
  serviceHfClientPatch?: boolean
  // Node-owner env vars injected into every spawned container (C2D + services). Parsed from
  // PASS_CONTAINER_ENVS; always a (possibly empty) map after config load. See containerEnvs.ts.
  passContainerEnvs: Record<string, string>
  dockerRegistrysAuth: dockerRegistrysAuth
  authorizedDecrypters: string[]
  authorizedDecryptersList: AccessListContract | null
  allowedValidators: string[]
  allowedValidatorsList: AccessListContract | null
  authorizedPublishers: string[]
  authorizedPublishersList: AccessListContract | null
  keys: OceanNodeKeys
  hasP2P: boolean
  p2pConfig: OceanNodeP2PConfig | null
  hasIndexer: boolean
  hasHttp: boolean
  dbConfig: OceanNodeDBConfig
  // startup database-init retry: attempts, initial backoff (ms) and backoff ceiling (ms)
  dbInitMaxAttempts: number
  dbInitRetryDelay: number
  dbInitMaxRetryDelay: number
  httpPort: number
  feeStrategy: FeeStrategy
  ipfsGateway?: string | null
  arweaveGateway?: string | null
  supportedNetworks?: RPCS
  claimDurationTimeout: number
  // When false (default), zero-amount escrow lock/claim skips the on-chain tx and records the
  // `0xempty` sentinel; true submits the real zero-value transaction on-chain. (ESCROW_EMPTY_TX)
  escrowEmptyTx: boolean
  indexingNetworks?: RPCS
  c2dClusters: C2DClusterInfo[]
  accountPurgatoryUrl: string | null
  assetPurgatoryUrl: string | null
  allowedAdmins?: string[]
  allowedAdminsList?: AccessListContract | null
  // per-chain map of Subsidy Provider contract addresses passed to the escrow at claim time
  subsidyProviders?: AccessListContract | null
  // when ON, a user-supplied subsidy-provider list may only contain addresses already present in
  // `subsidyProviders` for the request chain; otherwise the request is rejected. Default false.
  subsidyProviderFilter?: boolean
  // optional map `{ "<subsidyContractAddr>": ["image:tag", "image@sha256:.."] }` restricting a
  // subsidy address to specific docker images run with no custom entrypoint/cmd. null/absent or
  // `{}` → no gating; populated → the gate filters the effective subsidy list per address.
  subsidyProviderAllowedImages?: Record<string, string[]> | null
  codeHash?: string
  rateLimit?: number // per request ip or peer
  maxConnections?: number // global, regardless of client address(es)
  // Express `trust proxy` value: false (default, ignore X-Forwarded-For), a hop count,
  // 'loopback'/'linklocal'/'uniquelocal', or a comma-separated list of trusted IPs/CIDRs.
  trustProxy?: boolean | number | string
  denyList?: DenyList
  unsafeURLs?: string[]
  // CIDRs / IPs exempt from the private-address block on caller-supplied URLs
  allowedPrivateUrlRanges?: string[]
  // ON-18: opt-in Docker registry host allow-list. Empty = any registry allowed.
  allowedDockerRegistries?: string[]
  // ON-18: extra token-realm hosts trusted to receive registry credentials, kept separate from
  // allowedDockerRegistries. Built-in realms (Docker Hub, GitLab) are always trusted.
  allowedDockerRegistryRealms?: string[]
  // Bucket-quota seccomp guard (see components/c2d/seccomp.ts). When truthy — or by default
  // whenever HARD per-bucket quotas are in effect (the quota runtime is available AND
  // maxBucketSizeBytes > 0, independent of quotaEnforced) and this is not explicitly false — a
  // compute/service container THAT MOUNTS A WRITABLE BUCKET (rw buckets[] entry or an
  // outputBucketId) gets a seccomp profile denying the ioctls a workload could use to re-tag a
  // file's project id (escape / forge a per-bucket kernel disk quota). Not applied to containers
  // without an rw bucket mount. Env arrives as a string.
  c2dBucketSeccompGuard?: boolean | string
  // Optional path to an operator's own ALLOW-default seccomp profile whose rules are merged into
  // the guard profile (unconditional allows for the denied syscalls are stripped so they still
  // bind). A DENY-default base (e.g. Docker's own default profile) cannot be layered and is ignored
  // with a warning — see the header comment in components/c2d/seccomp.ts.
  c2dSeccompBaseProfilePath?: string
  // Operator assertion that the container runtime's libseccomp resolves file_setattr(2) (>= 2.6.1).
  // On a Linux >= 6.17 host the guard denies file_setattr by name; an older libseccomp silently
  // skips that deny, so without this assertion the node refuses read-write bucket mounts (they could
  // otherwise escape their quota). Moot on kernels < 6.17. Env arrives as a string.
  c2dSeccompFileSetattrSupported?: boolean | string
  // Operator assertion that an environment's OWN seccomp= SecurityOpt itself denies the project-id
  // ioctls and file_setattr(2). When an environment supplies its own seccomp= the node cannot layer
  // its bucket-quota guard on top, so by default it REFUSES a job/service mounting a writable bucket
  // on that environment; set true to allow it (asserting the operator profile protects the quota).
  // Only relevant when hard per-bucket quotas are in effect. Env arrives as a string.
  c2dAllowOperatorSeccompRwBucket?: boolean | string
  // ON-07: operator-supplied extra request headers allowed through to the upstream when a
  // caller provides `file.headers`. EXTENDS the built-in default allow-list
  // (accept, accept-encoding, range, content-type). Everything else is dropped.
  fileInfoAllowedHeaders?: string[]
  // ON-07: dedicated, stricter per-caller rate limit (requests/minute) for the raw-`file`
  // fileInfo path, counted in a separate bucket from the global rate limit. 0 = disabled.
  fileInfoRateLimit?: number
  isBootstrap?: boolean
  // Ocean Enterprise node: switches enterprise-only behaviour (e.g. EnterpriseEscrow instead
  // of Escrow for compute payments and escrow event indexing)
  isEnterprise?: boolean
  validateUnsignedDDO?: boolean
  jwtSecret?: string
  // keys per-instance state (node metrics); getInstanceId() falls back to the peer id
  instanceId?: string
  // Scoped auth tokens (plan §8). Seconds unless noted.
  // Hard cap on token lifetime (default 86400 = 24h); the node rejects an over-cap validUntil
  // and defaults legacy (omitted-validUntil) tokens to createdAt + this.
  maxTokenLifetime?: number
  // Unreachable-issuer policy for the foreign-token revocation dial (plan §7/§8.1).
  tokenRevocationFallback?: 'closed' | 'cache' | 'open'
  // Soft-fail grace window (seconds); only consulted in `cache` mode. 0 = fail-closed.
  tokenSoftFailGrace?: number
  // How long a positive revocation verdict suppresses re-dialing (seconds). 0 = always re-dial.
  tokenRevalidateInterval?: number
  // Operator federation — lever B (plan §17.1).
  allowCrossNodeTokens?: boolean
  trustedTokenIssuers?: string[]
  // OJ-03 (plan §14.4): per-caller rate limit (req/min) for the status challenge-signing path.
  statusChallengeRateLimit?: number
  httpCertPath?: string
  httpKeyPath?: string
  enableBenchmark?: boolean
  // derived, not read from config: whether POLICY_SERVER_URL is set (refreshed by getConfig())
  isPSConfigured: boolean
  persistentStorage?: PersistentStorageConfig
}

export interface P2PStatusResponse {
  httpStatus: number
  error?: string
  headers?: any
  // Stable machine-readable error code (e.g. MAINTENANCE_MODE) clients discriminate on when
  // the HTTP status alone is ambiguous. Carried in the P2P status frame; also echoed in the
  // streamed JSON body so it reaches HTTP clients (which only see the body + status line).
  code?: string
}
export interface P2PCommandResponse {
  status: P2PStatusResponse
  stream: Stream | null
}

export interface OceanNodeProvider {
  chainId: string
  network: string
}

export interface OceanNodeIndexer {
  chainId: string
  network: string
  block?: string // mark it as optional until the functionality is done
}

export interface StorageTypes {
  ipfs: boolean
  arwave: boolean
  url: boolean
}

export interface AddressPerChain {
  [chainId: string]: string
}

/**
 * Whether this node's P2P interface can actually be used, as opposed to merely being enabled.
 *
 * `p2p` on the status object says the interface is configured. That is not the same question a
 * caller has: a node whose DHT routing table is empty cannot resolve a peer or find a provider,
 * because queries against an empty table are refused rather than walked, and a freshly started
 * node is in exactly that state for as long as it takes to connect to a bootstrap peer and run
 * its first self-query. Reporting the routing table's size next to the threshold makes the
 * difference between "starting up" and "isolated" visible from outside, which is otherwise only
 * inferable from logs.
 */
export interface OceanNodeP2PStatus {
  /** True once the routing table holds at least `requiredRoutingTablePeers` peers. */
  ready: boolean
  /** Peers currently in the DHT routing table; `undefined` if the DHT service is unreachable. */
  routingTablePeers?: number
  /** The threshold `ready` is measured against. */
  requiredRoutingTablePeers: number
  /** Open libp2p connections, which is a different thing from DHT-usable peers. */
  connections: number
  /** "client" or "server" - kad-dht switches modes on its own as reachability changes. */
  dhtMode?: string
}

// OJ-03 + scoped-token policy exposed in `status` (plan §17.2). This is static config, safe to
// include in the cached status object. `signedChallenge` (below) is per-request and never cached.
export interface AuthTokenPolicyStatus {
  // from MAX_TOKEN_LIFETIME — clients cap validUntil to this (seconds)
  maxTokenLifetime: number
  // 'disabled' when foreign tokens are rejected; 'allowlist' when honored only from trustedIssuers.
  // ('open' is intentionally unreachable: enabling with an empty allowlist fails at startup.)
  crossNode: 'disabled' | 'allowlist'
  // present only when crossNode === 'allowlist'
  trustedIssuers?: string[]
  // behaviour when a token's issuer is unreachable (plan §8.1)
  revocationFallback: 'closed' | 'cache' | 'open'
  // seconds; present only when revocationFallback === 'cache'
  softFailGrace?: number
  // OJ-03: node supports the status clientChallenge / signedChallenge proof-of-possession
  challengeSupported: true
}

export interface OceanNodeStatus {
  id: string
  publicKey: string
  friendlyName: string
  address: string
  version: string
  http: boolean
  p2p: boolean
  // OJ-03 (plan §14): present only when the request included a `clientChallenge`; the node's
  // libp2p-identity-key signature over utf8(STATUS_CHALLENGE_DOMAIN + clientChallenge). Computed
  // per request and NEVER stored in the cached status object.
  signedChallenge?: string
  // Node auth-token policy (plan §17.2). Static config, part of the cached status object.
  authTokenPolicy?: AuthTokenPolicyStatus
  // whether a Policy Server is configured (POLICY_SERVER_URL); clients use it to decide
  // whether to run the credential (SSI) flow before download/compute
  isPSConfigured: boolean
  // node owner/legal info from NODE_OWNER_INFO (free-form JSON object); absent when unset/invalid
  ownerInfo?: Record<string, any>
  /** Present only when the P2P interface is enabled and running. */
  p2pStatus?: OceanNodeP2PStatus
  provider: OceanNodeProvider[]
  // Populated for DETAILED status only (it reads lastIndexedBlock from the metadata DB per chain).
  // Basic status returns an empty array to keep the health-check path off the DB.
  indexer: OceanNodeIndexer[]
  escrowAddress: AddressPerChain
  // Seconds reserved to claim an escrow payment (ESCROW_CLAIM_TIMEOUT / config.claimDurationTimeout,
  // default 3600). Added to maxJobDuration when locking escrow, so clients can see how long funds
  // stay locked beyond a job's runtime.
  claimDurationTimeout?: number
  supportedStorage: StorageTypes
  platform: any
  uptime?: number // seconds since start
  codeHash?: string
  allowedAdmins?: { addresses: string[]; accessLists: AccessListContract }
  // per-chain map of Subsidy Provider contract addresses configured on this node
  subsidyProviders?: AccessListContract
  // whether this node restricts user-supplied subsidy providers to the configured whitelist
  subsidyProviderFilter?: boolean
  // per-subsidy-address docker image allowlist ({} when unset/no gating)
  subsidyProviderAllowedImages?: Record<string, string[]>
  // detailed information
  c2dClusters?: any[]
  supportedSchemas?: DdoSchema[]
  persistentStorage?: {
    accessLists?: AccessList[]
    allowBucketSharing?: boolean
    // Authoritative availability signal. The config block can be present with `enabled:false` (or
    // the backend may be uninitialised), in which case the node offers NO storage. Without this a
    // disabled node is byte-identical to an unlimited free one (paid:false, no freeSizeGB), so the
    // DHT "absent freeSizeGB = unlimited" rule would falsely confirm a stale discovery hit. Clients
    // apply the freeSizeGB/pricing interpretation only when `enabled` is true.
    enabled?: boolean
    // True when the node charges for buckets (≥1 pack configured); false => free/permanent buckets.
    paid?: boolean
    // The operator's pack catalogue (packs by chain→feeToken, plus deleteGraceDays/maxValidityDays),
    // announced only in paid mode so clients can discover pricing straight from status. Public, same
    // data the persistentStorageListPacks command returns.
    pricing?: PersistentStoragePricing
    // Free mode only (no pricing): the per-bucket size cap in whole GB when a quota is configured
    // (PERSISTENT_STORAGE_MAX_BUCKET_SIZE) — including `0` for a sub-1GB cap. Lets a client that
    // found a free-storage provider via the DHT confirm its size. ABSENT means the node is
    // unlimited (no quota); a present value (incl. `0`) is a finite cap a client checks against.
    freeSizeGB?: number
  }
  // Maintenance (drain) mode. `enabled` is the always-present signal clients/dashboard read.
  // The drain-visibility counts are populated for detailed status only, so an admin can tell
  // when the node has finished draining and is safe to reboot.
  maintenance?: {
    enabled: boolean
    runningComputeJobs?: number
    runningServices?: number
    latestExpectedEndTime?: number // max job/service end time (unix seconds), the drain ETA
  }
}

export interface FindDDOResponse {
  provider: string
  id: string
  lastUpdateTx: string
  lastUpdateTime: string
}
