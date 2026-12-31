import { createHash, createHmac } from 'crypto'
import http from 'http'
import https from 'https'
import { URL } from 'url'

import { CORE_LOGGER } from '../../utils/logging/common.js'

/**
 * Minimal client for the Ceph RADOS Gateway (RGW) **Admin Ops API**, used by the S3 persistent-storage
 * backend in `realBucket` mode to set a hard per-bucket size quota.
 *
 * It signs requests with AWS Signature V4 (service `s3`) using the configured RGW *admin* user keys —
 * hand-rolled on node `crypto` so the module pulls in no extra dependency (the `@smithy/*` signing
 * packages are not hoisted as direct deps). Requests go out through the same SSRF-safe http(s) agents
 * the data client uses (validating `dns.lookup`), so the admin endpoint is subject to the same
 * private-range policy.
 *
 * NOTE: the request shape follows the Ceph Admin Ops docs — quota is `PUT /{adminPath}/bucket?quota`
 * with `max-size` in BYTES (`max-size-kb` is the KiB variant) and `-1` to disable a limit. The unit
 * tests here exercise the SigV4 request shape against a local HTTP server with an injected fake; the
 * end-to-end behaviour (quota actually enforced, exact units for the deployed release) should be
 * confirmed against a real RGW before relying on it in production.
 */
export interface RgwAdminClient {
  /** Set (and enable) a hard size quota, in bytes, on one real bucket owned by `uid`. */
  setBucketQuota(bucket: string, uid: string, maxSizeBytes: number): Promise<void>
  /**
   * Verify the admin endpoint is reachable and the admin credentials authenticate, by a read-only
   * Admin Ops call (list the user's buckets). Resolves on success; rejects on a transport error or a
   * non-2xx response. Used at init so a bad admin endpoint/key/cap fails fast instead of on first use.
   */
  checkAccess(uid: string): Promise<void>
}

export interface RgwAdminClientOptions {
  /** RGW admin-ops base endpoint, already normalized with an http(s):// scheme. */
  endpoint: string
  /** URL path segment of the Admin Ops API, e.g. `'admin'`. */
  adminPath: string
  accessKeyId: string
  secretAccessKey: string
  region: string
  httpAgent: http.Agent
  httpsAgent: https.Agent
  /** Request timeout in ms (default 15000). */
  timeoutMs?: number
}

const EMPTY_PAYLOAD_SHA256 = createHash('sha256').update('').digest('hex')

function sha256hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

/** RFC 3986 encoding (encodeURIComponent plus the four characters it leaves unescaped). */
function enc(s: string): string {
  return encodeURIComponent(s).replace(
    /[!*'()]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  )
}

/**
 * Decode one already-percent-encoded path segment so it can be re-encoded exactly once. `URL.pathname`
 * keeps a configured reverse-proxy base path in encoded form (e.g. `/rgw%20api`); encoding it again
 * would double-escape it (`/rgw%2520api`) and sign/send a path the proxy never configured. A segment
 * that is not valid encoding is left as-is. The common `/rgw` case decodes to itself.
 */
function safeDecodeSegment(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** Strip the surrounding brackets from an IPv6 literal host (`[::1]` → `::1`) for `dns.lookup`. */
function stripIpv6Brackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '')
}

function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '') // YYYYMMDDTHHMMSSZ
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

export class RgwAdminHttpClient implements RgwAdminClient {
  constructor(private readonly opts: RgwAdminClientOptions) {}

  async setBucketQuota(bucket: string, uid: string, maxSizeBytes: number): Promise<void> {
    if (!bucket || !uid)
      throw new Error('RGW setBucketQuota: bucket and uid are required')
    const size = Math.floor(maxSizeBytes)
    // Reject <= 0: max-size=0 with enabled=true tells RGW to refuse every write (locks the bucket), which
    // is never the intent here. "No limit" is a separate concept (not setting a quota / max-size=-1).
    if (!Number.isFinite(size) || size <= 0) {
      throw new Error('RGW setBucketQuota: maxSizeBytes must be a positive number')
    }
    // PUT /{adminPath}/bucket?quota&bucket=..&uid=..&max-size=<bytes>&max-objects=-1&enabled=true
    // `quota` is a value-less subresource; `-1` lifts the object-count limit.
    const query: Record<string, string> = {
      bucket,
      enabled: 'true',
      'max-objects': '-1',
      'max-size': String(size),
      quota: '',
      uid
    }
    await this.send('PUT', `/${this.opts.adminPath}/bucket`, query)
  }

  async checkAccess(uid: string): Promise<void> {
    if (!uid) throw new Error('RGW checkAccess: uid is required')
    // Read-only: list the user's buckets (no stats). Requires the admin user's `buckets=read` cap.
    await this.send('GET', `/${this.opts.adminPath}/bucket`, { uid, stats: 'false' })
  }

