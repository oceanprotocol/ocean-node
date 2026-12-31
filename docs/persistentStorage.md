# Persistent Storage

This document describes Ocean Node **Persistent Storage** at a high level: what it is, how it is structured, how access control works, and how to use it via **P2P commands** and **HTTP endpoints**.

---

## What it is

Persistent Storage is a simple bucket + file store intended for **long-lived artifacts** that Ocean Node needs to keep across requests and across restarts, and to reference later (e.g. as file objects for compute).

> **Not the same as a service's `/tmp/cache_bucket`.** A Service-on-Demand container also gets a persistent cache volume mounted at `/tmp/cache_bucket` (see [services.md](services.md#persistent-cache-tmpcache_bucket)). That cache is **node-local**, scoped to the service reservation, **ephemeral** (deleted when the reservation expires), and has **no separate billing** — it counts only against the service's rented `disk`. Persistent Storage buckets, in contrast, are addressable artifacts with their own lifecycle and access control. The two are unrelated despite the similar name.

Key primitives:

- **Bucket**: a logical container for files.
- **File**: binary content stored inside a bucket.
- **Bucket registry**: the `buckets` store of the node database (a table on SQLite and PostgreSQL, an index on Elasticsearch) that keeps bucket metadata (owner, access lists, createdAt).

---

## Architecture (high level)

### Components

- **Handlers (protocol layer)**: `src/components/core/handler/persistentStorage.ts`
  - Implements protocol commands such as create bucket, list files, upload, delete, and get buckets.
  - Validates auth (token or signature) and applies high-level authorization checks.

