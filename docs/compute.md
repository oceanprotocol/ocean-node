# Compute (Compute-to-Data) Configuration

The single reference for configuring your node's Docker compute environments — from
node-wide resource declaration, through GPU setup, down to per-environment constraints and
pricing. It covers the `DOCKER_COMPUTE_ENVIRONMENTS` variable (or `dockerComputeEnvironments`
config key), the two-level resource model, GPU vendors (NVIDIA/AMD/Intel), resource
constraints, availability gating, and the fee structure.

> On-demand **services** run on the same compute environments and draw from the same
> resource pool described here — see [services.md](services.md).

> Paid compute jobs can be **subsidized** — a third party covers part or all of the cost
> (including zero-deposit jobs), optionally paying the node a bonus. See
> [subsidyProviders.md](subsidyProviders.md).

## Contents

1. [Overview](#overview)
2. [Where to configure](#where-to-configure)
3. [Configuration layout](#configuration-layout)
4. [Node-wide (connection-level) resources](#node-wide-connection-level-resources)
5. [Configuring GPUs](#configuring-gpus)
6. [Environment-level resource refs](#environment-level-resource-refs)
7. [Resource constraints](#resource-constraints)
8. [Availability & tracking](#availability--tracking)
9. [Pricing](#pricing)
10. [Free tier](#free-tier)
11. [Verify](#verify)
12. [Checklist](#checklist)
13. [Full example](#full-example)

---

## Overview

- **Configuration**: Define compute environments via the `DOCKER_COMPUTE_ENVIRONMENTS`
  environment variable (JSON) or via `config.json` under `dockerComputeEnvironments`.
- **Two-level layout**: Resources are defined once at the **Docker-connection level**
  (`socketPath`) and **referenced** by each environment. This lets multiple environments
  share the same hardware (e.g. both a paid and a free environment can use the same GPU).
- **Auto-detection**: `cpu` and `ram` are automatically detected from the host at startup.
  `disk` is measured via `statfs`. You only need to declare them in `resources` if you want
  to cap/override the detected value.
- **Resources**: The connection-level `resources` array holds full hardware definitions.
  Each environment's `resources` array holds lightweight refs
  (`{ id, total?, min?, max?, constraints? }`) pointing to those pool entries.
- **Dual-gate tracking** (fungible resources like CPU/RAM/disk): Gate 1 enforces the
  per-environment ceiling; Gate 2 enforces the engine-wide physical pool ceiling. Both must
  pass for a job to be admitted.
- **Pricing**: For each chain and fee token, you set a `price` per resource. Cost is
  **price × amount × duration (in minutes, rounded up)**.
- **Free tier**: Environments can have a `free` block that permits jobs with no payment, but
  with tighter resource limits.
- **Image building**: Building an image from an inline `dockerfile` is **disabled by default**.
  Enable it per environment with `free.allowImageBuild` (free jobs) or on the service-on-demand
  config (`serviceOnDemand.allowImageBuild`). When enabled, each build is bounded by a separate
  short timeout (`buildTimeoutSeconds`, default `300`, capped at the job's own duration) rather
  than the full `maxJobDuration`. For paid jobs, image build time still counts toward billable
  duration.
- **Persistent-storage bucket mounts**: a job can declare `buckets: [{ bucketId, mode }]` on
  `startCompute` / `freeStartCompute` to bind-mount whole persistent-storage buckets (read-only
  or read-write) at `/data/persistentStorage/<bucketId>/`, plus `outputBucketId` for results at
  `/data/outputs`. Writes to a bucket count against the bucket's own disk quota, independent of
  the job's priced `disk` — but that is a hard cap only when a positive per-bucket quota is
  configured **and** kernel enforcement is available; otherwise writes are not hard-capped (which
  is why `rw` mounts are refused unless an enforced quota exists). See
  [persistent storage](persistentStorage.md#mounting-whole-buckets-into-compute-jobs-and-services).

---

## Where to configure

1. **Environment variable**
   Set `DOCKER_COMPUTE_ENVIRONMENTS` to a JSON string (array of Docker-connection objects):
   `export DOCKER_COMPUTE_ENVIRONMENTS='[{"socketPath":"/var/run/docker.sock",...}]'`

2. **Config file**
   Put the same array in your JSON config under the key `dockerComputeEnvironments`, and
   point the node to that file (e.g. via `CONFIG_PATH`).

If both are set, the environment variable overrides the config. See [env.md](env.md) for all
available fields.

> **Injecting node-owner env vars into algorithm containers.** To push infrastructure env vars
> (e.g. `HF_ENDPOINT` for a local Hugging Face cache, an `HTTP_PROXY`, or a `LOG_LEVEL`) into every
> C2D algorithm container, set [`PASS_CONTAINER_ENVS`](env.md) — the same knob also applies to
> Service-on-Demand containers. Node-owner values override the algorithm's own env; the pod-contract
> vars `DIDS` and `TRANSFORMATION_DID` are reserved. Never put secrets there — values are readable
> inside the (third-party) algorithm container.

---

## Configuration layout

```
DOCKER_COMPUTE_ENVIRONMENTS
└── [ Docker connection ]          ← socketPath, resources[], environments[]
    ├── resources[]                ← full hardware definitions (CPU, RAM, disk, GPU, …)
    │   ├── { id: "cpu",  total: 6 }          (optional: caps auto-detected value)
    │   ├── { id: "ram",  total: 28 }          (optional: caps auto-detected value)
    │   ├── { id: "disk", total: 80 }          (optional: caps auto-detected value)
    │   └── { id: "gpu0", kind: "discrete", … } (required for custom hardware)
    └── environments[]             ← one or more compute environments
        └── { id, fees, resources[], free? }
            └── resources[]        ← lightweight refs to the pool above
                ├── { id: "cpu",  total: 4, min: 1, max: 4, constraints: [...] }
                ├── { id: "ram",  total: 16, min: 1, max: 8 }
                ├── { id: "disk", max: 20 }
                └── { id: "gpu0" }
```

`cpu`, `ram`, and `disk` are **auto-detected** at startup — you do not need to declare them
in the connection-level `resources` array. Include them only to cap the detected value (e.g.
limit an 8-core host to 6 cores for compute). Custom hardware (GPUs, NICs) must always be
declared.

---

## Node-wide (connection-level) resources

These fields go in the `resources` array at the Docker-connection level:

| Field | Description |
|---|---|
| `id` | Unique identifier used in env refs and `fees.prices[].id` (e.g. `"cpu"`, `"gpu0"`) |
| `total` | Maximum units available in the pool. For `cpu`/`ram`/`disk`, caps the auto-detected value. |
| `kind` | `"fungible"` (CPU, RAM, disk — interchangeable units) or `"discrete"` (GPU, FPGA — named device). Auto-inferred if omitted: `"discrete"` when `init` is present, `"fungible"` otherwise. |
| `shareable` | `discrete` only. `true` → multiple jobs may use the device simultaneously (e.g. NIC, TPM). `false` (default) → exclusive per job (GPU, FPGA). |
| `min` | Minimum units per job request |
| `max` | Maximum units per job request (defaults to `total`) |
| `type` | Hint string used for grouping and display: `"cpu"`, `"ram"`, `"disk"`, `"gpu"`, `"fpga"`, … Group constraints (see below) match on this. |
| `description` | Human-readable label shown in `getComputeEnvironments` |
| `driverVersion` | GPU driver version string |
| `memoryTotal` | GPU VRAM string (e.g. `"40960 MiB"`). **Required for `type: "gpu"` resources**; must be a number with an optional unit (`"16 GiB"`, `"40960 MiB"`, `"8GB"`). Returned in `getComputeEnvironments`; it is the VRAM of **one** physical device, which clients compare to a service template's per-GPU layout sizes (see [Template resource recommendations](services.md#template-resource-recommendations)). |
| `platform` | GPU vendor: `"nvidia"`, `"amd"`, `"intel"` |
| `init` | Docker container configuration (`deviceRequests` for NVIDIA, `advanced` for AMD/Intel, and `advanced` on any vendor for shared-memory/IPC/process settings — see [Multi-GPU workloads](#multi-gpu-workloads-shared-memory)). Makes `kind` default to `"discrete"`. |
| `constraints` | Companion resource requirements — see [Resource constraints](#resource-constraints). |

### CPU pinning with `cpuList`

For the `cpu` resource only, you may pin jobs to specific host cores with `cpuList` instead
of `total` (the two are mutually exclusive). It is a cpuset string of ascending,
non-overlapping core IDs and/or ranges: `"3"`, `"0-1,3"`, `"0-15,32-47"` (no spaces, floats,
or negatives). The effective `total` becomes the number of expanded cores, and every id is
validated against the host's CPU count at startup.

---

## Configuring GPUs

Supporting GPUs comes down to:

- define each GPU as a **named resource at the connection level** (same level as `socketPath`),
- pass Docker device args inside each GPU's `init` block,
- reference the GPU by `id` in the environment's `resources` list,
- set a price for each GPU in the environment's `fees` (see [Pricing](#pricing)).

### Key rules

- Each physical GPU is its own resource with a unique `id`. For NVIDIA (`init.deviceRequests`),
  give each resource exactly **one** `DeviceID`; AMD/Intel instead map the device through
  `init.advanced.Devices` (e.g. `/dev/dri/card0`, `/dev/dxg`, `/dev/dri/renderD128`).
- `kind: "discrete"` (non-fungible): only one job at a time can use the device. This is the
  default when `init` is present.
- `cpu`, `ram`, and `disk` are **auto-detected** — you do not need to declare them unless you
  want to cap their totals.
- Environment `resources` are **lightweight refs** (`id` + optional
  `total`/`min`/`max`/`constraints`). Hardware details (`init`, `driverVersion`, `platform`,
  etc.) live only at connection level.
- Every `type: "gpu"` resource **must declare its VRAM** via `memoryTotal` (e.g.
  `"16 GiB"`, `"40960 MiB"`, `"8GB"`). The node refuses to start if it is missing or not a
  valid amount, and the value is returned to consumers in `getComputeEnvironments`.
  State the VRAM of one card, not a sum: clients match it against the per-GPU sizes in a
  service template's `recommendedResources` GPU `layouts` (see
  [Template resource recommendations](services.md#template-resource-recommendations)). Those
  recommendations are advisory — the node does not gate `SERVICE_START` on them; this
  environment's own `min`/`max`, availability and constraints are what it enforces.

> **Security note**: `init.advanced` entries (`Binds`, `CapAdd`, `Devices`, `SecurityOpt`)
> apply to every job in every environment that references the resource. Review them carefully
> before adding to production configs.

### NVIDIA GPU

Install the [NVIDIA CUDA drivers](https://docs.nvidia.com/cuda/cuda-installation-guide-linux/)
and [NVIDIA container toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).

Get the GPU UUID:

```bash
nvidia-smi --query-gpu=name,uuid,driver_version,memory.total --format=csv
# NVIDIA GeForce GTX 1060 3GB, GPU-294c6802-bb2f-fedb-f9e0-a26b9142dd81, 570.195.03, 3072 MiB
```

Define the GPU at the **connection level** with `kind: "discrete"` and a single `DeviceID`.
The environment references it by `id`.

```json
[
  {
    "socketPath": "/var/run/docker.sock",
    "resources": [
      {
        "id": "gpu0",
        "kind": "discrete",
        "type": "gpu",
        "total": 1,
        "description": "NVIDIA GeForce GTX 1060 3GB",
        "platform": "nvidia",
        "driverVersion": "570.195.03",
        "memoryTotal": "3072 MiB",
        "init": {
          "deviceRequests": {
            "Driver": "nvidia",
            "DeviceIDs": ["GPU-294c6802-bb2f-fedb-f9e0-a26b9142dd81"],
            "Capabilities": [["gpu"]]
          }
        },
        "constraints": [{ "id": "ram", "min": 2 }, { "id": "cpu", "min": 1 }]
      }
    ],
    "environments": [
      {
        "id": "gpu-env",
        "description": "NVIDIA GPU environment",
        "storageExpiry": 604800,
        "maxJobDuration": 3600,
        "minJobDuration": 60,
        "resources": [
          { "id": "cpu", "min": 1, "max": 4 },
          { "id": "ram", "min": 1, "max": 8 },
          { "id": "disk", "min": 1, "max": 50 },
          { "id": "gpu0" }
        ],
        "fees": {
          "1": [
            {
              "feeToken": "0x967da4048cD07aB37855c090aAF366e4ce1b9F48",
              "prices": [{ "id": "cpu", "price": 1 }, { "id": "gpu0", "price": 3 }]
            }
          ]
        }
      }
    ]
  }
]
```

> **GPU runtime metrics (NVIDIA).** When `GPU_METRICS` is `auto` (the default), the node
> records per-GPU utilization and memory for running jobs/services alongside their container
> metrics, sampled every `C2D_METRICS_INTERVAL_SECONDS`. This uses NVML via the optional
> `koffi` dependency and requires `libnvidia-ml.so.1` to be reachable by the node process (the
> NVIDIA driver provides it; in a containerized node, mount it or use the NVIDIA container
> toolkit). A job holding several GPUs gets one metrics entry per device, keyed by the
> resource id it requested. If NVML is unavailable, GPU metrics are skipped (one warning, then
> silence) while container metrics continue — see
> [Troubleshooting GPU metrics](#troubleshooting-gpu-metrics) for what each warning means and
> how to fix it. AMD and Intel GPU metrics are not yet collected. GPU metrics are returned only
> to the owner of the job/service, alongside its container metrics. Set `GPU_METRICS=off` to
> disable.
>
> Separately, when telemetry is enabled the node also **exports** GPU health as OTel gauges for
> operator dashboards: utilization, memory, temperature and power are sampled **host-wide** for
> every GPU visible to the node process — idle ones included, so a card shows up even when no job
> holds it — each carrying an `in_use` label (`true`/`false`) for whether a job currently holds
> it, while `ocean_compute_gpu_devices_in_use` counts the allocated devices. This fleet-facing
> export is independent of the per-owner job metrics above and honours the same `GPU_METRICS`
> switch and NVML requirements. It runs **only when the node declares GPU `ComputeResource`s**
> (`type: "gpu"`) in `DOCKER_COMPUTE_ENVIRONMENTS`: a node that has GPUs but declares no GPU
> resource emits no host GPU gauges, even when NVML is available.

### Multi-GPU workloads (shared memory)

A workload that spans **more than one GPU** usually needs extra settings that Docker does not
provide by default. Add them under `init.advanced`, alongside `deviceRequests` — the two
blocks combine, they are not alternatives.

Why: a model server running on N GPUs starts **one worker process per GPU**, and those
processes exchange tensors and collectives through POSIX shared memory (`/dev/shm`) — both
the server's own message queues and NCCL's bootstrap. Docker gives a container a private
`/dev/shm` of just **64 MB**, which is far too small: the container hangs during startup or
dies with a bus error. A single-GPU workload can hit the same wall whenever it forks worker
processes (a PyTorch `DataLoader` with `num_workers > 0`, for example) — multi-GPU is just
where it is unavoidable.

| Key | Purpose | Typical value |
| --- | --- | --- |
| `ShmSize` | Size of the container's `/dev/shm`, in bytes | `17179869184` (16 GB) |
| `IpcMode` | Set to `"host"` to share the host IPC namespace instead of getting a private one (equivalent to `docker run --ipc=host`, which most inference servers document as a requirement) | `"host"` |
| `PidsLimit` | Raises the per-container process/thread cap from the built-in default of 512. N worker processes each with their own thread pools can exceed it | `4096` |

`ShmSize` is the usual baseline and keeps the container's IPC namespace isolated; prefer it.
`PidsLimit` is workload-dependent, and `IpcMode: "host"` is only for a workload that actually
requires the host IPC namespace.

Add the block to **each** GPU resource the workload will request, since the effective values
are resolved from the resources a given job or service asks for:

```json
{
  "id": "gpu0",
  "kind": "discrete",
  "type": "gpu",
  "total": 1,
  "description": "NVIDIA H200 (card 0)",
  "platform": "nvidia",
  "memoryTotal": "143771 MiB",
  "init": {
    "deviceRequests": {
      "Driver": "nvidia",
      "DeviceIDs": ["GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"],
      "Capabilities": [["gpu"]]
    },
    "advanced": {
      "ShmSize": 17179869184,
      "PidsLimit": 4096
    }
  },
  "constraints": [{ "id": "ram", "min": 32 }, { "id": "cpu", "min": 4 }]
}
```

Both compute jobs and services honour these. When they are absent, containers keep Docker's
defaults and the 512-process cap.


### AMD Radeon (ROCm)

Install [ROCm](https://rocm.docs.amd.com/projects/radeon/en/latest/docs/install/wsl/install-radeon.html),
then define the GPU with `init.advanced` instead of `deviceRequests`:

```json
{
  "id": "gpu0",
  "kind": "discrete",
  "type": "gpu",
  "total": 1,
  "description": "AMD Radeon RX 9070 XT",
  "driverVersion": "26.2.2",
  "memoryTotal": "16384 MiB",
  "init": {
    "advanced": {
      "IpcMode": "host",
      "ShmSize": 8589934592,
      "CapAdd": ["SYS_PTRACE"],
      "Devices": ["/dev/dxg", "/dev/dri/card0"],
      "Binds": [
        "/usr/lib/wsl/lib/libdxcore.so:/usr/lib/libdxcore.so",
        "/opt/rocm/lib/libhsa-runtime64.so.1:/opt/rocm/lib/libhsa-runtime64.so.1"
      ],
      "SecurityOpt": { "seccomp": "unconfined" }
    }
  },
  "constraints": [{ "id": "ram", "min": 4 }, { "id": "cpu", "min": 2 }]
}
```

> **Note — a custom `seccomp` makes writable bucket mounts REFUSED by default.** When an environment's `advanced.SecurityOpt` supplies its own `seccomp=` (including `seccomp: unconfined` as above), the node cannot also add the per-bucket quota seccomp guard — a container takes a single seccomp profile. On such an environment a job with a writable bucket mount (an `rw` `buckets[]` entry, or an `outputBucketId`) could re-tag its files' project id and escape its disk quota, so — **when hard per-bucket quotas are in effect** — the node now **refuses** that job rather than running it unguarded (it fails with a data-provisioning error). To run writable-bucket workloads on such an environment you must either drop the custom `seccomp=` (letting the node attach its guard), supply a custom profile that itself denies the project-id ioctls (`FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, `FS_IOC32_SETFLAGS`) and the `file_setattr` syscall **and** set `C2D_ALLOW_OPERATOR_SECCOMP_RW_BUCKET=true` to assert that it does, or request the bucket mount as `ro`. See [persistentStorage.md](./persistentStorage.md).

### Intel Arc

Install the [Intel GPU drivers](https://dgpu-docs.intel.com/driver/installation.html), then:

```json
{
  "id": "gpu0",
  "kind": "discrete",
  "type": "gpu",
  "total": 1,
  "description": "Intel Arc A770M Graphics",
  "driverVersion": "32.0.101.8531",
  "memoryTotal": "16384 MiB",
  "init": {
    "advanced": {
      "Devices": ["/dev/dri/renderD128", "/dev/dri/card0"],
      "GroupAdd": ["video", "render"],
      "CapAdd": ["SYS_ADMIN"]
    }
  },
  "constraints": [{ "id": "ram", "min": 2 }, { "id": "cpu", "min": 1 }]
}
```

### Multiple GPUs shared between environments

Each physical GPU is its own resource. Multiple environments can reference the same GPUs; the
engine tracks discrete usage **globally**, so no GPU is ever double-allocated across
environments.

```json
"resources": [
  { "id": "gpu0", "kind": "discrete", "type": "gpu", "total": 1, "memoryTotal": "40960 MiB",
    "init": { "deviceRequests": { "Driver": "nvidia", "DeviceIDs": ["GPU-uuid-a"], "Capabilities": [["gpu"]] } } },
  { "id": "gpu1", "kind": "discrete", "type": "gpu", "total": 1, "memoryTotal": "40960 MiB",
    "init": { "deviceRequests": { "Driver": "nvidia", "DeviceIDs": ["GPU-uuid-b"], "Capabilities": [["gpu"]] } } }
],
"environments": [
  { "id": "premium",  "resources": [ { "id": "cpu" }, { "id": "ram" }, { "id": "gpu0" }, { "id": "gpu1" } ], "fees": { ... } },
  { "id": "standard", "resources": [ { "id": "cpu" }, { "id": "ram" } ],                                     "fees": { ... } }
]
```

### Shareable devices (NIC, TPM, HSM)

Use `kind: "discrete"` and `shareable: true` for devices that multiple jobs may use
simultaneously. The engine tracks `inUse` for visibility but never blocks allocation on them.

```json
{
  "id": "nic0",
  "kind": "discrete",
  "shareable": true,
  "type": "network",
  "total": 1,
  "description": "SR-IOV NIC",
  "init": { "advanced": { "Devices": [{ "PathOnHost": "/dev/net/tun", "PathInContainer": "/dev/net/tun" }] } }
}
```

> `shareable: true` is **not** allowed on `type: "gpu"` or `type: "fpga"` — the node refuses
> to start. GPUs and FPGAs require exclusive per-job access.

### Troubleshooting GPU metrics

GPU metrics are strictly best-effort. When they cannot be collected, jobs and services are
never affected and container-level metrics (cpu, memory, disk, network, block I/O, PIDs) keep
being collected — the snapshot just has no `gpu[]` entry.

All messages come from the `CORE` module. The NVML load/init failures below are logged at
**warn** when a declared GPU resource is NVIDIA (**debug** otherwise), so they are visible at the
default log level. A failed probe is **retried**: after 30 s, doubling per consecutive failure up
to 10 min, so a driver that becomes ready after the node starts is picked up without a restart.
Only the first failure of a streak is a warn; the retries that follow are debug, and recovery is
logged at info as `NVML available after N failed probe(s) — enabled`. The `[metrics] gpu:`
`collection failed` / `host sample failed` lines are throttled **warn**; the other `[metrics] gpu:`
lines are **debug**, so they need `LOG_LEVEL=debug` on the console or `LOG_FILES_LEVEL=debug` on
disk; their frequency is noted per message.

#### `could not bind libnvidia-ml.so.1 — NVIDIA GPU metrics disabled, will retry (Failed to load shared library: cannot open shared object file: No such file or directory)`

The node found the `koffi` FFI but the **dynamic loader could not find the NVIDIA driver's NVML
library** anywhere in its search path. The message text after the dash comes straight from
`dlopen`. Causes, most common first:

| # | Cause | Fix |
|---|---|---|
| 1 | **The node itself runs in a container without the driver injected.** The node does not need GPU access to *run* GPU jobs — it drives the Docker socket, and the NVIDIA Container Toolkit injects driver libraries into the **job** containers it starts, not into the node's own container. So `nvidia-smi` works on the host, GPU jobs run fine, and NVML is still missing inside the node container. | Give the node container the driver's `utility` capability — see the snippet below |
| 2 | **Host install the loader does not know about.** Driver present but in a non-standard prefix, so `ldconfig` never cached it. | Add an `/etc/ld.so.conf.d/*.conf` entry and run `ldconfig`, or set `LD_LIBRARY_PATH` in the node's process environment (e.g. the pm2 / systemd unit) |
| 3 | **WSL2.** The driver libraries live in `/usr/lib/wsl/lib`, which is not always on the loader path of the node's process. | `LD_LIBRARY_PATH=/usr/lib/wsl/lib`. Note that on WSL some NVML queries return NOT_SUPPORTED — utilization and memory usually work, power and temperature often do not, and are reported as `null` |
| 4 | **Missing soname symlink.** Only `libnvidia-ml.so.<version>` exists, without the `libnvidia-ml.so.1` link — typical after a manual driver copy. | Run `ldconfig` to recreate it |
| 5 | **The host has no NVIDIA driver at all** — e.g. an AMD/Intel GPU whose resource is declared `"platform": "nvidia"`, or a leftover `gpu` resource on a CPU-only machine. | Fix the resource's `platform`, or set `GPU_METRICS=off` to stop probing |

Giving a containerized node access to NVML (cause 1) — `utility` is the capability that injects
NVML and `nvidia-smi`; it does **not** reserve the GPU for the node or take it away from jobs:

```yaml
# docker compose
services:
  ocean-node:
    runtime: nvidia # or deploy.resources.reservations.devices with capabilities: [gpu]
    environment:
      NVIDIA_VISIBLE_DEVICES: all
      NVIDIA_DRIVER_CAPABILITIES: utility
```

```bash
# docker run
docker run --gpus all -e NVIDIA_DRIVER_CAPABILITIES=utility ...
```

Triage — if the host commands succeed and the in-container ones come back empty, it is cause 1:

```bash
# on the host
nvidia-smi
ldconfig -p | grep libnvidia-ml
ls -l /usr/lib/x86_64-linux-gnu/libnvidia-ml.so* /usr/lib/wsl/lib/libnvidia-ml.so* 2>/dev/null

# inside the node's container
docker exec <node-container> sh -lc 'ldconfig -p | grep nvidia-ml; nvidia-smi || echo "no nvidia-smi here"'
```

#### Other GPU metrics messages

| Message | Meaning |
|---|---|
| `koffi FFI not available — NVIDIA GPU metrics disabled, will retry` | The optional `koffi` dependency is not installed. `npm install` in the node directory installs it; a `--omit=optional` install skips it |
| `nvmlInit failed (code N)` / `nvmlInit threw` | The library loaded but NVML would not initialize — usually a driver/library version mismatch (reinstall the driver so userspace matches the kernel module), or missing permission on `/dev/nvidia*`. Retried with backoff (see above) |
| `could not bind libnvidia-ml.so.1 — … (Duplicate type name 'nvmlUtilization_t')` | Older ocean-node versions only: a second GPU collector in the same process (engines rebuilt by an admin `pushConfig`, a second docker engine, or two GPU samples racing on the first probe) could not redefine the NVML types, which left GPU metrics off until the node restarted. Upgrade; until then, restarting the node restores GPU metrics |
| `[metrics] gpu: cannot determine the vendor of resource "<id>"` | That GPU resource has neither `"platform"` (`nvidia` \| `amd` \| `intel`) nor `init.deviceRequests.Driver`, so no backend could be chosen. Set `platform` on the resource. Logged once per resource id |
| `[metrics] gpu: <vendor> backend not implemented yet` | AMD and Intel GPU metrics are not collected yet. The GPUs still work for compute; only their metrics are missing. Logged once per vendor |
| `[metrics] gpu: N GPU resource(s) held but no device metrics resolved` | The workload holds GPUs but nothing came back — the follow-on symptom of any of the above. Logged per sample, so it is the line to grep when GPU numbers are missing |
| `[metrics] gpu: collection failed: …` | An unexpected error during a sweep; logged per sweep. The previous sample is kept |

Set `GPU_METRICS=off` to disable GPU collection entirely (see [env.md](env.md)); container-level
metrics are unaffected. For where these lines appear and how to filter them, see
[Logs.md](Logs.md#computeservice-runtime-metrics-in-the-logs).

### Migration from the old format

The old format placed hardware resources (`init`, `driverVersion`, etc.) inside
environments. This is now a startup error.

```json
// Old (rejected):
"environments": [{ "resources": [{ "id": "myGPU", "total": 1, "init": {...} }] }]

// New:
"resources":    [{ "id": "myGPU", "kind": "discrete", "total": 1, "init": {...} }],
"environments": [{ "resources": [{ "id": "myGPU" }] }]
```

Move all `init`, `description`, `driverVersion`, `platform`, `memoryTotal`, `type`, `kind`,
and `constraints` fields to the connection-level `resources` array. Each environment's
`resources` keeps only `id` and optionally `total`/`min`/`max`/`constraints`.

---

## Environment-level resource refs

These fields go in each environment's `resources` array (lightweight refs to the pool):

| Field | Description |
|---|---|
| `id` | Must match a connection-level resource `id`. `cpu`, `ram`, `disk` are always valid (auto-detected) and are injected as baseline refs even if omitted. |
| `total` | Environment aggregate ceiling: maximum units all jobs in this environment can use simultaneously. Omit to default to the pool total. (Fungible resources only.) |
| `min` | Per-job minimum override for this environment |
| `max` | Per-job maximum override (capped to `total` if both are set) |
| `constraints` | Per-env override — see below. Replaces the pool resource's constraints entirely for this environment. Omit to inherit pool constraints. Set `[]` to remove all constraints for this env. |

---

## Environment features

Each environment can carry an optional `features` object of per-environment capability flags.
All default to enabled — set a flag to `false` to turn its capability off for that
environment. They are advertised to clients through `GET_COMPUTE_ENVIRONMENTS`.

| Flag | Default | Effect when `false` |
|---|---|---|
| `computeJobs` | `true` | `COMPUTE_START` / `FREE_COMPUTE_START` are rejected for this environment. |
| `services` | `true` | `SERVICE_START` is rejected and the environment is hidden from service matching. |
| `serviceCache` | `true` | The persistent per-service cache volume at `/tmp/cache_bucket` is **not** mounted for services on this environment. See [services.md](services.md#persistent-cache-tmpcache_bucket). |

```json
"environments": [
  {
    "id": "no-cache-env",
    "features": { "serviceCache": false }
  }
]
```

> `secureTls` also appears under `features` in `GET_COMPUTE_ENVIRONMENTS`, but it is set by
> the node at runtime (whether Caddy holds a cert for `nodeHost`), not in config.

---

## Resource constraints

A **constraint** ties one resource's requested amount to another's. Constraints are declared
on a "parent" resource (via its `constraints` array) and are evaluated only when that parent
is actually requested (`amount > 0`). There are two forms.

### Constraint fields

| Field | Description |
|---|---|
| `id` | Target a **single** resource by exact id (e.g. `"ram"`, `"gpu0"`). |
| `type` | Target a **group** of resources by `type` (e.g. `"gpu"`), aggregated across all resources of that type the environment exposes. Mutually exclusive with `id` — set exactly one. |
| `min` | Minimum units of the target. |
| `max` | Maximum units of the target. |
| `perUnit` | `true`/omitted → **ratio**: the bound is `parentAmount × value`. `false` → **floor/ceiling**: the bound is the absolute `value`, regardless of how much of the parent was requested. |
| `aggregate` | Single-`id` targets only. When `true`, this constraint's per-parent contribution is **summed** with matching aggregate constraints on other requested resources into one shared target — so per-device GPUs can jointly scale a companion resource (see below). Rejected on a `type` group. |

Behavior:
- **min** — if the target is below the required minimum it is **auto-bumped** up to it (for a
  group, the deficit is distributed across the group's members, preferring the ones with the
  most availability). If the required minimum exceeds the target's aggregate max, the request
  is rejected with `Cannot satisfy constraint …`.
- **max** — if the target exceeds the allowed maximum the request is rejected with
  `Too much …` (never auto-reduced).

### Companion constraints (single `id`, ratio)

The classic use: a GPU that needs a minimum amount of companion RAM/CPU per unit. This also
prevents the GPU from being scheduled when fungible resources are exhausted.

```json
{
  "id": "gpu0",
  "kind": "discrete",
  "constraints": [
    { "id": "ram", "min": 8 },
    { "id": "cpu", "min": 2 },
    { "id": "disk", "min": 10 }
  ]
}
```

With `perUnit` defaulting to `true`, requesting 1 `gpu0` requires ≥ 8 GB RAM; the amounts
scale with the parent (`requiredMin = gpuAmount × min`).

### `min` + `max` ratios: counted vs per-device resources

Both `min` and `max` are supported, and with the default (ratio) semantics **both** scale by
the parent amount: `requiredMin = parentAmount × min`, `requiredMax = parentAmount × max`.
`min` **auto-bumps** the target up; `max` is **never auto-reduced** — exceeding it throws.

Whether the ratio *aggregates across multiple GPUs* depends on how the GPUs are modeled,
because a constraint's **parent is always a single resource entry** — the engine evaluates
each resource's constraints on its own. (The `type` grouping described below applies only to
the constraint's *target*, not its parent, so there is no "sum across all GPUs" as the
parent.)

Take a GPU constraint of `{ "id": "cpu", "min": 1, "max": 4 }` — "1–4 CPUs per GPU":

**Counted model** — one `gpu` resource with `total: 2`. The parent amount *is* the number of
GPUs requested, so the ratio aggregates:

| Request | Result |
|---|---|
| `gpu: 2` | `cpu` auto-bumped to **2** (= 2 × 1) |
| `gpu: 2, cpu: 8` | allowed (max = 2 × 4 = **8**) |
| `gpu: 2, cpu: 10` | rejected — `Too much cpu for 2 gpu. Max allowed: 8, requested: 10` |

**Per-device model** — separate `GPU1` / `GPU2` resources (each `max: 1`), each carrying the
same constraint. Each is evaluated independently; the parent amount is only ever 0 or 1, so
the bounds **do not sum**:

| Request | Result |
|---|---|
| `GPU1: 1, GPU2: 1` | `cpu` = **1**, *not* 2 — each GPU only requires ≥ 1, they don't add up |
| `GPU1: 1, GPU2: 1, cpu: 5` | rejected — `Too much cpu for 1 GPU1. Max allowed: 4` (max is **4** per GPU, not 8) |

So the "N GPUs ⇒ N×min / N×max" behavior only holds for a single **counted** GPU resource.
The trade-off: a counted resource with explicit `DeviceIDs` attaches *all* of them to the
container regardless of the requested amount, so it can't cleanly pin "1 of 2 physical GPUs"
— use it when you don't need per-device selection. The recommended one-resource-per-GPU model
gives clean per-device allocation and global tracking, but its per-unit constraints are
per-GPU, not aggregated.

#### `aggregate`: summing across per-device GPUs

To get per-device allocation **and** the summed behavior, mark the constraint `aggregate: true`
on each GPU. Matching aggregate constraints (same target `id`) accumulate their per-parent
contribution across every requested GPU into one shared requirement:

```json
{ "id": "GPU1", "constraints": [{ "id": "cpu", "min": 1, "max": 4, "aggregate": true }] },
{ "id": "GPU2", "constraints": [{ "id": "cpu", "min": 1, "max": 4, "aggregate": true }] }
```

| Request | Result |
|---|---|
| `GPU1: 1` | `cpu` in **[1, 4]** (only one GPU contributes) |
| `GPU1: 1, GPU2: 1` | `cpu` auto-bumped to **2** (= 1+1); max is **8** (= 4+4) |
| `GPU1: 1, GPU2: 1, cpu: 10` | rejected — `Too much cpu for the requested resources. Max allowed: 8, requested: 10` |

Notes:
- `aggregate` targets a **single `id`** (it sums *into* one resource); it cannot target a
  `type` group — the config is rejected at startup if you try.
- The summed **min** auto-bumps the target up (capped by the target's own `max`); the summed
  **max** is enforced but never auto-reduces.
- Non-aggregate constraints on the same target keep their independent per-parent behavior; the
  aggregate pass runs after them and only raises the floor further. Avoid mixing aggregate and
  non-aggregate constraints on the same target to keep behavior obvious.

### Group constraints (`type`) + floor (`perUnit: false`)

To express **"if any CPU is selected, the job needs at least 1 GPU — no matter which id"**,
target the `gpu` **group** with an absolute **floor**:

```json
"environments": [
  {
    "resources": [
      { "id": "cpu", "min": 1, "max": 16,
        "constraints": [ { "type": "gpu", "min": 1, "perUnit": false } ] },
      { "id": "ram" },
      { "id": "disk" },
      { "id": "GPU1" },
      { "id": "GPU2" }
    ]
  }
]
```

- `type: "gpu"` aggregates across every `type:"gpu"` resource **the environment exposes**
  (here `GPU1` + `GPU2`).
- `perUnit: false` makes `min: 1` an **absolute floor** — one GPU total is enough whether the
  job asks for 1 CPU or 16 (a ratio would instead demand one GPU *per* CPU).
- If the consumer selects a CPU but requests no GPU, the engine auto-assigns one — picking the
  GPU with the most availability. Because each physical GPU is its own single-`DeviceID`
  resource, exactly that GPU is attached to the container.

> **Place group constraints on the environment's ref, not on the connection-level pool.**
> A pool-level constraint is inherited by *every* environment; in a GPU-less environment the
> `type:"gpu"` group would be empty (aggregate max 0), so the floor of 1 could never be met
> and every CPU job there would be rejected with `Cannot satisfy`.

### Per-env override

Environments can override pool-level constraints via the `EnvironmentResourceRef`:

```json
{ "id": "gpu0", "constraints": [{ "id": "ram", "min": 16 }, { "id": "cpu", "min": 4 }] }
```

Omit `constraints` to inherit the pool's; set `"constraints": []` to remove all constraints
for that environment.

### More constraint recipes

Common patterns, with the behavior verified against the constraint engine. Each snippet shows
just the relevant resource entry; place group/floor constraints on the environment's ref (see
the note above).

**1. RAM range per GPU** — companion `min` + `max` (ratio):

```json
{ "id": "gpu0", "constraints": [{ "id": "ram", "min": 8, "max": 16 }] }
```

Renting `gpu0` forces RAM into **[8, 16]** GB per GPU. RAM below 8 → bumped to 8; `ram: 20` →
rejected (`Too much ram for 1 gpu0. Max allowed: 16, requested: 20`).

**2. One GPU per CPU (strict 1:1)** — group + ratio (`perUnit` omitted), on the env `cpu` ref:

```json
{ "id": "cpu", "constraints": [{ "type": "gpu", "min": 1 }] }
```

`cpu: 2` → the engine auto-assigns **2 GPUs**; `cpu: 3` when only 2 GPUs are exposed → rejected
(`Cannot satisfy constraint: 3 cpu requires at least 3 gpu resources, but max is 2`). Contrast
with `perUnit: false`, which needs just **one** GPU regardless of CPU count.

**3. Cap accelerators per job** — group ceiling (`max` + `perUnit: false`), on the `cpu` ref:

```json
{ "id": "cpu", "constraints": [{ "type": "gpu", "max": 2, "perUnit": false }] }
```

At most **2 GPUs** total per job regardless of CPUs; requesting 3 → rejected (`Too much gpu
resources for 1 cpu. Max allowed: 2, requested: 3`).

**4. Total RAM scales with GPU count** — `aggregate` across per-device GPUs:

```json
{ "id": "GPU1", "constraints": [{ "id": "ram", "min": 8, "aggregate": true }] },
{ "id": "GPU2", "constraints": [{ "id": "ram", "min": 8, "aggregate": true }] }
```

2 GPUs → RAM auto-bumped to **16**; 1 GPU → RAM **8**.

**5. Several companions at once** — multiple constraints on one GPU:

```json
{ "id": "gpu0", "constraints": [
  { "id": "ram", "min": 8 },
  { "id": "cpu", "min": 2 },
  { "id": "disk", "min": 20 }
] }
```

Renting `gpu0` auto-bumps RAM → 8, CPU → 2, disk → 20 in a single pass.

**6. Absolute RAM floor for a GPU job** — `perUnit: false` on a single `id`:

```json
{ "id": "gpu0", "constraints": [{ "id": "ram", "min": 32, "perUnit": false }] }
```

Any job renting `gpu0` gets RAM ≥ **32** total, regardless of GPU count (a ratio would instead
scale RAM with the number of GPUs).

---

## Availability & tracking

Before a job is admitted, the engine checks availability per requested resource:

- **Gate 1 (per-environment ceiling)** — *fungible only*: `env.total - env.inUse >= requested`.
  Controlled by the ref's `total`. Prevents one environment from starving others.
- **Gate 2 (engine-wide pool ceiling)** — *fungible + exclusive discrete*: usage summed
  across all environments must not exceed the pool's physical `total`.

Tracking rules:
- **Fungible** resources (cpu/ram/disk) are tracked **per-environment**.
- **Discrete** resources (GPU/FPGA) are tracked **globally** — a GPU used in one environment
  is unavailable in all others.
- **Shareable discrete** (`shareable:true`, e.g. NIC) are tracked for visibility but never
  block allocation.

Running on-demand **services** occupy the same pool and are counted in the same accounting.

---

## Disk enforcement: hard cap vs. sampling monitor

How the rented `disk` is enforced depends on the host filesystem, decided automatically per
Docker daemon at startup. Full setup and verification live in
[diskQuota.md](diskQuota.md); in brief:

- **Hard cap (when host project quotas are available).** Both of a job/service's writable areas
  are capped at the FULL rented `disk` each by a real filesystem quota — the container **root**
  via `HostConfig.StorageOpt` and the **data volume** (`/data` for jobs, `/tmp/cache_bucket` for
  services) via the local volume driver's `size` option — and the `du`/`df` sampling monitor is
  turned **off** for that job. Because each area is capped at the full amount, a job can use up
  to **~2× its rented `disk`** across both; there is no combined accounting and **pricing is
  unchanged**. Overflow surfaces as an in-container `ENOSPC` (xfs) / `EDQUOT` (ext4): the write
  fails and the workload keeps running (and may crash on its own) — there is **no**
  `DiskQuotaExceeded` stop in this mode. An image that declares an extra `VOLUME` outside the
  capped set is auto-excluded from hard-cap (the monitor is kept, so nothing is left uncapped).
- **Sampling monitor (fallback, historical).** When quotas are not available the node measures
  usage periodically and stops a job that exceeds `disk` with `DiskQuotaExceeded`. No host
  setup required.

The node confirms real enforcement with a **probe** (a small write under a tiny cap must
succeed, then a write past it must be blocked with ENOSPC/EDQUOT) rather than trusting that a
size option was accepted — so a daemon that accepts but ignores the option is correctly treated
as unsupported and keeps the monitor (fail-safe). It is re-probed periodically, so a change in
the **host's** capability (project quotas gained or lost) is reflected without a restart. The
resolved mode is logged (`[disk] … hard-cap ENABLED/DISABLED …`).

Operators can force monitor-only mode with `DISK_HARD_CAP=false` (see [env.md](env.md)). That
variable is read from the process environment at startup, so changing it requires restarting the
node — the periodic re-probe reacts to host capability changes, not to an edited env var. To
enable host quotas so hard-cap activates, follow [diskQuota.md](diskQuota.md).

---

## Pricing

`fees` is an object keyed by **chain ID** (string). Each value is an array of fee options:

```json
"fees": {
  "1": [
    {
      "feeToken": "0x...",
      "prices": [
        { "id": "cpu",  "price": 1 },
        { "id": "ram",  "price": 0.5 },
        { "id": "disk", "price": 0.2 },
        { "id": "gpu0", "price": 3 }
      ]
    }
  ]
}
```

- **feeToken**: token contract address used for payment on that chain.
- **prices**: list of `{ "id": "<resourceId>", "price": <number> }`. The `id` must match a
  connection-level resource `id`. Only resources listed here are billable; omit a resource to
  offer it at no charge.

### Pricing units & cost formula

| Resource | Unit of `amount` | Price meaning      | Cost formula                         |
| -------- | ---------------- | ------------------ | ------------------------------------ |
| **CPU**  | Number of CPUs   | Per CPU per minute | `price × cpus × ceil(duration/60)`   |
| **RAM**  | Gigabytes (GB)   | Per GB per minute  | `price × ramGB × ceil(duration/60)`  |
| **Disk** | Gigabytes (GB)   | Per GB per minute  | `price × diskGB × ceil(duration/60)` |
| **GPU**  | Number of GPUs   | Per GPU per minute | `price × gpus × ceil(duration/60)`   |

Duration is always in seconds, converted to minutes with **ceil(duration / 60)** (e.g. 61
seconds → 2 minutes).

**Example** — CPU=1, RAM=0.5, Disk=0.2, GPU=3; job of 2 CPUs, 4 GB RAM, 10 GB disk, 1 GPU for
125 s (ceil = 3 min):

- CPU: 1 × 2 × 3 = **6**
- RAM: 0.5 × 4 × 3 = **6**
- Disk: 0.2 × 10 × 3 = **6**
- GPU: 3 × 1 × 3 = **9** → **Total = 27** (smallest unit of the fee token).

### Multiple chains and tokens

You can support several chains and multiple fee tokens per chain; consumers choose chain and
token when starting a job, and the node uses the matching `prices`.

```json
"fees": {
  "1":   [ { "feeToken": "0xTokenA", "prices": [ { "id": "cpu", "price": 1 } ] },
           { "feeToken": "0xTokenB", "prices": [ { "id": "cpu", "price": 2 } ] } ],
  "137": [ { "feeToken": "0xPolygonToken", "prices": [ { "id": "cpu", "price": 1 } ] } ]
}
```

---

## Free tier

An environment may expose a `free` block permitting jobs with no payment but tighter limits.
List the same resource ids under `free.resources`; a resource not listed there is unavailable
to free jobs even if the paid environment offers it. Free jobs may build images from an inline
`dockerfile` only when `free.allowImageBuild` is enabled (disabled by default); such builds are
bounded by `free.buildTimeoutSeconds` (default `300`).

```json
"free": {
  "maxJobDuration": 60,
  "minJobDuration": 10,
  "maxJobs": 3,
  "resources": [
    { "id": "cpu", "max": 1 },
    { "id": "ram", "max": 2 },
    { "id": "disk", "max": 5 },
    { "id": "gpu0" }
  ]
}
```

---

## Container registry security

Algorithm images are referenced by the consumer as part of the compute request, so the node
treats the registry host as untrusted input. Two protections apply during image validation
(`initializeCompute`), in addition to the SSRF address guard:

- **Registry allow-list (`ALLOWED_DOCKER_REGISTRIES`, opt-in).** Set this global env var to a
  JSON array of registry **hosts** (e.g. `["registry-1.docker.io","ghcr.io"]`) to restrict
  which registries algorithm images may come from. An image whose parsed registry host is not
  listed is rejected **before any outbound request** is made. Leaving it empty (the default)
  keeps the current behaviour — any public registry is allowed — so this change is non-breaking.
  Localhost/private registries remain gated by the SSRF guard regardless of this list.
- **`www-authenticate` realm-host credential binding.** When a registry answers with a `401`
  bearer challenge, the node fetches a token from the challenge's `realm` URL. The operator's
  Basic credentials are attached **only** when the realm host is **trusted** and the realm is
  `https`; otherwise the token is fetched **anonymously**. A realm host is trusted when it equals
  the registry host, is a **built-in** well-known realm for that registry (Docker Hub →
  `auth.docker.io`, GitLab → `gitlab.com` — so **authenticated/private** pulls from them work out
  of the box), is listed in `ALLOWED_DOCKER_REGISTRY_REALMS`, or is listed in
  `ALLOWED_DOCKER_REGISTRIES`. This lets standard registries that serve tokens on a separate host
  keep working — including for private images — while stopping a malicious registry from
  harvesting the operator's credentials via an attacker-controlled `realm`. See `docs/env.md` →
  "Docker Registry Authentication" for the credential-scoping details.

Registry/manifest errors returned to the caller are **generic** (e.g. "Image manifest could not
be retrieved"); the detailed upstream error is kept in the node's server logs only, so the
unauthenticated `initializeCompute` endpoint cannot be used as a registry probe/oracle.

### Private-registry support at a glance

| Registry setup | Works out of the box? | Why / what to do |
| --- | --- | --- |
| Docker Hub private image | ✅ | built-in realm map (`registry-1.docker.io` → `auth.docker.io`) |
| **gitlab.com** (SaaS) private image | ✅ | built-in realm map (`registry.gitlab.com` → `gitlab.com`) |
| GHCR / Quay / GCR private image | ✅ | token host equals the registry host (`realmHost === registryHost`) |
| Self-hosted registry accepting **Basic** on `/v2/` (Harbor, plain `registry`+htpasswd) | ✅ | no realm dance — the initial Basic header authenticates the request |
| Self-hosted registry whose **token host == registry host** | ✅ | `realmHost === registryHost` |
| **Self-hosted GitLab** (split host: `registry.* ` ≠ `/jwt/auth` host) | ❌ → needs config | add the auth host to `ALLOWED_DOCKER_REGISTRY_REALMS` (see below) |
| Any registry whose token host differs **and** isn't built-in | ❌ → needs config | add the token host to `ALLOWED_DOCKER_REGISTRY_REALMS` |

In all cases the credentials themselves come from `DOCKER_REGISTRY_AUTHS` (node-level) or the
per-job `encryptedDockerRegistryAuth`; the table above is only about **whether the node will send
those credentials to the registry's token host**. "Needs config" entries are an operator action,
not something the compute consumer can set.

### Private images on a self-hosted GitLab (or any split-host registry)

A **self-hosted GitLab** serves its container registry and its token/JWT auth endpoint on
**different hosts**, for example:

- registry host: `registry.gitlab.mycompany.com` (or `gitlab.mycompany.com:5050`)
- token realm:  `https://gitlab.mycompany.com/jwt/auth`

Because the realm host (`gitlab.mycompany.com`) does not equal the registry host and is **not** one
of the built-in well-known realms (which cover only Docker Hub and **gitlab.com SaaS**), the node
would fetch the validation token **anonymously** and a **private** image would be rejected at
`initializeCompute` ("Image manifest could not be retrieved"). To make it work, the node operator
must trust that auth host explicitly:

```bash
# the GitLab host that serves /jwt/auth — NOT the registry host
export ALLOWED_DOCKER_REGISTRY_REALMS='["gitlab.mycompany.com"]'
```

Notes:

- This is a **node-operator** setting, not a per-job parameter — the compute **consumer** cannot
  set it. A user whose private image lives on their own self-hosted GitLab needs either their own
  node, or the public node's operator to add their auth host here.
- `ALLOWED_DOCKER_REGISTRY_REALMS` is kept **separate** from `ALLOWED_DOCKER_REGISTRIES` on
  purpose: trusting a token realm does **not** turn on registry allow-list mode (any registry
  stays pullable unless you *also* set `ALLOWED_DOCKER_REGISTRIES`).
- Registries that accept **Basic auth directly** on `/v2/` (Harbor, a plain `registry` with
  htpasswd, etc.), or that serve their token endpoint on the **same host** as the registry, need
  no extra configuration — the credentials are already sent on the first request / to the matching
  realm host.
- Credentials themselves still come from `DOCKER_REGISTRY_AUTHS` (node-level) or the per-job
  `encryptedDockerRegistryAuth`; this setting only controls **which realm host** they may be sent
  to.

Node-level registry credentials are configured with `DOCKER_REGISTRY_AUTHS`; per-job encrypted
credentials are documented in `docs/env.md`.

---

## Verify

```bash
curl http://localhost:8000/api/services/computeEnvironments
```

The response includes each environment's `resources` fully resolved (including `init`,
`driverVersion`, etc.) and `inUse` counters. Start a free GPU job:

```json
{
  "command": "freeStartCompute",
  "algorithm": {
    "meta": {
      "container": {
        "image": "tensorflow/tensorflow",
        "tag": "2.17.0-gpu",
        "entrypoint": "python $ALGO"
      },
      "rawcode": "import tensorflow as tf\nprint('Num GPUs Available:', len(tf.config.list_physical_devices('GPU')))"
    }
  },
  "consumerAddress": "0x00",
  "signature": "123",
  "nonce": 1,
  "environment": "<env-id-from-computeEnvironments>",
  "resources": [
    { "id": "cpu", "amount": 1 },
    { "id": "gpu0", "amount": 1 }
  ]
}
```

---

## Checklist

- [ ] `DOCKER_COMPUTE_ENVIRONMENTS` (or `dockerComputeEnvironments` in config) is a JSON array.
- [ ] GPUs and other custom hardware are defined in the **connection-level** `resources`
      array with `kind: "discrete"` and a unique `id` each (NVIDIA: exactly one `DeviceID`;
      AMD/Intel: the device mapped via `init.advanced.Devices`).
- [ ] Each environment's `resources` array contains lightweight refs
      (`{ id, total?, min?, max?, constraints? }`).
- [ ] `cpu`, `ram`, `disk` are auto-detected — declare them only to cap/override the value.
- [ ] **Disk** and **RAM** amounts are in **GB**.
- [ ] Group constraints (`type`) live on the **environment ref**, not the connection-level pool.
- [ ] `fees.prices[].id` matches a connection-level resource `id`.
- [ ] **CPU / GPU** price = per resource per minute; **RAM / Disk** price = per GB per minute.
- [ ] For the free tier, list resource ids in `free.resources`; omit from `prices` to make
      them free only.

---

## Full example

A single, valid `DOCKER_COMPUTE_ENVIRONMENTS` (or `dockerComputeEnvironments`) config that
exercises **everything** in this guide at once:

- a **connection-level pool** that caps CPU/RAM/disk and declares **two NVIDIA GPUs**, each
  with companion (`id`, ratio) constraints;
- a paid **`gpu-premium`** environment that guarantees a GPU for any CPU job (group + floor
  constraint), prices resources on **two chains**, and offers a **free tier**;
- a CPU-only **`cpu-standard`** environment — cheaper, no GPU, with its own free tier.

> This exact JSON is validated against the config schema in CI. Replace the GPU `DeviceIDs`,
> `feeToken` addresses, and totals with your own.

```json
[
  {
    "socketPath": "/var/run/docker.sock",
    "resources": [
      { "id": "cpu",  "type": "cpu",  "total": 16 },
      { "id": "ram",  "type": "ram",  "total": 64 },
      { "id": "disk", "type": "disk", "total": 2000 },
      {
        "id": "GPU1",
        "kind": "discrete",
        "type": "gpu",
        "total": 1,
        "description": "NVIDIA A100 40GB (slot 0)",
        "platform": "nvidia",
        "driverVersion": "570.195.03",
        "memoryTotal": "40960 MiB",
        "init": {
          "deviceRequests": {
            "Driver": "nvidia",
            "DeviceIDs": ["GPU-uuid-1"],
            "Capabilities": [["gpu"]]
          }
        },
        "constraints": [{ "id": "ram", "min": 8 }, { "id": "cpu", "min": 2 }]
      },
      {
        "id": "GPU2",
        "kind": "discrete",
        "type": "gpu",
        "total": 1,
        "description": "NVIDIA A100 40GB (slot 1)",
        "platform": "nvidia",
        "driverVersion": "570.195.03",
        "memoryTotal": "40960 MiB",
        "init": {
          "deviceRequests": {
            "Driver": "nvidia",
            "DeviceIDs": ["GPU-uuid-2"],
            "Capabilities": [["gpu"]]
          }
        },
        "constraints": [{ "id": "ram", "min": 8 }, { "id": "cpu", "min": 2 }]
      }
    ],
    "environments": [
      {
        "id": "gpu-premium",
        "description": "Paid GPU environment — any CPU job is guaranteed a GPU",
        "storageExpiry": 604800,
        "maxJobDuration": 3600,
        "minJobDuration": 60,
        "maxJobs": 2,
        "enableNetwork": true,
        "resources": [
          { "id": "cpu", "min": 1, "max": 8,
            "constraints": [{ "type": "gpu", "min": 1, "perUnit": false }] },
          { "id": "ram", "min": 1, "max": 32 },
          { "id": "disk", "min": 1, "max": 500 },
          { "id": "GPU1" },
          { "id": "GPU2" }
        ],
        "access": { "addresses": [], "accessLists": null },
        "fees": {
          "1": [
            {
              "feeToken": "0x967da4048cD07aB37855c090aAF366e4ce1b9F48",
              "prices": [
                { "id": "cpu",  "price": 1 },
                { "id": "ram",  "price": 0.5 },
                { "id": "disk", "price": 0.1 },
                { "id": "GPU1", "price": 10 },
                { "id": "GPU2", "price": 10 }
              ]
            }
          ],
          "137": [
            {
              "feeToken": "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
              "prices": [
                { "id": "cpu",  "price": 0.5 },
                { "id": "ram",  "price": 0.2 },
                { "id": "GPU1", "price": 5 },
                { "id": "GPU2", "price": 5 }
              ]
            }
          ]
        },
        "free": {
          "maxJobDuration": 300,
          "minJobDuration": 10,
          "maxJobs": 1,
          "access": { "addresses": [], "accessLists": null },
          "resources": [
            { "id": "cpu",  "max": 2,
              "constraints": [{ "type": "gpu", "min": 1, "perUnit": false }] },
            { "id": "ram",  "max": 8 },
            { "id": "disk", "max": 10 },
            { "id": "GPU1", "constraints": [{ "id": "ram", "min": 4 }, { "id": "cpu", "min": 1 }] }
          ]
        }
      },
      {
        "id": "cpu-standard",
        "description": "CPU-only environment — cheaper, no GPU",
        "storageExpiry": 604800,
        "maxJobDuration": 1800,
        "minJobDuration": 60,
        "maxJobs": 10,
        "enableNetwork": false,
        "resources": [
          { "id": "cpu",  "total": 8, "min": 1, "max": 4 },
          { "id": "ram",  "total": 16, "min": 1, "max": 8 },
          { "id": "disk", "max": 100 }
        ],
        "access": { "addresses": [], "accessLists": null },
        "fees": {
          "1": [
            {
              "feeToken": "0x967da4048cD07aB37855c090aAF366e4ce1b9F48",
              "prices": [
                { "id": "cpu",  "price": 0.3 },
                { "id": "ram",  "price": 0.1 },
                { "id": "disk", "price": 0.05 }
              ]
            }
          ]
        },
        "free": {
          "maxJobDuration": 120,
          "minJobDuration": 10,
          "maxJobs": 3,
          "access": { "addresses": [], "accessLists": null },
          "resources": [
            { "id": "cpu",  "max": 1 },
            { "id": "ram",  "max": 2 },
            { "id": "disk", "max": 5 }
          ]
        }
      }
    ]
  }
]
```

### What this config does

**Connection-level pool** — `cpu`/`ram`/`disk` are auto-detected; the declared `total`s only
*cap* them (16 cores, 64 GB RAM, 2 TB disk max for compute). `GPU1` and `GPU2` are two physical
NVIDIA cards, each its own `discrete` resource with a single `DeviceID` and a **companion
constraint**: renting a GPU requires ≥ 8 GB RAM and ≥ 2 CPUs (ratio — per GPU).

**`gpu-premium` (paid + free)**
- **Guaranteed GPU**: the `cpu` ref carries `{ "type": "gpu", "min": 1, "perUnit": false }` — a
  group + **floor** constraint. Any job that requests a CPU must end up with **at least one
  GPU total** (`GPU1` *or* `GPU2`), regardless of how many CPUs. If the consumer didn't ask for
  a GPU, the engine auto-assigns the freer one.
- **Constraint chaining & ordering**: because `cpu` is listed **before** the GPU refs, a single
  resolution pass first satisfies the CPU→GPU floor, then applies the auto-assigned GPU's own
  companion constraints (RAM/CPU). List the floor's parent (`cpu`) before the GPUs so this
  chains in one pass.
- **Pricing on two chains**: Ethereum (`"1"`) and Polygon (`"137"`), each with its own
  `feeToken` and per-resource prices. Consumers pick the chain/token at job start.
- **Free tier**: no payment, tighter caps (≤ 2 CPU, 8 GB RAM, 10 GB disk, 300 s), a single
  concurrent free job, and access to `GPU1` only. Free-tier resource refs are **configured
  independently** from the paid ones — note the floor constraint and `GPU1`'s companion
  constraint are repeated here, because constraints for free jobs are read from
  `free.resources`, not inherited from the paid refs.

**`cpu-standard` (paid + free)** — CPU-only, cheaper prices, higher job concurrency
(`maxJobs: 10`), a modest free tier. It deliberately carries **no** GPU and **no** group
constraint — that's why the `type:"gpu"` floor lives on the environment ref and not the pool: a
pool-level floor would be inherited here and reject every CPU job (empty GPU group).

### Worked scenarios (on `gpu-premium`, paid, chain `"1"`)

The engine resolves the requested resources through the constraints before pricing. Resolved
allocations (verified against the constraint engine):

| Consumer requests | Resolved allocation | Why |
|---|---|---|
| `cpu: 2` | `cpu=2, ram=8, disk=1, GPU1=1` | Floor auto-assigns `GPU1`; its companion bumps RAM to 8 (CPU already ≥ 2). |
| `cpu: 1, GPU2: 1` | `cpu=2, ram=8, disk=1, GPU2=1` | `GPU2` already satisfies the floor; its companion bumps RAM to 8 **and CPU to 2**. |
| `cpu: 1` while `GPU1` is busy | `cpu=2, ram=8, disk=1, GPU2=1` | Floor auto-assigns the freer GPU (`GPU2`); companion bumps RAM/CPU. |

**Cost** for the first row run for 600 s (`ceil(600/60) = 10` min) at chain `"1"` prices
(cpu 1, ram 0.5, disk 0.1, GPU1 10):

```
cpu:  1   × 2 × 10 =  20
ram:  0.5 × 8 × 10 =  40
disk: 0.1 × 1 × 10 =   1
GPU1: 10  × 1 × 10 = 100
                     ----
             total = 161   (smallest unit of the fee token)
```

For all env vars and config options, see [env.md](env.md).
