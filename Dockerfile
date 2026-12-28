FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    build-essential \
    libatomic1 \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app
COPY package*.json ./
COPY scripts/ ./scripts/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev


# xfsprogs/quota/e2fsprogs: tooling for kernel-enforced per-bucket disk quotas (XFS/ext4
# project quotas) used by persistent storage. libcap2-bin provides setcap. The node process
# runs unprivileged (gosu node); applying a project quota needs CAP_SYS_ADMIN, and re-tagging
# files a root-running service/compute container created (chattr -R / xfs_quota `project -s` over
# a populated bucket) needs CAP_FOWNER (owner-or-CAP_FOWNER) and CAP_DAC_OVERRIDE (to traverse
# restrictive-mode dirs it may have made), so the quota binaries are file-capability'd with all
# three below and the deployment must grant the container
# `cap_add: [SYS_ADMIN]` (FOWNER + DAC_OVERRIDE are in Docker's default capability set; add them
# explicitly only if the deployment drops default caps — privilege Model 2, see
# docs/persistentStorage.md). Quotas are
# OFF unless configured, so a node that does not use them is unaffected.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runner
RUN apt-get update && apt-get install -y --no-install-recommends \
    dumb-init \
    gosu \
    libatomic1 \
    xfsprogs \
    quota \
    e2fsprogs \
    libcap2-bin \
    && rm -rf /var/lib/apt/lists/*
# Grant only the quota binaries the capabilities the quota step needs, so the unprivileged `node`
# user can set project quotas without the whole process being privileged:
#   - CAP_SYS_ADMIN   apply the quota (effective only with `cap_add: [SYS_ADMIN]` on the container);
#   - CAP_FOWNER      re-tag files owned by another uid — a root service/compute image writes
#                     root-owned files into its rw bucket, and the uid-1000 node would otherwise get
#                     EPERM re-tagging them, failing the whole apply;
#   - CAP_DAC_OVERRIDE  traverse restrictive-mode (e.g. 0700/0000) directories such an image may have
#                     created, so the one-time recursive tag of a populated bucket does not fail.
# FOWNER and DAC_OVERRIDE are in Docker's default capability set (present unless the deployment drops
# default caps); only SYS_ADMIN must be added explicitly. Otherwise the calls fail and the node
# degrades to soft accounting.
# `find` ALSO needs CAP_DAC_OVERRIDE: the ext4 tagging does `chattr -R -p` (chattr has the caps and
# can descend) and THEN `find -type d -exec chattr +P` to set the project-inherit flag on every
# directory. The `find` process must itself traverse the subtree, so without the traversal capability
# it exits non-zero on a workload-created root-owned 0700/0000 directory — failing the apply and
# quarantining an otherwise valid bucket. It does not need SYS_ADMIN/FOWNER (the -exec'd chattr carries
# those); only the traversal bypass.
# `|| true`: tolerate a distro path change — the startup probe reports if quotas are unusable.
RUN setcap cap_sys_admin,cap_fowner,cap_dac_override+ep /usr/sbin/xfs_quota 2>/dev/null || true; \
    setcap cap_sys_admin,cap_fowner,cap_dac_override+ep /usr/sbin/setquota 2>/dev/null || true; \
    setcap cap_sys_admin,cap_fowner,cap_dac_override+ep /usr/bin/chattr 2>/dev/null || true; \
    setcap cap_dac_override+ep /usr/bin/find 2>/dev/null || true

ENV NODE_ENV=production \
    IPFS_GATEWAY='https://ipfs.io/' \
    ARWEAVE_GATEWAY='https://arweave.net/' \
    P2P_ipV4BindTcpPort=9000 \
    P2P_ipV4BindWsPort=9001 \
    P2P_ipV6BindTcpPort=9002 \
    P2P_ipV6BindWsPort=9003 \
    P2P_ipV4BindWssPort=9005 \
    HTTP_API_PORT=8000

EXPOSE 9000 9001 9002 9003 9005 8000

# Docker group membership is handled at runtime in docker-entrypoint.sh by
# inspecting the GID of /var/run/docker.sock, so it works across hosts.

WORKDIR /usr/src/app

COPY --chown=node:node --from=builder /usr/src/app/dist ./dist
COPY --chown=node:node --from=builder /usr/src/app/node_modules ./node_modules
# sitecustomize.py the node copies into service containers (src/components/c2d/serviceHfMirror.ts)
COPY --chown=node:node --from=builder /usr/src/app/hfpatch ./hfpatch
COPY --chown=node:node --from=builder /usr/src/app/package.json ./
COPY --chown=node:node --from=builder /usr/src/app/config.json ./

# `databases` holds what the node must not lose across a restart on this host:
# `databases/p2p-store`, the LevelDatastore that backs libp2p, and the SQLite files of the
# node when it uses the default database. kad-dht's reprovider refreshes this node's
# provider records from that datastore, so if it starts empty the node stops answering for
# content it still holds, and the records expire out of the network without anything
# noticing. The directory is created and
# handed to the unprivileged `node` user here, and VOLUME declares the mount point so a named
# volume or bind mount can be attached; docker-entrypoint.sh re-applies ownership at runtime
# for the bind-mount case, where the host directory arrives owned by whoever created it.
# A persistent mount here is REQUIRED, not optional - see "Persistent node data" in
# docs/dockerDeployment.md.
RUN mkdir -p databases/p2p-store c2d_storage logs \
    && chown -R node:node databases c2d_storage logs
VOLUME ["/usr/src/app/databases"]

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--import", "./dist/telemetry/otel.js", "--max-old-space-size=28784", "--trace-warnings", "--experimental-specifier-resolution=node", "dist/index.js"]
