# Ocean Node Networking

For other nodes (and browsers) to reach your node, it must be reachable at a stable, publicly routable address. Work through the options below in order — stop at the first one that applies to your setup.

## Option 1: Static Public IP

If your machine has a static public IP directly assigned to it (common in VPS/cloud environments), set `P2P_ANNOUNCE_ADDRESSES` to announce that address. The quickstart script does this automatically when you provide your IP or domain name.

Example for a node with public IP `1.2.3.4`, using ports 9000 (TCP) and 9001 (WebSocket/TLS):

```bash
P2P_ANNOUNCE_ADDRESSES='[
  "/ip4/1.2.3.4/tcp/9000",
  "/ip4/1.2.3.4/tcp/9001/ws",
  "/ip4/1.2.3.4/tcp/9001/tls/ws"
]'
```

The `/tls/ws` entry enables [AutoTLS](#tls-and-sni-server-name-indication) for node-to-browser communication. AutoTLS provisions a certificate and serves TLS at the transport layer on the WebSocket port, making it browser-compatible — no DNS setup required on your part.

## Option 2: Dynamic DNS (no static IP)

If your public IP changes (residential ISP, dynamic VPS), use a Dynamic DNS (DDNS) service to get a stable hostname that always resolves to your current IP.

Popular free DDNS providers: [DuckDNS](https://www.duckdns.org/), [No-IP](https://www.noip.com/), [Dynu](https://www.dynu.com/).

Once you have a hostname (e.g. `mynode.duckdns.org`), set up the DDNS client on your machine to keep it updated, then use the hostname in your announce addresses:

```bash
P2P_ANNOUNCE_ADDRESSES='[
  "/dns4/mynode.duckdns.org/tcp/9000",
  "/dns4/mynode.duckdns.org/tcp/9001/ws",
  "/dns4/mynode.duckdns.org/tcp/9001/tls/ws"
]'
```

## Option 3: Port Forwarding

If you are behind a NAT router (home network), you need to forward the P2P ports from your router to the machine running the node.

1. Find the local IP of your machine (e.g. `192.168.1.50`).
2. Log in to your router admin panel and add port forwarding rules:
   - External TCP port `9000` → `192.168.1.50:9000`
   - External TCP port `9001` → `192.168.1.50:9001`
3. Find your public IP (e.g. via `curl ifconfig.me`) or set up a DDNS hostname (see Option 2).
4. Set `P2P_ANNOUNCE_ADDRESSES` to your public IP or DDNS hostname as shown above.

If your router supports UPnP, the node can attempt to configure port forwarding automatically. Enable it with:

```bash
P2P_ENABLE_UPNP=true
```

UPnP is not reliable on all routers and should not be relied on as the sole method.

## Option 4: Circuit Relay (fallback)

If none of the above options are available (strict NAT, no port forwarding, no public IP), use a circuit relay. A relay node proxies traffic between peers, allowing your node to participate in the network without being directly reachable.

Enable the circuit relay client:

```bash
P2P_ENABLE_CIRCUIT_RELAY_CLIENT=true
P2P_CIRCUIT_RELAYS=1
```

Note: circuit relay increases latency and bandwidth usage on the relay node. It should be a last resort — a node running only via relay is a burden on the network and will have degraded performance.

Do not enable `P2P_ENABLE_CIRCUIT_RELAY_SERVER` on edge nodes; that setting is for well-connected nodes that want to help others.

---

## TLS and SNI (Server Name Indication)

AutoTLS provisions TLS certificates for your node automatically, enabling P2P node-to-browser communication. It is always active internally — no DNS or certificate setup required on your part. For it to work, you must include a `/tls/ws` entry in `P2P_ANNOUNCE_ADDRESSES`, which the quickstart script does automatically.

AutoTLS serves TLS at the transport layer on the WebSocket port, making it standard browser-compatible WSS — no separate port is needed.

Example `.env` / docker-compose entry:

```bash
P2P_ANNOUNCE_ADDRESSES='[
  "/ip4/<your-ip>/tcp/9000",
  "/ip4/<your-ip>/tcp/9001/ws",
  "/ip4/<your-ip>/tcp/9001/tls/ws"
]'
```

Or in `config.json`:

```json
{
  "p2pConfig": {
    "announceAddresses": [
      "/ip4/<your-ip>/tcp/9000",
      "/ip4/<your-ip>/tcp/9001/ws",
      "/ip4/<your-ip>/tcp/9001/tls/ws"
    ]
  }
}
```

When a TLS certificate is provisioned successfully, you will see logs like:

```
----- A TLS certificate was provisioned -----
----- TLS addresses: -----
/ip4/<your-ip>/tcp/9001/sni/...
/ip4/<your-ip>/tcp/9001/sni/...
----- End of TLS addresses -----
```

## Service TLS: the Caddy proxy

Services can serve their ports over HTTPS (see [services.md](services.md#https-endpoints-securetls)).
TLS is done by the official [Caddy](https://caddyserver.com/) image. The node starts and manages
it; you do not add it to your compose file.

- The node runs one container, `ocean-node-caddy` (`caddy:2.11.9-alpine`, host network,
  restart `always`, certificates in the `ocean-node-caddy-data` volume). It sends Caddy the
  config with `docker exec`, to Caddy's admin API on the host's `127.0.0.1:2019`.
- Only the first local (`socketPath`) Docker environment does this, with its
  `serviceOnDemand.nodeHost` as the certificate name: a public IP or a domain. With
  `localhost` or a private IP, service TLS is off and the node logs one line asking you to set
  it.
- The node sends the config when the services change, and again every minute (so a restarted
  Caddy gets it back). An environment shows `features.secureTls: true` only after Caddy
  accepted the last config. Caddy's log: `docker logs ocean-node-caddy`.
- Open the service `hostPortRange` (TCP), as for plain services: Caddy listens on the secure
  host ports.
- One ocean-node with service TLS per Docker host: Caddy binds the host's port 80 and admin port 2019. A second node finds `ocean-node-caddy` owned by the first and keeps TLS off.

### Certificate from Let's Encrypt (default)

Caddy gets and renews a Let's Encrypt certificate for `nodeHost` on its own, with the
`shortlived` profile (needed for IP certificates). **Port 80 must be free**: Let's Encrypt
checks the name with an HTTP request on port 80, and Caddy (host network) answers it.

### Nodes where a proxy already holds ports 80 and 443

If another proxy (for example Traefik) holds ports 80 and 443, it answers every certificate
check there. Caddy cannot get a certificate, and IP certificates are not possible. Caddy then
uses the Let's Encrypt certificate that the proxy already has for your domain. The proxy does
not change, and it keeps renewing the certificate.

1. Set `serviceOnDemand.nodeHost` to a domain that the proxy has a certificate for (for example
   `cp1.oncompute.ai`).
2. Set `serviceOnDemand.letsEncryptAcmePath` to the **host** path of the proxy's `acme.json` (for
   example `/home/ubuntu/ocean/letsencrypt/acme.json`). The file must be in Traefik's
   `acme.json` format. The node mounts it read-only into Caddy; the node cannot read it itself,
   because the file is owned by root with mode 600.

The node copies the certificate for `nodeHost` into Caddy, and copies it again after a renewal.
In this mode Caddy does not bind port 80.

## Verifying Connectivity

### Check how your node sees itself

```bash
curl http://localhost:8000/getP2pPeer?peerId=<your-peer-id>
```

Look at the `addresses` array in the response. Are any of those IPs/hostnames reachable from outside your network?

```json
{
  "addresses": [
    { "multiaddr": "/ip4/1.2.3.4/tcp/9000", "isCertified": false },
    { "multiaddr": "/ip4/1.2.3.4/tcp/9001/ws", "isCertified": false },
    { "multiaddr": "/ip4/1.2.3.4/tcp/9001/tls/ws", "isCertified": false }
  ]
}
```

### Check how your node is seen by the network

Ask a known public node to report back what it knows about you:

```bash
curl https://cp1.oncompute.ai/getP2pPeer?peerId=<your-peer-id>
```

If the response is empty or missing your public address, the node is not reachable from the outside.

## Indexing capability discovery (DHT)

A node with the Indexer enabled advertises, for **each chain it actually indexes**, a well-known
capability on the libp2p DHT. This lets a client (ocean.js / ocean-cli) discover **which nodes
index a given chain** without already knowing a peer, then query a discovered node for indexed
data. The advertised payload is a discovery primitive — the capability + chainId only — not
content.

This mirrors the compute-capability announce (`{"c2d":{...}}`). A chain either is or is not
indexed, so there is no bucketing: one capability string per indexed chain.

### Capability string (the contract)

The node derives a content id from a **canonical, byte-exact** string and `provide`s it on the
DHT. A client must build the *identical* string to compute the same content id — if the two ever
disagree, discovery silently returns zero providers. The string is:

```
{"indexing":{"chainId":<chainId>}}
```

- `chainId` is the EVM chain id as a **base-10 integer**, with no quotes and no leading zeros
  (e.g. `{"indexing":{"chainId":137}}`).
- Build it **field by field**, not by `JSON.stringify` of an object, so key ordering can never
  drift the bytes.
- The wrapper key `"indexing"` namespaces and implicitly versions the scheme: a future breaking
  format change becomes a new wrapper key (e.g. `"indexing_v2"`).
- A golden-vector test pins these bytes
  (`src/test/unit/p2p/indexingCapability.test.ts`); mirror it row-for-row on the client side.

The content id is `sha256(string)` wrapped as a **CIDv1 raw** — identical to `cidFromRawString`
in `src/utils/conversions.ts`.

### When a node advertises

- **On first successful crawl per chain** (not merely on chains present in `RPCS`), so a
  discovery hit implies the node reached live data for that chain.
- **Re-advertised every 4 h** by the `p2pAnnounceIndexing` cron (mirroring the C2D announce).
  Independently of this cron, kad-dht re-announces this node's own provider records from the
  persistent p2p-store on its own schedule — and it re-provides even *expired* self records — so
  a record does not simply lapse after its ~48 h validity window. See the revocation note below.
- A node **without the Indexer advertises nothing** for indexing.

### Discovering and querying nodes (client flow)

1. Build `content = {"indexing":{"chainId":<chainId>}}` with an independently written copy of the
   rule above, and compute `cid = cidFromRawString(content)`.
2. `findProviders(cid)` → a set of `{ peerId, multiaddrs }`.
3. Dial a provider and send `status` to **confirm** it still indexes that chain (the `indexer[]`
   array lists `{ chainId, network, block }`). This confirmation is required, not optional: a node
   drops its indexing record only on a **best-effort** basis. An admin stop of a specific chain
   (`stopChainIndexer`) now cancels that chain's record (`contentRouting.cancelReprovide`), but a
   full shutdown/DB-reconnect, a chain removed from config across a restart, or a chain that
   disappears while the node is offline do **not**, and kad-dht's reprovider keeps re-announcing
   this node's own records from the persistent p2p-store **indefinitely** (it re-provides even
   expired self records). So a stale "I index chain X" hit can persist until the record is
   explicitly cancelled or the p2p-store is cleared. Treat discovery as a coarse prefilter; the
   `status` round-trip is the source of truth.
4. Then `query` / `getDDO` on a confirmed node to fetch indexed data.

Over HTTP, step 2 maps to `GET /getProvidersForString/?input=<content>` (see
[API.md](API.md)).

## Storage capability discovery (DHT)

A node with [persistent storage](persistentStorage.md) configured advertises what storage it
offers on the libp2p DHT, so a client (ocean.js / ocean-cli / on-mcp) can discover **which nodes
sell or give away storage of a given size** — optionally filtered by the payment token and chain —
without already knowing a peer. This mirrors the compute (`{"c2d":{...}}`) and indexing
(`{"indexing":{...}}`) announces. The advertised payload is a discovery primitive only (size
bucket + optional token/chain); the exact price, pack id, size and access list are **not** on the
DHT — a client reads those from the discovered node's `status` (see client flow below).

### Capability strings (the contract)

The node derives a content id from a **canonical, byte-exact** string and `provide`s it on the
DHT. A client must build the *identical* string to compute the same content id — if the two ever
disagree, discovery silently returns zero providers. Three shapes exist:

```
{"storage":{"free":<bool>}}                                              # bare marker
{"storage":{"free":<bool>,"size":<GB>}}                                  # Shape A (size-only)
{"storage":{"free":<bool>,"size":<GB>,"chainId":<id>,"token":"<addr>"}}  # Shape B (+ payment)
```

Rules (all pinned by a golden-vector test, `src/test/unit/p2p/storageCapability.test.ts`; mirror
it row-for-row on the client side):

- **Field order is fixed**: `free`, then `size`, then `chainId`, then `token`. Build the string
  **field by field**, never by `JSON.stringify` of an object, so key ordering can never drift.
- `free` is `true` for free-tier storage (a free-mode node, or a `price === 0` pack) and `false`
  for a paid pack. It is a literal `true`/`false`, unquoted.
- `size` is **whole GB**, bucketed **down to the nearest power of two** (`1, 2, 4, 8, …`). A pack
  of `sizeGB = 20` announces buckets `1, 2, 4, 8, 16`; a query for any size `1..20` buckets down
  and matches. A base-10 integer, no quotes, no leading zeros.
- `chainId` is the EVM chain id as a base-10 integer; `token` is the payment-token address,
  **lower-cased** (both sides must lower-case identically). The two always appear together, and
  only alongside a `size`.
- The wrapper key `"storage"` namespaces and implicitly versions the scheme: a future breaking
  format change becomes a new wrapper key (e.g. `"storage_v2"`).

The content id is `sha256(string)` wrapped as a **CIDv1 raw** — identical to `cidFromRawString`
in `src/utils/conversions.ts`, the same as the compute/indexing announces.

### What a node advertises

- **Paid mode** (≥1 pack configured): for every pack, Shape A (`size`-only) for each size bucket up
  to `sizeGB`, **plus** Shape B (`size` + `chainId` + `token`) for each bucket — but Shape B only
  for **paid** packs. A `price === 0` (free) pack emits Shape A with `free:true` and **no** Shape B
  (there is no payment to key on).
- **Free mode** (no packs): if the node sets a per-bucket size cap
  (`PERSISTENT_STORAGE_MAX_BUCKET_SIZE`), it announces `free:true` Shape A strings up to that cap
  (in whole GB, rounded down). A node with **no cap**, or a sub-1GB cap, has no finite size to
  advertise and announces only the **bare marker** `{"storage":{"free":true}}`.
- A **pack with a non-integer / sub-1 `sizeGB`**, or one that cannot be serialized (e.g. a blank
  `feeToken`), is skipped with a one-time warning; the other packs still advertise.
- A node **without persistent storage configured advertises nothing** for storage.

### When a node advertises

- **On startup** and **re-advertised every 4 h** by the `p2pAnnounceStorage` cron (same cadence as
  the C2D/indexing announces), so provider records do not expire.
- **Immediately on an admin `pushConfig`** that changes the `persistentStorage` config, so a pack
  added, removed or re-tokened at runtime advertises (and cancels withdrawn strings) at once
  instead of waiting for the next cron tick.
- A capability that drops out of config while the node is **running** is cancelled
  (`cancelReprovide`) so it stops being reprovided. As with the indexing announce, a capability
  removed while the node is **offline** is not cancelled on restart — kad-dht keeps reproviding the
  node's own records indefinitely — so a stale hit can persist until the p2p-store is cleared.
  Treat discovery as a coarse prefilter; the `status` round-trip below is the source of truth.

### Discovering and querying nodes (client flow)

1. Build the capability string(s) with an independently written copy of the rule above, and
   compute `cid = cidFromRawString(content)`:
   - "I need 20 GB storage" → bucket `20 → 16`. The `free` flag is part of the key, so a
     `free:false` query never matches a free node (and vice versa) — pick the flag for the kind of
     node you want:
     - a **paid** search queries Shape A `{"storage":{"free":false,"size":16}}`;
     - a **free** search queries the sized key with `free:true` —
       `{"storage":{"free":true,"size":16}}` (a capped free node advertises its size this way) —
       **and** unions in the bare marker `{"storage":{"free":true}}` (an unlimited free node has no
       sized string).
   - "…and I want to pay with USDC on Base" → query Shape B with that `chainId` + lower-cased
     `token`.
2. `findProviders(cid)` → a set of `{ peerId, multiaddrs }`.
3. Dial a provider and send `status` to **confirm** the real offering: `status.persistentStorage`
   carries `enabled`, `paid`, the full `pricing` pack catalogue (paid mode), and `freeSizeGB` (free
   mode). The bucket is a coarse, lossy prefilter — verify exact size, price, token and access list
   here before trusting a match. **First check `enabled`:** a node whose storage is turned off
   reports `enabled:false` and offers nothing — a stale DHT record can still point at it, so treat
   `enabled:false` (or the absence of `enabled`) as "no offering" and stop. Only when `enabled` is
   true do the rest of the fields mean anything. `freeSizeGB` then disambiguates the two free-mode
   cases a client cannot otherwise tell apart: it is **present** (a whole-GB cap, possibly `0` for a
   sub-1GB node) when a per-bucket quota is configured, and **absent** only when the node is
   **unlimited**. So an enabled, unlimited free node (which advertises only the bare marker) is the
   one that confirms for any requested size.
4. Buy/renew a bucket on a confirmed node (see [persistentStorage.md](persistentStorage.md)).

Over HTTP, step 2 maps to `GET /getProvidersForString/?input=<content>` (see
[API.md](API.md)).

## All P2P Environment Variables

See [env.md](env.md#p2p) for the full list of P2P configuration options.
