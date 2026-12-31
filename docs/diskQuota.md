# Disk hard-cap & host project quotas

Ocean Node enforces the `disk` resource a consumer rents for a compute job or an on-demand
service in one of two ways:

1. **Hard cap (preferred).** When the host filesystem supports project quotas, the node caps
   both of a job/service's writable areas with a real filesystem quota and turns the sampling
   monitor OFF for that job. Overflow fails the in-container write with `ENOSPC`; the node does
   not poll disk usage at all.
2. **Sampling monitor (fallback).** When quotas are not available (or are turned off), the node
   periodically measures each container's writable layer and volumes with `du`/`/system/df`
   and stops a job that exceeds its `disk` (status `DiskQuotaExceeded`). This is the historical
   behaviour and needs no host configuration.

The node decides between the two automatically, per Docker daemon, at startup. **Without
host quota support it silently falls back to the sampling monitor** — nothing breaks, you just
don't get hard caps.

---

## What gets capped, and the ~2x ceiling

Under the hard cap, BOTH writable areas are capped **independently at the FULL rented `disk`**:

- the **container root** filesystem, via `HostConfig.StorageOpt = { size: "<disk>G" }`;
- the **data volume** — `/data` for a compute job, `/tmp/cache_bucket` for a service — via the
  local volume driver's `size` option (`DriverOpts: { size: "<disk>G" }`).

Because each area carries the full `disk` quota, a job can occupy up to **~2× its rented
`disk`** across the two areas combined. This is a deliberate, accepted trade-off: there is **no
combined accounting** once the monitor is off, and **pricing is unchanged** (you are billed for
`disk`, exactly as before). Size `disk` for the larger of your two areas.

