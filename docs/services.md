# Services (Service-on-Demand)

A high-level overview of the service-on-demand feature: how it works, how it is
configured, and the security properties you should be aware of.

## What is a service?

A **service** is a long-running Docker container that a consumer launches on a compute
environment and pays for up front via on-chain escrow. Unlike a compute job — which runs
an algorithm to completion and exits — a service stays up for a requested **duration** and
exposes one or more network **endpoints** (`http://<nodeHost>:<hostPort>`) that the
consumer can connect to while it runs.

> Service payments (start and extend) can be **subsidized** by a third party — covering part or
> all of the cost, including **zero-deposit** services where the consumer pays nothing. See
> [subsidyProviders.md](subsidyProviders.md).

The consumer supplies the container spec directly in the request: an `image`
(referenced by `tag` or `checksum`, or an inline `dockerfile` when the operator allows
building), optional `dockerCmd` / `dockerEntrypoint`, the container ports to expose, the
requested resources ([cpu/ram/disk/gpu](compute.md)), the duration, and encrypted `userData`
that is injected as container environment variables. An optional `metadata` object carries
arbitrary user labels (scalar values, ≤1 KB JSON) that the node stores verbatim and never
interprets — returned to the owner on `serviceStatus`, replaceable on `serviceRestart`, and
stripped from the node-wide `serviceList`.

## Lifecycle

All endpoints live under `/api/services`. Every request except `serviceTemplates` is
authenticated by a signature (or auth token) over the caller's `consumerAddress` +
`nonce` + command. `serviceStatus` is a `GET`, so it carries `consumerAddress`, `nonce`,
and `signature` as query parameters (or an auth-token `Authorization` header).