- **Persistent storage backends (storage layer)**: `src/components/persistentStorage/*`
  - `PersistentStorageFactory`: shared functionality (bucket registry, access list checks).
  - `PersistentStorageLocalFS`: local filesystem backend.
  - `PersistentStorageS3`: S3-compatible object-store backend (AWS S3, Ceph RGW, MinIO, …) — file-store operations implemented; see [S3 backend](#s3-backend) for the current scope.

- **HTTP routes (HTTP interface)**: `src/components/httpRoutes/persistentStorage.ts`
  - Exposes REST-ish endpoints under `/api/services/persistentStorage/...` that call the same handlers.

### Data storage

Persistent Storage uses two stores:

1. **Bucket registry (node database)**

- Table or index: `buckets` (id = `bucketId`). Backed identically on **SQLite, PostgreSQL and Elasticsearch** (the shared SQL registry serves the first two; an Elasticsearch index serves the third). Older databases are migrated in place (new columns added idempotently).
- Fields:
  - `bucketId` (primary key)
  - `owner` (address, stored as a string)
  - `accessListJson` (JSON-encoded access list array)
  - `createdAt` (unix timestamp)
  - `label` (optional human-readable name)
  - `maxSizeBytes` (the node-defined per-bucket disk quota applied to this bucket, in bytes; node-set, not caller-set in this phase)
  - `projectId` (XFS/ext4 project id tagged on the bucket subtree, so quotas can be reconciled at startup)

2. **Backend data**

- `localfs`: writes file bytes to the configured folder under `buckets/<bucketId>/<fileName>`.
- `s3`: layout depends on `options.mode` (see
  [S3 layout & per-bucket hard quotas](#s3-layout--per-bucket-hard-quotas-optionsmode)):
  - `prefix` (default): all logical buckets share one real S3 bucket (`options.bucket`); each logical
    `bucketId` is a key prefix, so an object's key is `<objectKey>/buckets/<bucketId>/<fileName>`
    (`objectKey` is an optional prefix, trimmed of surrounding slashes).
  - `realBucket` (Ceph RGW): each logical bucket is its **own** real S3 bucket
    `<realBucketPrefix><bucketId>` and files sit at its root (key = bare `<fileName>`).
  - Bucket metadata (ownership, access lists) always lives in the registry, same as localfs.

---

## Ownership and access control

### Ownership

Every bucket has a single **owner** address, stored in the bucket registry.

- When a bucket is created, the node sets:
  - `owner = consumerAddress` (normalized via `ethers.getAddress`)

### Bucket access lists (read vs write)

Each bucket stores **two** access lists (each a per-chain list of access-list contract addresses):

```ts
export interface AccessList {
  [chainId: string]: string[]
}
```

- **`accessLists`** — the **read/use** list. A member may read the bucket (list/download/checksum) and mount it **read-only** (`mode: "ro"`), and may use its files as compute inputs.
- **`writeAccessLists`** — the **write** list. A member may additionally **upload/delete** and mount the bucket **read-write** (`mode: "rw"`), including as an `outputBucketId`. **Write implies read.**

The **owner** always has full read + write access. A consumer on the read list only is **denied** a write/`rw` request (HTTP 403 / `PersistentStorageAccessDeniedError`). Both lists can be set at bucket-create time and later changed by the owner with the update command (`PATCH persistentStorage/buckets/:bucketId`, fields `accessLists` / `writeAccessLists` — see [Update bucket](#update-bucket-rename--access-lists)); a non-empty list requires [bucket sharing](#bucket-sharing-toggle) to be enabled. When sharing is off, only the owner can access the bucket at all.

> **Upgrade note (read/write split).** Before this split a bucket had a **single** access list that governed read *and* write, so any shared member could upload, delete, or use the bucket as an `outputBucketId`. The write list is new, and buckets created by an older node upgrade with an **empty `writeAccessLists`** — so after upgrade **only the owner can write** to a pre-existing bucket. Previously-shared members will get **403** on upload/delete/output (and `serviceExtend`/`serviceRestart` for their running services that write to such a bucket will fail). To restore write sharing the owner simply updates the bucket in place: `PATCH persistentStorage/buckets/:bucketId` with the intended members on `writeAccessLists` (bucket sharing must be enabled). The update takes effect on new operations (uploads, new mounts) immediately; there is **no need to create a new bucket or copy data**. (For already-running workloads a granted/revoked member takes effect on a running **service** within one bucket-policy tick, while a running **compute job** is not ACL-re-checked mid-run — it keeps its admitted access until it ends, bounded by `maxJobDuration`.) This tightening is intentional (read-only sharing must not imply write); it only affects deployments that had sharing enabled with non-owner writers, and only until the owner re-grants write.

### Bucket sharing toggle

Bucket sharing is **off by default**. Node operators turn it on with `persistentStorage.allowBucketSharing: true` (or the env var `PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING=true`, which overrides the config). While it is on, the bucket access list works as described above.

When sharing is disabled (the default):

- `createBucket` rejects a non-empty `accessLists` with **HTTP 400**; send `accessLists: []`.
- Bucket access lists are ignored: only the bucket **owner** can list, upload, download, delete, get file objects, mount the bucket in a compute job / service, or use it as an output bucket. Everyone else gets **HTTP 403**.
- `getBuckets` returns an empty list unless the caller is the `owner`.
- Access lists already stored on existing buckets are kept, so turning sharing back on restores access.
- Node status reports the setting as `persistentStorage.allowBucketSharing`.

### Where checks happen

Access checks happen at two levels:

1. **Backend enforcement** (required)

- Backend operations `listFiles`, `uploadFile`, `deleteFile`, and `getFileObject` all require `consumerAddress`.
- The base class helper `assertConsumerAllowedForBucket(consumerAddress, bucketId, mode)` loads the bucket ACLs and throws `PersistentStorageAccessDeniedError` if the consumer is not allowed in the requested `mode`. Read paths pass `'ro'` (read list or write list); write paths — `uploadFile`, `deleteFile`, the output mount, and a `getDockerBucketMountObject` called with `mode: 'rw'` — pass `'rw'` and require **write-list** membership.

2. **Handler enforcement** (command-specific)

- `createBucket`: additionally checks the node-level allow list `config.persistentStorage.accessLists` (who can create buckets at all).
- `getBuckets`: queries registry rows filtered by `owner` and then:
  - if `consumerAddress === owner`: returns all buckets for that owner
  - else: returns only the buckets whose ACL includes the consumer (a bucket with an empty ACL is never listed to others; nothing is listed when sharing is disabled)

### Error behavior

- Backends throw `PersistentStorageAccessDeniedError` when forbidden.
- Handlers translate that into **HTTP 403** / `status.httpStatus = 403`.

---

## Features

### Supported today

- **Create bucket**
  - Creates a bucket id (UUID), persists it in the `buckets` index with `owner` and `accessListJson`. On localfs it also creates a local directory and the node applies its configured [per-bucket disk quota](#per-bucket-disk-quotas) automatically; on s3 no object is created (the key prefix is implicit) but S3 reachability is verified first.

- **Update bucket (rename / access lists)**
  - Owner-gated change of a bucket's `label` and/or its read/write **access lists** (`accessLists` / `writeAccessLists`) via `PATCH persistentStorage/buckets/:bucketId`. PATCH semantics: an omitted field is left unchanged, an empty array clears a list. Setting a non-empty list requires bucket sharing to be enabled. This is how an owner adds or removes readers/writers on an existing bucket — no need to recreate it.

- **Mount whole buckets into compute/services**
  - Declare `buckets: [{ bucketId, mode }]` on compute/service start — see [Mounting whole buckets](#mounting-whole-buckets-into-compute-jobs-and-services). Supported on the localfs backend; not on s3.

- **List buckets (by owner)**
  - Returns buckets from the registry filtered by `owner` (mandatory arg).
  - Applies ACL filtering for non-owners.

- **Upload file**
  - Writes a stream to the backend.
  - Enforces bucket ACL.

- **List files**
  - Returns file metadata (`name`, `size`, `lastModified`) for a bucket.
  - Enforces bucket ACL.

- **Download file**
  - Streams the raw file bytes back to the caller (HTTP or P2P).
  - Enforces bucket ACL.

- **Delete file**
  - Deletes the named file from the bucket.
  - Enforces bucket ACL.

- **getFileObject**
  - Returns fileObject format for c2d use
  - Enforces bucket ACL.

### S3 backend

The `s3` backend implements the full file-store surface above (create bucket, list buckets, upload,
list files, download incl. byte-range, delete, getFileObject, checksum/info) against any
S3-compatible endpoint (AWS S3, Ceph RGW, MinIO). It behaves identically to localfs at the handler
level — same ACL, same UUID `bucketId` and `fileName` validation (no path separators), same bucket
registry. The S3 client is SSRF-guarded: the operator-supplied `endpoint` is validated against
`ALLOWED_PRIVATE_URL_RANGES` at startup and every connection is resolved through a validating
`dns.lookup`. A private/loopback endpoint (e.g. MinIO on `localhost`) must be listed in
`ALLOWED_PRIVATE_URL_RANGES`.

### S3 layout & per-bucket hard quotas (`options.mode`)

The S3 backend has two layouts, selected by `options.mode`:

- **`prefix`** (default): every logical bucket shares the one real `bucket`, keyed by
  `<objectKey>/buckets/<bucketId>/`. Simple and portable (works on any S3), but the node does **not**
  hard-enforce a per-bucket size — the only ceiling is a remote quota on the whole shared bucket.
- **`realBucket`** (**Ceph RGW only**): each logical bucket is its own real S3 bucket named
  `<realBucketPrefix><bucketId>` (default prefix `on-ps-`), and the node sets a **hard per-bucket size
  quota** on it through the RGW **Admin Ops API** (`PUT /admin/bucket?quota`, SigV4-signed with the
  admin keys; `max-size` is in **bytes**). On bucket create the quota is set to `maxBucketSizeBytes`,
  which in `realBucket` mode **must be > 0** — the node refuses to start otherwise, so no bucket is ever
  created uncapped. The backend also exposes an internal `setBucketQuota(bucketId, bytes)` seam (rejects
  a non-positive size — `max-size=0` would *lock* the bucket) that a paid-storage layer will call to
  apply a bucket's paid size.

  > **`maxBucketSizeBytes` is re-applied at startup.** The node sets each real bucket's RGW quota at
  > create time **and reconciles it on every startup** (`reconcileQuotas()`): for each `realBucket` row it
  > re-applies the **recorded paid `sizeGB`** for a paid bucket, or the current **node-wide**
  > `maxBucketSizeBytes` for an unsized (free/legacy) bucket. Two consequences follow. First, changing
  > `maxBucketSizeBytes` (or `PERSISTENT_STORAGE_MAX_BUCKET_SIZE`) **does** alter existing *unsized*
  > buckets — the new value is re-applied to them at the next restart (paid buckets keep their own
  > `sizeGB`-derived cap, since reconcile reads it from the row, so the node-wide value never clobbers a
  > paid quota). Second, a cap you set by hand on an unsized bucket with `radosgw-admin quota set` is
  > **overwritten by the node-wide value at the next restart**; to give a single bucket a durable
  > different cap, record it as that bucket's paid `sizeGB` (call the `setBucketQuota` seam / buy a pack)
  > rather than editing RGW directly. Bucket deletion empties and removes the real bucket (so neither the
  > bucket nor its quota leaks); teardown is idempotent (a `NoSuchBucket` on retry is treated as already-gone).

  > **Note:** `deleteBucket` is currently an **internal seam** — there is no delete route/caller on this
  > branch; it is exercised by tests and will be driven by the paid-buckets sweep once that lands. A
  > future tenant-facing delete must add an owner check at the call site.

  `realBucket` mode requires `adminAccessKeyId`, `adminSecretAccessKey` and `bucketOwnerUid` (the RGW
  uid that owns the data buckets); the node refuses to start without them, and validates the admin
  endpoint/credentials at startup with a read-only Admin Ops probe (so a bad admin key/cap fails fast
  rather than on the first bucket create — grant the admin user `buckets=*`, i.e. read **and** write).
  Each logical bucket consumes one real bucket, so raise the data user's RGW `max_buckets` (default
  1000) accordingly; hitting it surfaces as a clear "bucket limit reached" error. The admin endpoint
  defaults to `endpoint`, honours any base path in the URL (reverse-proxy sub-paths), and is subject to
  the same SSRF policy. **This mode is Ceph-specific** — AWS S3 has no per-bucket size quota, and other
  S3 systems (MinIO, Swift, …) use different, non-S3 quota APIs, so keep `prefix` there.

#### How per-bucket size is (or isn't) enforced

Whether a bucket's size is actually capped depends entirely on the backend and mode. This is the key
difference between the layouts:

| Backend / mode        | Per-bucket hard cap? | Mechanism | Precision |
|-----------------------|----------------------|-----------|-----------|
| `localfs`             | **Yes** | kernel XFS/ext4 project quota on the bucket subtree | **exact** — the over-quota write fails with `EDQUOT` at the syscall |
| `s3` + `prefix`       | **No** (per bucket) | none — S3 cannot quota a key prefix | n/a; only a quota on the *whole shared bucket* exists (a global cap shared by all tenants), set out-of-band by the operator |
| `s3` + `realBucket`   | **Yes** (Ceph only) | RGW per-bucket quota via the Admin Ops API | **eventual** — RGW checks usage against cached stats (`rgw_bucket_quota_ttl`, default ~600 s), so a burst can briefly overshoot before writes are refused |

Practical consequences:

- **`prefix` mode does not hard-enforce a user's paid size at all.** A bucket can grow until the
  *shared* bucket's own quota (if any) is hit, which then affects every tenant at once. Use `prefix`
  only where a per-bucket hard cap is not required (e.g. trusted/internal use), or pair it with
  billing that does not depend on the node refusing over-quota writes.
- **`realBucket` mode hard-enforces per bucket, but eventually.** The cap is real (RGW refuses writes
  once a bucket is over quota), but not byte-exact in time: treat `maxBucketSizeBytes` as a tight
  ceiling, not an instantaneous cutoff. Lower `rgw_bucket_quota_ttl` on the cluster to tighten it.
- **Compute `rw` mounts** are admitted on S3 because write-only data streams to the remote and the
  read+write VFS cache is given a `vfs-cache-max-size` sized from the job's disk reservation (see
  [S3 + compute mounting](#s3--compute-mounting-phase-3)); the *logical bucket* size is bounded by
  the backing store's quota — which, again, only actually exists per-bucket in `realBucket` mode.
  > **Host-side cache is a SOFT bound.** `vfs-cache-max-size` is a target rclone enforces by evicting
  > *closed, clean* cache items; it cannot reclaim a file a workload holds **open read-write** or
  > **dirty** (not-yet-uploaded) data, so a writer can transiently grow the plugin's VFS cache past
  > the reservation. Those bytes live in the rclone **plugin container**, outside the job's disk
  > accounting. The node treats this as a soft bound and does **not** reject `rw` S3 mounts for it;
  > an operator who needs a hard guarantee should place the volume plugin's cache directory on its own
  > disk-quota'd / isolated filesystem as part of the plugin deployment. Read-only mounts stream and
  > do not buffer dirty data, so they are unaffected.

#### Setting up Ceph RGW for `realBucket` mode

`realBucket` mode needs two things from RGW: a **data** S3 user that owns the buckets, and **admin**
credentials with the bucket caps the Admin Ops quota API requires. The simplest setup is a single
user that is both.

1. **Create the data/admin user** with S3 keys, the bucket caps (`buckets=*` = read for the startup
   probe + write to set quotas), and a high `max-buckets` (each logical bucket consumes one real
   bucket, so the RGW default of 1000 will cap how many logical buckets the node can create):

   ```bash
   radosgw-admin user create \
     --uid=ocean-ps \
     --display-name="Ocean persistent storage" \
     --access-key="<DATA_KEY>" \
     --secret-key="<DATA_SECRET>" \
     --max-buckets=1000000
   radosgw-admin caps add --uid=ocean-ps --caps="buckets=*"
   ```

   - `bucketOwnerUid` in the node config is this `--uid` (`ocean-ps` here) — it must match the uid that
     **owns** the real buckets (i.e. the owner of the data access key), because the Admin Ops quota
     call is scoped to `uid` + `bucket`.
   - To split roles instead, create a separate admin user (`--caps="buckets=*"`) and keep the data
     user without special caps; then set `admin*` to the admin user's keys but keep `bucketOwnerUid`
     as the **data** user's uid (the bucket owner). A `--system`/`--admin` user also works (this is
     what Barge's single-node RGW uses).

2. **(Optional) tighten enforcement latency.** The default quota TTL lets usage overshoot for up to
   ~10 min. Lower it cluster-wide if you need a tighter cap:

   ```bash
   ceph config set global rgw_bucket_quota_ttl 30   # seconds
   ```

3. **Point ocean-node at it** (see the example below). The node validates the admin endpoint and
   credentials at startup (a read-only Admin Ops probe), so a wrong key or missing cap fails fast.

#### Example ocean-node config (`realBucket`)

Config-file form (`config.json` → `persistentStorage`):

```jsonc
{
  "persistentStorage": {
    "enabled": true,
    "type": "s3",
    "allowBucketSharing": false,
    "maxBucketSizeBytes": 107374182400,          // 100 GiB per-bucket hard cap (REQUIRED > 0 here)
    "options": {
      "endpoint": "https://rgw.example.com",      // RGW S3 endpoint
      "bucket": "unused-in-realbucket",           // still REQUIRED by the schema, but unused in realBucket mode
      "accessKeyId": "<DATA_KEY>",
      "secretAccessKey": "<DATA_SECRET>",
      "forcePathStyle": true,                      // path-style addressing for Ceph/MinIO/etc.
      "mode": "realBucket",
      "adminEndpoint": "https://rgw.example.com",  // optional, defaults to endpoint; a base path (…/rgw) is honoured
      "adminPath": "admin",                        // optional, default "admin"
      "adminAccessKeyId": "<ADMIN_KEY>",           // = DATA_KEY if the same user is data+admin
      "adminSecretAccessKey": "<ADMIN_SECRET>",
      "bucketOwnerUid": "ocean-ps",                // the uid that OWNS the buckets (owner of DATA_KEY)
      "realBucketPrefix": "on-ps-"                 // optional, default "on-ps-"
    }
  }
}
```

Environment form — the whole object goes in `PERSISTENT_STORAGE` (the per-field env overrides like
`PERSISTENT_STORAGE_MAX_BUCKET_SIZE` still apply to the top-level fields):

```bash
PERSISTENT_STORAGE='{"enabled":true,"type":"s3","maxBucketSizeBytes":107374182400,"options":{"endpoint":"https://rgw.example.com","bucket":"unused-in-realbucket","accessKeyId":"<DATA_KEY>","secretAccessKey":"<DATA_SECRET>","forcePathStyle":true,"mode":"realBucket","adminAccessKeyId":"<ADMIN_KEY>","adminSecretAccessKey":"<ADMIN_SECRET>","bucketOwnerUid":"ocean-ps"}}'
```

> A private/LAN RGW endpoint (e.g. Ceph on a Docker network or `localhost`) must be allowed via
> `ALLOWED_PRIVATE_URL_RANGES`, the same as any S3 endpoint. Both the data **and** admin endpoints are
> SSRF-checked.

### S3 + compute mounting (Phase 3)

The `s3` backend **can** be mounted into C2D compute jobs and on-demand services, via a Docker
**volume plugin** (default driver name `rclone`). A managed v2 plugin performs the FUSE
mount in its own privileged plugin container and Docker bind-mounts the result into the job
container, so the untrusted job container does **not** need `CAP_SYS_ADMIN`.

- **Input buckets** are mounted **read-only** at `/data/persistentStorage/<bucketId>/` (the requested
  file resolves at `/data/persistentStorage/<bucketId>/<fileName>`, same path as the localfs backend).
- **Output buckets** are mounted **read-write** at `/data/outputs`.
- The node creates one Docker volume per job/service per bucket (driven by the plugin + rclone S3
  options derived from the backend config), and removes it on job/service cleanup.
- **VFS cache mode:** mounts use rclone `vfs-cache-mode: minimal`, so read-only and write-only files
  are streamed straight to/from S3 with no local cache. A write-only output therefore uploads as it
  is written and an over-quota write is rejected **live** by the object store (see the note below).
  Only a file opened **read+write** falls back to an on-disk cache in the plugin container; because
  that cache is not counted against the C2D disk quota, the node caps it per job/service with
  `vfs-cache-max-size`, sized from the job's **disk reservation** (falling back to
  `options.vfsCacheMaxSize` when there is no reservation, e.g. a service with no disk resource). A
  write-only output that is not written strictly sequentially (needs seek — e.g. SQLite/HDF5) is the
  case that opens read+write and thus uses that bounded cache.
- **Startup requirement:** when the `s3` backend is enabled, the node **requires** the configured
  volume plugin to be installed and enabled on the Docker daemon. If it is missing/disabled (or the
  Docker socket is unreachable), the node **refuses to start with S3 persistent storage enabled**.
  Install it with, e.g.:
  ```
  docker plugin install rclone/docker-volume-rclone:amd64 --alias rclone \
    --grant-all-permissions args="-v --allow-other"
  ```
  The plugin name is configurable via `options.volumePlugin`. Detection is an **exact** match of the
  configured name against an installed plugin, tolerating only the arch `:tag` suffix that
  `docker plugin ls` appends (so the documented `--alias rclone` install, shown as `rclone:latest`,
  satisfies the default `rclone`). An install **without** `--alias` (shown as
  `rclone/docker-volume-rclone:…`) does **not** satisfy the default `rclone` — Docker resolves the
  exact driver name, not a repository-path segment — so set `volumePlugin` to the exact installed
  name (as `docker plugin ls` shows it) in that case.

> **Size enforcement is the object store's job, and may be eventual.** A plugin live-mount is a FUSE
> view of the remote, not a fixed-size filesystem. With `vfs-cache-mode: minimal` a write-only output
> streams to the object store as it is written, so an over-quota write is rejected roughly when it
> happens — but that still depends on how the store accounts quota: e.g. Ceph RGW checks bucket quota
> against cached usage stats (`rgw_bucket_quota_ttl`, default 600 s), so a write that pushes a bucket
> over quota can still be accepted, with rejection only on later writes once usage stats catch up. Do
> not rely on the mount for exact, immediate quota enforcement. The `vfs-cache-max-size` cap above
> bounds only the **local** read+write cache (host disk), not the object store's total usage.
>
> **Plan for local cache disk, and note the cap is not a hard limit.** A file opened **read+write**
> on a writable mount is buffered to the volume plugin's local cache before upload, so the daemon
> host needs free disk for it independently of the S3 bucket's own quota — a full cache filesystem
> can fail writes **even when the bucket is below quota**. `vfs-cache-max-size` is a target rclone
> works toward by evicting already-uploaded data, **not a hard ceiling**: it can be exceeded, in
> particular by files that are still open (rclone cannot evict dirty or open files). Size the cap
> below the daemon's free disk and leave headroom.

> **Concurrent read-write of one bucket across containers is unsafe on S3** (no locking;
> last-writer-wins at `PUT`; no cross-mount cache coherence). Mount a bucket read-write in at most
> one container at a time.

---

## Configuration

Persistent storage is controlled by `persistentStorage` in node config.

Key fields:

- `enabled`: boolean
- `type`: `"localfs"` or `"s3"`
- `accessLists`: AccessList[] — node-level allow list to create buckets
- `allowBucketSharing`: boolean, default `false` — whether bucket access lists are honoured (see [Bucket sharing toggle](#bucket-sharing-toggle)). Env override: `PERSISTENT_STORAGE_ALLOW_BUCKET_SHARING`
- `quotaEnforced`: boolean, default `false` — if `true`, the node refuses to start unless kernel per-bucket disk quotas are available (localfs only). **In paid mode (`pricing.packs` configured) the node also refuses to start when quotas are unavailable, regardless of this setting** — a paid node must be able to enforce the sizes it charges for. Env override: `PERSISTENT_STORAGE_QUOTA_ENFORCED`. See [Per-bucket disk quotas](#per-bucket-disk-quotas).
- `maxBucketSizeBytes`: number (bytes), default `0` (no quota) — the node-defined per-bucket size cap applied to every bucket at creation. On `localfs` it is the kernel project quota; on `s3` + `realBucket` it is the RGW per-bucket quota (and **must be > 0** in that mode — the node refuses to start otherwise); on `s3` + `prefix` it is **not** enforced per bucket. Env override: `PERSISTENT_STORAGE_MAX_BUCKET_SIZE`.
  > **Paid storage.** With `pricing.packs` configured (paid mode), the per-bucket quota is **payment-driven**: each paid bucket's quota is set from the owner's purchased pack `sizeGB` via the `setBucketQuota(bucketId, bytes)` seam at create and on upgrade. This node-wide value then serves as the create-time cap for free/legacy buckets and, in `realBucket` mode, as the required safety floor (the **"must be > 0"** guard is unchanged: a `realBucket` node still needs a positive `maxBucketSizeBytes`). See [Paid buckets](#paid-buckets-escrow-backed-billing).
- `options`:
  - localfs: `{ "folder": "/path/to/storage" }`
  - s3: `{ endpoint, bucket, accessKeyId, secretAccessKey, objectKey?, region?, forcePathStyle?, volumePlugin?, vfsCacheMaxSize?, mode?, adminEndpoint?, adminPath?, adminAccessKeyId?, adminSecretAccessKey?, bucketOwnerUid?, realBucketPrefix? }`
    - `endpoint` (required): S3 endpoint URL (a scheme-less value is treated as `https://`).
    - `bucket` (required): the real S3 bucket all logical buckets live in — in `prefix` mode. **Still
      required by the schema in `realBucket` mode, but unused there** (each logical bucket is its own
      real bucket); set any placeholder value.
    - `accessKeyId`, `secretAccessKey` (required): credentials. Never echoed by the admin
      config-read/write endpoints (masked, like the node private key).
    - `objectKey` (optional): key prefix inside `bucket` (`<objectKey>/buckets/<bucketId>/<fileName>`);
      trimmed of surrounding slashes, defaults to none.
    - `region` (optional, default `us-east-1`), `forcePathStyle` (optional, default `false`;
      set `true` for MinIO and most non-AWS S3-compatible services).
    - `volumePlugin` (optional, default `rclone`): the Docker volume-plugin **driver name** used to
      mount buckets into compute (see [S3 + compute mounting](#s3--compute-mounting-phase-3)) — this
      is the install `--alias`, i.e. what `docker volume create -d <name>` uses, not the install
      image. Required to be installed+enabled at startup when the `s3` backend is enabled. Detection
      is an **exact** name match, tolerating only the arch `:tag` suffix — a non-alias install must
      set this to the exact name `docker plugin ls` reports (the default `rclone` matches only an
      `--alias rclone` install).
    - `vfsCacheMaxSize` (optional): fallback cap for the writable-mount read+write VFS cache, as an
      rclone size string (e.g. `"2G"`, `"500M"`). Used only when a job/service has **no** disk
      reservation to size the cap from; when a reservation exists it is overridden by that per-job
      quota. Omitted means no fallback cap (the cache is then bounded only by host disk).
    - `mode` (optional, default `"prefix"`): S3 layout — `"prefix"` (shared bucket, soft size) or
      `"realBucket"` (**Ceph RGW only**: one real bucket per logical bucket with a hard RGW quota). See
      [S3 layout & per-bucket hard quotas](#s3-layout--per-bucket-hard-quotas-optionsmode).
    - `adminAccessKeyId`, `adminSecretAccessKey`, `bucketOwnerUid` (required **only** for
      `mode: "realBucket"`): RGW admin user keys and the uid owning the data buckets. The admin user
      needs `buckets=*` (write to set quotas, read for the startup probe). `maxBucketSizeBytes` must be
      `> 0` in this mode. Admin keys are masked by the admin config endpoints like the other secrets.
    - `adminEndpoint` (optional, default `endpoint`), `adminPath` (optional, default `"admin"`):
      RGW Admin Ops base endpoint and path segment. A base path in `adminEndpoint` (e.g. `…/rgw`) is
      preserved and prepended to the Admin Ops route. **Use `https://` for any admin endpoint that
      leaves the host / a trusted network:** the Admin Ops request is SigV4-signed, but the signature
      does not authenticate the *response*, so over cleartext HTTP an on-path attacker could forge a
      `2xx` for the quota `PUT` and the bucket would be registered without its node-set quota. Plain
      `http://` is accepted (for a loopback / trusted-LAN RGW, gated by `ALLOWED_PRIVATE_URL_RANGES`),
      so securing an off-host hop is an operator responsibility.
    - `realBucketPrefix` (optional, default `"on-ps-"`): name prefix for the per-logical-bucket real
      buckets; validated (schema + backend) so `<prefix><bucketId>` is DNS-safe — lowercase `[a-z0-9.-]`,
      starting alphanumeric, no empty label (`..`), short enough to leave room for the 36-char bucket id.

> **Upgrading an existing `s3` config.** `bucket` is now required and `objectKey` is now an optional
> **key prefix** (it used to be the required object key). Before upgrading, set `bucket` to the real
> S3 bucket, keep `objectKey` only if you want that prefix, or disable persistent storage. A config
> with `type: "s3"` that sets `objectKey` but no `bucket` now fails validation at startup. The
> previous `s3` backend was a non-functional stub, so no working deployment should be affected.

---

## Usage

Flow is:

- create bucket (or use existing bucket)
- list files
- upload file if needed
- GetFileObject to get object needed for c2d reference
- start c2d job using fileObject for datasets

### P2P commands

All persistent storage operations are implemented as protocol commands in the handler:

- `persistentStorageCreateBucket`
- `persistentStorageGetBuckets`
- `persistentStorageListFiles`
- `persistentStorageGetFileObject`
- `persistentStorageUploadFile`
- `persistentStorageDownloadFile`
- `persistentStorageDeleteFile`

Each command requires authentication (token or signature) based on Ocean Node’s auth configuration.

### HTTP endpoints

HTTP routes are available under `/api/services/persistentStorage/...` and call the same handlers. See `docs/API.md` for the full parameter lists and examples.

At a glance:

- `POST /api/services/persistentStorage/buckets`
- `GET /api/services/persistentStorage/buckets`
- `GET /api/services/persistentStorage/buckets/:bucketId/files`
- `GET /api/services/persistentStorage/buckets/:bucketId/files/:fileName/object`
- `GET /api/services/persistentStorage/buckets/:bucketId/files/:fileName`
- `POST /api/services/persistentStorage/buckets/:bucketId/files/:fileName`
- `DELETE /api/services/persistentStorage/buckets/:bucketId/files/:fileName`

Upload uses the raw request body as bytes and forwards it to the handler as a stream.
Download (`GET .../files/:fileName`) streams the raw file bytes back with
`Content-Type: application/octet-stream` and a `Content-Disposition` attachment header;
over P2P the same command returns the raw bytes as the response stream. The `/object`
variant instead returns the JSON file object used for c2d references.

---

## Using a bucket for compute job outputs

Compute jobs (free and paid) can store their results directly in a persistent storage bucket instead of the default `outputs.zip` archive. Pass the bucket id as `outputBucketId` in the start compute command:

```json
{
  "command": "freeStartCompute",
  "...": "...",
  "outputBucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3"
}
```

How it works:

- The bucket directory is bind-mounted **read-write** at `/data/outputs` inside the job container, so everything the algorithm writes there lands directly in the bucket as **individual files** (no archive, no copy step). Files appear in the bucket as the job writes them.
- No local `outputs.zip` is produced and the job's results index contains no `output` entry; logs (`imageLog`, `configurationLog`, `algorithmLog`) behave as usual. Results are retrieved via the persistent storage list/get APIs.
- The output bucket is mounted **read-write**, so the consumer starting the job needs **write** access: it must be the bucket **owner** or on the bucket's **`writeAccessLists`**. A consumer on the read list only is rejected with `403` (read access is not enough to write into a bucket). See [Bucket access lists (read vs write)](#bucket-access-lists-read-vs-write).
- `outputBucketId` is **mutually exclusive** with the `output` (remote storage upload) parameter — sending both returns `400`.
- Files keep the names the algorithm gives them; writing an existing name **overwrites** it, so pipelines can re-run jobs with stable filenames.
- Nested directories created by the algorithm under `/data/outputs` are not visible through the bucket API (bucket filenames are flat); algorithms should write top-level files.

### Chaining jobs

Because results are regular bucket files, they can feed the next compute job without any intermediate download — use the standard `nodePersistentStorage` file object as a dataset:

```json
{
  "command": "freeStartCompute",
  "...": "...",
  "datasets": [
    {
      "fileObject": {
        "type": "nodePersistentStorage",
        "bucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3",
        "fileName": "result-from-previous-job.csv"
      }
    }
  ],
  "outputBucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3"
}
```

---

## Mounting whole buckets into compute jobs and services

Beyond the single-file `nodePersistentStorage` dataset input and the single `outputBucketId`, a caller can explicitly declare **whole buckets** to bind-mount into a compute job **or** an on-demand service, each in read-only or read-write mode:

```json
{
  "command": "freeStartCompute",
  "...": "...",
  "buckets": [
    { "bucketId": "a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3", "mode": "ro" },
    { "bucketId": "6ce52db0-e35b-428f-abab-79d6aecf27c3", "mode": "rw" }
  ]
}
```

- `mode` is `"ro"` (default when omitted) or `"rw"`.
- The same `buckets` field is accepted on `freeStartCompute`, `startCompute` (paid) and `serviceStart`. For services this is also the only way to attach **input** buckets. A service's `buckets` are **fixed at `serviceStart`: `serviceRestart` cannot add, remove, or change them** (it has no `buckets` parameter) — the set is carried over to the new container unchanged. To change them, stop the service and start a new one.

### The mount path is server-derived (security)

The mount target is **never caller-supplied**. Each bucket is always mounted at:

```
/data/persistentStorage/<bucketId>/
```

Deriving the path from the `bucketId` (and pinning it under the already-reserved `/data/persistentStorage/` subtree) removes the entire path-traversal / reserved-path-clobbering attack surface a caller-chosen mount path would create. Distinct bucket ids map to distinct, non-nested targets. The only residual check is that the `bucketId` is a plain, path-safe id (enforced as UUIDv4).

### Validation (before payment)

`buckets[]` is validated **before escrow is claimed**, so a bad bucket never burns the caller's payment. Each entry must:

- have a path-safe `bucketId` and a `mode` of `ro`/`rw` → otherwise **400** (`mode` defaults to `ro` when omitted);
- if **any** entry is `rw`, the node must have kernel quota support available **and** a positive `PERSISTENT_STORAGE_MAX_BUCKET_SIZE` → otherwise the whole request is **400**. This is checked **before** the per-bucket ACL/existence checks below, so on a node that cannot hard-cap buckets an `rw` request fails `400` regardless of the bucket's ACL or whether it exists;
- pass the bucket ACL for the consumer at the requested mode → otherwise **403**: an `ro` mount needs read (or write) access, an `rw` mount needs **write** access (owner, or on the bucket's `writeAccessLists`). A read-only member asking for `rw` is rejected here, before payment. Once the checks above pass, a well-formed `bucketId` that does **not** exist also returns **403** (not 404/400) — existence is checked at the ACL step and a missing bucket is reported as access-denied so the API does not reveal which bucket ids exist.

Additionally the list must have **no duplicate `bucketId`**, must **not** repeat the `outputBucketId` (a bucket may be mounted at most once — the output bucket is already mounted at `/data/outputs`), and must contain at most **8** entries (`MAX_BUCKET_MOUNTS`, a mount-flooding guard) → otherwise **400**.

### Ordering and dedup with per-file inputs

Whole-bucket mounts are processed **before** per-file `nodePersistentStorage` dataset mounts. If a per-file input references a bucket that is already whole-mounted, its per-file mount is **silently skipped** (not an error): the file is already present at the same conventional path `/data/persistentStorage/<bucketId>/<fileName>` inside the whole-bucket mount, so an algorithm reading that path sees no difference.

### Results semantics

Archive-and-return semantics apply **only** to the default output directory, and only when there is no output bucket. Without an `outputBucketId`, `/data/outputs` is archived into `outputs.zip` and recorded as the job's `output` result entry. With an `outputBucketId`, that bucket is bind-mounted at `/data/outputs` and is **not** archived and carries **no** `output` result entry — its files land directly in the bucket and are retrieved through the persistent-storage list/get APIs (see [Using a bucket for compute-job outputs](#using-a-bucket-for-compute-job-outputs)). A `rw` bucket mounted elsewhere via `buckets[]` is likewise **not** zipped or returned — its writes also land directly in the bucket, which *is* the persistence. Writes into any bucket mount are billed against the **bucket's own quota**, not the job's priced ephemeral disk.

---

## Per-bucket disk quotas

A read-write bucket mount lets a workload write unbounded data into the bucket, which could fill the host disk. To bound this, each bucket can carry a **kernel-enforced hard disk quota** implemented with **XFS/ext4 project quotas** — a hard block limit attached to the bucket's inode subtree. Because the limit is on the subtree (not the mount), it survives the Docker bind mount and charges any writer (the node's own upload API **and** a container writing through an `rw` mount) with `EDQUOT` at the syscall.

### How the quota is set

In this phase the quota is **node-defined, not caller-settable**: the operator sets a single value, `PERSISTENT_STORAGE_MAX_BUCKET_SIZE` (bytes), and the node applies it to **every** bucket at creation. There is no `maxSizeBytes` field on the bucket create/update commands — a bucket owner cannot request or change the quota.

- The node writes the applied quota + a derived project id onto the bucket's DB row, and **reconciles** every bucket at startup: a moved `folder`, a reset filesystem, or an operator changing `PERSISTENT_STORAGE_MAX_BUCKET_SIZE` re-applies the current node value to all buckets.
- `PERSISTENT_STORAGE_MAX_BUCKET_SIZE = 0` (or unset) ⇒ no quota is applied. Setting it back to `0` after buckets were already capped and restarting **lifts** the previously applied kernel limit on every bucket during the startup reconcile (it is not left stuck at the old cap). This clearing runs only unenforced — `PERSISTENT_STORAGE_QUOTA_ENFORCED=true` with a `0` limit is a fatal misconfiguration at startup.
- A write that exceeds the quota returns **HTTP 507** (Insufficient Storage) on the upload API, and fails with `EDQUOT` for a container writing through an `rw` mount.

> A future phase may expose a per-bucket, owner-settable quota (raise/lower). The DB schema already carries the per-bucket value to make that change additive.

### Startup behavior (`PERSISTENT_STORAGE_QUOTA_ENFORCED`)

At startup the node **probes** the localfs folder for project-quota support (it tries to set a project id + limit on a temp subdir and classifies the result — it does not parse `/proc/mounts`). Then:

| `PERSISTENT_STORAGE_QUOTA_ENFORCED` | Paid mode (`pricing.packs`) | quotas available | behavior |
| --- | --- | --- | --- |
| `true`  | any | yes | hard quotas applied + existing buckets reconciled from the DB |
| `true`  | any | **no** | **fatal — the node exits** |
| `false` | **yes** | **no** | **fatal — the node exits**: a paid node cannot accept escrow payments for a size limit it cannot enforce |
| `false` | no | yes | hard quotas applied (best-effort upgrade) |
| `false` | no | no  | warn once, continue with soft `du` accounting; `ro` whole-bucket mounts stay available, `rw` whole-bucket mounts are **refused** (they cannot be hard-capped) |

> **Paid mode always implies enforcement.** When `pricing.packs` is configured the node is selling
> size-guaranteed storage and refusing to start is the safe default — a silent start would collect
> escrow payments while the quota is not actually applied. Fix the quota setup (see
> [Configuring XFS/ext4 project quotas](#configuring-xfsext4-project-quotas), especially the
> LVM / device-mapper note) or remove `pricing.packs` to revert to free mode.

Only the `localfs` backend supports quotas; for other backends `quotaEnforced: true` logs that it is not applicable instead of crashing.

### Configuring XFS/ext4 project quotas

Applying a project quota needs two things the node cannot do by itself inside a container: the filesystem must be **mounted with project-quota support** (a host, root, mount-time action), and the process applying the limit needs **`CAP_SYS_ADMIN`**. Re-tagging files that were **created by another uid** — a service/compute image that runs as `root` (sets no `User`) writes root-owned files into its `rw` bucket, which the node's later `chattr -R` (ext4) / `xfs_quota project -s` (XFS) re-walk must re-tag — additionally needs **`CAP_FOWNER`** (the project-id set is *owner-or-`CAP_FOWNER`* gated) and, to traverse any restrictive-mode (`0700`/`0000`) directories that image may have created, **`CAP_DAC_OVERRIDE`**; without them the uid-`1000` node gets `EPERM`/`EACCES` and the whole apply fails, leaving the bucket uncapped. (That recursive re-walk runs only the **first** time a bucket is tagged — a startup reconcile over a populated bucket, or the initial tag — not on every mount; see the quota fast-path note below.) This node ships the quota tooling (`xfs_quota`, `setquota`, `chattr` — plus `lsattr` for the applied-tag read-back, which needs no capability) in its image and grants the first three binaries **all three file capabilities** (`cap_sys_admin,cap_fowner,cap_dac_override`), so the unprivileged `node` user can invoke them **when the container is run with `cap_add: [SYS_ADMIN]`** (privilege Model 2 — "no additional builds"; one image, no sidecar). `CAP_FOWNER` and `CAP_DAC_OVERRIDE` are in Docker's **default** capability set, so `cap_add: [SYS_ADMIN]` alone is enough unless the deployment drops default capabilities (e.g. `cap_drop: [ALL]`), in which case add `FOWNER` and `DAC_OVERRIDE` back explicitly.

> **Security note.** `CAP_SYS_ADMIN` is broad (≈ root). Where C2D/localfs runs, the node already holds the Docker socket (docker group ≈ host root), so the marginal increase there is small; on a socket-less node it is a real escalation. Enable quotas only on nodes that need them.

> **Mount the storage filesystem `nosuid,nodev`.** A compute/service image that runs as `root` (sets no `User`) can write a **root-owned setuid** binary (or a device node) into its `rw` bucket. The node creates the `buckets/` parent **`0700`** so other containers and unprivileged host users cannot traverse into a bucket dir, but a bucket dir mounted `rw` is `chmod 0777` for the container uid, so the file itself is world-reachable to anything that can reach the bucket path on the host. Mounting the storage filesystem with **`nosuid,nodev`** (e.g. `/etc/fstab`: `… /srv/ocean-storage xfs defaults,prjquota,nosuid,nodev 0 0`) makes the kernel ignore the setuid bit and refuse device nodes on that filesystem, removing the escalation regardless of file mode. `no-new-privileges` on job containers protects **other containers**, not local host users, so this mount flag is the host-side defence.

#### Hardening against quota tampering (seccomp guard)

A project quota binds the inode subtree, but a workload with an `rw` bucket mount **owns** the files it writes there, and the kernel lets a file's owner reassign its project id (`ioctl` `FS_IOC_FSSETXATTR`) — so a hostile algorithm could re-tag its files to project `0` (unaccounted → escape its own cap) or to another bucket's id (ids are sequential from `100000` → fill another tenant's quota). `CapDrop: [ALL]` does **not** stop this (the ioctl is owner-gated, not capability-gated).

The **`C2D_BUCKET_SECCOMP_GUARD`** guard attaches a seccomp profile that denies the project-id / inode-flag ioctls (`FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, `FS_IOC32_SETFLAGS`) **and the `file_setattr(2)` syscall** (Linux 6.17+, a non-ioctl path to the same re-tag), closing the escape on both XFS and ext4. (The `FS_IOC_SETFLAGS` deny also covers the owner-gated project-inherit flag; the `+i`-immutable flag it can carry needs `CAP_LINUX_IMMUTABLE`, which `CapDrop: [ALL]` already removes, so the `+i` trick is belt-and-suspenders rather than the primary concern.) `file_setattr` is denied **by name**, which the host's libseccomp must recognise (≥ 2.6.1); an older libseccomp (hence older `runc`/`containerd`) silently skips the unknown name, so on a ≥ 6.17 kernel with an older libseccomp that one vector would otherwise stay open. Because the node cannot introspect the (possibly remote) container runtime's libseccomp, this is **enforced at the mount gate rather than left as a caveat**: on a kernel with `file_setattr` (≥ 6.17) a **read-write bucket mount is refused** unless the operator sets **`C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true`** to assert a capable runtime (confirm with `runc --version` reporting libseccomp ≥ 2.6.1). On kernels < 6.17 the syscall does not exist and nothing changes; `ro` mounts are never affected. The guard is attached **only to containers that actually mount a writable bucket** — a job with an `rw` `buckets[]` entry or an `outputBucketId` (mounted `rw` at `/data/outputs`); a job with no writable bucket mount owns no file on a quota tree, so the guard would be pointless and is not applied.

> **Ubuntu 26.04 LTS / libseccomp 2.6.0 — read-write bucket mounts blocked by default.**
> `file_setattr(2)` (syscall 469 on x86_64) was added in **Linux 6.17** (July 2025) as a
> non-ioctl path to reassign inode project ids, the same escape the ioctl denials above close.
> Support for filtering it by name was added to libseccomp in **v2.6.1** (released 1 July 2026,
> syncing the syscall table to Linux 7.1-rc4). Ubuntu 26.04 LTS (released April 2026) shipped
> before 2.6.1 existed and therefore carries **libseccomp 2.6.0** in both its system package
> and in `docker-ce`. On such a host, `runc` resolves `file_setattr` to `-1` (unrecognised) and
> silently skips the deny rule, leaving that syscall unblocked — so **`rw` bucket mounts are
> refused by the node until `C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true` is set, and that flag
> must not be set unless the host's `runc` actually supports the syscall** (i.e. it was built
> against libseccomp ≥ 2.6.1).
>
> **To verify:** run `runc --version` on the Docker host and check the `libseccomp:` line.
>
> **To fix on Ubuntu 26.04:** either (a) build libseccomp 2.6.1+ and runc from source, or
> (b) wait for the Ubuntu backport of libseccomp 2.6.1 into the 26.04 security pocket
> (expected; the quota-bypass implication makes it a security update). Nodes on kernels
> < 6.17 are unaffected — the syscall does not exist and nothing changes.

The guard **defaults ON whenever hard per-bucket quotas are in effect** — i.e. the quota runtime is available **and** a positive `PERSISTENT_STORAGE_MAX_BUCKET_SIZE` is configured, *independent of* `PERSISTENT_STORAGE_QUOTA_ENFORCED` (which only controls whether the node refuses to start / refuses uncapped writes). A quota any rw-bucket workload can trivially escape would be a false guarantee, so the guard tracks exactly the state that makes rw bucket mounts admissible. Set **`C2D_BUCKET_SECCOMP_GUARD=false`** to opt out (the node logs a warning at startup when enforcement is on), or **`=true`** to enable the guard even when quotas are not in effect.

The profile is **allow-default** by necessity: a conditional `ioctl` deny only binds when nothing in the same filter allows `ioctl` unconditionally, and libseccomp (hence runc/containerd) lets an unconditional allow shadow a conditional deny of a different action — in **both** rule orders. Docker's own default profile allows `ioctl` unconditionally, so the guard **cannot** be layered on top of it; it builds its own allow-default profile where the ioctl denies bind. To recover a focused slice of the hardening a plain allow-default drops, the profile also ERRNO-denies a built-in list of dangerous syscalls no data-processing algorithm needs (keyring, `bpf`, `ptrace`, mount/namespace, module/kexec, etc.); the containers additionally run with `CapDrop: [ALL]` + `no-new-privileges`, which already blocks most of what Docker's default profile would. **`C2D_SECCOMP_BASE_PROFILE_PATH`** may point at an operator's own **allow-default** profile whose rules are merged in (unconditional allows of the denied syscalls are stripped so the denies still bind); a deny-default base is ignored with a warning.
>
> Note that if a compute environment's advanced configuration already supplies its own `seccomp=` security option, the node does **not** add the bucket-quota guard on top (a container takes a single seccomp profile — the operator's is assumed to already be hardened). Operators who set a custom `seccomp=` on such an environment must include the project-id / inode-flag `ioctl` denials (`FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, `FS_IOC32_SETFLAGS`) **and a name-deny of `file_setattr`** in that profile themselves.

> A workload can also plant a symlink, an immutable file, or a very large number of files in its own `rw` bucket, which makes the node's `chattr -R` (re)tagging fail or time out. Such a bucket is **quarantined** at startup rather than aborting the node: the node still boots and serves every other bucket. **Under `PERSISTENT_STORAGE_QUOTA_ENFORCED=true`** the quarantine covers **node-mediated writes and newly-established mounts**: the upload API re-verifies the cap on each attempt and **refuses** the write until the bucket can be capped again, and a new `rw` bucket mount is likewise refused. That keeps one tenant from bricking an enforced node's startup without dropping the hard-cap guarantee for every write the node still gates. It does **not** retroactively cap a *live* mount that predates the quarantine — e.g. a service container resumed across the same restart that quarantined the bucket keeps writing through its existing `rw` bind until it stops (a kernel project tag cannot be forced onto an already-running mount). When enforcement is **off** the node is best-effort **for free / node-wide-quota buckets**: a reconcile failure was never fatal in that mode, and uploads to such a bucket **bypass the quarantine recheck entirely and proceed unverified and uncapped** (the upload API does not `du`-measure them), exactly as for any bucket on a node without quota support. **A paid, sized bucket is the exception**: because the owner paid for a specific `sizeGB`, its cap is enforced on upload **even when `PERSISTENT_STORAGE_QUOTA_ENFORCED` is off** — the upload API re-verifies the cap and refuses the write while the bucket is quarantined or has no applied cap, and a create-time cap failure quarantines the paid bucket so that recheck fires. This prevents an owner from storing more than they paid for; it does not change free-bucket best-effort behaviour.

#### XFS

XFS has project quotas built in.

1. Mount the filesystem that holds the persistent-storage folder with the `pquota` option (in `/etc/fstab`):

   ```
   /dev/sdb1  /srv/ocean-storage  xfs  defaults,pquota  0 0
   ```

   (Remount / reboot so it takes effect; `pquota` must be set at mount time — it cannot be enabled on an already-mounted XFS.)

2. Run the node container with the capability and the storage bind-mounted. Make sure the mounted
   directory is **writable by the container's runtime user** (`node`) — the entrypoint drops to
   `node` and the node creates `buckets/` under `folder` at startup, so a freshly mounted
   root-owned `0755` directory fails with `EACCES` before the quota probe even runs. Grant access
   on the host before start, e.g. `chown -R <node-uid>:<node-gid> /srv/ocean-storage` (the image's
   `node` uid/gid), or mount a directory the runtime user already owns.

   ```yaml
   services:
     ocean-node:
       cap_add: [SYS_ADMIN]
       volumes:
         - /srv/ocean-storage:/srv/ocean-storage
       environment:
         PERSISTENT_STORAGE: '{"enabled":true,"type":"localfs","options":{"folder":"/srv/ocean-storage"}}'
         PERSISTENT_STORAGE_QUOTA_ENFORCED: "true"
         PERSISTENT_STORAGE_MAX_BUCKET_SIZE: "107374182400"
   ```

   Mount the storage at the **same path inside the container as on the host** (here
   `/srv/ocean-storage` on both sides) and point `folder` at it. For C2D the node reaches the host
   Docker daemon over its socket, and a bucket bind mount's source is the node's own
   `folder/buckets/<bucketId>` path, which the daemon resolves **on the host**. If the container
   path differs from the host path, that source does not exist on the host and the workload bucket
   mount fails even though the quota probe passed.

   > **LVM / device-mapper storage.** When `/srv/ocean-storage` is on an LVM logical volume
   > (common on Ubuntu, cloud images, and most VMs), `xfs_quota` and `setquota`/`repquota` inside
   > the container need direct access to the block device (e.g. `/dev/mapper/ubuntu--vg-storage--lv`).
   > `privileged: true` alone does **not** propagate LVM device-mapper devices (`/dev/dm-N`) into the
   > container — only `/dev/mapper/control` appears. You must explicitly map the device:
   >
   > ```bash
   > # Find the block device backing your storage mount
   > findmnt -o SOURCE /srv/ocean-storage
   > # e.g. /dev/mapper/ubuntu--vg-storage--lv  (a symlink to ../dm-1 on the host)
   > ls -la /dev/mapper/ubuntu--vg-storage--lv   # → ../dm-1
   > ```
   >
   > Then add both `privileged: true` and a `devices:` mapping:
   >
   > ```yaml
   > services:
   >   ocean-node:
   >     privileged: true          # replaces cap_add: [SYS_ADMIN]; also grants FOWNER/DAC_OVERRIDE
   >     devices:
   >       - /dev/dm-1:/dev/mapper/ubuntu--vg-storage--lv   # adjust dm-N and LV name to your host
   >     volumes:
   >       - /srv/ocean-storage:/srv/ocean-storage
   >     environment:
   >       PERSISTENT_STORAGE: '{"enabled":true,"type":"localfs","options":{"folder":"/srv/ocean-storage"}}'
   >       PERSISTENT_STORAGE_QUOTA_ENFORCED: "true"
   >       PERSISTENT_STORAGE_MAX_BUCKET_SIZE: "107374182400"
   > ```
   >
   > Without the `devices:` entry the quota probe will fail at startup with
   > `reason=unknown (project-tag verification failed … expected project 4294967290, got 0)` on XFS,
   > or `Mountpoint (or device) /srv/ocean-storage not found or has no quota enabled` on ext4, and
   > the node will start with quotas disabled (fail-open). Use `privileged: true` only where the
   > extra capability surface is acceptable; on a socket-less node with no C2D that is a larger
   > grant than `cap_add: [SYS_ADMIN]`. The `cap_add` form is correct for a **direct** (non-LVM)
   > block device that appears in `/dev/` without device-mapper indirection.

The node assigns a project id per bucket and runs `xfs_quota -x -c 'project -s -p <dir> <projid>'` then `xfs_quota -x -c 'limit -p bhard=<bytes> <projid>'`.

#### ext4

ext4 needs the `project` quota feature enabled on the filesystem first.

1. Enable the feature and the quota, on an **unmounted** filesystem:

   ```bash
   tune2fs -O project /dev/sdb1
   tune2fs -Q prjquota /dev/sdb1
   # (on older e2fsprogs: quotacheck -cvRP /dev/sdb1)
   ```

2. Mount with project quota (in `/etc/fstab`):

   ```
   /dev/sdb1  /srv/ocean-storage  ext4  defaults,prjquota  0 0
   ```

3. Run the container exactly as in the XFS example above, including the LVM device-mapper note if your filesystem is on an LVM volume.

The node tags the subtree (recursively, so pre-existing files are covered too) with `chattr -R -p <projid> +P <dir>` and sets the limit with `setquota -P <projid> 0 <hardKB> 0 0 <filesystem>`.

#### Verifying / falling back

Start the node and check the log: `Persistent-storage disk quotas available (fs=…)` means quotas are active; a warning (or, under `PERSISTENT_STORAGE_QUOTA_ENFORCED=true`, a fatal exit) means the probe failed — re-check the mount options and `cap_add`. Without quotas the node still runs (unless enforcement is on) using soft `du` accounting, which is best-effort and not a hard cap.

---

## Symlink safety

Bucket files are opened with `O_NOFOLLOW` and existence is checked with `lstat` (never a following `stat`). A symlink planted in a bucket directory — e.g. by a workload that has a read-write mount — is therefore treated as "not a regular file": it is never listed, never downloaded, never checksummed, and an upload can never write *through* it to an arbitrary host path. `fileName` may never contain a path separator, so the only attacker-controlled path component is the leaf, which this guard fully covers.

---

## Paid buckets (escrow-backed billing)

A node can charge for buckets instead of giving them away for free. Billing is **off by
default**: with no `persistentStorage.pricing` (or an empty `packs`) the node runs in
**free mode** — every bucket is free and permanent, exactly as before.

Billing is defined as **packs**: an operator offers one or more purchasable bundles of
_size + duration + price_, configured the same way as compute-environment `fees` — keyed by
`chainId`, then by payment token (`feeToken`), then a list of packs. A client lists the packs,
picks one when **creating** a bucket, and pays for it through Escrow in the same request; the
pack's `sizeGB` becomes the bucket's hard size limit and `durationDays` its validity.

Set `pricing` to switch the node to **paid mode**:

```jsonc
"persistentStorage": {
  "enabled": true,
  "type": "localfs",
  "options": { "folder": "/data/persistentStorage" },
  "pricing": {
    "packs": {
      "8996": [                               // chainId the escrow payment settles on
        {
          "feeToken": "0x...",                // payment token address (e.g. OCEAN/USDC) on the chain
          "packs": [
            { "id": "5gb-30d",  "sizeGB": 5,   "durationDays": 30, "price": 5 },
            { "id": "10gb-30d", "sizeGB": 10,  "durationDays": 30, "price": 9 },
            { "id": "100gb-30d","sizeGB": 100, "durationDays": 30, "price": 80 },

            // FREE pack (price 0): a 1 GB / 30-day bucket for everyone, no escrow payment.
            { "id": "free-1gb-30d", "sizeGB": 1, "durationDays": 30, "price": 0 },

            // ACCESS-GATED pack: same 5 GB / 30 days as "5gb-30d" but cheaper (2 instead of 5),
            // sellable only to holders of the on-chain access-list contract below (e.g. staff).
            // A gated pack with price 0 gives that group free storage.
            {
              "id": "5gb-30d-staff", "sizeGB": 5, "durationDays": 30, "price": 2,
              "accessList": [ { "8996": ["0xAccessListContractAddress"] } ]
            }
          ]
        }
      ]
    },
    "deleteGraceDays": 7,                      // read-only grace after expiry before deletion (default 7)
    "maxValidityDays": 365                     // most validity a bucket may hold ahead of now (default 365)
  },
  "maxBucketsPerOwner": 50                     // cap on buckets per owner; 0 = unlimited (default). Applies
                                              // in both free and paid mode; bounds abuse via repeated creates.
                                              // NOTE: a public (ungated) free pack like "free-1gb-30d" above
                                              // REQUIRES a non-zero cap here (config validation rejects the
                                              // 0 + public-free-pack pairing), else one address could create
                                              // unlimited free buckets. Gate the free pack with an accessList
                                              // instead if you want an unlimited (0) cap.
}
```

Pack `id`s must be unique within their `(chainId, feeToken)` group, and no pack's
`durationDays` may exceed `maxValidityDays` (it could never be bought). `price` may be
fractional **or `0` (a free pack — no escrow payment)**; `sizeGB` and `durationDays` are
whole numbers.

**Access-gated packs.** A pack may carry an optional `accessList` — the same
`AccessList[]` shape (`[{ "<chainId>": ["<accessListContractAddress>", …] }]`) used for
bucket sharing, compute environments and authorized decrypters. When set (non-empty), only
an address that holds a token in one of those on-chain access-list contracts may
buy/renew that pack; membership is resolved **on-chain** at purchase time. A pack with no
`accessList` is public. This lets an operator offer, for example, a public `5gb-30d` pack
at price 5 **and** a cheaper (or free) `5gb-30d-staff` pack to a specific group — two packs
with distinct ids, selected explicitly by the client. The gate is enforced
**authoritatively by the node** on create, pay and the payment quote (a non-member gets
**HTTP 403**); clients may also preflight it, but that check is advisory only. A gated pack's
`accessList` is included in the `packs` catalogue (both `listPacks` and node status) so a
client can tell whether it qualifies before attempting a purchase.

> **Config validation of free & gated packs.**
> - A pack with a non-empty `accessList` must contain at least one valid contract address, or
>   config load **fails** — an unusable access list would make the pack silently unbuyable by
>   everyone.
> - A **public** (ungated) free pack (`price: 0`) requires a non-zero `maxBucketsPerOwner`, or
>   config load **fails**: with no escrow charge and an unlimited per-owner cap, one address could
>   create unbounded free buckets (each reserving its full `sizeGB` quota). Either set
>   `maxBucketsPerOwner > 0`, or gate the free pack with an `accessList` (a gated free pack is
>   bounded to its on-chain members and is exempt). This is the recommended way to offer "free
>   storage for my friends" — gate it rather than leave it public.
> - **Free renewal is not idempotent.** Each `/pay` with a free pack appends `durationDays` of
>   validity (bounded by `maxValidityDays`); a client that blindly retries a lost response extends
>   the bucket again. No funds move, but clients should not auto-retry a free `/pay`.

### Lifecycle

0. **List packs** (`GET …/persistentStorage/packs`, command `persistentStorageListPacks`):
   public read; returns every offered pack with its `chainId`, `feeToken`, `id`, `sizeGB`,
   `durationDays` and `price`, plus `deleteGraceDays` / `maxValidityDays`. The same catalogue is also
   announced on **node status** under `persistentStorage` (`enabled: boolean`, `paid: boolean`, and
   in paid mode `pricing: { packs, deleteGraceDays, maxValidityDays }`), so a client can discover
   pricing from the status it already fetches — no separate call needed. `enabled` is the first thing
   to check: a node whose storage is turned off (`enabled:false`) offers nothing, so the `paid` /
   `pricing` / `freeSizeGB` fields below only mean something when `enabled` is true. In **free mode**
   status also carries `freeSizeGB` (the per-bucket cap in whole GB) **whenever
   `PERSISTENT_STORAGE_MAX_BUCKET_SIZE` is set** — including `0` for a sub-1GB cap — and **omits** it
   only when storage is **unlimited** (no quota). So, for an `enabled` node, a client reads an absent
   `freeSizeGB` as "unlimited" and any present value (incl. `0`) as a finite cap to check the
   requested size against.

   **Discovering a node in the first place.** All of the above assumes you already have a node. To
   find one without knowing a peer, use **storage capability discovery on the DHT**: a node
   advertises the size buckets it offers (and, for paid packs, the payment `chainId`/`token`), so a
   client can look up "who offers 20 GB" — optionally "…paid with USDC on Base" — then call `status`
   on each hit to read the exact `pricing` / `freeSizeGB` above. The advertised bytes are a coarse,
   lossy prefilter; `status` is the source of truth. See
   [networking.md → Storage capability discovery (DHT)](networking.md#storage-capability-discovery-dht)
   for the byte-exact capability format and the full client flow.
1. **Initialize payment** (`POST …/persistentStorage/payment/initialize` for a new bucket, or
   `POST …/persistentStorage/buckets/:bucketId/payment/initialize` to renew an existing one;
   command `persistentStorageInitializePayment`): given `{ chainId, feeToken, packId }`, returns
   the escrow authorization the caller must set up (escrow contract address, node payee address,
   token, `cost` and `amount` (both human-readable `feeToken` units — `amount` is `cost` normalised to
   the token's decimals, i.e. what actually gets locked; no wei), `minLockSeconds`). Read-only; charges nothing.
2. **Create** a bucket (`POST …/persistentStorage/buckets`, command
   `persistentStorageCreateBucket`) with `{ chainId, feeToken, packId }`. In paid mode a bucket
   **cannot be created without a valid escrow payment**: the node creates the bucket, runs the
   escrow `createLock → claim`, and only then returns it (`sizeGB`, `expiresAt`, `packId`). If the
   payment fails the bucket is rolled back; a crash mid-payment leaves an **unpaid** pending row
   the cron sweep reclaims after the grace window. In free mode no pack is needed and the bucket
   is free and permanent.
3. **Renew / upgrade** (`POST …/persistentStorage/buckets/:bucketId/pay`, command
   `persistentStoragePayBucket`): pay for a pack again to add its `durationDays` to the bucket's
   **current** `expiresAt` (not from now), extending validity. The pack may be the **same size or
   larger** (an upgrade raises the bucket's `sizeGB` and re-applies its hard quota); **downgrades
   are rejected**. A renewal that would push `expiresAt` beyond `now + maxValidityDays` is
   rejected — renew closer to expiry. Only the bucket owner can pay. Each purchase runs an escrow
   `createLock → claim` for the pack's `price` with job type **`STORAGE` (3)**.
4. **Expiry & grace.** After `expiresAt` the bucket becomes **read-only** for
   `deleteGraceDays` (list + download still work; uploads/deletes and new `rw` mounts return
   `402`). Renewing during the grace window restores write access. Already-running compute/service
   jobs that mounted the bucket are **allowed to finish**; only new writes/mounts are blocked.
   After `expiresAt + deleteGraceDays` a cron sweep **permanently deletes** the bucket and its data.

The escrow flow mirrors Service-on-Demand billing (lock → wait → claim, with a persisted payment
intent so a crash is auditable and a retry refunds or credits rather than double-charges).

### Operator notes

- `CRON_CLEANUP_EXPIRED_BUCKETS` sets the deletion sweep schedule (default every 10 minutes). The
  sweep is always scheduled but only acts in paid mode, re-checked on each run — so enabling packs
  at runtime (via `pushConfig`) starts it without a node restart.
- The sweep deletes both expired-past-grace buckets and pending (never-credited) buckets older than
  the grace window, removing each bucket's backing data and its registry row.
- `maxBucketsPerOwner` (default `0` = unlimited) caps how many buckets one owner may hold; set a
  finite value to bound row/inode growth from repeated `createBucket` calls.
- The pack `sizeGB` is both the **billing** basis and the bucket's hard size limit, applied through
  the backend `setBucketQuota(bucketId, bytes)` seam at **create** and re-applied on **upgrade**:
  - **`localfs`** — a kernel project quota at the paid size (exact).
  - **`s3` + `realBucket`** (Ceph RGW) — a per-bucket RGW quota at the paid size (real, but
    *eventual*; see [How per-bucket size is enforced](#how-per-bucket-size-is-or-isnt-enforced)).
  - **`s3` + `prefix`** — `sizeGB` governs the **price only**; there is no per-logical-bucket object
    to hard-cap, so bytes written are not capped per bucket. Use `realBucket` (Ceph) or `localfs` to
    hard-enforce a paid size on S3-class storage.
  In `realBucket` mode the node-wide `maxBucketSizeBytes` must still be `> 0` (it is the create-time
  cap for free/legacy buckets and the realBucket safety floor); a paid bucket's quota is then set from
  its own pack `sizeGB` rather than that node-wide value.

## Limitations and notes

- The bucket registry lives in the node database. Nodes that share one PostgreSQL or Elasticsearch share the registry; nodes with separate databases have independent registries.
- `listBuckets(owner)` requires `owner` and only returns buckets that were created with that owner recorded.
- Filenames are constrained (no path separators) on both backends to avoid path traversal (localfs) and cross-prefix key injection (s3); `bucketId` must be a UUIDv4. On `localfs`, files are additionally opened with `O_NOFOLLOW` so a planted symlink is never followed (see [Symlink safety](#symlink-safety)).
- Per-bucket quotas (localfs) require a quota-capable host (XFS/ext4 project quotas + `CAP_SYS_ADMIN`, plus `CAP_FOWNER`/`CAP_DAC_OVERRIDE` to re-tag and traverse files a root-running service/compute container created — the shipped image setcaps all three, and the latter two are Docker default capabilities). Without one the node falls back to soft accounting unless `PERSISTENT_STORAGE_QUOTA_ENFORCED=true`, which makes it refuse to start.
- **Per-bucket size caps differ sharply by backend** (see [How per-bucket size is (or isn't) enforced](#how-per-bucket-size-is-or-isnt-enforced)): `localfs` is exact, `s3` + `realBucket` (Ceph) is a real but **eventual** cap (`rgw_bucket_quota_ttl`), and `s3` + `prefix` has **no** per-bucket cap at all. Choosing `prefix` means the node does not hard-enforce a user's paid size.
- `realBucket` is **Ceph RGW–specific** and needs an admin user with `buckets=*` caps and a raised RGW `max_buckets` (one real bucket per logical bucket). AWS S3 / R2 / Wasabi cannot hard-cap a bucket, so they can only use `prefix`.
- `options.mode` (and, in `realBucket` mode, `realBucketPrefix`) is not safe to change on a populated node. Each bucket records the layout it was created under as a persisted marker (`buckets.realBucketName`: the real bucket name in `realBucket` mode, null in `prefix` mode). At startup the node checks **every** existing bucket against that marker and **refuses to start** if the configured mode no longer matches, or if a `realBucket` prefix change would make it address a different real bucket than the one created — so a silent flip or rename cannot orphan data. There is no automatic migration between `prefix` and `realBucket`; restore the previous setting or migrate the buckets.
- Applying a bucket quota re-tags the subtree (`chattr -R` / `xfs_quota project -s`) only the **first** time the bucket's directory root is tagged; later `rw`/output mounts find the root already tagged and skip the recursive walk (new files inherit the project id from the kernel), re-applying just the cheap hard limit. This keeps one tenant's large bucket from stalling bucket creation, uploads and mounts for others under the shared quota lock. On XFS the applied-tag read-back verifies the project id only, since `lsattr` does not surface the project-inherit (`P`) flag on kernels before 5.13.
- Paid-mode payments settle through the Escrow contract using job type `STORAGE` (3). A bucket created before this feature, or in free mode, has no size or expiry and is never charged.
- **Single-node coordination only.** The per-bucket payment/renewal mutex and the expiry sweep are
  **in-process**. Paid buckets therefore require either a single ocean-node process per bucket
  registry, or external coordination. If two nodes share one PostgreSQL/Elasticsearch registry, two
  concurrent payments for the same bucket can each claim escrow (double charge) and one node's sweep
  can race another node's renewal. Run paid buckets on a single node (or one writer) until DB-level
  locking is added.
- **Upgrade quota apply is retried, then reconciled.** When a pack upgrade raises a bucket's `sizeGB`,
  the new hard cap is (re)applied through `setBucketQuota` with a few retries. If it still fails, the
  larger size is billed/recorded and the correct cap is restored by the **startup quota reconcile**,
  which re-applies each bucket's cap from its recorded `sizeGB` on both `localfs` (kernel quota) and
  `s3` + `realBucket` (RGW quota). The bucket is only ever *under*-provisioned until then, never over.
  The `s3` + `prefix` backend records the size for billing only (no per-bucket hard cap).
- **Expiry deletion defers to live mounts.** The sweep deletes a bucket only after
  `expiresAt + deleteGraceDays`, **and** only when no running compute/service job still mounts it:
  a bucket that is still mounted is skipped and reclaimed by a later sweep once the job ends, so the
  sweep never deletes backing data out from under a live container. Operators should still size the
  grace window with job durations in mind (a job that outlives the grace window keeps the bucket
  alive). A bucket carrying a claimed-but-uncredited payment (a create-time payment that settled but
  could not be finalized) is **never** swept — it is kept for the owner to complete via `.../pay` or
  for operator reconciliation.
- **Project ids (localfs) are not reused while referenced.** Project-id allocation is monotonic within
  a process and seeded from the DB max at start; combined with the sweep's live-mount deferral above, a
  deleted bucket's kernel project id is never re-issued to a new bucket while anything could still
  reference the old subtree.