  /**
   * Read a bucket's current quota back from RGW (bucket info `bucket_quota`): the applied `max-size` in
   * bytes and whether it is enabled. Used to verify a set took effect (and to confirm `max-size` units).
   * Returns `{ maxSizeBytes: -1, enabled: false }` when no quota is set (`-1` is RGW's "unlimited").
   */
  async getBucketQuota(
    bucket: string
  ): Promise<{ maxSizeBytes: number; enabled: boolean }> {
    if (!bucket) throw new Error('RGW getBucketQuota: bucket is required')
    const body = await this.send('GET', `/${this.opts.adminPath}/bucket`, { bucket })
    let info: any
    try {
      info = JSON.parse(body)
    } catch {
      throw new Error('RGW getBucketQuota: could not parse bucket info response')
    }
    const quota = info?.bucket_quota ?? {}
    const maxSize = typeof quota.max_size === 'number' ? quota.max_size : -1
    return { maxSizeBytes: maxSize, enabled: quota.enabled === true }
  }

  /** Sign (SigV4, empty body) and send one Admin Ops request; resolve with the body on 2xx, else throw. */
  private send(
    method: string,
    path: string,
    query: Record<string, string>
  ): Promise<string> {
    const url = new URL(this.opts.endpoint)
    const isHttps = url.protocol === 'https:'
    const { host } = url // hostname[:port] exactly as the Host header will carry it
    const region = this.opts.region || 'us-east-1'
    const { amzDate, dateStamp } = amzDates(new Date())

    // Preserve any base path in the configured endpoint (e.g. `https://gw.example/rgw`): prepend it to
    // the route path so RGW behind a reverse-proxy sub-path is reached, and so the signed canonical URI
    // matches what the server receives. A bare-origin endpoint has pathname '/', which contributes none.
    const basePath = url.pathname.replace(/\/+$/, '')
    const fullPath = basePath + path
    const canonicalUri = fullPath
      .split('/')
      .map((seg) => enc(safeDecodeSegment(seg)))
      .join('/')
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${enc(k)}=${enc(query[k])}`)
      .join('&')
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
    const canonicalHeaders =
      `host:${host}\n` +
      `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}\n` +
      `x-amz-date:${amzDate}\n`
    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      EMPTY_PAYLOAD_SHA256
    ].join('\n')

    const scope = `${dateStamp}/${region}/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256hex(canonicalRequest)
    ].join('\n')
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.opts.secretAccessKey}`, dateStamp), region), 's3'),
      'aws4_request'
    )
    const signature = createHmac('sha256', signingKey)
      .update(stringToSign, 'utf8')
      .digest('hex')
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.opts.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`

    const reqOptions: https.RequestOptions = {
      method,
      protocol: url.protocol,
      // `URL.hostname` keeps the brackets on an IPv6 literal (`[::1]`), but `dns.lookup('[::1]')`
      // fails with ENOTFOUND — the SSRF-validating lookup agent needs the bare address. The signed
      // `Host` header below still carries the bracketed `host` (hostname[:port]) unchanged.
      hostname: stripIpv6Brackets(url.hostname),
      port: url.port || undefined,
      path: `${canonicalUri}?${canonicalQuery}`,
      agent: isHttps ? this.opts.httpsAgent : this.opts.httpAgent,
      timeout: this.opts.timeoutMs ?? 15000,
      headers: {
        Host: host,
        'x-amz-date': amzDate,
        'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256,
        Authorization: authorization,
        'content-length': 0
      }
    }

    return new Promise<string>((resolve, reject) => {
      const lib = isHttps ? https : http
      // Guard every terminal path through one flag: the response can end cleanly ('end'), error, or be
      // cut short ('close' before 'end'). Without the last two, a connection dropped after partial
      // headers/body would leave this promise pending forever — hanging init() for all callers, or a
      // createNewBucket quota call that never reaches its rollback. The first terminal event wins.
      let settled = false
      // The rejected Error keeps a generic message (the raw cause can carry endpoint/request context and
      // must not reach API callers) but preserves the original error as `cause` for server-side stacks.
      const fail = (message: string, cause?: unknown): void => {
        if (settled) return
        settled = true
        reject(cause === undefined ? new Error(message) : new Error(message, { cause }))
      }
      const req = lib.request(reqOptions, (res) => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('error', (e: any) => {
          CORE_LOGGER.error(
            `RGW admin response error: ${e?.code ?? e?.name ?? 'Error'} - ${e?.message ?? ''}`
          )
          fail('RGW admin request failed', e)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          if (status >= 200 && status < 300) {
            resolve(Buffer.concat(chunks).toString('utf8'))
            return
          }
          // Do not surface the raw admin-ops body (can carry request context); log a summary only.
          CORE_LOGGER.error(
            `RGW admin operation failed (HTTP ${status})` +
              (status === 403
                ? ' — admin user likely lacks the required buckets cap or the credentials are invalid'
                : '')
          )
          reject(new Error(`RGW admin operation failed (HTTP ${status})`))
        })
        // Fires after a normal 'end' (then settled already, no-op) or when the socket is destroyed
        // mid-response — the latter is the premature-close case 'end'/'error' may not cover.
        res.on('close', () => fail('RGW admin response closed before completion'))
      })
      req.on('timeout', () => req.destroy(new Error('RGW admin request timed out')))
      req.on('error', (e: any) => {
        CORE_LOGGER.error(
          `RGW admin request error: ${e?.code ?? e?.name ?? 'Error'} - ${e?.message ?? ''}`
        )
        fail('RGW admin request failed', e)
      })
      req.end()
    })
  }
}