| Command | Route | Method | Purpose |
| --- | --- | --- | --- |
| `SERVICE_START` | `/api/services/serviceStart` | POST | Validate, persist a `Starting` record, and return the `serviceId` immediately (escrow + image + container happen in the background) |
| `SERVICE_GET_STATUS` | `/api/services/serviceStatus` | GET | Read job status / endpoints — authenticated, owner-scoped (see notice below); poll this to follow a starting service |
| `SERVICE_LIST` | `/api/services/serviceList` | GET | Node-wide service listing — authenticated, **not** owner-scoped. Default: only services currently holding a resource reservation; `status=<n>` filters to one specific status, `includeAllStatuses=true` returns everything, `fromTimestamp` keeps services created at/after that moment. Output is listing-sanitized (no `userData`, no `dockerCmd`/`dockerEntrypoint`, no Dockerfile) but keeps user `metadata` |
| `SERVICE_EXTEND` | `/api/services/serviceExtend` | POST | Pay to push the expiry further out |
| `SERVICE_RESTART` | `/api/services/serviceRestart` | POST | Recreate the container (no extra charge); asynchronous like start — returns once the job is `Restarting`, poll `serviceStatus`. Optionally restart on a **new image spec** (bug-fix flow) — see below. Optional `wipeCache: true` deletes the persistent `/tmp/cache_bucket` cache before re-create (fresh cache; default keeps it) |
| `SERVICE_STOP` | `/api/services/serviceStop` | POST | Tear down the container; the paid resource reservation (cpu/ram/gpu + host ports) is kept until `expiresAt`, so the service can be restarted anytime on the same endpoints. `release: true` ends the paid window now and frees it instead (no refund, no restart) |
| `SERVICE_GET_TEMPLATES` | `/api/services/serviceTemplates` | GET | List operator-published service templates |
| `SERVICE_GET_STREAMABLE_LOGS` | `/api/services/serviceStreamableLogs` | GET | Stream the container's stdout/stderr logs — authenticated, owner-scoped; followed live while the service has a container (`Running`, `Error` before teardown, or `Stopping`), otherwise the logs saved when its containers were removed, until storage expiry; optional `since` to skip history. See [Service logs](#service-logs) |
| `SERVICE_GET_RESULT` | `/api/services/serviceResult` | GET | Download the service's `/data/outputs` as a zip — one of its archives (`index`, resumable with `offset`) or the running container's (`live=true`); authenticated, owner-scoped. See [Service outputs](#service-outputs) |

**Start is asynchronous.** `serviceStart` does only the fast, synchronous validation and then
returns the `serviceId` right away — it does **not** wait for escrow or the (potentially
multi-minute) image pull/build. A background loop on the node then advances the service through
a sequence of statuses; clients **poll `serviceStatus`** to follow it to `Running` (or a
terminal `*Failed` / `Error`).

**Handler (synchronous, before responding):** signature check → environment + access-list +
`features.services` check → `userData` decrypt (validity check) → duration cap → resource
resolution & availability → cost computed from **server-side** environment pricing → escrow
funds pre-check (fail fast with `400 Insufficient escrow funds` when the consumer's available
escrow visibly can't cover the cost; best-effort — an RPC hiccup skips it and the background
Locking step remains the authoritative check) → persist the job as `Starting` (which also
reserves its resources) → respond `200` with the `serviceId`.

**Background pipeline (per the start statuses below):**
`Starting (10)` → **locking** `Locking (20)`: escrow `createLock` (+ wait for it to mine) →
**image** `PullImage (11)` / `BuildImage (13)`: pull or build the image and run the vulnerability
scan → **payment** `Claiming (30)`: `claimLock` on success, or `cancelLock` (refund) if the image
step failed → allocate host ports, create the network, create + start the container →
`Running (40)`.

Escrow is **claimed only after the image succeeds**; if the image pull/build/scan fails, or
container creation fails before the claim, the lock is **cancelled (refunded)** and the job ends
in a `*Failed` / `Error` status. This is a change from the previous synchronous flow, which
locked-then-claimed up front.

**Restart is asynchronous too.** `serviceRestart` performs only the fast validations
(ownership, environment/access, not expired, payment not refunded), persists the job as
`Restarting (45)` and responds immediately — the teardown, image re-pull/rebuild and new
container happen in the background under the same per-service lock. Poll `serviceStatus`
and watch `Restarting` → `PullImage`/`BuildImage` → `Running` (or `Error` with the failure
reason in `statusText`). A service whose start payment was **never claimed** — the escrow
lock failed outright (e.g. insufficient funds) or was refunded before being claimed —
cannot be restarted: it was never paid for, so restarting it would run the service for
free. Start a new service instead. A service with an `outputBucketId` the owner can no
longer use (the bucket was deleted, or it belongs to someone else and bucket sharing is
disabled or the owner was removed from its access list) is refused with `403` before
anything is torn down, so the running container is left as it was.

**Restart can change the image — atomically.** A restart is either _all-old_ or _all-new_;
it never mixes new request params over the stored job:

- **REUSE mode** — send no container params and the service restarts on exactly its stored
  spec (image, `userData`, `dockerCmd`, `dockerEntrypoint`).
- **RESPEC mode** — send _any_ container param and the container is rebuilt entirely from the
  request. `image` is then **required** and exactly one of `tag`/`checksum`/`dockerfile` applies
  (validated like `serviceStart`); `userData`/`dockerCmd`/`dockerEntrypoint` are taken as-sent,
  so anything omitted is empty — never inherited from the old job.

This is the fix-and-redeploy flow: you started a service on your own image, found a bug, pushed
a corrected image under a new tag, and now restart on it — same `image`, new `tag` — without
losing the paid window, resources or host ports. Requiring `image` whenever any container param
is present is what makes a partial change impossible: a lone new `dockerCmd`/`userData` (which
would silently run on top of the old image) is rejected with `400`, and a `dockerfile` respec on
an environment with `allowImageBuild=false` is rejected with `403`. Payment, resources and
duration are always preserved — only the container spec changes.

**Choosing ports.** A service declares the container ports it exposes; the node publishes each
on a **host port** and returns the mapping as `endpoints` (`{containerPort, hostPort, url}`).
Two request shapes, both optional:

- `exposedPorts: number[]` — container ports; the node auto-allocates a host port for each from
  `hostPortRange` (the original behaviour).
- `ports: Array<{ containerPort, hostPort? }>` — the same, but you may **pin** a specific host
  port per entry. Omit `hostPort` to auto-allocate that one. When both fields are sent, `ports`
  wins (and a warning is logged). A pinned `hostPort` **must** be inside the node's
  `hostPortRange` and currently free, otherwise the command is rejected (`400 … is outside the
  allowed range` / `… is not free`). For `serviceStart` the pinned ports are reserved **before**
  the escrow lock, so a port conflict fails the start with **no charge**. At most **64** ports may
  be declared per command (either field); a larger array is rejected with a `400`.

> **Operator note.** `hostPortRange` must not overlap any port the node itself binds — the HTTP
> API (`HTTP_API_PORT`, default `8000`), the P2P ports (`9000-9005`), or the metadata DB
> (PostgreSQL `5432` / Elasticsearch `9200`). The schema already forbids privileged ports
> (`< 1024`) and the default `[30000, 32767]` is clear of all node ports; the OS-freeness check is
> only a last line of defence, so pick a range that cannot collide with the node's own services.
>
> **Multiple daemons must use disjoint ranges.** Host-port reservations live in one process-wide
> pool, so when a node runs several service-enabled docker daemons (multiple
> `DOCKER_COMPUTE_ENVIRONMENTS` entries) their `hostPortRange`s **must not overlap** — otherwise a
> reservation on one daemon would block the same port on another and corrupt the per-daemon
> `usedHostPorts` snapshot below. This is **enforced at startup**: the node **refuses to boot** if
> two service-enabled daemons have overlapping ranges (two daemons that both omit `hostPortRange`
> share the default `[30000, 32767]` and so overlap — give each an explicit disjoint range).

**Discovering the range and the ports already in use.** Before pinning a host port, a client needs
to know (1) which range it may pin inside, and (2) which ports are already taken. Both are
surfaced on each environment returned by `getComputeEnvironments`, in a per-daemon
`serviceOnDemand` block:

```jsonc
"serviceOnDemand": {
  "nodeHost": "node1.example.com",   // where forwarded ports are reachable
  "hostPortRange": [30000, 32767],   // the inclusive range a pin must fall inside
  "usedHostPorts": [30000, 30500],   // host ports in range already reserved or bound
  "maxPortsPerService": 64           // cap on ports per start/restart command
}
```

To pick a host port to pin, choose any value inside `hostPortRange` that is **not** in
`usedHostPorts`. Because **ports belong to the host the Docker engine runs on, not to a single
environment**, every environment on the same daemon carries an **identical** `serviceOnDemand`
block and a **daemon-wide** `usedHostPorts` union — so an environment reports a port as used even
when the service holding it runs in a *different* environment of the same daemon. A node that
exposes several daemons (several `DOCKER_COMPUTE_ENVIRONMENTS` entries) reports a separate block
per daemon, each with its own range and used set. Environments on a daemon that has no
Service-on-Demand config omit the block entirely.

`usedHostPorts` is a **best-effort snapshot**: a port can be claimed between reading it and
starting a service, so a pin you believed free can still lose the race. That is harmless — the
authoritative, charge-safe reservation stays in the start handler (a lost race returns a no-charge
`400`, or a `Starting` job that becomes `Error`). Treat the block as a hint that makes conflicts
rare, not a guarantee.

`serviceRestart` accepts `ports` too — independent of REUSE/RESPEC, exactly like `metadata`
(a port change does **not** require `image`). Send `ports` to change the service's ports; omit it
to keep the current ones. (Restart reads only `ports`, not the legacy `exposedPorts` — so a client
that echoes a start body into a restart never changes ports by accident.) On restart the new ports
are validated and reserved up front, so if a requested host port is unavailable the command is
rejected and the **running service is left untouched**; on success the old host ports are released
after the old container is torn down (so the service's `endpoints`/URLs change). Explicit pins are
reserved first, so an auto-allocated port never lands on one another entry pinned. An unpinned
container port that is already mapped keeps its current host port **unless** another entry in the
same request pins it — then the pin wins and the unpinned port moves to a fresh host port.
Re-pinning a host port the service already holds is allowed.

**The reservation lasts the whole paid window — only `Expired` releases it.** The consumer
paid for the resources for a time interval and may use them as they please within it:
running the service, stopping it, restarting it. An explicit `SERVICE_STOP` therefore tears
down the container/network but **keeps** the resource amounts (cpu/ram/gpu) counted and the
host ports reserved — another consumer cannot take them, and a restart resumes on the same
endpoints. The reservation is tied to **payment**: an `Error`/`Stopped` job whose payment
was never claimed (lock failed or refunded) does not reserve anything — otherwise anyone
could squat a node's GPU for free by starting services against an empty escrow account.
Once `expiresAt` passes, the expiry sweep tears down whatever is left, marks the
job `Expired`, and only then releases everything. The sweep refuses to mark `Expired` while
teardown fails (e.g. Docker unreachable) — the job stays `Error` and is retried every tick,
so a resource release is never silently skipped.

**The `disk` amount is enforced.** The node first checks on the next service tick (normally
about 2 seconds after `Running`), then measures every 27–30 seconds below 50% usage,
9–10 seconds at 50–80%, and 2 seconds at 80% or above. Recent growth can shorten these
intervals to as little as 2 seconds. Volume sizes are refreshed near the limit and cached
for no longer than the current interval otherwise; services checked in the same tick share
one volume scan. Two service measurements run at once across the node, prioritising higher
usage with aging to keep queued services progressing; waiting for the volume scan does not
take one of those slots. A measurement that fails, or loses a mount it could size before,
keeps the last usage and doubles its interval (up to 30 seconds), so a service whose scan
keeps timing out cannot monopolise the node's measurements.
These are polling targets: slow scans, queueing, delayed ticks or unavailable Docker can
delay detection, and a sudden write burst can exceed the quota before the next check.
The node measures what each `Running`
service has written to its disk: the container's writable layer, plus the volumes its image
declares (e.g. `VOLUME /root` in `yanwk/comfyui-boot`, where ComfyUI keeps its models), any
other writable mount — including the persistent `/tmp/cache_bucket` cache
([below](#persistent-cache-tmpcache_bucket)) — (`/data/outputs` of a bucket service is billed
by the bucket, not here).
Usage above `disk` GB (1024³ bytes, as for compute jobs) stops the service through the
normal stop path: outputs archived, container and anonymous volumes removed. Status
`DiskQuotaExceeded` (`76`) explains the stop and behaves like `Stopped` (`70`): payment,
resources, endpoints and `expiresAt` remain reserved. Before expiry, use `SERVICE_RESTART`
(REUSE, or RESPEC to change image/template, user data and commands) or `SERVICE_EXTEND`.
Restart follows the normal start flow to `Running`; at `expiresAt`, status becomes `Expired`.
Neither restart nor extend changes the paid `disk` amount: a workload that needs more must
use a smaller model/template, or be started again as a new service with a larger `disk`.
A REUSE restart starts from a clean disk, so it only helps when the data that hit the limit
was written at run time.
Retained output archives are excluded from live disk checks: they can be downloaded with
`SERVICE_GET_RESULT` but cannot be deleted through the API, so counting them would trap
restarts in repeated quota stops. Archives retain normal storageExpiry cleanup. When the
environment has a `disk` resource, `SERVICE_START` rejects a service whose resolved `disk`
amount (requested, or filled from the env min) is not greater than 0.

**On a quota-capable host the disk is hard-capped and this monitor is off.** When the host
filesystem supports project quotas (see [diskQuota.md](diskQuota.md)), a service's two writable
areas are each capped at the full rented `disk` by a real filesystem quota — the container
**root** via `HostConfig.StorageOpt` and the **`/tmp/cache_bucket`** cache volume via the local
driver's `size` option — and the `du`/`df` monitor above is turned **off** for that service
(`diskHardCapped` on the job). In this mode an over-quota write fails inside the container with
`ENOSPC` and the service keeps running (it may crash on its own, like any process on a full
disk); there is **no** `DiskQuotaExceeded` stop, so the disk-quota restart-wipe below does not
apply. Because each area carries the full `disk` quota, a service can use up to ~2× its rented
`disk` across root + cache; pricing is unchanged. The node only hard-caps when a startup probe
confirms the quota actually enforces (otherwise it falls back to the monitor), and operators can
force the monitor on with `DISK_HARD_CAP=false`. Full details and host setup:
[diskQuota.md](diskQuota.md).

**`Running` is monitored too.** The same background loop that advances a starting service also
checks every `Running` service's container on each tick (~every few seconds). If the container
exits on its own — crash, OOM, or the Docker daemon itself becoming unreachable — the job is
moved to `Error` immediately instead of waiting for `expiresAt`. This health check does **not**
release the service's reserved host ports/network/container record, since the consumer already
paid for them; use `SERVICE_RESTART` to bring the service back on the same endpoints. `Error`
counts as an active/resource-reserving status just like `Running` and `Stopped` do — it still
occupies its cpu/ram/gpu allocation and keeps its host ports held — until it is restarted or
swept by the expiry check once `expiresAt` passes (which then fully releases everything).

**Restart is self-healing with respect to leftover Docker state.** Each service gets a Docker
network with the deterministic name `ocean-svc-<serviceId>`. Teardown (restart, stop, expiry
sweep) removes that network by name — not just by the stored network id — force-removing any
stale attached container first, so state leaked by a node crash mid-start cannot wedge the
service. If network creation still hits a name conflict, the stale network is removed and
creation is retried once.

A leftover network is deliberately **removed and recreated rather than reused**. Reusing it
would save nothing: a leaked network can still have a stale container attached (crashed after
`container.start()` but before the job record was persisted), still bound to the service's
host ports — so the old container must be inspected and force-removed either way, and at that
point recreating the now-empty network is a single cheap API call. Recreating also guarantees
the network always reflects the current code's configuration instead of silently inheriting
whatever options a previous node version created it with, and it matches restart's overall
tear-down-and-rebuild semantics (the container is never reused either).

**Lifecycle operations are exclusive per service.** At most one lifecycle operation — the
background start pipeline, `SERVICE_RESTART`, `SERVICE_STOP`, or the expiry sweep — runs per
service at a time. A restart or stop issued while another operation is in flight (e.g. a
restart still pulling the image) is rejected with
`Service <id> has a start/stop/restart operation in progress — retry shortly`; simply retry
once the in-flight operation settles. Without this exclusivity, the background loop's
crash-orphan recovery could tear down the `ocean-svc-<serviceId>` network in the middle of a
restart that had just created it, failing the restart with
`network ocean-svc-<id> not found`. If a service expires while such an operation is in
flight, the expiry sweep simply retries on a later tick.

Exclusivity holds **across node processes** too, not just within one: each operation also
takes a lease in the `service_locks` store of the node database, so two node processes
sharing the same database (e.g. an old container still running during a redeploy, or
instances on other hosts) cannot run conflicting operations on the same service. Leases are heartbeated
every 30 s while the operation runs; a lease not refreshed for 2 minutes belongs to a
crashed process and is stolen automatically, so no manual cleanup is ever needed.

## HTTPS endpoints (`secureTls`)

`serviceStart` and `serviceRestart` take an optional `secureTls` list of container ports to
serve over HTTPS:

```json
"secureTls": [8188, 8189]
```

- **HTTP ports only.** The node ends TLS and proxies plain HTTP (websockets and streaming
  included) to the container. Leave non-HTTP ports (SSH, Redis, …) out of the list: they are
  published plain, and the image must secure them itself.
- **Endpoints.** Each endpoint has `tls: true|false`. A secure port's `url` is
  `https://<nodeHost>:<hostPort>`; the other ports keep `http://<nodeHost>:<hostPort>`.
- **Caddy.** TLS is done by a Caddy container that the node starts and manages (see
  [networking.md](networking.md#service-tls-the-caddy-proxy)). The node sends Caddy one server
  per secure port over Caddy's admin API: it listens on the host port, serves the certificate
  for `nodeHost` and proxies to the container IP on the service network. The service container
  publishes only the other ports. The node's service loop sends a changed set at once and an
  unchanged one every minute.
- **TLS only, no auth.** The node does not check who calls the port; all headers, including
  `Authorization`, go to the container unchanged. Authentication is the image's own job: the
  templates gate their ports with their `SERVICE_PASSWORD`.
- **Restart.** Host ports never change. How a restart keeps, replaces or drops the list:
  see `serviceRestart` in [API.md](API.md).
- **When it is available.** An environment advertises `features.secureTls: true` in
  GET_COMPUTE_ENVIRONMENTS only when it is the node's first local Docker environment
  (`socketPath`), its `nodeHost` is a public IP or a domain, and Caddy accepted the node's
  last update. Otherwise a request with a non-empty `secureTls` is rejected before any payment.
- **The certificate.** Caddy gets and renews it; see
  [networking.md](networking.md#service-tls-the-caddy-proxy).

## Readiness and startup progress

`Running` only means the container started. The node also reports whether the service can serve
requests and how far its startup downloads have got, on the job returned by `SERVICE_GET_STATUS`:

- `readiness` — `waiting`, `ready`, `failing` or `unknown`, from a request the node makes to the workload
  itself: vLLM `GET /v1/models` on 8000, llama.cpp `GET /health` on 8080, ComfyUI
  `GET /system_stats` on 8188. A profile applies only when the service publishes that port. Any
  other service — an image the node does not recognize, or an app that runs an engine behind its
  own port — gets the `generic` probe on its first exposed port: `GET /health`, then
  `/system_stats`, then `/`. No answer or a 5xx (a proxy's 502 for an app that is not up) is not
  ready; a 2xx or 3xx is ready; a 4xx moves on to the next path, and once all are asked any 4xx
  other than `401`/`403` means ready. A service behind an auth gate should leave one of those paths
  open and proxied to the app: a gate that answers `401`/`403` on all of them says nothing about
  the app behind it, and the service reports `unknown`. So does an engine profile whose own request
  is refused with `401`/`403`: no other path shows whether the engine has loaded its model.
  An answer to the generic probe only shows the port is open, so while the service's download
  manifest (below) lists unfinished items it stays `waiting` (`lastError: model download in
  progress`). It becomes `ready` once everything listed is complete, or once the download has made
  no progress for 10 minutes — a failed file the app runs without.
  `readiness.engine` names the profile that decided. Only a service that publishes
  no port reports no readiness.
  A service still `waiting` 15 minutes after its container started is logged once as a node warning
  with the last probe error — usually a node that cannot reach its containers.
- `imagePull` — byte progress of the image pull.
- `modelDownload` — bytes downloaded against the total, and `filesComplete` / `filesTotal` when the
  download is listed up front.

`modelDownload` comes from the launch script's download manifest when it writes one: a
tab-separated `/tmp/ocean/downloads.tsv` in the container, one `<kind> <bytes> <path> [<source>]`
line per item, written before the first download. A `file` entry is complete once `<path>` exists
and in flight while `<path>.part` does, or while a `.xet-<name>` folder beside it does (a Xet
download staging there, measured with `du -sb`); a `dir` entry is a folder filled under names of its
own (huggingface_hub's snapshot cache), measured with `du -sb`. A `bytes` of `0` means unknown. Lines may
be appended while the script runs; at most 64 entries are read. Without a manifest, the node falls
back to the engine's own Hugging Face cache (vLLM, llama.cpp).

From the engine's cache, `downloadedBytes` is raised to the bytes the container has received over
the network. Xet, huggingface_hub's default transfer backend, holds most of a file in memory and
writes it near the end, so the cache alone can read near zero for most of a download. The bytes
received also count anything else the container fetches, so with a known total they are held below
it: only the files in the cache complete a download.

A service that publishes no port still reports `modelDownload` from its manifest, with no
`readiness`. With nothing to say when such a service is
ready, the node checks it only within 30 minutes of the container starting unless a manifest has
appeared, and stops once everything listed is complete. All of it is best-effort and owner-only: a
missing or wrong manifest only changes what that service's own progress report says. A
generically probed service that became `ready` with its download unfinished is sampled the same
way from then on.

## Mounting persistent-storage buckets

A service can declare whole persistent-storage buckets to bind-mount with `buckets: [{ bucketId, mode }]` (`mode` is `"ro"` default or `"rw"`). Each is mounted at the server-derived path `/data/persistentStorage/<bucketId>/`, validated (identity + ACL) before escrow, and capped at 8. This is also the only way a service gets **input** buckets (read-only).

**Buckets are fixed at `serviceStart` and cannot be changed by `serviceRestart`.** `serviceRestart` has no `buckets` parameter; the set declared at start is carried over to the new container unchanged (you cannot add, remove, or change the mode of a bucket on restart). To change the mounted buckets, stop the service and start a new one. Writes to an `rw` bucket are billed against the bucket's own quota, not the service's disk, and are not part of the service's output archive. See [persistent storage → mounting whole buckets](persistentStorage.md#mounting-whole-buckets-into-compute-jobs-and-services).

## Service outputs

A service writes its results to `/data/outputs`. With an `outputBucketId` that folder is the
bucket, bind-mounted into the container, and everything below does not apply — the results
are in the bucket. Without a bucket, the node handles `/data/outputs` like it handles a
compute job's outputs:

- **The folder always exists.** Before starting a container the node creates
  `/data/outputs` in it (mode `0777`, so a non-root service user can write), unless the image
  already has one. An existing `/data` is left untouched.
- **A restart keeps it.** `serviceRestart` replaces the container, so the node carries the
  folder over: the old container is stopped (not removed), and once the new one is created
  its `/data/outputs` is copied in, before the new container starts and the old one is
  removed. The service comes back with the files it had, and a restart normally produces no
  archive. If the old container can't be stopped, the copy fails, or the restart itself
  fails, the folder is archived instead, so nothing is lost. A service with an output bucket needs none of
  this: the bucket is mounted into the new container again.
- **It is archived when the service's container goes away for good**: `serviceStop`, the
  expiry sweep, and the crash recovery at node start. The folder lives in the container's
  writable layer, so it is zipped right before the container is removed. Each such container
  gives one archive, `outputs-<n>.zip` under `<c2d storage>/services/<serviceId>/`, listed on
  `serviceStatus` as `outputArchives` (`index`, `filename`, `filesize`, `createdAt` and
  `containerId`). Archiving is best-effort: if it fails, teardown continues and the error is
  only logged by the node. A container without `/data/outputs`, or with an empty one, produces
  no archive. A service that is stopped and later restarted starts with an empty folder;
  what it had is in the stop archive.
- **The zip holds the folder's regular files and folders**, uncompressed, with their mtimes
  and permission bits. Symlinks, hardlinks, devices and entries with an absolute or `..`
  path are left out, so an archive can't write outside the folder it is extracted into.
- **Download it any time.** `serviceResult?serviceId&index=<n>` streams an archive, in any
  status, including `Expired`; add `offset=<bytes>` to resume a broken download.
  `serviceResult?serviceId&live=true` zips the running container's `/data/outputs` on the
  fly (while `Running`, or `Error` before teardown) — a service can run for weeks, and its
  owner shouldn't have to stop it to get results. A live download isn't written to the
  node's disk and can't be resumed. Files the service is writing at that moment may come out
  partial.
- **Archives expire like job results.** They are deleted `storageExpiry` seconds (of the
  service's environment, default 604800) after `expiresAt`, by the same cron that cleans
  expired compute jobs (`CRON_CLEANUP_C2D_STORAGE`). An early `release` moves `expiresAt` to
  the stop time, and `serviceExtend` moves it later. The service record is kept, with
  `outputArchives: []`.
- There is no size cap on archives beyond the node's free disk.

## Persistent cache (`/tmp/cache_bucket`)

Every service gets a persistent cache directory mounted read-write at `/tmp/cache_bucket`.
It is meant for data a service would otherwise re-download on every restart — model weights
above all — so a model server or fine-tuning job fetches them once and keeps them.

- **It survives restarts.** The cache is backed by a Docker named volume
  (`ocean-svc-cache-<serviceId>`), not the container's writable layer, so a normal
  `serviceRestart` (REUSE or RESPEC) re-attaches the same volume with its contents intact and
  no copy. A `serviceStop` (explicit, or a `DiskQuotaExceeded` stop) keeps it too: the
  reservation stays restartable until `expiresAt`, and the cache is there when the service
  comes back. The volume is `chmod 777`'d (so a non-root container user can write) on every
  start, so a chmod that failed or was interrupted on an earlier start is retried.
  - **How the `chmod` runs (and its one soft edge).** A named volume's mountpoint is root-owned
    and not reachable on the host, so the node chmods it from a throwaway one-shot container that
    mounts the cache and runs `chmod 777` as root. That container uses the **service's own image**
    (falling back to a tiny operator image only if one is already local — it never pulls), because
    running as root makes the chmod work regardless of the image's default user. The image is
    tenant-controlled, so the helper is locked down: no network, all caps dropped, `no-new-privileges`,
    cpu/memory/pid limits, a short timeout, and a **read-only root filesystem** (`ReadonlyRootfs`) —
    so a trojan `chmod` in a tenant image has **no writable container layer to fill**. The only
    writable path left is the mounted cache volume itself (the chmod target). When the node runs with
    **disk hard caps active** (the recommended posture), that cache volume is size-capped, so even
    that path is bounded. The residual: with hard caps **unavailable or disabled** (best-effort /
    soft-accounting mode) a freshly created cache can be uncapped, and a malicious `chmod` could grow
    it until the sampling monitor's next tick. This is accepted as part of the best-effort posture;
    operators who need a hard guarantee should run with disk hard caps enabled and/or pre-stage a
    small trusted helper image locally so the tenant image is never used for the chmod.
- **A disk-quota restart starts the cache EMPTY.** The one automatic exception to "survives
  restarts": when you restart a service that is in `DiskQuotaExceeded` (monitor mode only), the
  cache volume is **wiped first** so the new container starts with an empty `/tmp/cache_bucket`.
  Without this, a cache that is itself already at/over the rented `disk` would re-trip the quota
  immediately on every restart. A restart from any other state (Running, Stopped, a non-disk
  Error) keeps the cache by default.
- **Recover a full cache with `wipeCache`.** `serviceRestart` accepts an optional `wipeCache`
  boolean (default `false`). When `true`, the cache volume is deleted before the new container
  is created, giving a fresh empty `/tmp/cache_bucket` — regardless of status or hard-cap mode.
  This is the recovery path under a **disk hard cap**, where a full cache surfaces as an
  in-container `ENOSPC` with **no** `DiskQuotaExceeded` stop, so the automatic wipe above never
  fires. See `serviceRestart` in [API.md](API.md).
- **It counts against your rented `disk`.** The cache is an ordinary writable volume. Under the
  **sampling monitor** its contents are sized together with the rest of the service, and a cache
  that fills the `disk` trips the `DiskQuotaExceeded` stop like any other disk use. Under a
  **disk hard cap** (see [diskQuota.md](diskQuota.md)) the cache is instead bounded by its own
  filesystem quota set at the full rented `disk`: a full cache fails writes with `ENOSPC` and the
  service keeps running (no stop) — use a `wipeCache` restart to recover. Either way there is
  **no separate pricing or accounting** — size the service's `disk` to fit your model plus its
  runtime writes.
- **It is wiped at expiry.** The volume is deleted only when the reservation expires (status
  `Expired`), after the container is removed. A stop or disk-stop never deletes it. A boot /
  cron backstop (`CRON_CLEANUP_C2D_STORAGE`) removes any orphaned `ocean-svc-cache-*` volume
  whose service is gone or `Expired`, in case an expiry delete failed or the node crashed.
- **Operators can turn it off per environment.** Set `features.serviceCache: false` on a
  compute environment to skip the mount entirely for services there (see
  [compute.md](compute.md)). Left unset (or `true`) the cache is enabled. Environments
  advertise the flag through `GET_COMPUTE_ENVIRONMENTS` alongside the other `features`.

This cache is distinct from a persistent-storage output bucket: it is node-local, scoped to
the reservation, ephemeral (deleted at expiry), and has no billing of its own beyond the
rented `disk` it occupies.

## Service logs

`serviceStreamableLogs` follows the container's stdout/stderr live while the service has a
container. Docker deletes a container's logs together with the container, so the node saves them
first, which keeps them available after the session ends:

- **They are saved whenever a container of the service goes away**: `serviceStop`, the expiry
  sweep, a `serviceRestart` (the old container), and the crash recovery at node start. This
  happens for every service, including one with an output bucket, because the bucket only holds
  `/data/outputs`. Each container gives one file, `logs-<n>.log`, next to the output archives
  under `<c2d storage>/services/<serviceId>/`. The files are listed on `serviceStatus` as
  `logArchives` (`index`, `filename`, `filesize`, `createdAt`, `containerId`, `droppedBytes`
  when output was cut, and `cutShort` when reading the log timed out, so its newest output may
  be missing). Saving is best-effort: if it fails, teardown continues and the node only logs the
  error. A container that logged nothing produces no file.
- **Only the last 16 MiB of each container's log are kept.** When a container logged more, its
  oldest output is dropped, and the saved log starts with an `[ocean-node]` line on stderr that
  says how much was dropped. The node asks Docker for the last 430,000-odd entries only, which
  always add up to more than 16 MiB, so for a longer log the line gives a lower bound ("at
  least …").
- **Only the logs of the last 5 containers are kept.** Saving a sixth deletes the oldest file, so
  a service holds at most 80 MiB of saved logs however often it is restarted.
- **Once the service has no container, `serviceStreamableLogs` serves the saved logs**, oldest
  container first, in the same multiplexed format as the live stream. The stream ends after the
  last line instead of following. `since` works the same way. The route returns `404` only when
  there is neither a container nor a saved log. While a container exists, only its own live log
  is returned, so after a `serviceRestart` the previous containers' logs are not included.
- **Saved logs expire with the output archives**: `storageExpiry` seconds after `expiresAt`, by
  the same cron. The service record is kept, with `logArchives: []`.

## Configuration

Service-on-demand is configured per Docker connection under `serviceOnDemand`:

| Field                 | Meaning                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`             | Master switch for the feature on this connection.                                                                                                                                                                                                            |
| `nodeHost`            | Externally reachable host used to build endpoint URLs. A public IP or domain is also the name of the node's TLS certificate (see [HTTPS endpoints](#https-endpoints-securetls)).                                                                             |
| `letsEncryptAcmePath` | Optional. Host path of an `acme.json` (Traefik's format), on nodes where another proxy holds ports 80 and 443: service TLS then uses its certificate for `nodeHost` (see [networking.md](networking.md#nodes-where-a-proxy-already-holds-ports-80-and-443)). |
| `hostPortRange`       | `[start, end]` range the node allocates published host ports from.                                                                                                                                                                                           |
| `minDurationSeconds`  | Hard floor under a service's duration for this daemon (default 0 — no floor). An environment may raise it with its own `minServiceDuration`; a smaller per-env value is clamped up to this one at startup, with a warning.                                   |
| `maxDurationSeconds`  | Hard ceiling on a service's lifetime for this daemon (default 86400). An environment may lower it with its own `maxServiceDuration`; a larger per-env value is clamped to this one at startup, with a warning.                                               |
| `allowImageBuild`     | If true, consumers may submit an inline `dockerfile` to build.                                                                                                                                                                                               |
| `buildTimeoutSeconds` | Max wall-clock seconds an inline-`dockerfile` build may run before it is aborted. Separate from the service duration and capped at it. Optional; defaults to `300`. An environment may override it per-env with its own `buildTimeoutSeconds`.               |

Whether a given environment accepts services is gated by its `features.services` flag,
and access can be restricted with the environment's `access` allow-list
(`addresses` + on-chain `accessLists`).

Each environment resolves its own service bounds at startup and advertises them in
GET_COMPUTE_ENVIRONMENTS as `minServiceDuration` and `maxServiceDuration`. SERVICE_START
rejects a `duration` outside that range; SERVICE_EXTEND caps the resulting remaining window to
the maximum. Set them per environment to give, say, a cheap CPU env a 1 h limit while a GPU
env keeps the full 24 h:

```json
{ "id": "cpu-small", "minServiceDuration": 600, "maxServiceDuration": 3600, "fees": { "1": [ ... ] } }
```

`minServiceDuration` is a minimum **purchase**, applied to a start and to an extension alike:
SERVICE_START rejects a shorter `duration` and SERVICE_EXTEND rejects a shorter
`additionalDuration`, rather than granting the smaller window and charging for the floor.
Anything accepted is priced by its actual duration, rounded up to whole minutes. Rejecting is
what keeps the two honest — billing a 100 s top-up as 600 s would let ten of them add 1000 s of
runtime while charging for 6000 s. It defaults to the environment's `minJobDuration`, which is
exactly what services were already billed at, so leaving both new fields unset changes nothing.

Both are separate from `minJobDuration` / `maxJobDuration`, which are per-env too but apply
only to compute jobs.

An environment whose resolved floor exceeds its resolved cap is a **fatal config error**: no
duration could satisfy both, so the node logs the offending environment and refuses to start
rather than advertising an environment that can never be booked.

**Templates are not shipped in the image.** The node reads them from a folder the operator
mounts in, so a node without that mount advertises no templates at all. Point
`serviceTemplatesPath` (env var `SERVICE_TEMPLATES_PATH`) at the mount:

```yaml
volumes:
  - /srv/service-templates:/templates:ro
environment:
  SERVICE_TEMPLATES_PATH: /templates
```

The node re-reads the folder on every request, so edits take effect on the next call — no
restart needed. Layout is one folder per flow, named after the
flow's `id`, with the template itself always at `template.json` inside it. Template secret
values are never returned by the API (only the env-var keys are exposed).

The compute environments a service can run on — and the resources (cpu/ram/disk/gpu) it may
request — are the same ones configured at the node's Docker-connection level for compute jobs,
and services draw from and are counted against the same shared resource pool. For how to
declare resources, configure GPUs, set per-environment constraints, and price them, see the
[Compute Configuration guide](compute.md).

### Template resource recommendations

A template may declare `recommendedResources` — its **only** resource declaration. It is
advisory: the node does **not** check it at `SERVICE_START`. Choosing an environment and the
exact resources to request is the client's job; what the node enforces is the environment's
own `min`/`max`, granularity, availability and [constraints](compute.md#resource-constraints).
Templates have no `min`, and the retired `requiredResources` key (or any `min` inside an
entry) makes the loader skip the template with a warning.

At most one entry per resource, each strict:

```json
"recommendedResources": [
  { "id": "cpu", "recommended": 8, "unit": "cores" },
  { "id": "ram", "recommended": 64, "unit": "GB" },
  { "id": "disk", "recommended": 200, "unit": "GB" },
  {
    "kind": "discrete",
    "type": "gpu",
    "recommended": 130,
    "unit": "GB",
    "gpuCountEnv": "MODEL_TP_SIZE",
    "layouts": [
      { "gpuCount": 1 },
      { "gpuCount": 2, "vramPerGpu": 68 },
      { "gpuCount": 4, "vramPerGpu": 38 }
    ]
  }
]
```

- `cpu` is in cores; `ram`, `disk` and the GPU `recommended` are decimal GB (1 GB = 10⁹ bytes).
- The GPU `recommended` is the **total** VRAM the workload needs — the headline figure clients
  search and display, normally the smallest layout's total.
- `layouts` (mandatory, 1–8 entries, strictly ascending by `gpuCount`) lists every allowed way
  to place it on identical GPUs of **one** type on **one** host. `gpuCount` (1–64) is exactly
  the number of GPUs booked and used — the tensor-parallel width, or one model per card.
  A one-card layout is `{ "gpuCount": 1 }` and omits `vramPerGpu`: that single card must hold
  `recommended` (cards are never pooled to reach it). A multi-card layout must state
  `vramPerGpu`, the VRAM each card needs including headroom, and `gpuCount × vramPerGpu` must
  be ≥ `recommended`. Clients compare these figures to each GPU's
  [`memoryTotal`](compute.md#node-wide-connection-level-resources).
- Each per-card figure (`vramPerGpu`, and `recommended` for the one-card layout) is the
  **smallest advertised `memoryTotal`** on which the template's default configuration starts
  and serves: the runtime need divided by the engine's memory-utilisation fraction, plus any
  per-card overhead that does not shrink with more cards (CUDA context, activations,
  replicated KV cache) and the driver reserve. It is not the size of the GPU the template was
  tested on: declaring a GPU class size (e.g. 141 for "an H200") hides every smaller card
  that would also work. In the example above, one 141 GB card, two 80 GB cards or four
  48 GB cards all qualify, and a newer, larger card matches without editing the template.
- `gpuCountEnv` (optional) names the `userConfigurableEnvVars` key that forces the GPU width at
  runtime, so a client can keep the booked count and the runtime width equal. The key must be
  declared in `userConfigurableEnvVars`, every layout's `gpuCount` must pass its `validation`
  regex, and it must not also be an operator `envVars` key (clients never see those values).
- No GPU entry means the template declares no GPU demand.

## Hugging Face mirror (DingoSpeed)

Model servers (vLLM, TGI, ComfyUI nodes, notebooks) usually download their weights from
huggingface.co on every start, because a service container starts with an empty HF cache.
A node can point every service at a local caching mirror instead, so the second and later
starts of the same model are served from the host's disk. Off by default; two env vars:

| Env var                   | Config field           | Meaning                                                                                                                                                                                                                                                                |
| ------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVICE_HF_MIRROR_URL`   | `serviceHfMirrorUrl`   | Mirror URL as **service containers** reach it, e.g. `http://172.17.0.1:8092`. When set, every service gets `HF_ENDPOINT=<url>` and `HF_HUB_DISABLE_XET=1`. Must be `http://` or `https://`; anything else is logged and the feature stays off (the node still starts). |
| `SERVICE_HF_CLIENT_PATCH` | `serviceHfClientPatch` | Ship the node's download-client patch into services (see below). Defaults to `true` when a mirror is set, `false` otherwise; `false` turns it off, `true` without a mirror applies the patch alone.                                                                    |

Only **service** containers get any of this; compute jobs are unchanged.

> For injecting arbitrary env vars (including `HF_ENDPOINT`) into **both** service **and** C2D
> compute containers, see [`PASS_CONTAINER_ENVS`](env.md) — a general node-owner knob. Unlike the
> HF mirror above, node-owner `PASS_CONTAINER_ENVS` values **override** the service's own env on a
> key collision.

**Precedence.** The service's own env (template `envVars` and the consumer's `userData`)
wins, key by key: a service that sets `HF_ENDPOINT` itself keeps it, and then also keeps
its own choice of `HF_HUB_DISABLE_XET` (the node does not add it — that endpoint is not the
node's mirror). A service that sets only `HF_HUB_DISABLE_XET` (e.g. `0`) gets the mirror
`HF_ENDPOINT` with its own Xet setting.

**Why Xet is disabled.** With Xet on, `huggingface_hub` fetches a xet-read-token and pulls
the file contents from huggingface.co's Xet storage directly, so the mirror would see only
metadata requests. `HF_HUB_DISABLE_XET=1` makes hub use plain HTTP against `HF_ENDPOINT`.

### The download-client patch

Hub's stock plain-HTTP client is GIL-bound: a warm mirror hit tops out around 190-230 MB/s
even on a 160-core host. The node ships `hfpatch/sitecustomize.py`, which swaps
`huggingface_hub.file_download.http_get` for a `urllib` loop that reads into a reused 1 MiB
buffer (the socket read runs without the GIL). Measured inside a vLLM v0.28 service on an
H200, a warm load of the same model took 12.7 s (≈2.5 GB/s) against 157 s with the stock
client and 44 s straight from huggingface.co over Xet. Hub keeps everything else (metadata,
locks, `.incomplete` files, the size check); the swap only happens for hub 1.32-2.2, and any
response it does not handle (an HTTP error, a compressed body, an unhonoured Range) goes to
the stock client before a byte is written.

How the node applies it to a service:

- After creating the service container and before starting it, the node copies
  `sitecustomize.py` into it at `/ocean/hfpatch/sitecustomize.py` through the Docker archive
  API (the same call that creates `/data/outputs`). The bytes travel over the Docker API, so there
  is no host folder, volume or extra setting to configure, and it works the same for a
  containerized node, a node on the host and a remote Docker daemon.
- `PYTHONPATH` is set to `/ocean/hfpatch` followed by what the container would have had
  without the node: the service's own `PYTHONPATH` if its env sets one (as in plain Docker,
  that replaces the image's), otherwise the image's `Config.Env` `PYTHONPATH`. That value is
  kept verbatim, empty entries included (they mean "the working directory"); an unset or
  empty value gives just `/ocean/hfpatch`.
- The patch chains to an image's own `sitecustomize.py` that it shadows.
- Kill switches, as service env vars: `OCEAN_HFPATCH=0` makes the node skip the copy and
  the `PYTHONPATH` change entirely; `OCEAN_HFPATCH_URLLIB=0` keeps the file but leaves
  `http_get` stock. `OCEAN_HFPATCH_DEBUG=1` prints one line per file to stderr.
- It does not apply to `python -I`, `-E` or `-S`, or to a process that replaces `PYTHONPATH`.

The patch never fails a start: if the shipped file cannot be read or the image's env cannot
be read, the node logs a warning and starts the service with the mirror env only. If Docker
refuses the copy — the container has a read-only rootfs, or the image has a regular file at
`/ocean` or `/ocean/hfpatch` — the node removes that never-started container and creates it
again without the patch, before anything else is copied in. Start errors are never retried
for the patch.

**Each container has its own copy.** It lives in the container's writable layer, so a
stop/start of the same container keeps it, and every `serviceRestart` (which always creates
a new container) gets a fresh copy of the node's current `hfpatch/sitecustomize.py` — a node
upgrade reaches running services on their next restart. A non-root service cannot modify
the file; a service running as root (the vLLM and ComfyUI images do) can change its own
copy, which affects only that container, just as setting `OCEAN_HFPATCH=0` or its own
`PYTHONPATH` would. If services are ever given a read-only rootfs, the copy fails on every
start and the patch is silently skipped; delivering it would then need a read-only volume.

### Deploying DingoSpeed

[DingoSpeed](https://github.com/dingodb/dingospeed) is a Go Hugging Face mirror with no
published image, so build it from source at a pinned commit. Each service runs on its own
bridge network, where `host.docker.internal` does not resolve on Linux, but the docker0
gateway (normally `172.17.0.1`) is reachable from every bridge. Publish the mirror on that
address only — **never `0.0.0.0`**: Docker's published ports bypass ufw, so that would open
an unauthenticated mirror (and the HF tokens services send it) to the internet.

```yaml
services:
  dingospeed:
    image: ocean-dingospeed:5671348
    build:
      context: .
      dockerfile_inline: |
        FROM golang:1.23-bookworm AS build
        ARG DINGOSPEED_COMMIT=567134812f76689d17069ead3d8ed527f5f8330f
        ENV CGO_ENABLED=0 GOFLAGS=-mod=readonly
        RUN git clone https://github.com/dingodb/dingospeed /src \
         && cd /src && git -c advice.detachedHead=false checkout --detach "$$DINGOSPEED_COMMIT" \
         && go build -trimpath -ldflags "-s -w" -o /out/dingospeed dingospeed/cmd
        FROM debian:bookworm-slim
        RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata \
         && rm -rf /var/lib/apt/lists/*
        COPY --from=build /out/dingospeed /usr/local/bin/dingospeed
        WORKDIR /app
        CMD ["/usr/local/bin/dingospeed"]
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    ports:
      - '172.17.0.1:8092:8090' # docker0 gateway only, never 0.0.0.0
    volumes:
      - ./dingospeed/config.yaml:/app/config/config.yaml:ro
      - /srv/dingospeed/repos:/app/repos # the cache; must be writable by the container
      - /srv/dingospeed/log:/app/log
```

The container runs as root with every capability dropped, so root cannot write to a
directory it does not own: create `/srv/dingospeed/repos` and `/srv/dingospeed/log` owned by
uid 0 (or make them writable). `./dingospeed/config.yaml`:

```yaml
server:
  mode: release
  host: 0.0.0.0
  port: 8090
  pprof: false
  metrics: true
  online: true # check huggingface.co for every request (see caveats)
  repos: ./repos
  hfNetLoc: huggingface.co # the upstream sample points at hf-mirror.com, a third party: override it
  bpHfNetLoc: huggingface.co
  hfScheme: https
scheduler:
  mode: standalone
  publicDomain: http://172.17.0.1:8092
  linkDomain: http://172.17.0.1:8092
download:
  blockSize: 8388608
  reqTimeout: 0
  respChunkSize: 2048
  respChanSize: 30
  remoteFileBufferSize: 8388608
  remoteFileRangeSize: 0 # one upstream request per file
  remoteFileRangeWaitTime: 0
  goroutineMaxNumPerFile: 8
cache:
  defaultExpiration: 30
  cleanupInterval: 60
  readBlock:
    enabled: false
retry:
  delay: 1
  attempts: 3
diskClean:
  enabled: false
dynamicProxy:
  enabled: false
proxyPool:
  enabled: false
```

Check it from a throwaway container on a fresh bridge, as a service would see it:
`docker network create t && docker run --rm --network t curlimages/curl -sI http://172.17.0.1:8092/openai-community/gpt2/resolve/main/config.json`,
then `docker network rm t`.

### Caveats

- **Cold fills are slow.** The first download of a file goes through the mirror at roughly
  50-85 MB/s, against ~700 MB/s straight from huggingface.co over Xet. The mirror pays off
  from the second start of the same revision; a node that rarely repeats a model gains little.
- **HF rate limits in online mode.** `online: true` re-asks huggingface.co on every HEAD/GET,
  so under anonymous HTTP 429s even cached files fail to serve. A service that passes its own
  `HF_TOKEN` avoided that in testing; the token is forwarded to the mirror and on to HF.
- **Gated repos are untested.** Whether a gated file cached with one consumer's token can be
  read by another consumer without one has not been tested. Treat the mirror as able to leak
  gated content between services until it is.
- **Only `huggingface_hub` uses it.** Clients that do not read `HF_ENDPOINT` bypass the mirror
  (curl/wget of absolute `huggingface.co` URLs, `git lfs`, ComfyUI nodes that download by
  absolute URL). Non-hub clients that do honour it, such as `llama.cpp -hf`, get no speed-up
  from the patch, which only replaces `huggingface_hub`'s own download function.
- The mirror sees every service's model requests and any `HF_TOKEN` they send.

## Security model & important notices

- **Container hardening.** Service containers are created with
  `SecurityOpt: ['no-new-privileges']`, `CapDrop: ['ALL']`, and `PidsLimit: 512`.
  Unlike the compute path, the service path does **not** force a non-root `User` —
  arbitrary service images often expect to start as root, so the image's declared user
  is kept. Dropping all capabilities + `no-new-privileges` keeps that root process
  unprivileged. `PidsLimit` is the only one of the three an operator can raise, via
  `init.advanced` on a resource (see the next-to-last bullet).

- **⚠️ Low ports won't bind inside the container.** Because `CapDrop: ['ALL']` removes
  `NET_BIND_SERVICE`, a process **inside** the container cannot bind to a container port
  below 1024. Have your service listen on a **high port** (the externally published
  _host_ port is allocated by the node from `hostPortRange` regardless). If a specific
  image genuinely needs a low in-container port, that requires explicitly adding
  `CapAdd: ['NET_BIND_SERVICE']` in the engine — it is intentionally not enabled by
  default.

- **Access lists apply to the whole lifecycle.** `start`, `extend`, and `restart` all
  re-check the environment's `access` allow-list (access lists are mutable, so a
  revoked consumer cannot keep a service alive). `stop` is owner-gated only, so a
  revoked owner can still shut their own service down. The same goes for the
  `outputBucketId`: `start`, `extend` and `restart` all check that the owner may still use
  the bucket, and refuse with `403` (before any payment or teardown) once they may not —
  e.g. bucket sharing was turned off, the owner was removed from the bucket's access list,
  or the bucket was deleted. A running service keeps its mount until `expiresAt`.

- **No privileged/advanced Docker config, with three narrow exceptions.** The service path
  deliberately omits most of the advanced Docker config the compute path supports — host
  bind mounts, extra capabilities, `seccomp:unconfined`, devices beyond the priced GPU
  pool. Do not thread those in.

  The exceptions are `ShmSize`, `IpcMode` and `PidsLimit`, read from the **operator's**
  `init.advanced` block on a requested resource (see
  [Multi-GPU workloads](compute.md#multi-gpu-workloads-shared-memory)). They are required
  for any service spanning more than one GPU: Docker's default 64 MB `/dev/shm` is too
  small for the per-GPU worker processes such a service starts, and it fails at boot
  without them.

  These come only from node configuration. Nothing in a service template, `userData`, or
  the start request can set them — a consumer-selected template able to ask for
  `IpcMode: 'host'` would be a way out of the `CapDrop: ['ALL']` sandbox. Keep it that way.

- **Payment is server-priced.** Cost is computed only from the environment's configured
  pricing for the requested token/chain; the consumer cannot influence the charged
  amount, and the escrow payer is always the signature-authenticated `consumerAddress`
  (you cannot charge someone else).

- **`serviceStatus` is authenticated and owner-scoped.** The caller must supply
  `consumerAddress` plus a valid `nonce`/`signature` (or auth token) proving control of
  that address; results are restricted to services owned by it, so one consumer cannot
  read another's job records or endpoint URLs. That said, a published service endpoint is
  still reachable by anyone who learns or guesses its URL — the node only port-forwards
  (or, with `secureTls`, adds TLS) and does not authenticate traffic to the container, so
  put your own authentication in front of any sensitive service and do not rely on
  endpoint-URL secrecy as access control.

- **`serviceStreamableLogs` is authenticated and owner-scoped, like `serviceStatus`.**
  Container stdout/stderr can leak secrets or sensitive request data, so the same
  proof-of-`consumerAddress` + ownership check gates log access — a non-owner gets `401`.
  Logs are followed live while the service has a container (`Running`, or `Error` until
  `stop`/`restart` tears the crashed container down). After that the logs saved at teardown are
  served until storage expiry (see [Service logs](#service-logs)), and the route returns `404`
  only when there are none. By default the full history since container start is returned before
  the stream switches to following live output — for a service that has been running for
  days or weeks that can be a lot of data, so pass `since` (a Unix timestamp, or a relative
  duration like `1h`) to skip straight to recent output.

- **`serviceResult` is authenticated and owner-scoped, like `serviceStreamableLogs`.** A
  service's outputs are its owner's data; a non-owner gets the same `400` as an unknown
  `serviceId`. The node-wide `serviceList` leaves out `outputArchives` and `logArchives`.

- **`allowImageBuild` runs arbitrary build instructions.** When enabled, a consumer's
  inline `dockerfile` is built by the Docker daemon, so its `RUN` steps execute arbitrary
  commands in the daemon's build sandbox. Leave it disabled unless you intend to offer
  build-from-source and trust the consumer set. Builds are bounded by `buildTimeoutSeconds`
  (default `300`), any built image is Trivy-scanned when `scanImages` is enabled, and
  `additionalDockerFiles` entry names are sanitised (no absolute paths, `..` traversal,
  backslashes, Windows drive prefixes, or names that would overwrite the controlled
  `Dockerfile` / `.dockerignore`). Note that build steps still run as root **with network
  access** on the host daemon — the timeout and scan reduce, but do not eliminate, the risk.