> **Images that declare extra volumes are auto-excluded.** Only these two areas are capped. If
> a container image declares its own extra `VOLUME` at some other path, that becomes an
> anonymous volume that the hard cap would NOT bound. The node detects this (it inspects the
> image's declared volumes before enabling the cap) and, for any image that declares a volume
> outside the capped set, **automatically keeps the sampling monitor** for that job/service
> instead of hard-capping it — the monitor sizes those volumes too. You do not need to guess or
> configure anything; the node logs `image … declares VOLUME … outside the capped set … keeping
> the disk monitor`.

## ENOSPC vs. a stop

The two modes fail differently when a workload runs out of space:

- **Hard cap:** the write fails inside the container with `No space left on device` (`ENOSPC`,
  xfs) or `Disk quota exceeded` (`EDQUOT`, ext4). The container keeps running (and may crash on
  its own, like any process on a full disk). The node does **not** stop it and does **not**
  produce a `DiskQuotaExceeded` status. For a service, use a `wipeCache` restart to recover a
  full cache (see [services.md](services.md)).
- **Monitor:** the node stops the job/service with `DiskQuotaExceeded` on the next sampling
  tick. (For services, that keeps the paid reservation restartable; a disk-quota restart starts
  the cache empty — see [services.md](services.md).)

## The startup capability probe

The node never trusts that a `size` option was merely *accepted* — the quota could be silently
ignored. At startup (and periodically, see below), **once per Docker daemon**, it runs a real
enforcement probe for each area:

- creates a tiny (8 MB) size-capped local volume (for the root probe, a container with an 8 MB
  `StorageOpt`), then runs a throwaway helper container that **first** writes a 1 MB file well
  under the cap and requires it to **succeed**, **then** writes 16 MB past the cap and requires
  that overflow to be **blocked** — the container must exit non-zero AND the logs must contain
  `No space left on device` (xfs/ENOSPC) **or** `Disk quota exceeded` (ext4/EDQUOT).

Only "small write succeeds AND overflow blocked" counts as enforced — so a genuinely full host
(where even the small write fails) can never be mistaken for a working quota. Hard-cap is
enabled **only when BOTH areas confirm enforcement**. Any uncertainty — the helper image is not
present locally, a probe errors, the daemon is offline — resolves to *unsupported* and the
monitor stays on (fail-safe). The helper image is whichever of `busybox` / `alpine` is **already
present locally**; nothing is pulled for the probe. Probe containers and the probe volume are
always cleaned up, and any leaked `ocean-quota-probe-*` volume from a crashed probe is swept at
the next probe.

## Mid-uptime changes (periodic re-probe)

The capability is **re-probed periodically** (on the C2D cleanup cron) and the result re-read by
the monitors on every tick. So if the **host** loses project quotas, the sampling monitor
**resumes immediately** for already-running jobs (their persisted `diskHardCapped` flag is only
honoured while the capability is currently active). A transient boot-time probe failure is
likewise retried without a node restart. (The `DISK_HARD_CAP` escape hatch is **not** picked up
this way — it is read once at startup; see [Operator escape hatch](#operator-escape-hatch).)

## Metrics while hard-capped

With the du monitor off, a hard-capped compute job reports its container **writable-layer size**
(`SizeRw`, read cheaply from `inspect`) as its disk-used metric rather than running `du`. Note
this does not include the quota'd `/data` volume, so the reported figure is a lower bound; the
quota itself is what bounds the real usage.

The resolved mode is logged prominently at startup, e.g.:

```
[disk] C2D Engine <hash>: hard-cap ENABLED — container root + data/cache volume capped at the rented disk, du/df monitor OFF for capped jobs
```

or

```
[disk] C2D Engine <hash>: hard-cap DISABLED — using the du/df sampling disk monitor (see docs/diskQuota.md to enable host project quotas)
```

A later change (host gains/loses quotas, or the escape hatch is toggled) is logged as a
transition: `[disk] hard-cap capability changed: now ENABLED/DISABLED …`.

## Operator escape hatch

Set `DISK_HARD_CAP=false` (also accepts `0`, `off`, `no`, case-insensitive, whitespace trimmed)
to force monitor-only mode even on a quota-capable host (useful if a host reports support but
misbehaves). Default (unset, or any other value such as `true`/`auto`) is *auto*: hard-cap is
used when the probe passes. `DISK_HARD_CAP` is read from the process environment at startup, so
**changing the variable itself requires restarting the Node process** — a running process cannot
observe an edited env var. What the periodic re-probe picks up *without* a restart is a change in
the **host's** capability (project quotas added or removed, or a transient boot-time probe
failure clearing); it does not re-read the environment. See [env.md](env.md).

---

## Enabling project quotas on the host

Hard-cap needs project quotas on the filesystem that backs Docker's data root
(`/var/lib/docker` by default, or your configured `data-root`). The volumes live under
`<data-root>/volumes` and the container writable layers under the storage driver there, so that
filesystem is what must carry quotas.

### xfs (recommended)

xfs needs the `pquota` (or `prjquota`) mount option, set at mount time.

- If `/var/lib/docker` is its **own** xfs filesystem, add the option in `/etc/fstab`:

  ```
  /dev/sdX  /var/lib/docker  xfs  defaults,pquota  0 0
  ```

  then remount (a reboot is the reliable way, since `pquota` cannot be enabled on a live
  remount of `/`):

  ```bash
  mount -o remount /var/lib/docker   # or reboot
  ```

- If Docker's data root is on the **root** filesystem, either add `rootflags=pquota` to the
  kernel command line, or move Docker to a dedicated xfs volume mounted with `pquota` and point
  Docker at it via `/etc/docker/daemon.json`:

  ```json
  { "data-root": "/mnt/docker-xfs" }
  ```

  (restart Docker after changing `daemon.json`).

### ext4

ext4 supports project quotas via the `project` feature and the `prjquota` mount option:

```bash
# unmount first, then enable the feature on the device backing Docker's data root
tune2fs -O project -Q prjquota /dev/sdX
# mount with project quotas on (also add 'prjquota' to the fstab options)
mount -o prjquota /dev/sdX /var/lib/docker
```

> **ext4 does not give you a full hard cap — use xfs for that.** Docker's `overlay2`
> container-root cap (`--storage-opt size`) is **XFS-only**: the driver refuses it on any other
> filesystem (`--storage-opt is supported only for overlay over xfs`), regardless of ext4
> project-quota setup. Because the node enables the hard cap **only when BOTH areas pass the
> probe** (container root *and* data/cache volume), the root probe failing on ext4 means the node
> keeps the **sampling monitor** even with ext4 project quotas fully configured — you'll see
> `[disk] … hard-cap DISABLED` in the startup log. The ext4 volume-quota steps above are still
> worth doing (they let the volume probe pass), but for a real hard cap on both areas you need
> **xfs with `pquota`**.

### Verify it works

1. **Read the node's startup log** for the `[disk] hard-cap ENABLED/DISABLED …` line above —
   this is the node's own probe result and the authoritative answer.
2. **Manual check** with Docker directly. Do it in two steps so a near-full host is not mistaken
   for a working quota — first prove the write *succeeds* on an **uncapped control** volume on the
   same filesystem, then prove the **same** write is *blocked* on a capped one:

   ```bash
   # control: uncapped volume, same backing filesystem — the 20 MB write MUST succeed
   docker volume create quota-control
   docker run --rm -v quota-control:/t busybox \
     sh -c 'dd if=/dev/zero of=/t/f bs=1M count=20 && echo CONTROL_OK'
   docker volume rm quota-control

   # test: 10 MB-capped volume — the same 20 MB write MUST fail with a QUOTA error.
   # We require BOTH a non-zero exit AND a quota-specific message, so an unrelated failure
   # (permissions, I/O error) is NOT mistaken for — or masked as — quota enforcement.
   docker volume create -o size=10m quota-test
   docker run --rm -v quota-test:/t busybox sh -c '
     out=$(dd if=/dev/zero of=/t/f bs=1M count=20 2>&1); rc=$?
     echo "$out"
     if [ "$rc" -ne 0 ] && echo "$out" | grep -qiE "no space left on device|disk quota exceeded"; then
       echo QUOTA_ENFORCED
     else
       echo NOT_ENFORCED
     fi
     exit "$rc"'   # preserve dd'\''s exit status: a blocked write MUST exit non-zero
   test_rc=$?             # save it BEFORE cleanup, so `docker volume rm` does not overwrite $?
   docker volume rm quota-test
   echo "capped write exit status: $test_rc"   # this is the number to check, NOT `echo $?`
   ```

   Quotas enforce only when the capped write **exited non-zero** (`test_rc`, saved above — *not*
   `$?`, which by then holds the `docker volume rm` status) AND the run printed `QUOTA_ENFORCED`
   (it failed *with* a `No space left on device` / `Disk quota exceeded` message). A **zero**
   `test_rc` means the 20 MB write *succeeded*, so there is no quota. `NOT_ENFORCED` with a
   non-zero `test_rc` means the write failed for some other reason (permissions, I/O) — still not
   quota enforcement. Either way the node uses the sampling monitor. And if the **control** write
   (above) also fails, the host is simply low on free space, not quota-capped.

If neither is in place, no action is required: the node runs the sampling monitor and enforces
`disk` exactly as it always has.
