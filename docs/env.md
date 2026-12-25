# Environmental Variables

Environmental variables are also tracked in `ENVIRONMENT_VARIABLES` within `src/utils/constants.ts`. Descriptions and example values are provided below:

## Core

- `PRIVATE_KEY` (Required): The private key for the node, required for node operations. Example: `"0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc"`
- `CONFIG_PATH`: Absolute path to JSON config file
- `RPCS`: JSON object defining RPC endpoints for various networks. Example: `"{ \"11155420\":{ \"rpc\":\"https://sepolia.optimism.io\", \"fallbackRPCs\": [\"https://public.stackup.sh/api/v1/node/optimism-sepolia\"], \"chainId\": 11155420, \"network\": \"optimism-sepolia\", \"chunkSize\": 1000 }}"`
- `IPFS_GATEWAY`: The gateway URL for IPFS, used for downloading files from IPFS. Example: `"https://ipfs.io/"`
- `ARWEAVE_GATEWAY`: The gateway URL for Arweave, used for downloading files from Arweave. Example: `"https://arweave.net/"`
- `LOAD_INITIAL_DDOS`: If set, the node will load initial DDOs from JSON files at startup. This is useful for testing or bootstrapping the network with predefined data. Example: `false`
- `FEE_TOKENS`: Mapping of chain IDs to token addresses for setting fees in the network. Example: `"{ \"1\": \"0x967da4048cD07aB37855c090aAF366e4ce1b9F48\", ...}"`
- `FEE_AMOUNT`: Specifies the fee amount and unit (e.g., MB for megabytes). Example: `"{ \"amount\": 1, \"unit\": \"MB\" }"`
- `ADDRESS_FILE`: File location where Ocean contract addresses are saved. Example: `"ADDRESS_FILE=${HOME}/.ocean/ocean-contracts/artifacts/address.json"`
- `NODE_ENV`: Typically used to specify the environment (e.g., development, production) the node is running in. Example: `'development'`
- `AUTHORIZED_DECRYPTERS`: A JSON array of addresses that are authorized to decrypt data. Example: `"['0xe2DD09d719Da89e5a3D0F2549c7E24566e947260']"`
- `AUTHORIZED_DECRYPTERS_LIST`: AccessList contract addresses (per chain). If present, only accounts present on the given access lists can decrypt data. Example: `"{ \"8996\": [\"0x967da4048cD07aB37855c090aAF366e4ce1b9F48\",\"0x388C818CA8B9251b393131C08a736A67ccB19297\"] }"`
- `OPERATOR_SERVICE_URL`: Configures C2D cluster URLs for the node. Example: `"[\"http://example.c2d.cluster1.com\",\"http://example.cd2.cluster2.com\"]"`
- `INTERFACES`: Network interfaces the node supports, e.g., HTTP and P2P. By default, if not specified, both are supported. Example: `"[\"HTTP\",\"P2P\"]"`
- `ALLOWED_VALIDATORS`: Array of addresses for allowed validators to verify asset signatures before indexing. Example: `"[\"0x123\",\"0x456\"]"`
- `ALLOWED_VALIDATORS_LIST`: Array of access list addresses (per chain) for allowed validators to verify asset signatures before indexing. Example: `"{ \"8996\": [\"0x123\",\"0x456\"]"`
- `INDEXER_INTERVAL`: Sets the interval in milliseconds for the indexer to crawl. The default is 30 seconds if not set. Example: `10000`
- `INDEXER_NETWORKS`: Specifies the networks the Indexer will crawl. If not set, the Indexer will index all networks defined in the RPCS environment variable. If set to an empty string, indexing will be disabled. Example: `[1, 137]`
- `ALLOWED_ADMINS`: Sets the public address of accounts which have access to admin endpoints e.g. shutting down the node. Example: `"[\"0x967da4048cD07aB37855c090aAF366e4ce1b9F48\",\"0x388C818CA8B9251b393131C08a736A67ccB19297\"]"`
- `ALLOWED_ADMINS_LIST`: Array of access list addresses (per chain) for accounts that have access to admin endpoints. Example: `"{ \"8996\": [\"0x123\",\"0x456\"]"`
- `MAINTENANCE_MODE`: Boots the node directly into maintenance (drain) mode. The value is read at startup and ONLY the exact strings `true` and `false` are honored (case-insensitive); any other non-empty value (e.g. `1`, `yes`, a typo) is IGNORED with a warning and the node falls back to the persisted flag. The env value WINS at boot and is written through to the node settings in the database, so **`MAINTENANCE_MODE=false` overrides a persisted `true`** — a leftover `false` will clear a drain you enabled at runtime. When set to `true` the node starts already rejecting new compute/service requests while still serving already-committed work (see the `setMaintenance` admin command and `status.maintenance` in [API.md](API.md)). **Sharp edge:** the flag is persisted and STICKY across restarts, so returning to normal service requires BOTH an explicit `setMaintenance { enabled: false }` admin command AND unsetting `MAINTENANCE_MODE` before the next restart (otherwise the node boots back into maintenance). There is no TTL and no auto-exit. Default is off (if unset, the persisted flag is used). Example: `true`
- `RATE_DENY_LIST`: Blocked list of IPs and peer IDs. Example: `"{ \"peers\": [\"16Uiu2HAkuYfgjXoGcSSLSpRPD6XtUgV71t5RqmTmcqdbmrWY9MJo\"], \"ips\": [\"127.0.0.1\"] }"`
- `MAX_REQ_PER_MINUTE`: Per-caller request ceiling, enforced over a fixed 60-second window and keyed by the caller the transport provides — client IP for HTTP, peer id for P2P (never a value taken from the request body). Applies to both front doors and at both the middleware and handler level. Default: `30`. Example: `30`
- `MAX_CONNECTIONS_PER_MINUTE`: Node-wide ceiling on the total number of accepted requests processed per minute, counted through a single shared global counter. It spans **both** HTTP API requests **and** accepted P2P protocol commands, not HTTP alone. Default: `120`. Size it for your combined HTTP + P2P traffic and keep it comfortably above `MAX_REQ_PER_MINUTE` × expected concurrent clients; setting it equal to `MAX_REQ_PER_MINUTE`, or forgetting P2P load, lets normal traffic trip the global cap and briefly affect everyone.
- `TRUST_PROXY`: Controls how the client IP (used for per-IP rate limiting and the deny list) is derived from the `X-Forwarded-For` header, using [Express `trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) semantics. **Default: `false`** — the header is ignored and the real socket peer is used, so a client cannot spoof its address. Only enable it when the node sits behind a trusted reverse proxy: set the number of trusted proxy hops in front of the node (e.g. `1`), a preset (`loopback`, `linklocal`, `uniquelocal`), or a comma-separated list of trusted proxy IPs/subnets. A bare `TRUST_PROXY=true` is **rejected at startup**, because it trusts the whole chain and makes the client-claimed left-most `X-Forwarded-For` address the request IP — re-opening the spoof. With any over-broad value (e.g. trusting a proxy that appends rather than overwrites the header) clients can spoof their IP again, so prefer the minimal hop count that matches your deployment. **When `TRUST_PROXY` is set, the reverse proxy must be the only route to the node.** Express trusts the configured number of hops counting back from the connection, so a client that reaches the node on a shorter path than expected (e.g. by connecting directly to the HTTP port) can still supply the trusted address. Bind the HTTP API to loopback or an internal network and expose it publicly only through the proxy (see `docs/dockerDeployment.md`).
- `MAX_CHECKSUM_LENGTH`: Define the maximum length for a file if checksum is required (Mb). Example: `10`
- `IS_BOOTSTRAP`: Is this node to be used as bootstrap node or not. Default is `false`.
- `IS_ENTERPRISE`: Run as an Ocean Enterprise node. Compute payments (escrow locks/claims, the escrow address reported in status) and escrow event indexing use the `EnterpriseEscrow` contract instead of `Escrow`, falling back to `Escrow` on chains where `EnterpriseEscrow` is not deployed. Default is `false`.
- `AUTHORIZED_PUBLISHERS`: Authorized list of publishers. If present, Node will only index assets published by the accounts in the list. Example: `"[\"0x967da4048cD07aB37855c090aAF366e4ce1b9F48\",\"0x388C818CA8B9251b393131C08a736A67ccB19297\"]"`
- `AUTHORIZED_PUBLISHERS_LIST`: AccessList contract addresses (per chain). If present, Node will only index assets published by the accounts present on the given access lists. Example: `"{ \"8996\": [\"0x967da4048cD07aB37855c090aAF366e4ce1b9F48\",\"0x388C818CA8B9251b393131C08a736A67ccB19297\"] }"`
- `VALIDATE_UNSIGNED_DDO`: If set to `false`, the node will not validate unsigned DDOs and will request a signed message with the publisher address, nonce and signature. Default is `true`. Example: `false`
- `JWT_SECRET`: Secret used to sign JWT tokens. Default is `ocean-node-secret`. **Note:** the shipped default is a published static string — operators should override it in production. The authority of an auth token is the embedded consumer signature (re-verified on every node), so `JWT_SECRET` is near-vestigial for cross-node validation, but you should still set a unique value. Example: `"my-secret-jwt-token"`
- `NODE_OWNER_INFO`: Optional JSON object with the node owner's legal/contact info, returned as `ownerInfo` by the `status` command (HTTP and P2P). Free-form; omitted from status when unset or not a JSON object. Example: `'{"imprint":{"legalName":"Acme Ltd","email":"legal@acme.com","url":"https://acme.com","address":"1 Main St"},"termsAndConditions":{"url":"https://acme.com/terms"},"privacyPolicy":{"url":"https://acme.com/privacy"}}'`
- `MAX_TOKEN_LIFETIME`: Hard cap on auth-token lifetime, in **seconds**. Default `86400` (24h). The node **rejects** (does not clamp) a requested `validUntil` beyond `now + MAX_TOKEN_LIFETIME` (+60s skew). A token minted with no `validUntil` (legacy-style request) is given a server-set expiry of `createdAt + MAX_TOKEN_LIFETIME` — **there are no never-expiring tokens**. This cap also binds **foreign** tokens on the consuming side: a revocation verdict returned by another issuer (and every cached / soft-fail / fail-open acceptance derived from it) is capped at `now + MAX_TOKEN_LIFETIME`, so a federated issuer configured with a longer lifetime can never extend a token's life on this node. Example: `43200`
- `TOKEN_REVOCATION_FALLBACK`: What the node does when a **foreign** token's issuer is unreachable for the revocation dial. One of `closed` | `cache` | `open`. Default `cache`. `closed` = reject always (revocation intact during outages); `cache` = accept only if a still-valid positive cache entry exists within `TOKEN_SOFTFAIL_GRACE`; `open` = accept any signature-valid, unexpired token (logged as a loud warning at startup — revoked tokens may be honored during an outage). All bounded by `MAX_TOKEN_LIFETIME`. Example: `closed`
- `TOKEN_SOFTFAIL_GRACE`: Seconds a cached positive verdict may be honored during an issuer outage, consulted **only** in `cache` mode. Default `300` (5 min). `0` makes `cache` behave like `closed`. Example: `60`
- `TOKEN_REVALIDATE_INTERVAL`: Seconds a positive revocation verdict suppresses re-dialing the issuer (success-path freshness, all fallback modes). Default `60`. `0` = re-dial on every request (freshest revocation, most dials). Example: `120`
- `ALLOW_CROSS_NODE_TOKENS`: Master switch (lever B) for honoring **foreign** (other-issuer) auth tokens. Default `false` — a stock node honors only tokens it issued itself. Self-issued tokens are always honored regardless of this setting. **Breaking** for anyone relying on open cross-node validation: set `true` **and** list issuers in `TRUSTED_TOKEN_ISSUERS`. Enabling it with an empty allowlist is a startup error (the node refuses to start). Example: `true`
- `TRUSTED_TOKEN_ISSUERS`: JSON array of issuer peerIds this node will honor foreign tokens from (the federation allowlist). Required non-empty when `ALLOW_CROSS_NODE_TOKENS=true`. Malformed entries are logged and dropped. One-directional (Y trusting X does not require X to trust Y). Example: `["16Uiu2HAm...","16Uiu2HAm..."]`
- `STATUS_CHALLENGE_RATE_LIMIT`: OJ-03. Dedicated per-caller rate limit (requests/minute, separate bucket) for the status **challenge-signing** path — only enforced when a `clientChallenge` is present. Default `10`. `0` disables it. Example: `20`
- `PERSISTENT_STORAGE`: Persistent storage config (JSON object: `enabled`, `type`, `options`, …). See [persistent storage](persistentStorage.md). For the `s3` backend the `endpoint` is validated against `ALLOWED_PRIVATE_URL_RANGES` (below) at startup, so a private/loopback endpoint such as MinIO on `localhost` must be allowed there. Mounting `s3` buckets into compute also requires a Docker volume plugin (`options.volumePlugin`, default driver name `rclone`, installed from `rclone/docker-volume-rclone` with `--alias rclone`) to be installed and enabled on the Docker daemon — if it is missing the node refuses to start with the `s3` backend enabled. The `s3` backend has two layouts via `options.mode`: `prefix` (default; all logical buckets share one real bucket, **no** per-bucket hard size cap) and `realBucket` (**Ceph RGW only**; one real bucket per logical bucket with a **hard** per-bucket quota via the RGW Admin Ops API — requires `options.adminAccessKeyId`/`adminSecretAccessKey`/`bucketOwnerUid` and a positive `maxBucketSizeBytes`). See [S3 layout & per-bucket hard quotas](persistentStorage.md#s3-layout--per-bucket-hard-quotas-optionsmode) for the Ceph/ocean-node setup.
- `UNSAFE_URLS`: JSON array of regular expressions. A caller-supplied URL (the `url` / `ftp` file objects used by fileInfo, download, encrypt, compute inputs and compute-output upload) matching any of them is rejected. The entries are **added to** the built-in defaults (the cloud metadata endpoints such as `169.254.169.254` and `metadata.google.internal`, and `127.0.0.1`), so setting this variable never drops the defaults. Example: `["^https?://internal\\.example\\.com"]`
- `ALLOWED_PRIVATE_URL_RANGES`: By default the node refuses to contact URLs whose host is, or resolves to, a private, loopback, link-local, CGNAT, multicast or otherwise reserved address, IPv4 or IPv6. This applies to caller-supplied file URLs (`url`, `ftp` and `s3` file objects used by fileInfo / download / compute), on-chain `decryptorURL` fields (the Indexer posts decrypt requests to them), and all outbound requests made during Docker manifest checks for compute images (the initial manifest fetch, the token-endpoint fetch from the `www-authenticate` realm, and the authenticated re-fetch). The check fires at connect time on every connection and every redirect, closing DNS-rebinding and redirect-chain vectors. **Localhost Docker registries** (`localhost:5000/myalgo`, etc.) are also blocked by this default and require listing `127.0.0.1/8` and/or `::1/128` here. This JSON array of CIDRs or single IPs lists exceptions, for example an object store, a private decryptor node, or a localhost registry on the node's LAN. Default is `[]`. Example: `["10.0.5.20/32","192.168.10.0/24","127.0.0.1/8"]`
- `ALLOWED_DOCKER_REGISTRIES`: Optional JSON array of Docker registry **hosts** that compute (C2D) algorithm images may be pulled from. When set (non-empty), an image whose parsed registry host is not in the list is rejected **before any outbound request** (during image validation in `initializeCompute`, and on the service-on-demand pull path). A host listed here is also accepted as a `www-authenticate` realm host when fetching registry tokens (see below). Default is empty = any public registry is allowed (current behaviour, non-breaking). Invalid input is logged and dropped to `[]`. Example: `["registry-1.docker.io","ghcr.io"]`
- `ALLOWED_DOCKER_REGISTRY_REALMS`: Optional JSON array of extra `www-authenticate` **token-realm hosts** that are trusted to receive the operator's registry credentials when fetching a bearer token (see [realm-host credential binding](#docker-registry-authentication) below). This is kept **separate** from `ALLOWED_DOCKER_REGISTRIES` on purpose: trusting a token realm here does **not** enable registry allow-list mode. The well-known realms for Docker Hub (`auth.docker.io`) and GitLab (`gitlab.com`) are trusted **built-in**, so you only need this for a private registry that serves its token endpoint on yet another host. Default is empty. Invalid input is logged and dropped to `[]`. Example: `["token.myregistry.example.com"]`
- `FILEINFO_ALLOWED_HEADERS`: **(ON-07)** Optional JSON array of extra request-header names the node is allowed to forward to the upstream when a caller supplies `file.headers` on the **raw-`file` `fileInfo`** path — the only path on which caller-supplied headers are treated as untrusted and filtered. This **extends** (does not replace) the built-in allow-list `["accept","accept-encoding","range","content-type"]`. Any header outside the effective list — notably `authorization`, `cookie`, and `x-*` service keys — is dropped before the outbound request, preventing header injection to internal services. Headers that come from a DDO (the `download` and compute-input fetches, and the `did`+`serviceId` `fileInfo` path) are trusted and are **not** filtered by this setting. Matching is case-insensitive. Invalid input is logged and dropped to `[]`. Example: `["x-my-api-version"]`
- `FILEINFO_MAX_REQ_PER_MINUTE`: **(ON-07)** Optional dedicated per-caller rate limit (requests per minute) for the raw-`file` `fileInfo` path, enforced in a **separate bucket** from `MAX_REQ_PER_MINUTE` so this amplification-prone outbound-fetch primitive can be throttled more strictly than general traffic. `0` or unset = disabled (only the global `MAX_REQ_PER_MINUTE` applies). Example: `10`
- `PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING`: If set to `true`, bucket owners can share a bucket through its access list. Otherwise bucket access lists are ignored, only the bucket owner can use a bucket, and creating a bucket with a non-empty access list is rejected. Overrides `persistentStorage.allowBucketSharing`. Default is `false`. Example: `true`
- `PERSISTENT_STORAGE_QUOTA_ENFORCED`: If `true`, the node **refuses to start** unless kernel-enforced per-bucket disk quotas (XFS/ext4 project quotas) are available on the localfs persistent-storage folder. If `false` (default), the node logs a warning and falls back to soft `du` accounting when quotas are unavailable (read-write bucket mounts are then **not** hard-capped). Only meaningful for the `localfs` backend; ignored (with a warning) for other backends. Requires the node to run with `CAP_SYS_ADMIN` and the folder's filesystem to be mounted with project quota — see [persistent storage → Configuring XFS/ext4 project quotas](persistentStorage.md#configuring-xfsext4-project-quotas). Overrides `persistentStorage.quotaEnforced`. Example: `true`
- `PERSISTENT_STORAGE_MAX_BUCKET_SIZE`: The per-bucket size cap, in **bytes**, the node applies to **every** bucket at creation. In this phase it is **node-defined**: bucket owners cannot set or change it. `0` or unset = no cap. On `localfs` it is the kernel project quota (and requires quota support to actually enforce — see `PERSISTENT_STORAGE_QUOTA_ENFORCED`). On `s3` + `mode: "realBucket"` it is the RGW per-bucket quota and **must be > 0** (the node refuses to start in realBucket mode without it). On `s3` + `mode: "prefix"` it is **not** enforced per bucket. Overrides `persistentStorage.maxBucketSizeBytes`. Example: `107374182400` (100 GiB). _Note: when the paid-storage layer lands, the per-bucket quota becomes payment-driven (set per bucket from the owner's paid size) and this node-wide value is reconciled to a default/ceiling; the realBucket "must be > 0" requirement changes to "a positive quota source exists (node-wide or payment)"._
- `C2D_BUCKET_SECCOMP_GUARD`: Controls the per-bucket quota seccomp guard attached to compute/service containers that mount a **writable** bucket. It denies the project-id/flag ioctls (and `file_setattr`) a workload could use to re-tag its files and escape/forge its kernel disk quota. **Defaults ON** whenever hard per-bucket quotas are in effect (quota runtime available **and** a positive `PERSISTENT_STORAGE_MAX_BUCKET_SIZE`), independent of `PERSISTENT_STORAGE_QUOTA_ENFORCED`. Set `false` to opt out, `true` to force it on even when quotas are not in effect. See [persistent storage → hardening](persistentStorage.md#hardening-against-quota-tampering-seccomp-guard). Example: `false`
- `C2D_SECCOMP_BASE_PROFILE_PATH`: Optional path to an operator's own **allow-default** seccomp profile whose rules are merged into the bucket-quota guard profile (unconditional allows of the denied syscalls are stripped so the denies still bind). A **deny-default** base (e.g. Docker's own default profile) cannot be layered and is ignored with a warning. Example: `/etc/ocean/seccomp-base.json`
- `C2D_SECCOMP_FILE_SETATTR_SUPPORTED`: Operator assertion that the container runtime's libseccomp resolves the `file_setattr(2)` syscall (≥ 2.6.1 — confirm with `runc --version`). On a Linux **≥ 6.17** host the per-bucket quota seccomp guard denies `file_setattr` by name; an older libseccomp silently skips that deny, so **without this assertion the node refuses read-write bucket mounts** (which could otherwise escape their disk quota via `file_setattr`). Moot on kernels < 6.17 (the syscall does not exist) and on `ro` mounts. See [persistent storage → hardening](persistentStorage.md#hardening-against-quota-tampering-seccomp-guard). Example: `true`
- `CRON_CLEANUP_EXPIRED_BUCKETS`: Cron expression for the expired paid-bucket deletion sweep. Only runs when the node is in paid mode (`persistentStorage.pricing.packs` configured with at least one pack). The sweep deletes a bucket's backing data and registry row once it is more than `deleteGraceDays` past its paid expiry. Default is `*/10 * * * *` (every 10 minutes). See [persistent storage](persistentStorage.md#paid-buckets-escrow-backed-billing). Example: `*/15 * * * *`

## Database

- `DB_TYPE`: **Required.** The database of the node: `sqlite`, `postgresql` or `elasticsearch`. With no `DB_TYPE` the node does not start; it does not get the type from `DB_URL`. SQLite needs no other `DB_*` variable. An empty `DB_*` variable counts as not set. See [database.md](database.md). Example: `"sqlite"`
- `DB_URL`: URL of the database server. Required when `DB_TYPE` is `postgresql` or `elasticsearch`; not used for `sqlite`. The node does not check the URL: the driver of `DB_TYPE` connects to it as given. Examples: `"postgresql://localhost:5432/ocean"`, `"http://localhost:9200"`
- `DB_USERNAME`: Username for database authentication. Required when `DB_TYPE` is `postgresql` or `elasticsearch`. Example: `"elastic"`
- `DB_PASSWORD`: Password for database authentication. Required when `DB_TYPE` is `postgresql` or `elasticsearch`. Example: `"password123"`
- `ELASTICSEARCH_REQUEST_TIMEOUT`: Request timeout in milliseconds for Elasticsearch operations. Default is `30000`. Example: `30000`
- `ELASTICSEARCH_PING_TIMEOUT`: Ping timeout in milliseconds for Elasticsearch health checks. Default is `3000`. Example: `3000`
- `ELASTICSEARCH_RESURRECT_STRATEGY`: Strategy for bringing failed Elasticsearch nodes back online. Options are 'ping', 'optimistic', or 'none'. Default is `ping`. Example: `"ping"`
- `ELASTICSEARCH_MAX_RETRIES`: Maximum number of retry attempts for failed Elasticsearch operations. Default is `3`. Example: `3`
- `ELASTICSEARCH_SNIFF_ON_START`: Enable cluster node discovery on Elasticsearch client startup. Default is `true`. Example: `true`
- `ELASTICSEARCH_SNIFF_INTERVAL`: Interval in milliseconds for periodic cluster health monitoring and node discovery. Set to 'false' to disable. Default is `30000`. Example: `30000`
- `ELASTICSEARCH_SNIFF_ON_CONNECTION_FAULT`: Enable automatic cluster node discovery when connection faults occur. Default is `true`. Example: `true`
- `ELASTICSEARCH_HEALTH_CHECK_INTERVAL`: Interval in milliseconds for proactive connection health monitoring. Default is `15000`. Example: `15000`
- `DB_INIT_MAX_ATTEMPTS`: Maximum number of database initialization attempts at node startup. Raise it when the database container/pod starts slower than the node. Set to `1` to disable retrying. All three `DB_INIT_*` variables are validated as integers `>= 1`; a non-numeric or out-of-range value fails configuration validation and the node refuses to start. Default is `10`. Example: `10`
- `DB_INIT_RETRY_DELAY`: Initial delay in milliseconds before retrying a failed database initialization. Doubles after each attempt. Default is `2000`. Example: `2000`
- `DB_INIT_MAX_RETRY_DELAY`: Upper bound in milliseconds for the database initialization retry backoff. Default is `30000`. Example: `30000`

## Payments

- `ESCROW_CLAIM_TIMEOUT`: Amount of time reserved to claim a escrow payment, in seconds. Defaults to `3600`. Example: `3600`
- `ESCROW_EMPTY_TX`: `true`/`false` (default `false`). Controls what the node does when an escrow lock or claim amount is actually `0` (e.g. every resource on the environment is priced at `0`). When **`false`** (default) the node does **not** send the on-chain lock/claim transaction — there is nothing to transfer, so issuing it would only burn the node's gas — and records the sentinel string `0xempty` in place of a transaction hash (`lockTx`/`claimTx`). When **`true`** the node submits the real zero-value transactions on-chain (legacy behaviour), e.g. if you want an on-chain record of every job. Free compute (`isFree`) is unaffected — it never touches escrow. **Note:** skipping the zero-amount `createLock` also skips the on-chain escrow **authorization** check and the per-payer **active-lock-count** cap that a real lock would enforce. For a node that prices resources at `0` these were the only per-consumer gates, so with the default (`false`) any address can submit zero-priced jobs without holding an on-chain authorization (the C2D resource pool still caps total concurrency). Set `true` if you need those escrow gates to apply to zero-priced jobs. Example: `false`
- `SUBSIDY_PROVIDERS`: Per-chain map (keyed by chainId) of Subsidy Provider contract addresses the node passes to the escrow at **lock and claim** time, so a third party can sponsor part (or all) of a payer's cost and/or pay the node a bonus. A provider can sponsor up front at lock time ("prepaid" — a fully-sponsored lock needs no payer deposit) and/or reimburse at claim time ("refund"), depending on the provider's configured mode. At most 10 unique providers apply to a single lock. Each chain's value is a list, so several providers can be named per chain. The addresses are normalized to their EIP-55 checksummed form and de-duplicated per chain; a malformed value (bad JSON, not a per-chain object, an invalid address, or more than 10 unique providers on a chain) is ignored (the whole map is treated as unset) rather than blocking startup. Defaults to unset (no subsidies; plain claims). Example — use the OPF Subsidy Provider on Base (chainId `8453`): `"{ \"8453\": [\"0x4344D4Bc29531DB736378e9A3dA85BF1eff0CB22\"] }"`. Multiple chains/providers: `"{ \"8453\": [\"0x4344D4Bc29531DB736378e9A3dA85BF1eff0CB22\"], \"8996\": [\"0x123\",\"0x456\"] }"`
- `SUBSIDY_PROVIDER_FILTER`: `true`/`false` (default `false`). When ON, a subsidy-provider list supplied by a user on a `startCompute` / `startService` / `serviceExtend` request may only contain addresses already present in `SUBSIDY_PROVIDERS` for that request's chain — any address outside the whitelist rejects the request (HTTP 400). When OFF, users may name any valid address — including a funded Subsidy Provider the caller has no relationship with, so an OFF filter runs an **open, sybil-drainable** sponsorship program; the node logs a startup WARN when `SUBSIDY_PROVIDERS` is set while this is OFF. Turn it ON to restrict callers to the node's own providers. A user request with no list always falls back to the node's `SUBSIDY_PROVIDERS`; a request with an empty list (`[]`) always means "no subsidy providers" and is accepted regardless of this setting. See the per-request `subsidyProviders` field in `API.md`.
- `SUBSIDY_PROVIDER_ALLOWED_IMAGES`: Optional per-subsidy-address Docker image allowlist that restricts **which images a given subsidy contract will sponsor**, to stop abusers running arbitrary workloads (e.g. crypto miners) on subsidized ("free") compute/services. JSON object keyed by Subsidy Provider contract address: `{ "<subsidyContractAddr>": ["<image-ref>", ...] }`. Each image ref is a **full Docker reference — the image name is always present** — pinned by tag (`image:tag`, e.g. `oceanprotocol/algo:1.0`) or by digest (`image@sha256:<64 hex>`); a bare `sha256:...` is **not** valid. A **wildcard tag** `image:*` (e.g. `oceanprotocol/algo:*`) matches **any** tag or digest of that exact image — use it when you control the image's publish process and trust all its versions (`*` is not a prefix glob). **Two states:** unset **or** `{}` (zero keys) → no gating (legacy behavior, every subsidy applies as before); populated (≥1 key) → the gate is applied per address to the effective subsidy list of each `startCompute` / `startService` / `serviceExtend`. For each subsidy address on a job: if it **is** a key in the map, it is kept **only if** the job's image matches an entry in *that address's* list **AND** the job runs with **no custom entrypoint/cmd** (compute: `algorithm.meta.container.entrypoint` empty; service: **both** `dockerEntrypoint` **and** `dockerCmd` empty — a non-empty value for **either** disqualifies), otherwise it is dropped; if it is **not** a key, the gate does not apply and it passes through. A RESPEC `SERVICE_RESTART` that swaps a subsidized service onto a non-allowed image or a custom entrypoint/cmd is rejected (HTTP 403) since restart reuses the already-subsidized funds without a new lock. Dropped addresses are recorded on the job as `payment.droppedSubsidies` (the applied set stays in `payment.subsidyProviders`), visible in the job status endpoints. The address **keys** are normalized to EIP-55 checksummed form; a malformed value (bad JSON, not an object, an invalid address key, or a non-array/non-string image list) is ignored (the whole map is treated as unset) rather than blocking startup. **Operator requirement:** a trusted image must bake its own `ENTRYPOINT`/`CMD` and the published algorithm DDO / service request must leave entrypoint/cmd empty, or the job will not qualify (see `subsidyProviders.md`). Defaults to unset. Example — allow one Subsidy Provider to sponsor only two pinned images: `"{ \"0x4344D4Bc29531DB736378e9A3dA85BF1eff0CB22\": [\"oceanprotocol/algo:1.0\", \"oceanprotocol/service@sha256:abc...\"] }"`
- `MAX_DISCOVERED_SUBSIDY_PROVIDERS`: Optional positive integer (default `1024`). Cap on how many subsidy-provider addresses *discovered at runtime* (from escrow `provider` fields) the indexer retains per chain; the oldest are evicted FIFO past the cap. Addresses from `SUBSIDY_PROVIDERS` and the contracts address book are **not** counted against this cap and are never evicted — it bounds only the discovered set. An evicted discovery-only provider is re-learned the next time an escrow event names it, and is rehydrated from the durable `subsidy_providers` store on restart. A non-positive or non-numeric value falls back to the default.
- `SUBSIDY_GETLOGS_ADDRESS_BATCH_SIZE`: Optional positive integer (default `500`). The combined subsidy-provider address set (config + address book + discovered) is split into batches of this size, each fetched with its own `eth_getLogs`, so the set can exceed a single RPC's address-filter limit. Lower it if your RPC rejects large filters; raise it to reduce the number of requests. A non-positive or non-numeric value falls back to the default.

## Logs

Console, disk and database are independent log sinks. See [Logs.md](Logs.md) for where each one writes and how to read the logs back.

| Variable | Default | Description |
| --- | --- | --- |
| `LOG_LEVEL` | `debug` when `NODE_ENV` is unset or development, `info` in production (the Docker image sets production) | Level for the console and the log database. Case-insensitive. Example: `debug` |
| `LOG_CONSOLE` | `true` | Write logs to stdout. Set `false` to turn the console off. If the console, the files and the database would all be off, the console is turned back on and a warning is logged |
| `LOG_FILES` | `true` when `LOG_DB` is off, `false` when `LOG_DB` is on | Write daily-rotating log files (one per module, plus one exceptions file). `false` disables all disk output, including exceptions and the fallback used when `LOG_DB` is set but the log database is unavailable |
| `LOG_FILES_LEVEL` | `info` | Minimum level written to disk, independent of `LOG_LEVEL`. Can be more verbose than `LOG_LEVEL`. Example: `debug` |
| `LOG_FILES_RETENTION_DAYS` | `30` | Days of log files to keep. Older files (including `.gz` archives) are deleted when the log rotates. Integer, minimum `1` |
| `LOG_FILES_MAX_SIZE` | `20m` | Size at which one module's daily file splits into `.1`, `.2`, ... parts. Accepts `<number>k`, `m` or `g` |
| `LOG_FILES_DIR` | `logs` | Directory for log files, relative to the working directory (`/usr/src/app/logs` in Docker) |
| `LOG_DB` | `false` | Write logs to the database of the node. Turning it on switches off default file logging unless `LOG_FILES=true` |
| `LOG_RETENTION_TIME` | `2592000000` | Retention of logs in the database, in milliseconds (30 days). DB logs only |

Invalid levels, retention values or sizes fall back to their defaults and log a warning at startup. Files are written to `<LOG_FILES_DIR>/<module>-YYYY-MM-DD.log` (UTC days); see [Logs.md](Logs.md#log-files-on-disk).

## HTTP

- `HTTP_API_PORT`: Port number for the HTTP API. Example: `8000`
- `HTTP_CERT_PATH`: Absolute path to the TLS certificate file. If provided along with `HTTP_KEY_PATH`, the node will start an HTTPS server. Example: `"/etc/letsencrypt/live/example.com/fullchain.pem"`
- `HTTP_KEY_PATH`: Absolute path to the TLS private key file. If provided along with `HTTP_CERT_PATH`, the node will start an HTTPS server. Example: `"/etc/letsencrypt/live/example.com/privkey.pem"`

## P2P

- `P2P_ENABLE_IPV4`: Enable IPv4 connectivity. Defaults: `True`
- `P2P_ENABLE_IPV6`: Enable IPv6 connectivity. Defaults: `True`
- `P2P_ipV4BindAddress`: Bind address for IPV4. Defaults to `0.0.0.0`. Example: `"0.0.0.0"`
- `P2P_ipV4BindTcpPort`: Port used on IPv4 TCP connections. Defaults to `9000`, which is the port the public bootstrap list advertises — set it to `0` only if you want whatever port is free, and note that a node on a random port is not reachable at the address its peers were given. Example: `9000`
- `P2P_ipV4BindWsPort`: Port used on IPv4 WS connections. Defaults to `9001`. Example: `9001`
- `P2P_ipV4BindWssPort`: Port used on IPv4 secure WebSocket (wss) connections. Defaults to `9005`. Example: `9005`
- `P2P_ipV6BindAddress`: Bind address for IPV6. Defaults to `::` — the wildcard, not `::1`, which is loopback and would make every announced `/dns6/...` address unreachable. Example: `"::"`
- `P2P_ipV6BindTcpPort`: Port used on IPv6 TCP connections. Defaults to `9002`. Example: `9002`
- `P2P_ipV6BindWsPort`: Port used on IPv6 WS connections. Defaults to `9003`. Example: `9003`
- `P2P_ANNOUNCE_ADDRESSES`: List of addresses to announce to the network. Example: `"[\"/ip4/1.2.3.4/tcp/8000\"]"`

  To enable SNI (Server Name Indication) with autoTLS, include `/tls/ws` or `/tls/wss` addresses:
  - `"[\"/ip4/<your-ip-addr>/tcp/9001/tls/ws\"]"` - TLS WebSocket
  - `"[\"/ip4/<your-ip-addr>/tcp/9005/tls/wss\"]"` - TLS WebSocket Secure

- `P2P_ANNOUNCE_PRIVATE`: Announce private IPs. Default: `False`. Setting it to `True` also forces `passthroughMapper` on the DHT, which is what a local or test network needs and what a public node must not have.
- `P2P_dhtMaxInboundStreams`: Maximum number of DHT inbound streams. Defaults to `500`. Example: `500`
- `P2P_dhtMaxOutboundStreams`: Maximum number of DHT outbound streams. Defaults to `500`. Example: `500`
- `P2P_DHT_FILTER`: Filter address in DHT. Accepts either the enum name or the legacy numeric form: `filterNone`/`0` = No filter. `filterPrivate`/`1` = (Default) Filter private addresses. `filterPublic`/`2` = Filter public addresses. An unrecognised value falls back to the default (`filterPrivate`) and logs a warning.
- `P2P_DHT_FORCE_SERVER`: Force this node's DHT to run in server mode, bypassing kad-dht's own promote-on-public-address auto-switch. Only set this if the operator already knows the node is reachable. Default: `False`
- `P2P_mDNSInterval`: Interval (in ms) for discovery using mDNS. Defaults to `20000` (20 seconds). Example: `20000`
- `P2P_connectionsMaxParallelDials`: Maximum number of parallel dials. Defaults to `50`. Example: `50`
- `P2P_connectionsDialTimeout`: Timeout for dial commands. Defaults to `15000` (15 seconds). Example: `15000`
- `P2P_MAXDIALQUEUELENGTH`: Maximum number of dials that may be queued at once before new dial requests are rejected. Defaults to `500` (libp2p's own default).
- `P2P_ENABLE_UPNP`: Enable UPNP gateway discovery. Default: `True`
- `P2P_ENABLE_AUTONAT`: Enable AutoNAT discovery. Default: `True`
- `P2P_ENABLE_CIRCUIT_RELAY_SERVER`: Enable Circuit Relay Server. It will help the network but increase your bandwidth usage. It should be disabled for edge nodes. Default: `False`
- `P2P_ENABLE_CIRCUIT_RELAY_CLIENT`: Enable the Circuit Relay client, i.e. let this node reserve a slot on relay servers so unreachable peers can be dialled through them. Needed by a node behind a NAT it cannot open a port on. Default: `False`
- `P2P_CIRCUIT_RELAYS`: Numbers of relay servers. Default: `0`
- `P2P_BOOTSTRAP_NODES` : List of bootstrap nodes. Defaults to OPF nodes. Example: ["/dns4/node3.oceanprotocol.com/tcp/9000/p2p/"]
- `P2P_BOOTSTRAP_TIMEOUT` : How long to wait before discovering bootstrap nodes. In ms. Default: `10000` ms
- `P2P_BOOTSTRAP_TAGNAME` : Tag a bootstrap peer with this name before "discovering" it. Default: 'bootstrap'
- `P2P_BOOTSTRAP_TAGVALUE` : The bootstrap peer tag will have this value. Default: `50`
- `P2P_BOOTSTRAP_TTL` : Cause the bootstrap peer tag to be removed after this number of ms. **No default — the tag is permanent unless you set this**, which is deliberate: an expired tag makes a bootstrap peer prunable again, and libp2p's reconnect queue only re-dials peers whose tag name starts with `keep-alive`, so a trimmed bootstrap peer would never be reconnected. Set it only if you know you want that.
- `P2P_FILTER_ANNOUNCED_ADDRESSES`: CIDR filters to filter announced addresses. Default: the private, link-local, shared-address-space, documentation, multicast and reserved ranges — `["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"]`. Setting this **replaces** the list rather than adding to it. Example: ["192.168.0.1/27"]
- `P2P_MIN_CONNECTIONS`: The minimum number of connections below which libp2p will start to dial peers from the peer book. Setting this to 0 disables this behaviour. Default: `1`
- `P2P_MAX_CONNECTIONS`: The maximum number of connections libp2p is willing to have before it starts pruning connections to reduce resource usage. Default: `300`
- `P2P_AUTODIALPEERRETRYTHRESHOLD`: When we've failed to dial a peer, do not autodial them again within this number of ms. Default: `120000` (1000 \* 120)
- `P2P_AUTODIALCONCURRENCY`: When dialling peers from the peer book to keep the number of open connections, add dials for this many peers to the dial queue at once. Default: `5`
- `P2P_MAXPEERADDRSTODIAL`: Maximum number of addresses allowed for a given peer before giving up. Default: `30`
- `P2P_AUTODIALINTERVAL`: Auto dial interval (milliseconds). Amount of time between close and open of new peer connection. Default: `5000`
- `P2P_ENABLE_NETWORK_STATS`: Enables 'getP2pNetworkStats' http endpoint. Since this contains private informations (like your ip addresses), this is disabled by default

### P2P timeout / attempt budgets

The P2P budgets. Every one of them is a **positive integer**, in milliseconds
unless stated otherwise, and every one is optional — leave it unset to get the default.

**How a bad value is treated.** A blank, non-numeric, zero or negative value is **ignored**, and
the default below is used instead; fractional values are floored. Every millisecond budget also
has a **floor of 50 ms**, and a value below it is ignored in exactly the same way: every budgeted
stage costs at least one round trip to the peer, so a smaller budget expires before the operation
it bounds can finish — `P2P_STREAM_IDLE_TIMEOUT_MS=1` used to be accepted and broke every
transfer. The two keys that are counts rather than durations, `P2P_SENDTO_MAX_ATTEMPTS` and
`P2P_COMMAND_MAX_INBOUND_STREAMS`, keep a floor of 1. This is a single shared rule
(`normalizeP2pBudget` in `src/components/P2P/timeouts.ts`), used both by the `P2P_TIMEOUTS`
getters that consume these variables and by `OceanNodeP2PConfigSchema` that validates them, so
the two cannot disagree. Two specific cases are worth knowing because they used to behave
differently :

- `P2P_SENDTO_DIAL_MS=` — an **empty** value, the style the rest of `.env.example` uses — used
  to coerce to `0` and land in the config as a 0 ms, i.e. instantly expired, budget while the
  code still used 15000. It is now dropped in favour of the default. Prefer leaving the variable
  out entirely; the `.env.example` entries for these keys are commented out rather than blank.
- `P2P_SENDTO_DIAL_MS=15s` — a **non-numeric** value — used to be rejected by the schema and
  made the node refuse to boot. A typo in a tuning knob is no longer startup-fatal.

**Set these as environment variables, not in `config.json`.** The consuming code reads
`process.env` directly, so a value placed only in `config.json` reaches the validated config but
not the code that uses it. Every key listed here does have an `ENV_TO_CONFIG_MAPPING` entry, so
setting it through the environment reaches both.

- `P2P_FINDPEER_TIMEOUT_MS`: Budget for a Kademlia `findPeer` walk. A multi-hop walk needs 10–30s, not 3–5s. Defaults to `20000` (20 seconds). Example: `20000`
- `P2P_FINDPROVIDERS_TIMEOUT_MS`: Budget for a `findProviders` query. Without it kad-dht falls through to its own 180 second default. Defaults to `20000` (20 seconds). Example: `20000`
- `P2P_STREAM_IDLE_TIMEOUT_MS`: Per-frame **idle** budget when reading a response stream. Not the same thing as the dial timeout — a large transfer is legitimately slow overall but never idle. Defaults to `60000` (60 seconds). Example: `60000`
- `P2P_STREAM_BODY_TIMEOUT_MS`: Ceiling on the **whole** response body of one command, measured from the moment the caller starts reading it. Distinct from `P2P_STREAM_IDLE_TIMEOUT_MS`, which rearms on every frame and therefore bounds a *stall* rather than a *transfer*: a peer that keeps trickling frames is never cut off by the idle budget, however long it goes on. Defaults to `3600000` (60 minutes), which clears every transfer this protocol legitimately carries — at the 16–64 KiB frame sizes seen on the wire that is roughly 3.5 GiB at 1 MiB/s. Raise it if your peers legitimately stream for longer, e.g. a multi-hour download on a slow link. Example: `3600000`
- `P2P_SENDTO_RESOLVE_MS`: `sendTo` stage 1 — address resolution. Defaults to `20000` (20 seconds). Example: `20000`
- `P2P_SENDTO_DIAL_MS`: `sendTo` stage 2 — dial. Defaults to `15000` (15 seconds). Example: `15000`
- `P2P_SENDTO_STREAM_MS`: `sendTo` stage 3 — stream open, command write and status read. Defaults to `10000` (10 seconds). Example: `10000`
- `P2P_SENDTO_TOTAL_MS`: Overall deadline for one `sendTo` **setup** phase, spanning all attempts. It bounds resolution, dial, stream open, the command write and the status frame; it deliberately does **not** bound the response body, which is bounded per frame by `P2P_STREAM_IDLE_TIMEOUT_MS` and in total by `P2P_STREAM_BODY_TIMEOUT_MS`. Defaults to `45000` (45 seconds), which is exactly one complete slow path (`20000 + 15000 + 10000`). Example: `45000`
- `P2P_SENDTO_MAX_ATTEMPTS`: Number of `sendTo` attempts, each with fresh per-stage signals. Defaults to `2`. Hard-capped at `5` — a larger value is clamped rather than ignored, so it cannot multiply the whole `sendTo` budget. Example: `2`
- `P2P_ADVERTISE_TIMEOUT_MS`: Budget for one `contentRouting.provide()`, i.e. advertising a DDO or a C2D capability string. Defaults to `20000` (20 seconds). Example: `20000`
- `P2P_PEERSTORE_GET_MS`: Budget for a local peerStore lookup. Defaults to `3000` (3 seconds). Example: `3000`
- `P2P_DISCOVERY_DIAL_MS`: Budget for the opportunistic dial of a newly discovered peer. Defaults to `10000` (10 seconds). Example: `10000`
- `P2P_COMMAND_MAX_INBOUND_STREAMS`: `maxInboundStreams` for the Ocean command protocol handler. Not a timeout; a plain positive integer. Defaults to `32` (libp2p's own default, stated explicitly so it is tunable). Example: `32`
- `P2P_FINDDDO_TIMEOUT_MS`: Overall FindDDO deadline across all providers. Defaults to `60000` (60 seconds). Example: `60000`
- `P2P_FINDDDO_PROVIDER_TIMEOUT_MS`: Budget for asking **one** provider for a DDO inside FindDDO. Providers are queried concurrently and the first legitimate answer ends the search, so this bounds a single branch rather than dividing `P2P_FINDDDO_TIMEOUT_MS` between them; a provider that exceeds it is abandoned while the others keep answering. It replaces the fixed inter-provider back-off that existed while providers were queried one at a time — nothing sleeps between providers now, so there is no interval left to configure. Defaults to `10000` (10 seconds). Example: `10000`
- `P2P_DDO_NOT_FOUND_CACHE_MS`: How long FindDDO remembers that a DDO id was found nowhere — not locally and not at any provider the DHT returned. The ids callers ask for are frequently ids that do not exist (a stale link, a client polling for something never published, a retry loop around a 404), and each such request otherwise costs a full provider walk plus a query to every provider it turns up. The entry is consulted **after** the local database lookup, never before, so a DDO this node holds is always returned regardless; all it can skip is the network half of the search. Kept short so a genuinely new DDO does not look missing after its publisher advertises it. Defaults to `30000` (30 seconds). Example: `30000`
- `P2P_RESOLVE_CACHE_MS`: Lifetime of the app-level "these are the peer's addresses" cache that sits in front of the connection, peer-store and DHT tiers. Distinct from `P2P_PEERSTORE_MAX_ADDRESS_AGE_MS`: that is how long an address stays valid, this is how long a burst of identical lookups is collapsed into one — a provider fan-out asks for the same peers repeatedly, and so does the indexer's decrypt loop. Correctness does not rest on the value, because an entry is dropped whenever a dial against it fails. Defaults to `45000` (45 seconds). Example: `45000`
- `P2P_RESOLVE_NEGATIVE_CACHE_MS`: Lifetime of the negative half of that cache — "this peer resolved to nothing". Deliberately a quarter of the positive lifetime: a resolved address is a durable fact backed by the peer store, while a failed resolution describes one instant, and the peer it describes comes back on its own schedule. Short enough that a negatively-cached peer becomes reachable again without a node restart, which is the property that makes a negative cache acceptable at all. A failed dial clears the negative entry too. Defaults to `15000` (15 seconds). Example: `15000`
- `P2P_SENDTO_MAX_CONCURRENCY`: Ceiling on concurrent outbound `sendTo` calls. Not a timeout; a plain positive integer. A send occupies a slot in libp2p's dial queue for its whole setup phase, and two paths fan out without a bound of their own — FindDDO's provider queries and the indexer's decrypt loop — so without this they can put more dials in flight than the dial queue runs, at which point unrelated traffic (bootstrap reconnects, discovery dials, DHT walks) queues behind them. A send that waits here has not yet started its deadline, so a deep queue costs latency and never turns into a timeout. Defaults to `25` — half of `P2P_connectionsMaxParallelDials`, and five whole FindDDO fan-outs at the provider maximum. Hard-capped at `200`; a larger value is clamped rather than ignored, so the guard stays in place. Example: `25`
- `P2P_READY_MIN_ROUTING_PEERS`: How many peers the DHT routing table must hold before the node reports its P2P interface as ready in the `p2pStatus` block of the status endpoint. Not a timeout; a plain positive integer. Gated on the routing table rather than on the connection count because queries are refused outright against an empty table (`allowQueryWithZeroPeers` is `false`), and a connection to a peer that does not speak the DHT protocol is not a peer a query can start from. Defaults to `4`, the number of disjoint lookup paths one query is configured to run — the smallest table at which a query can use the fan-out it is set up for. Example: `4`
- `P2P_INITIAL_QUERY_SELF_MS`: Delay before kad-dht runs its **first** self-query, the query whose results populate the routing table. Raising this is the fix rather than lowering it, which is worth spelling out: the self-query runs once at this interval and is then not run again for five minutes, and at kad-dht's own default of `1000` a fresh node has no DHT peers yet — bootstrap peers are only discovered after `P2P_BOOTSTRAP_TIMEOUT` (10 seconds) and each still has to be dialled — so the first query failed against an empty routing table and the table stayed empty for the next five minutes but for whatever arrived passively. Defaults to `20000` (20 seconds), which is `P2P_BOOTSTRAP_TIMEOUT` plus `P2P_DISCOVERY_DIAL_MS`, i.e. the point by which a bootstrap connection exists in the worst case; raise it in step if you raise either of those. Example: `20000`
- `P2P_PEERSTORE_MAX_ADDRESS_AGE_MS`: How long the peer store keeps a peer's multiaddrs before treating them as expired and dropping them from every read. libp2p's own default is `3600000` (1 hour), while a DHT provider record stays valid for **48 hours** — so with the library default the DHT kept returning providers whose addresses had already been discarded, and the lookup resolved to nothing. The expiry is not refreshed by re-learning the same address either: storing an address that is already present carries the previous observation timestamp forward, so a peer heard about continuously still expired an hour after it was first seen. This defaults to the provider-record lifetime instead, so a provider record and the addresses it points at expire together. The cost is a stale address for a peer that changed IP, which `sendTo` already absorbs by re-resolving DHT-only after a failed dial. Defaults to `172800000` (48 hours). Example: `172800000`
- `P2P_PEERSTORE_MAX_PEER_AGE_MS`: How long a peer *record* carrying no addresses survives before the peer store evicts it (libp2p's own default is `21600000`, 6 hours). It is held to **at least** `P2P_PEERSTORE_MAX_ADDRESS_AGE_MS`: a lower value would evict the record while the addresses it carries were still inside their own lifetime, which would silently undo the address setting. Set it below the address age and the address age is used. Defaults to `172800000` (48 hours). Example: `172800000`

## Policy Server

- `POLICY_SERVER_URL`: URI definition of PolicyServer, if any. See [the policy server documentation for more details](docs/PolicyServer.md).
- `POLICY_SERVER_API_KEY`: Optional API key sent by Ocean Node as `X-API-Key` when calling Policy Server.

## Additional Nodes (Test Environments)

- `NODE1_PRIVATE_KEY`: Used on test environments, specifically CI, represents the private key for node 1. Example: `"0xfd5c1ccea015b6d663618850824154a3b3fb2882c46cefb05b9a93fea8c3d215"`
- `NODE2_PRIVATE_KEY`: Used on test environments, specifically CI, represents the private key for node 2. Example: `"0x1263dc73bef43a9da06149c7e598f52025bf4027f1d6c13896b71e81bb9233fb"`

## Cron Jobs

- `CRON_DELETE_DB_LOGS`: Delete old logs from database Cron expression (DB logs only; file retention is `LOG_FILES_RETENTION_DAYS`). Example: `0 0 * * *` (runs every day at midnight)
- `CRON_CLEANUP_C2D_STORAGE`: Clear c2d expired resources/storage and delete old jobs. Example: `*/5 * * * *` (runs every 5 minutes)

## Node Metrics History

Powers the `getNodeMetrics` (live snapshot) and `getNodeMetricsHistory` (hourly averages) commands / REST routes. The history layer is stored in the database of the node, per instance (see `INSTANCE_ID` below). A minute sampler writes the same per-node aggregate the live command returns into a short-lived raw buffer, an hourly roll-up at minute `:05` averages each complete hour into `node_metrics_hourly`, and a daily sweep drops rows older than the retention window. The sampler **warns and skips** (persists no row) when there is no fresh compute aggregate — i.e. `C2D_METRICS_INTERVAL_SECONDS=0` or no engine has sampled yet — so all-zero rows never skew the averages. The live `getNodeMetrics` command still returns a (zeroed) snapshot in that case.

- `NODE_METRICS_HISTORY_ENABLED`: Enable/disable the node-metrics history sampler + roll-up + retention cron jobs. Defaults to enabled whenever a database is available. Set to `false` (also accepts `0`/`no`) to turn the history layer off; the live `getNodeMetrics` command is unaffected. Example: `true`
- `NODE_METRICS_SAMPLE_CRON`: Cron expression for the minute sampler. Defaults to `* * * * *` (every minute). Example: `* * * * *`
- `NODE_METRICS_RETENTION_DAYS`: How many days of hourly rows to keep before the daily retention sweep deletes them. Also clamps the range `getNodeMetricsHistory` will return. Defaults to `180` (~6 months). Example: `180`
- `INSTANCE_ID`: Identifies this node instance in the metrics history. Defaults to the peer id, which does not change when a container is made again. Instances that share one `PRIVATE_KEY` (HA) share one peer id: set a different `INSTANCE_ID` on each of them. Example: `node-1`

## Compute

- `C2D_DOWNLOAD_TIMEOUT`: Timeout (in seconds) for pulling the algorithm docker image during a C2D job. If the pull exceeds this timeout, the job fails with `PullImageFailed` instead of getting stuck. Defaults to `900` (15 minutes). Example: `900`

- `C2D_METRICS_INTERVAL_SECONDS`: How often (in seconds) the node samples live Docker runtime metrics (CPU, RAM, disk, network, block I/O, PIDs, exit info — plus NVIDIA GPU utilization/memory) for running compute jobs and services, persisting a snapshot onto the job record in the C2D database. These metrics are **owner-only**: they are never included in the escrow claim proof and never returned to anyone but the authenticated owner of the job/service. To that owner they come back **by default** on `COMPUTE_GET_STATUS` / `SERVICE_GET_STATUS` (no flag needed — see [API.md](API.md) for the `includeMetrics` override); an unauthenticated status call and the node-wide `serviceList` never return them. Set to `0` to disable collection entirely. Metrics are best-effort (up to one interval of staleness). Defaults to `10`. Example: `10`

- `GPU_METRICS`: Controls the GPU metrics collector. `auto` (default) detects and enables the NVIDIA (NVML) backend when a GPU host is available; `off` disables GPU collection. Requires the optional `koffi` dependency and `libnvidia-ml.so.1` reachable **by the node process** — note that a containerized node does not get the NVIDIA driver libraries just because the host has them, so this is the usual reason GPU metrics are missing (`could not bind libnvidia-ml.so.1`); [compute.md → Troubleshooting GPU metrics](compute.md#troubleshooting-gpu-metrics) lists every warning and its fix. If either is missing, GPU metrics are skipped (no `gpu` field) while container-level metrics continue; a failed NVML probe is retried with backoff (30 s, doubling to 10 min), so a driver that becomes ready later is picked up without a restart. GPU utilization/memory/temperature/power are sampled **host-wide** — every GPU visible to the node process is reported, idle ones included, so a card's health shows even when no job holds it — with an `in_use` label (`true`/`false`) marking devices currently allocated to a job; `ocean_compute_gpu_devices_in_use` counts the allocated ones. The host-wide export runs only when the node declares GPU `ComputeResource`s (`type: "gpu"`) in `DOCKER_COMPUTE_ENVIRONMENTS`; a node with GPUs but no declared GPU resource emits no host GPU gauges even if NVML is available. AMD and Intel backends are not yet implemented. Cadence reuses `C2D_METRICS_INTERVAL_SECONDS`. Defaults to `auto`. Example: `auto`

- `DISK_HARD_CAP`: Operator escape hatch for the disk hard-cap. When the host filesystem supports project quotas, the node caps a job/service's container root AND its data volume (`/data` for jobs, `/tmp/cache_bucket` for services) at the full rented `disk` each with a real filesystem quota, and turns the `du`/`df` sampling disk monitor **off** for that job (overflow then fails the in-container write with `ENOSPC` instead of producing a `DiskQuotaExceeded` stop). Support is probed per Docker daemon at startup and re-probed periodically (a real small-write-succeeds-then-overflow-is-blocked test, accepting both xfs `ENOSPC` and ext4 `EDQUOT`, so a daemon that accepts but ignores the option is treated as unsupported). Set `DISK_HARD_CAP` to `false` (also `0`, `off`, `no` — case-insensitive, whitespace trimmed) to force monitor-only mode even on a quota-capable host (e.g. if a host reports support but misbehaves); this value is read from the process environment at startup, so changing it requires restarting the node (the periodic re-probe reacts to host capability changes, not to an edited env var). Default (unset, or any other value such as `true`/`auto`) is *auto*: hard-cap is used when the probe passes, otherwise the sampling monitor runs exactly as before. An image that declares an extra `VOLUME` outside the capped set is auto-excluded from hard-cap (monitor kept). See [diskQuota.md](diskQuota.md) for the ~2× ceiling, the probe, the periodic re-probe, and how to enable xfs `pquota`/ext4 project quotas on the host. Example: `false`

- `SERVICE_TEMPLATES_PATH`: Path to a folder of operator-published Service-on-Demand template files (`*.json`, validated against the template schema). The folder is re-read on every `serviceTemplates` request, so templates can be added, edited, or removed without restarting the node. Maps to the `serviceTemplatesPath` config field. Defaults to `databases/serviceTemplates/`, which the image does not create — the operator mounts templates into it (a missing folder simply means no templates). See the [Services guide](services.md). Example: `/templates`

- `SERVICE_HF_MIRROR_URL`: Hugging Face mirror (e.g. DingoSpeed) for Service-on-Demand containers, as the containers reach it. When set, every service container gets `HF_ENDPOINT=<url>` and `HF_HUB_DISABLE_XET=1`, unless the service's own env (template `envVars` / `userData`) sets them; compute jobs are unaffected. Must be an `http://` or `https://` URL; an invalid value is logged and the feature stays off. Maps to `serviceHfMirrorUrl`. Unset by default. See [Services → Hugging Face mirror](services.md#hugging-face-mirror-dingospeed) for the DingoSpeed deployment. Example: `http://172.17.0.1:8092`

- `SERVICE_HF_CLIENT_PATCH`: Copy the node's `huggingface_hub` download-client patch (`hfpatch/sitecustomize.py`) into each service container at `/ocean/hfpatch/sitecustomize.py` (root-owned `0644`, via the Docker archive API before the container starts; no host folder or volume needed) and prepend `/ocean/hfpatch` to `PYTHONPATH` (keeping the image's or the service's own `PYTHONPATH` after it). Defaults to `true` when `SERVICE_HF_MIRROR_URL` is set and `false` otherwise. Never fails a service start: if the patch cannot be read or copied in, the service starts without it. Maps to `serviceHfClientPatch`. Example: `false`

- `PASS_CONTAINER_ENVS`: Node-owner environment variables injected into **every container the node spawns** — both C2D algorithm containers and Service-on-Demand containers. Use it for infrastructure that should be in effect for all jobs regardless of what the algorithm/service author set, e.g. `HF_ENDPOINT` for a local Hugging Face cache/mirror, an `HTTP_PROXY`/`NO_PROXY`, a registry mirror, or a `LOG_LEVEL`. Accepts **either** a JSON object or a JSON array of `KEY=value` strings (array entries split on the first `=`, so values may contain `=`):

  ```bash
  export PASS_CONTAINER_ENVS='{"HF_ENDPOINT":"http://172.17.0.1:8092","LOG_LEVEL":"debug"}'
  # equivalently:
  export PASS_CONTAINER_ENVS='["HF_ENDPOINT=http://172.17.0.1:8092","LOG_LEVEL=debug"]'
  ```

  **Precedence:** these node-owner vars **override** the algorithm/service author's own env on a key collision (the owner controls the infrastructure — this is also why an owner-set `HF_ENDPOINT` takes precedence over the `SERVICE_HF_MIRROR_URL` mirror default). The node's own pod-contract keys `DIDS` and `TRANSFORMATION_DID` are **reserved** and can never be overridden. Fail-soft: invalid input never blocks startup — it is logged and dropped, and the node still starts with the valid entries (or none). In the object form, numeric and boolean values are **converted to strings** (`{"RETRIES":3}` → `RETRIES=3`), while values that are neither string, number nor boolean (objects, arrays, `null`) are dropped. Invalid JSON, array entries that are not `KEY=value`, and invalid env-var names are also dropped. Maps to `passContainerEnvs`. Unset by default.

  > ⚠️ **Security:** every value is readable inside the container, which may run third-party algorithm/service code. Only put values that are safe to expose to compute consumers (endpoints, proxies, mirrors, log levels). **Never** put secrets, API tokens, cloud credentials or the node's `PRIVATE_KEY` here.

The `DOCKER_COMPUTE_ENVIRONMENTS` environment variable is used to configure Docker-based compute environments in Ocean Node. For the full guide — resources, GPU setup, constraints and pricing — see [Compute Configuration](compute.md).

`cpu`, `ram`, and `disk` resources are **auto-detected** from the host at startup. All resource values are expressed in natural units: CPU in cores, RAM and disk in GB.

The config has a two-level structure:
- **Connection level** (`C2DDockerConfig`): Docker connection details + optional hardware resource pool (GPUs, NICs, or overrides for auto-detected cpu/ram/disk)
- **Environment level** (`C2DEnvironmentConfig`): per-environment business rules (fees, access, durations) + lightweight resource refs

Each environment can also carry an optional `features` object (`computeJobs`, `services`, `serviceCache` — all default `true`). Setting `"features": { "serviceCache": false }` disables the persistent per-service `/tmp/cache_bucket` cache for services on that environment; see [Compute Configuration → Environment features](compute.md#environment-features) and [services.md](services.md#persistent-cache-tmpcache_bucket).

```json
[
  {
    "socketPath": "/var/run/docker.sock",
    "scanImages": false,
    "imageRetentionDays": 7,
    "imageCleanupInterval": 86400,
    "paymentClaimInterval": 3600,

    "resources": [
      { "id": "cpu", "total": 6 },
      { "id": "disk", "total": 50 }
    ],

    "serviceOnDemand": {
      "enabled": true,
      "nodeHost": "localhost",
      "hostPortRange": [30000, 32767],
      "minDurationSeconds": 0,
      "maxDurationSeconds": 86400,
      "allowImageBuild": false,
      "buildTimeoutSeconds": 300
    },

    "environments": [
      {
        "id": "default",
        "description": "CPU compute environment",
        "storageExpiry": 604800,
        "maxJobDuration": 3600,
        "minJobDuration": 60,
        "minServiceDuration": 600,
        "maxServiceDuration": 7200,
        "enableNetwork": false,
        "access": {
          "addresses": ["0x123", "0x456"],
          "accessLists": []
        },
        "fees": {
          "1": [
            {
              "feeToken": "0x967da4048cD07aB37855c090aAF366e4ce1b9F48",
              "prices": [{ "id": "cpu", "price": 1 }]
            }
          ]
        },
        "resources": [
          { "id": "cpu", "min": 1, "max": 4 },
          { "id": "ram", "min": 1, "max": 8 },
          { "id": "disk", "min": 1, "max": 50 }
        ],
        "free": {
          "maxJobDuration": 60,
          "minJobDuration": 10,
          "maxJobs": 3,
          "access": { "addresses": [], "accessLists": [] },
          "resources": [
            { "id": "cpu", "max": 1 },
            { "id": "ram", "max": 1 },
            { "id": "disk", "max": 1 }
          ]
        }
      }
    ]
  }
]
```

#### Connection-level fields

- **socketPath** / **host** / **port** / **protocol** / **caPath** / **certPath** / **keyPath**: Docker connection settings.
- **scanImages**: Scan algorithm images for vulnerabilities with Trivy. Default: `false`
- **scanImageDBUpdateInterval**: Vulnerability DB update interval in seconds. Default: `43200` (12 hours)
- **imageRetentionDays**: How long to keep Docker images, in days. Default: `7`
- **imageCleanupInterval**: Image cleanup interval in seconds. Min: `3600`, Default: `86400`
- **paymentClaimInterval**: Payment claim interval in seconds. Min: `60`, Default: `3600`
- **resources** *(optional)*: Hardware resource pool for this connection. `cpu`, `ram`, and `disk` are auto-detected from the host — include them only to cap their totals or to add custom resources (GPUs, NICs, etc.).
  - **id**: Resource identifier. `cpu`, `ram`, `disk` are built-in; any other string defines a custom resource.
  - **kind**: `"discrete"` (non-fungible device, e.g. GPU) or `"fungible"` (interchangeable units, e.g. CPU). Auto-inferred: `"discrete"` if `init` is present, `"fungible"` otherwise.
  - **shareable** *(discrete only)*: `true` allows multiple jobs to use the device simultaneously (NIC, TPM). Default: `false`. **Not allowed** on `type: "gpu"` or `type: "fpga"`.
  - **total**: Total units available. Capped at the physical host limit.
  - **cpuList** *(cpu resource only)*: Restricts which host core IDs compute containers may be pinned to. Comma-separated core IDs and/or integer ranges, e.g. `"3"`, `"0-1,3"` or `"32-63"`. Ranges `a-b` must have `b` strictly greater than `a`, all parts must be ascending and non-overlapping, core IDs may not exceed `8192`, and every core ID must exist on the host — otherwise the node fails to start with an error. Mutually exclusive with **total**: the cpu resource must specify exactly one of the two, and with `cpuList` the effective total is the number of listed cores.
  - **min** / **max**: Per-job minimum/maximum.
  - **description**, **platform**, **driverVersion**: Informational metadata.
  - **memoryTotal**: GPU VRAM string (e.g. `"16 GiB"`, `"40960 MiB"`, `"8GB"`). **Required for `type: "gpu"` resources** — the node fails to start if it is missing or not a valid amount. Returned to consumers in `getComputeEnvironments`. Informational for other resource kinds.
  - **init**: Docker device configuration (`deviceRequests` for NVIDIA, `advanced` for AMD/Intel). See [Compute Configuration](compute.md#configuring-gpus).
  - **constraints**: Cross-resource requirements. `{ "id": "ram", "min": 4 }` means renting this resource also requires 4 GB RAM.

#### Environment-level fields

- **id** *(optional)*: Stable identifier for the environment. Used to compute the environment hash.
- **description**: Human-readable description.
- **storageExpiry**: Seconds before compute results expire.
- **maxJobDuration** / **minJobDuration**: Maximum/minimum **compute job** duration in seconds. These do not apply to services.
- **minServiceDuration** *(optional)*: Minimum **service** duration in seconds, for service-on-demand. SERVICE_START rejects a shorter duration and SERVICE_EXTEND rejects a shorter top-up — it is a minimum purchase, not a rounding rule, so anything accepted is billed for its actual duration (rounded up to whole minutes). Must not exceed `maxServiceDuration`, or the node refuses to start. Omit to fall back to this environment's `minJobDuration` — which is what services were already priced at. A value below the daemon's `serviceOnDemand.minDurationSeconds` is raised to it at startup, with a warning. Advertised to clients as `minServiceDuration`.
- **maxServiceDuration** *(optional)*: Maximum **service** duration in seconds, for service-on-demand. Omit to inherit the daemon's `serviceOnDemand.maxDurationSeconds` (default 86400). That daemon value is a hard ceiling — an environment can only lower it, and a larger value is clamped at startup with a warning. Advertised to clients on every environment as `maxServiceDuration`.
- **maxJobs**: Maximum simultaneous paid jobs.
- **buildTimeoutSeconds** *(optional)*: Maximum wall-clock seconds an inline-`dockerfile` image build may run for **paid** jobs in this environment, before the build is aborted. This is a short budget separate from `maxJobDuration` (a build should take minutes, not the job's full lifetime), and it is always capped at the job's own duration. Omit to fall back to the daemon's `serviceOnDemand.buildTimeoutSeconds`, then the built-in default of `300`. (Free jobs use `free.buildTimeoutSeconds` instead.)
- **enableNetwork**: Whether algorithm containers can make outbound network connections. Default: `false`
- **access**: Access control for paid jobs.
  - **addresses**: Ethereum addresses allowed to submit jobs. Empty + no accessLists = open access.
  - **accessLists**: AccessList NFT contract addresses. NFT holders can submit jobs.
- **fees**: Fee structure per chain.
  - **feeToken**: ERC-20 token address for payment.
  - **prices**: `[{ "id": "<resource-id>", "price": <per-unit-per-minute> }]`
- **resources**: Lightweight refs to the connection pool. `cpu`, `ram`, `disk` are always available.
  - **id**: Must match a connection-level resource id, or `cpu` / `ram` / `disk`.
  - **total**: Env aggregate ceiling — max units all running jobs in this env can use simultaneously. Omit for no per-env cap.
  - **min** / **max**: Per-job limits for this environment (further restricted from pool values).
  - **constraints**: Per-env override for pool-level constraints. Replaces (not merges) the pool constraints. Set `[]` to remove constraints for this env.
- **free** *(optional)*: Free tier configuration.
  - **maxJobDuration** / **minJobDuration** / **maxJobs**: Free job limits.
  - **allowImageBuild**: Allow image builds on free jobs. Default: `false`
  - **buildTimeoutSeconds** *(optional)*: Maximum wall-clock seconds an inline-`dockerfile` image build may run for **free** jobs, before the build is aborted. Separate from `maxJobDuration` and always capped at the job's own duration. Omit to fall back to the daemon's `serviceOnDemand.buildTimeoutSeconds`, then the built-in default of `300`.
  - **access**: Same structure as the paid access field.
  - **resources**: Same structure as environment resources — lightweight refs limiting what free jobs can request.

> **Strict isolation**: If you need strict physical CPU isolation between environments (e.g., for regulated data), run each environment on a separate Docker connection. All environments on the same connection share the same CPU core pool dynamically.

#### Migration from old format

The old format placed hardware details (`init`, `driverVersion`, etc.) inside environments. This is now **a startup error**.

**Old (rejected):**
```json
[{ "socketPath": "...", "environments": [{ "resources": [{ "id": "myGPU", "init": {...} }] }] }]
```

**New:**
```json
[{
  "socketPath": "...",
  "resources": [{ "id": "myGPU", "kind": "discrete", "total": 1, "init": {...} }],
  "environments": [{ "resources": [{ "id": "myGPU" }] }]
}]
```

Move all `init`, `driverVersion`, `platform`, `memoryTotal`, `type`, `kind`, and `constraints` fields to the connection-level `resources` array. Environment resources keep only `id` and optionally `total`/`min`/`max`/`constraints`.

### Docker Registry Authentication

- `DOCKER_REGISTRY_AUTHS`: JSON object mapping Docker registry URLs to authentication credentials. Used for accessing private Docker/OCI registries when validating and pulling Docker images. Each registry entry must provide either `username`+`password` or `auth`. Example:

```json
{
  "https://registry-1.docker.io": {
    "username": "myuser",
    "password": "mypassword"
  },
  "https://ghcr.io": {
    "username": "myuser",
    "password": "ghp_..."
  },
  "https://registry.gitlab.com": {
    "auth": "glpat-..."
  }
}
```

**Configuration Options:**

- **Registry URL** (key): The full registry URL including protocol (e.g., `https://registry-1.docker.io`, `https://ghcr.io`, `https://registry.gitlab.com`)
- **username** (optional): Username for registry authentication. Required if using password-based auth.
- **password** (optional): Password or personal access token for registry authentication. Required if using username-based auth.
- **auth** (optional): Authentication token (alternative to username+password). Required if not using username+password.

**Notes:**

- For Docker Hub (`registry-1.docker.io`), you can use your Docker Hub username and password, or a personal access token (PAT) as the password.
- For GitHub Container Registry (GHCR), use your GitHub username with a personal access token (PAT) as the password, or use a token directly.
- For GitLab Container Registry, use a personal access token (PAT) or deploy token.
- The registry URL must match exactly (including protocol) with the registry used in the Docker image reference.
- If no credentials are configured for a registry, the node will attempt unauthenticated access (works for public images only).

**Security: realm-host credential binding.** When a registry replies with a `401` and a `www-authenticate: Bearer realm="..."` challenge, the node fetches a bearer token from the `realm` URL. Standard registries legitimately serve this token endpoint on a **different** host than the registry itself (Docker Hub: `registry-1.docker.io` → `auth.docker.io`; GitLab: `registry.gitlab.com` → `gitlab.com`), so the node still fetches the token — but to prevent a malicious or misconfigured registry from pointing `realm` at an arbitrary host and **harvesting the operator's Basic credentials**, those credentials are only attached when the realm host is **trusted** and the realm is `https`. A realm host is trusted when it (a) **equals the registry host**, (b) is one of the **built-in** well-known realms for that registry (`auth.docker.io` for Docker Hub, `gitlab.com` for GitLab — so authenticated pulls from them work out of the box), (c) is listed in `ALLOWED_DOCKER_REGISTRY_REALMS`, or (d) is listed in `ALLOWED_DOCKER_REGISTRIES`. When the realm host is not trusted, the token is fetched **anonymously** (no credentials sent), which keeps anonymous public pulls working without leaking credentials. Credentialed token fetches also use `redirect: error` so the credential header cannot follow a redirect off the vetted host. Credentials are only ever sent to the exact registry host they are configured under (`getDockerRegistryAuth` is keyed by exact host), so an image naming an unknown registry receives no credentials.

For a per-registry breakdown of which setups work out of the box versus which need `ALLOWED_DOCKER_REGISTRY_REALMS` (notably **self-hosted GitLab**, whose token endpoint is on a different host than its registry), see [compute.md → Container registry security → Private-registry support at a glance](compute.md#private-registry-support-at-a-glance).

---

## Private Docker Registries with Per-Job Authentication

In addition to node-level registry authentication via `DOCKER_REGISTRY_AUTHS`, you can provide encrypted Docker registry authentication credentials on a per-job basis. This allows different users to use different private registries or credentials for their compute jobs.

### Overview

The `encryptedDockerRegistryAuth` parameter allows you to securely provide Docker registry credentials that are:

- Encrypted using ECIES (Elliptic Curve Integrated Encryption Scheme) with the node's public key
- Validated to ensure proper format (either `auth` string OR `username`+`password`)
- Used only for the specific compute job, overriding node-level configuration if provided

### Encryption Format

The `encryptedDockerRegistryAuth` must be:

1. A JSON object matching the Docker registry auth schema (see below)
2. Encrypted using ECIES with the node's public key
3. Hex-encoded as a string

**Auth Schema Format:**

The decrypted JSON must follow this structure:

```json
{
  "username": "myuser",
  "password": "mypassword"
}
```

OR

```json
{
  "auth": "base64-encoded-username:password"
}
```

OR (all fields present)

```json
{
  "username": "myuser",
  "password": "mypassword",
  "auth": "base64-encoded-username:password"
}
```

**Validation Rules:**

- Either `auth` string must be provided (non-empty), OR
- Both `username` AND `password` must be provided (both non-empty)
- Empty strings are not accepted

### Usage Examples

#### 1. Paid Compute Start (`POST /api/services/compute`)

```json
{
  "command": "startCompute",
  "consumerAddress": "0x...",
  "signature": "...",
  "nonce": "123",
  "environment": "0x...",
  "algorithm": {
    "meta": {
      "container": {
        "image": "registry.example.com/myorg/myimage:latest"
      }
    }
  },
  "datasets": [],
  "payment": { ... },
  "encryptedDockerRegistryAuth": "0xdeadbeef..." // ECIES encrypted hex string
}
```

#### 2. Free Compute Start (`POST /api/services/freeCompute`)

```json
{
  "command": "freeStartCompute",
  "consumerAddress": "0x...",
  "signature": "...",
  "nonce": "123",
  "environment": "0x...",
  "algorithm": {
    "meta": {
      "container": {
        "image": "ghcr.io/myorg/myimage:latest"
      }
    }
  },
  "datasets": [],
  "encryptedDockerRegistryAuth": "0xdeadbeef..." // ECIES encrypted hex string
}
```

#### 3. Initialize Compute

The `initialize` command accepts `encryptedDockerRegistryAuth` as part of the command payload, as it validates the image

```json
{
  "command": "initialize",
  "datasets": [...],
  "algorithm": {
    "meta": {
      "container": {
        "image": "registry.gitlab.com/myorg/myimage:latest"
      }
    }
  },
  "environment": "0x...",
  "payment": { ... },
  "consumerAddress": "0x...",
  "maxJobDuration": 3600,
  "encryptedDockerRegistryAuth": "0xdeadbeef..." // ECIES encrypted hex string
}
```

### Encryption Process

To create `encryptedDockerRegistryAuth`, you need to:

1. **Prepare the auth JSON object:**

   ```json
   {
     "username": "myuser",
     "password": "mypassword"
   }
   ```

2. **Get the node's public key** (available via the node's API or P2P interface)

3. **Encrypt the JSON string** using ECIES with the node's public key

4. **Hex-encode the encrypted result**

### Behavior

- **Priority**: If `encryptedDockerRegistryAuth` is provided, it takes precedence over node-level `DOCKER_REGISTRY_AUTHS` configuration for that specific job
- **Validation**: The encrypted auth is decrypted and validated before the job starts. Invalid formats will result in an error
- **Scope**: The credentials are used for:
  - Validating the Docker image exists (during initialize)
  - Pulling the Docker image (during job execution)
- **Security**: Credentials are encrypted and only decrypted by the node using its private key

### Error Handling

If `encryptedDockerRegistryAuth` is invalid, you'll receive an error:

- **Decryption failure**: `Invalid encryptedDockerRegistryAuth: failed to parse JSON - [error message]`
- **Schema validation failure**: `Invalid encryptedDockerRegistryAuth: Either 'auth' must be provided, or both 'username' and 'password' must be provided`

### Notes

- The `encryptedDockerRegistryAuth` parameter is optional. If not provided, the node will use `DOCKER_REGISTRY_AUTHS` configuration or attempt unauthenticated access
- The registry URL in the Docker image reference must match the registry you're authenticating to
- For Docker Hub, use `registry-1.docker.io` as the registry URL
- Credentials are stored encrypted in the job record and decrypted only when needed for image operations
