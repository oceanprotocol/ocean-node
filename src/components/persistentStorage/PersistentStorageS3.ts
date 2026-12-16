import { createHash, randomUUID } from 'crypto'
import { IncomingMessage } from 'http'
import { PassThrough, Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator'

import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  S3Client
} from '@aws-sdk/client-s3'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { Upload } from '@aws-sdk/lib-storage'

import {
  CreateBucketResult,
  PersistentStorageFactory,
  PersistentStorageFileInfo
} from './PersistentStorageFactory.js'

import type { AccessList } from '../../@types/AccessList.js'
import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import type {
  BucketMountMode,
  DockerMountObject,
  PersistentStorageS3Options,
  PersistentStorageObject
} from '../../@types/PersistentStorage.js'
import { OceanNode } from '../../OceanNode.js'
import type { BucketRegistry, BucketRow } from '../database/BucketRegistry.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import { checkUrlHost, createSafeHttpAgents } from '../../utils/safeUrl.js'
import { getConfiguredVolumePlugin } from './volumePlugin.js'
import { RgwAdminHttpClient } from './rgwAdminClient.js'
import type { RgwAdminClient } from './rgwAdminClient.js'
import {
  DEFAULT_REAL_BUCKET_PREFIX,
  isValidRealBucketPrefix
} from './realBucketNaming.js'

function normalizeEndpoint(endpoint: string): string {
  // Only treat the value as already-schemed if it has a real http(s):// prefix (case-insensitive);
  // a scheme-less host such as `httpstore.example.com` must still get `https://` prepended.
  return /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`
}

/**
 * S3-compatible persistent-storage backend (AWS S3, Ceph RGW, MinIO, …).
 *
 * Mapping depends on `options.mode`:
 *  - `prefix` (default): every logical bucket lives inside ONE real S3 bucket (`options.bucket`), with
 *    the logical `bucketId` as a key prefix: `<objectKey>/buckets/<bucketId>/<fileName>` (the optional
 *    `objectKey` prefix is trimmed of surrounding slashes). Per-bucket size is not hard-enforced.
 *  - `realBucket` (Ceph RGW only): every logical bucket is its OWN real S3 bucket named
 *    `<realBucketPrefix><bucketId>` (default `on-ps-<uuid>`), with a hard per-bucket size quota set via
 *    the RGW Admin Ops API. Files sit at the real-bucket root (the key is the bare fileName).
 * In both modes the bucket registry (node DB) remains the source of truth for bucket ownership /
 * access lists exactly as for the localfs backend.
 *
 * Compute mounting (`getDockerMountObject` / `getDockerOutputMountObject` /
 * `getDockerBucketMountObject`) returns a `Type: 'volume'` descriptor whose driver config is an
 * on-the-fly rclone S3 remote for this bucket's key prefix; the C2D engine materialises a
 * per-job/service Docker volume from it (see `buildVolumeMount` and `compute_engine_docker.ts`).
 * Whole-bucket user mounts (buckets[]) work on S3 just as on localfs — the backend is transparent
 * to the caller.
 */
export class PersistentStorageS3 extends PersistentStorageFactory {
  private options: PersistentStorageS3Options
  private config: OceanNodeConfig
  private client: S3Client | null = null
  private initPromise: Promise<void> | null = null
  /** Key prefix inside the real S3 bucket, trimmed of surrounding slashes ('' when unset). */
  private prefix: string
  /** True when each logical bucket is its own real S3 bucket with an RGW hard quota (Ceph only). */
  private readonly realBucketMode: boolean
  private adminClient: RgwAdminClient | null = null

  constructor(node: OceanNode, buckets: BucketRegistry) {
    super(node, buckets)
    this.config = node.getConfig()
    this.options = this.config.persistentStorage.options as PersistentStorageS3Options
    this.prefix = (this.options.objectKey ?? '').replace(/^\/+|\/+$/g, '')
    this.realBucketMode = this.options.mode === 'realBucket'

    // SSRF: the endpoint is operator-supplied config, so validate it up front (fail fast at node
    // startup, like localfs validates its folder in the constructor). The runtime still routes
    // every connection through a validating dns.lookup (createSafeHttpAgents) to close DNS-rebind.
    const hostError = checkUrlHost(normalizeEndpoint(this.options.endpoint), this.config)
    if (hostError) {
      throw new Error(
        `Invalid persistent storage S3 endpoint (${hostError}). A private/loopback/LAN ` +
          `endpoint (e.g. MinIO on localhost) must be allowed via ALLOWED_PRIVATE_URL_RANGES.`
      )
    }

    if (this.realBucketMode) {
      // Defence in depth beyond the config schema: realBucket mode cannot work without admin creds
      // and the owning uid, so refuse to construct the backend rather than fail later per-request.
      if (
        !this.options.adminAccessKeyId ||
        !this.options.adminSecretAccessKey ||
        !this.options.bucketOwnerUid
      ) {
        throw new Error(
          "Persistent storage S3 mode 'realBucket' requires adminAccessKeyId, " +
            'adminSecretAccessKey and bucketOwnerUid'
        )
      }
      // Validate the admin endpoint host too (same SSRF policy); defaults to the data endpoint.
      const adminHostError = checkUrlHost(
        normalizeEndpoint(this.options.adminEndpoint ?? this.options.endpoint),
        this.config
      )
      if (adminHostError) {
        throw new Error(
          `Invalid persistent storage S3 admin endpoint (${adminHostError}). ` +
            'Allow a private/LAN endpoint via ALLOWED_PRIVATE_URL_RANGES.'
        )
      }
      // Enforce the DNS-safe real-bucket name rules (shared with the config schema). Concatenated with
      // a 36-char UUID the prefix must yield a valid bucket name (<= 63 chars, lowercase, no empty
      // label, no leading '-'/'.').
      const realPrefix = this.options.realBucketPrefix ?? DEFAULT_REAL_BUCKET_PREFIX
      if (!isValidRealBucketPrefix(realPrefix)) {
        throw new Error(
          'Persistent storage S3 realBucketPrefix must be a lowercase DNS-safe prefix (only ' +
            "[a-z0-9.-], starting alphanumeric, no '..', short enough to leave room for the 36-char id)"
        )
      }
      // Fail-open guard: realBucket mode exists to hard-cap each bucket. With no positive per-bucket
      // quota configured, createNewBucket would provision UNCAPPED buckets while canBoundRwMounts()
      // still reports true — silent unbounded growth. Refuse to construct (fail closed), the same way
      // localfs refuses a missing baseFolder. The config schema also enforces this; this is defence in
      // depth for programmatic construction.
      if (this.getPerBucketQuotaBytes() <= 0) {
        throw new Error(
          "Persistent storage S3 mode 'realBucket' requires a positive maxBucketSizeBytes " +
            '(the per-bucket hard quota); refusing to start to avoid creating uncapped buckets'
        )
      }
    }
  }

  /** The real S3 bucket an op targets: a per-logical-bucket bucket in realBucket mode, else shared. */
  private s3Bucket(bucketId: string): string {
    return this.realBucketMode ? this.realBucketName(bucketId) : this.options.bucket
  }

  /**
   * Real bucket name for a logical bucket in realBucket mode. bucketId is lowercased: validateBucket
   * accepts a UUID case-insensitively, but S3/RGW bucket names must be lowercase, so an uppercase id
   * (e.g. passed to setBucketQuota/deleteBucket) would otherwise build an invalid DNS name. createNewBucket
   * already uses a lowercase randomUUID(), so this only normalizes externally-supplied ids.
   */
  private realBucketName(bucketId: string): string {
    return (
      (this.options.realBucketPrefix ?? DEFAULT_REAL_BUCKET_PREFIX) +
      bucketId.toLowerCase()
    )
  }

  private getAdminClient(): RgwAdminClient {
    if (!this.adminClient) {
      this.adminClient = this.buildAdminClient()
    }
    return this.adminClient
  }

  /** Build the RGW Admin Ops client. Overridable in unit tests to inject a fake. */
  protected buildAdminClient(): RgwAdminClient {
    const { httpAgent, httpsAgent } = createSafeHttpAgents(
      this.config?.allowedPrivateUrlRanges
    )
    return new RgwAdminHttpClient({
      endpoint: normalizeEndpoint(this.options.adminEndpoint ?? this.options.endpoint),
      adminPath: (this.options.adminPath ?? 'admin').replace(/^\/+|\/+$/g, ''),
      accessKeyId: this.options.adminAccessKeyId as string,
      secretAccessKey: this.options.adminSecretAccessKey as string,
      region: this.options.region ?? 'us-east-1',
      httpAgent,
      httpsAgent
    })
  }

  /**
   * Map a raw S3 SDK error to a safe, handler-friendly Error. The persistent-storage handler turns
   * messages containing "not found" into 404 and "not satisfiable" into 416; everything else is a
   * 500. Raw SDK messages can leak the endpoint/bucket/key, so they are never passed through.
   */
  private static mapS3Error(e: any, fileName?: string): Error {
    const name: string | undefined = e?.name
    const status: number | undefined = e?.$metadata?.httpStatusCode
    if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
      return new Error(`File not found: ${fileName ?? ''}`.trim())
    }
    if (status === 416 || name === 'InvalidRange') {
      return new Error('Requested range not satisfiable')
    }
    // Log a non-sensitive summary (name + status only) for the operator; return a generic error.
    CORE_LOGGER.error(
      `PersistentStorageS3 operation failed: ${name ?? 'Error'}${
        status ? ` (HTTP ${status})` : ''
      }`
    )
    return new Error('Persistent storage operation failed')
  }

  async init(): Promise<void> {
    if (this.client) {
      return
    }
    if (!this.initPromise) {
      // Cache the in-flight promise so concurrent first calls share one HeadBucket; clear it on
      // failure so a later call retries instead of being stuck on a rejected promise.
      this.initPromise = this.buildClient().catch((e) => {
        this.initPromise = null
        throw e
      })
    }
    await this.initPromise
  }

  private async buildClient(): Promise<void> {
    const endpoint = normalizeEndpoint(this.options.endpoint)
    const { httpAgent, httpsAgent } = createSafeHttpAgents(
      this.config?.allowedPrivateUrlRanges
    )
    const client = new S3Client({
      endpoint,
      requestHandler: new NodeHttpHandler({ httpAgent, httpsAgent }),
      region: this.options.region ?? 'us-east-1',
      forcePathStyle: this.options.forcePathStyle ?? false,
      credentials: {
        accessKeyId: this.options.accessKeyId,
        secretAccessKey: this.options.secretAccessKey
      }
    })
    // Verify connectivity / credentials before serving requests. Map any failure to a safe error:
    // a raw SDK message can carry the endpoint/bucket and reaches callers (createNewBucket, the first
    // file op) and startup logs. init() clears the cached promise on rejection, so a later call
    // retries. In prefix mode HEAD the one shared bucket; in realBucket mode there is no shared data
    // bucket, so a lightweight ListBuckets confirms the endpoint + data credentials instead.
    try {
      if (this.realBucketMode) {
        await client.send(new ListBucketsCommand({}))
      } else {
        await client.send(new HeadBucketCommand({ Bucket: this.options.bucket }))
      }
    } catch (e: any) {
      CORE_LOGGER.error(
        `PersistentStorageS3 init failed: ${e?.name ?? 'Error'}${
          e?.$metadata?.httpStatusCode ? ` (HTTP ${e.$metadata.httpStatusCode})` : ''
        }`
      )
      throw new Error(
        'Persistent storage S3 endpoint is not reachable or the credentials are invalid'
      )
    }
    // realBucket mode: the probe above uses the DATA credentials, but every bucket create also needs the
    // ADMIN credentials (RGW Admin Ops) to set the quota. Exercise them here so a bad admin endpoint /
    // key / missing cap surfaces at startup (and at the pushConfig "validate before going live" gate),
    // not silently on the first createNewBucket. Requires the admin user to have at least the
    // `buckets=read` cap (grant `buckets=*`); it is read-only and makes no change.
    if (this.realBucketMode) {
      try {
        await this.getAdminClient().checkAccess(this.options.bucketOwnerUid as string)
      } catch (e: any) {
        CORE_LOGGER.error(
          `PersistentStorageS3 admin endpoint probe failed: ${e?.message ?? 'Error'}`
        )
        throw new Error(
          'Persistent storage S3 admin endpoint is not reachable or the admin credentials/caps ' +
            'are invalid (realBucket mode needs an RGW admin user with bucket quota caps)'
        )
      }
    }
    // Refuse to serve if options.mode no longer matches the layout the existing buckets were created
    // under: a silent mode flip on a populated node would re-route every op to the wrong bucket/key
    // (NoSuchBucket / NoSuchKey) and strand the old data. Run once, before the client is published.
    await this.verifyLayoutForMode(client)
    this.client = client
    CORE_LOGGER.info(
      `PersistentStorageS3 initialized (mode=${this.options.mode ?? 'prefix'}, ` +
        `bucket=${this.realBucketMode ? `${this.realBucketName('<id>')} per bucket` : this.options.bucket}, prefix='${this.prefix}')`
    )
  }

  private async getClient(): Promise<S3Client> {
    await this.init()
    return this.client as S3Client
  }

  /**
   * Guard against a silent `options.mode` change on a populated node. In `realBucket` mode each logical
   * bucket is its own real bucket; in `prefix` mode they share one bucket under a key prefix. If the
   * registry already holds buckets but the storage layout does not match the configured mode, every
   * subsequent op would target the wrong bucket/key (NoSuchBucket / NoSuchKey) and the existing data
   * would be orphaned. Detect the mismatch from the storage itself and refuse to start (fail closed)
   * rather than silently stranding data. Takes the client explicitly so it can run inside buildClient
   * before `this.client` is published (and be unit-tested with an injected client).
   */
  private async verifyLayoutForMode(client: S3Client): Promise<void> {
    // This guard exists to fail CLOSED. An inconclusive signal (registry unreachable, a 5xx or a
    // transport error on the probe) is NOT proof of a layout, so let it propagate: init() clears its
    // cached promise on rejection, so the next op retries instead of the client being published with a
    // wrong-layout assumption that would orphan existing data. Reading a transient failure as "no
    // existing buckets" / "no real bucket" is exactly the fail-open this is meant to prevent.
    const rows: BucketRow[] = await this.dbListAllBuckets()
    if (!rows.length) return

    if (this.realBucketMode) {
      // Expect a dedicated real bucket per logical bucket. Only an authoritative, SUCCESSFUL listing
      // that contains none of them proves the data was created under 'prefix' mode (or the real buckets
      // are gone) — switching to realBucket would orphan it, so refuse. A failed ListBuckets propagates.
      const resp = await client.send(new ListBucketsCommand({}))
      const present = new Set(
        (resp.Buckets ?? []).map((b: any) => b?.Name).filter((n: any): n is string => !!n)
      )
      const anyMatch = rows.some((r) => present.has(this.realBucketName(r.bucketId)))
      if (!anyMatch) {
        throw new Error(
          "Persistent storage S3 mode is 'realBucket' but none of the existing buckets has a " +
            'matching real bucket — they were created under a different layout. Refusing to start ' +
            'to avoid orphaning data; restore the previous options.mode or migrate the buckets.'
        )
      }
    } else {
      // prefix mode: if a per-bucket real bucket exists for an existing logical bucket, the data was
      // created under 'realBucket' mode — switching to prefix would strand it. Probe one row. Only a
      // definitive 4xx (not-found, or forbidden — a real bucket of ours would HEAD 200, not 403) proves
      // the real bucket is absent and prefix mode may proceed; a 5xx / transport error is inconclusive
      // and propagates (fail closed), so a transient blip is never read as a safe prefix layout.
      const probe = this.realBucketName(rows[0].bucketId)
      let realBucketExists = false
      try {
        await client.send(new HeadBucketCommand({ Bucket: probe }))
        realBucketExists = true
      } catch (e: any) {
        if (PersistentStorageS3.isInconclusiveProbeError(e)) throw e
        realBucketExists = false
      }
      if (realBucketExists) {
        throw new Error(
          "Persistent storage S3 mode is 'prefix' but a per-bucket real bucket exists for an " +
            "existing logical bucket — data was created under 'realBucket' mode. Refusing to start " +
            'to avoid stranding it; restore options.mode=realBucket or migrate the buckets.'
        )
      }
    }
  }

  /**
   * Whether an S3 probe error is inconclusive about a bucket's existence. A definitive client response
   * (any 4xx: `NotFound`/`NoSuchBucket` → absent, `403` → exists but not ours / no access) answers the
   * question; a 5xx or a transport error with no HTTP status does not, so the layout guard must fail
   * closed on it rather than assume absence.
   */
  private static isInconclusiveProbeError(e: any): boolean {
    const status: number | undefined = e?.$metadata?.httpStatusCode
    return !(typeof status === 'number' && status >= 400 && status < 500)
  }

  /**
   * Key prefix for a logical bucket's files. In realBucket mode each logical bucket is its own real
   * bucket, so files sit at the bucket root and the prefix is '' (keys are the bare fileName). In
   * prefix mode they share one bucket under `<objectKey>/buckets/<bucketId>/`.
   */
  private bucketPrefix(bucketId: string): string {
    if (this.realBucketMode) return ''
    return [this.prefix, 'buckets', bucketId].filter(Boolean).join('/') + '/'
  }

  /** Full object key for a file inside a logical bucket. */
  private keyFor(bucketId: string, fileName: string): string {
    return this.bucketPrefix(bucketId) + fileName
  }

  private static validateFileName(fileName: string): void {
    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      throw new Error('Invalid fileName')
    }
  }

  /** Validate the bucketId format and require it to exist in the registry. */
  private async ensureBucketExists(bucketId: string): Promise<void> {
    this.validateBucket(bucketId)
    const row = await this.dbGetBucket(bucketId)
    if (!row) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
  }

  private async headObject(
    bucketId: string,
    fileName: string
  ): Promise<{ size: number; lastModified: number }> {
    const client = await this.getClient()
    try {
      const data = await client.send(
        new HeadObjectCommand({
          Bucket: this.s3Bucket(bucketId),
          Key: this.keyFor(bucketId, fileName)
        })
      )
      return {
        size: data.ContentLength ?? 0,
        lastModified: data.LastModified ? data.LastModified.getTime() : 0
      }
    } catch (e: any) {
      throw PersistentStorageS3.mapS3Error(e, fileName)
    }
  }

  async createNewBucket(
    accessList: AccessList[],
    owner: string,
    label?: string,
    writeAccessList?: AccessList[]
  ): Promise<CreateBucketResult> {
    // Verify S3 is reachable before registering a bucket the operator cannot actually serve.
    await this.init()
    const bucketId = randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })

    // realBucket mode: provision the real bucket FIRST, then its hard quota (guaranteed > 0 by the
    // constructor/schema), then the registry row — so a logical bucket never "exists" in the DB
    // pointing at a bucket that was not created. Any failure AFTER the real bucket is created rolls it
    // back, so a failed quota call OR a failed registry write never leaks an orphan bucket (or quota).
    // prefix mode needs no per-bucket object (the key prefix is implicit).
    if (this.realBucketMode) {
      await this.createRealBucket(bucketId)
    }
    try {
      if (this.realBucketMode) {
        await this.setBucketQuota(bucketId, this.getPerBucketQuotaBytes())
      }
      // Persist the read AND write access lists, mirroring the localfs backend (bucket sharing).
      // S3 applies no kernel disk quota, so maxSizeBytes/projectId are left at their defaults.
      await super.dbUpsertBucket(
        bucketId,
        owner,
        JSON.stringify(accessList ?? []),
        JSON.stringify(writeAccessList ?? []),
        createdAt,
        finalLabel
      )
    } catch (e) {
      // Roll back the just-created real bucket so a failed quota/registry write does not leak a bucket.
      if (this.realBucketMode) {
        await this.destroyRealBucket(bucketId).catch((rollbackErr: any) => {
          // Rollback itself failed (e.g. RGW briefly unavailable): the real bucket now exists with NO
          // registry row. Do not swallow this silently — log it (generic: no endpoint/keys) so an
          // operator can reclaim the orphaned bucket and its RGW bucket slot. The original create
          // error is still thrown below.
          CORE_LOGGER.error(
            `PersistentStorageS3: failed to roll back real bucket for ${bucketId} after a failed ` +
              `create (${rollbackErr?.name ?? 'Error'}); it may be orphaned and need manual cleanup`
          )
        })
      }
      throw e
    }
    return { bucketId, owner, accessList, label: finalLabel }
  }

  /**
   * Set (and enable) a hard per-bucket size quota, in bytes. realBucket mode (Ceph RGW) only — this
   * is the seam a paid-storage layer calls with a bucket's paid sizeGB. A no-op in prefix mode (there
   * is no per-logical-bucket object to attach a quota to; only the remote's shared-bucket quota).
   */
  public async setBucketQuota(bucketId: string, maxSizeBytes: number): Promise<void> {
    if (!this.realBucketMode) return
    this.validateBucket(bucketId)
    // Reject a non-positive quota: RGW treats max-size=0 with enabled=true as "block every write", so a
    // 0 (e.g. an unconfigured/paid-size-missing caller) would silently LOCK the bucket. A caller that
    // wants "no limit" must not call this. NOTE: this seam does no owner-match or tier-bounds check — it
    // is only self-called here with the node-defined quota; a future tenant-facing route MUST enforce
    // owner-match + an upper bound at the call site before forwarding a caller-supplied size.
    if (!Number.isFinite(maxSizeBytes) || maxSizeBytes <= 0) {
      throw new Error('setBucketQuota: maxSizeBytes must be a positive number of bytes')
    }
    await this.getAdminClient().setBucketQuota(
      this.realBucketName(bucketId),
      this.options.bucketOwnerUid as string,
      maxSizeBytes
    )
  }

  /** Create the real bucket for a logical bucket; tolerate an already-owned bucket (idempotent). */
  private async createRealBucket(bucketId: string): Promise<void> {
    const client = await this.getClient()
    const Bucket = this.realBucketName(bucketId)
    try {
      await client.send(new CreateBucketCommand({ Bucket }))
      await this.applyAbortIncompleteUploadLifecycle(Bucket)
      return
    } catch (e: any) {
      // Idempotent: the bucket already exists (a retried create) — still (re)apply the lifecycle rule
      // so a bucket created before this rule existed also gets multipart-abort cleanup.
      if (e?.name === 'BucketAlreadyOwnedByYou') {
        await this.applyAbortIncompleteUploadLifecycle(Bucket)
        return
      }
      // RGW caps a user at `max_buckets` buckets (default 1000). Once hit, CreateBucket returns
      // TooManyBuckets — surface it as a clear, actionable error instead of a generic 500. The operator
      // must raise the data user's max_buckets (`radosgw-admin user modify --max-buckets`) for realBucket
      // mode, since each logical bucket consumes one real bucket.
      if (e?.name === 'TooManyBuckets') {
        CORE_LOGGER.error(
          'PersistentStorageS3 createRealBucket: RGW user bucket limit (max_buckets) reached; ' +
            'raise the data user max_buckets to support more realBucket buckets'
        )
        throw new Error(
          'Persistent storage bucket limit reached on the storage backend (RGW max_buckets)'
        )
      }
      throw PersistentStorageS3.mapS3Error(e)
    }
  }

  /**
   * Put a lifecycle rule on a real bucket that aborts incomplete multipart uploads a day after they
   * start. Large uploads use multipart (lib-storage); if one is interrupted (e.g. a node restart), its
   * parts are NOT ordinary objects — `deleteAllObjects` (ListObjectsV2) never sees them, so they linger,
   * consuming space/quota and later making `DeleteBucket` fail with `BucketNotEmpty`. RGW evaluates the
   * rule and reaps them. Best-effort: an RGW without lifecycle support must not fail bucket creation, so
   * a failure is logged (generically) and swallowed — the bucket stays usable, just without auto-reap.
   */
  private async applyAbortIncompleteUploadLifecycle(Bucket: string): Promise<void> {
    try {
      const client = await this.getClient()
      await client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: 'abort-incomplete-multipart-uploads',
                Status: 'Enabled',
                Filter: { Prefix: '' },
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }
              }
            ]
          }
        })
      )
    } catch (e: any) {
      CORE_LOGGER.warn(
        `PersistentStorageS3: could not set the abort-incomplete-multipart lifecycle rule ` +
          `(${e?.name ?? 'Error'}); interrupted multipart uploads will not be auto-reaped`
      )
    }
  }

  /** Empty and delete the real bucket for a logical bucket (realBucket mode teardown). */
  private async destroyRealBucket(bucketId: string): Promise<void> {
    const client = await this.getClient()
    const Bucket = this.realBucketName(bucketId)
    await this.deleteAllObjects(Bucket, undefined)
    try {
      await client.send(new DeleteBucketCommand({ Bucket }))
    } catch (e: any) {
      if (e?.name === 'NoSuchBucket') return
      throw PersistentStorageS3.mapS3Error(e)
    }
  }

  /** Delete every object under `prefix` (whole bucket when prefix is undefined), in 1000-key batches. */
  private async deleteAllObjects(Bucket: string, prefix?: string): Promise<void> {
    const client = await this.getClient()
    let continuationToken: string | undefined
    let failedDeletes = 0
    try {
      do {
        const listed = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken
          })
        )
        const objects = (listed.Contents ?? [])
          .map((o) => o.Key)
          .filter((k): k is string => !!k)
        if (objects.length > 0) {
          const res = await client.send(
            new DeleteObjectsCommand({
              Bucket,
              Delete: { Objects: objects.map((Key) => ({ Key })), Quiet: true }
            })
          )
          // Quiet mode returns ONLY the per-object failures; an unchecked non-empty Errors means a
          // partial delete that would later surface as an opaque BucketNotEmpty on DeleteBucket.
          failedDeletes += res.Errors?.length ?? 0
        }
        continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined
      } while (continuationToken)
    } catch (e: any) {
      // Idempotent teardown: a bucket that is already gone (a retried deleteBucket, or rollback of a
      // real bucket that was never fully created) is success, not an error. Any other failure is mapped
      // to a safe error (never leaking the raw endpoint/bucket) instead of propagating the SDK error.
      if (e?.name === 'NoSuchBucket' || e?.$metadata?.httpStatusCode === 404) return
      throw PersistentStorageS3.mapS3Error(e)
    }
    if (failedDeletes > 0) {
      // Report the partial failure as a safe, generic error (no object keys / endpoint leaked).
      CORE_LOGGER.error(
        `PersistentStorageS3 cleanup: ${failedDeletes} object(s) could not be deleted`
      )
      throw new Error('Persistent storage operation failed')
    }
  }

  /**
   * Delete a logical bucket's stored data, then its registry row. realBucket mode empties and removes
   * the dedicated real bucket (else the Ceph bucket — and its quota — would leak); prefix mode deletes
   * every object under the bucket's key prefix in the shared bucket. The registry row is removed last,
   * so a failed object/bucket deletion does not orphan the data behind a vanished row.
   */
  async deleteBucket(bucketId: string): Promise<boolean> {
    this.validateBucket(bucketId)
    // validateBucket accepts a UUID case-insensitively, but every created id is a lowercase randomUUID
    // and the real bucket name (realBucketName) is lowercased. Canonicalize once and use the SAME id
    // for both the storage teardown and the registry delete: otherwise an uppercase argument would
    // remove the (lowercased) real bucket yet leave the lowercase registry row, returning false.
    const id = bucketId.toLowerCase()
    if (this.realBucketMode) {
      await this.destroyRealBucket(id)
    } else {
      await this.deleteAllObjects(this.options.bucket, this.bucketPrefix(id))
    }
    return super.dbDeleteBucket(id)
  }

  async listFiles(
    bucketId: string,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo[]> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)

    const client = await this.getClient()
    const prefix = this.bucketPrefix(bucketId)
    const out: PersistentStorageFileInfo[] = []
    let continuationToken: string | undefined

    try {
      do {
        const resp = await client.send(
          new ListObjectsV2Command({
            Bucket: this.s3Bucket(bucketId),
            Prefix: prefix,
            // uploadFile forbids '/' in fileName, so every object sits directly under the prefix.
            Delimiter: '/',
            ContinuationToken: continuationToken
          })
        )
        for (const obj of resp.Contents ?? []) {
          if (!obj.Key || obj.Key === prefix) continue // skip a prefix/dir marker
          const name = obj.Key.substring(prefix.length)
          if (!name || name.includes('/')) continue
          out.push({
            bucketId,
            name,
            size: obj.Size ?? 0,
            lastModified: obj.LastModified ? obj.LastModified.getTime() : 0
          })
        }
        continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined
      } while (continuationToken)
    } catch (e: any) {
      throw PersistentStorageS3.mapS3Error(e)
    }

    return out
  }

  async uploadFile(
    bucketId: string,
    fileName: string,
    content: NodeJS.ReadableStream,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo> {
    await this.ensureBucketExists(bucketId)
    // upload is a WRITE: require write access (owner or write-list member), not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    PersistentStorageS3.validateFileName(fileName)

    const client = await this.getClient()
    // Count bytes as they stream through, so a post-commit HeadObject failure (the write itself
    // having succeeded) can still report an accurate size instead of failing the upload.
    let bytesUploaded = 0
    const counter = new PassThrough()
    counter.on('data', (chunk: Buffer) => {
      bytesUploaded += chunk.length
    })
    // .pipe does not forward a source error to the destination; forward it explicitly so a failed
    // source read aborts the upload (a genuine failure) rather than silently truncating the object.
    ;(content as Readable).on('error', (err) => counter.destroy(err))
    ;(content as Readable).pipe(counter)
    try {
      // Streaming multipart upload so large files are not buffered in memory. 16MB parts keep the
      // 10,000-part S3 ceiling well above common file sizes (~160GB max per object).
      const upload = new Upload({
        client,
        params: {
          Bucket: this.s3Bucket(bucketId),
          Key: this.keyFor(bucketId, fileName),
          Body: counter,
          ContentType: 'application/octet-stream'
        },
        queueSize: 4,
        partSize: 16 * 1024 * 1024,
        leavePartsOnError: false
      })
      await upload.done()
    } catch (e: any) {
      // The upload failed, possibly before it finished reading `content`. `.pipe` does not destroy
      // the source on a downstream failure. For a raw HTTP request stream, destroying it here would
      // tear down the socket before the route can send the mapped error response (the client would
      // see a connection reset instead of the 4xx/5xx), so leave that to the HTTP layer, which
      // reclaims the request once the route returns. Any other input stream is destroyed
      // deterministically to release its resource instead of leaking a half-read stream.
      if (!(content instanceof IncomingMessage) && !(content as Readable).destroyed) {
        ;(content as Readable).destroy()
      }
      throw PersistentStorageS3.mapS3Error(e, fileName)
    }

    // The upload is committed. Prefer authoritative S3 metadata, but a HEAD failure here must not
    // turn a successful write into a reported failure — fall back to the streamed byte count.
    try {
      const { size, lastModified } = await this.headObject(bucketId, fileName)
      return { bucketId, name: fileName, size, lastModified }
    } catch (e: any) {
      CORE_LOGGER.error(
        `PersistentStorageS3 uploadFile: post-upload HeadObject failed for ${fileName}; ` +
          `returning the streamed byte count`
      )
      return { bucketId, name: fileName, size: bytesUploaded, lastModified: Date.now() }
    }
  }

  async deleteFile(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<void> {
    await this.ensureBucketExists(bucketId)
    // delete is a WRITE: require write access (owner or write-list member), not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    PersistentStorageS3.validateFileName(fileName)
    // Existence check: delete is idempotent on S3, but mirror localfs's "File not found".
    await this.headObject(bucketId, fileName)

    const client = await this.getClient()
    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: this.s3Bucket(bucketId),
          Key: this.keyFor(bucketId, fileName)
        })
      )
    } catch (e: any) {
      throw PersistentStorageS3.mapS3Error(e, fileName)
    }
  }

  async getFileObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<PersistentStorageObject> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    await this.headObject(bucketId, fileName)

    const obj: PersistentStorageObject = {
      type: 'nodePersistentStorage',
      bucketId,
      fileName
    }
    return obj
  }

  /**
   * Build a Docker volume mount backed by the configured volume plugin (default
   * `rclone/docker-volume-rclone`). The driver options describe an on-the-fly rclone S3 remote
   * pointing at this logical bucket's key prefix inside the real S3 bucket. The C2D engine assigns
   * the actual per-job/service volume name (`Source`) and removes the volume on cleanup, so `Source`
   * is left empty here.
   */
  private buildVolumeMount(
    bucketId: string,
    target: string,
    readOnly: boolean
  ): DockerMountObject {
    const plugin = getConfiguredVolumePlugin(this.config)
    // rclone remote path for this logical bucket. realBucket mode: the dedicated real bucket root.
    // prefix mode: `<sharedBucket>/<objectKey>/buckets/<bucketId>`, no trailing slash.
    const remotePath = this.realBucketMode
      ? this.s3Bucket(bucketId)
      : `${this.options.bucket}/${this.bucketPrefix(bucketId).replace(/\/+$/, '')}`
    const options: Record<string, string> = {
      remote: `:s3:${remotePath}`,
      // provider 'Other' makes rclone use the explicit endpoint with path-style addressing (correct
      // for Ceph/MinIO/etc.); 'AWS' is virtual-host style for real AWS S3.
      's3-provider': this.options.forcePathStyle ? 'Other' : 'AWS',
      's3-endpoint': normalizeEndpoint(this.options.endpoint),
      's3-access-key-id': this.options.accessKeyId,
      's3-secret-access-key': this.options.secretAccessKey,
      // let the (possibly non-root) job process read the FUSE mount
      'allow-other': 'true',
      // 'minimal' for both inputs and outputs: read-only and write-only files are streamed straight
      // to/from S3 (no local cache), so output writes hit the S3 quota live and cannot fill host
      // disk with never-uploaded data. Only a file opened read+write falls back to the on-disk
      // cache — the C2D engine caps that per job via `vfs-cache-max-size` (from the disk quota).
      'vfs-cache-mode': 'minimal',
      // Write-back delay for the read+write files that fall back to the VFS cache (write-only files
      // already stream straight through in 'minimal' mode). For a WRITABLE output mount use 0s —
      // synchronous flush on close — so a just-closed file is never still buffered in the plugin's
      // VFS cache when the job/service ends and removePersistentStorageVolumes tears the volume down,
      // which would silently drop those not-yet-uploaded bytes. Read-only input mounts never write
      // back, so the value is immaterial there; keep the small coalescing delay.
      'vfs-write-back': readOnly ? '5s' : '0s',
      // evict a cached object this long after last use, to release disk
      'vfs-cache-max-age': '1h'
    }
    if (this.options.region) options['s3-region'] = this.options.region
    // Operator fallback cap for the read+write cache when there is no disk reservation to size it
    // from (e.g. a service with no disk resource). The engine overrides this with the per-job quota
    // whenever one exists, so the consumer's reservation always wins.
    if (!readOnly && this.options.vfsCacheMaxSize) {
      options['vfs-cache-max-size'] = this.options.vfsCacheMaxSize
    }

    return {
      Type: 'volume',
      Source: '',
      Target: target,
      ReadOnly: readOnly,
      VolumeOptions: { DriverConfig: { Name: plugin, Options: options } }
    }
  }

  async getDockerMountObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    // Fail early if the requested input file is missing (the whole bucket prefix is mounted, so the
    // file resolves at <target>/<fileName> inside the container — same path as the localfs backend).
    await this.headObject(bucketId, fileName)
    return this.buildVolumeMount(bucketId, `/data/persistentStorage/${bucketId}`, true)
  }

  async getDockerOutputMountObject(
    bucketId: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    // the output bucket is mounted READ-WRITE: require write access, not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    return this.buildVolumeMount(bucketId, '/data/outputs', false)
  }

  // Whole-bucket user mount (buckets[]). A persistent-storage bucket behaves identically whether the
  // node's backend is localfs or s3 (the backend is operator config the user cannot see), so this
  // mirrors the localfs method: mode-aware ACL, then the whole bucket prefix mounted at the fixed
  // convention target `/data/persistentStorage/<bucketId>` (files resolve at <target>/<fileName>, the
  // same path localfs produces). The compute engine materialises the returned volume descriptor into a
  // per-job rclone volume and, for an rw mount, caps its VFS cache from the job disk quota — so host
  // disk is bounded without a kernel quota (see canBoundRwMounts / materializePersistentStorageMount).
  async getDockerBucketMountObject(
    bucketId: string,
    consumerAddress: string,
    mode: BucketMountMode
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    // rw mount requires write access; ro requires read access (assert enforces the split).
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, mode)
    return this.buildVolumeMount(
      bucketId,
      `/data/persistentStorage/${bucketId}`,
      mode !== 'rw'
    )
  }

  // S3 bounds an rw whole-bucket mount without a kernel quota: write-only files stream straight to
  // the remote and the read+write VFS cache is capped from the job disk quota
  // (materializePersistentStorageMount sets vfs-cache-max-size), so host disk cannot fill. The logical
  // bucket size is bounded by the backing store's quota: in `prefix` mode by the shared bucket's remote
  // quota (a global cap), and in `realBucket` mode by the per-bucket hard quota the node itself sets via
  // the RGW Admin Ops API at create time (guaranteed > 0 by the constructor/schema).
  public canBoundRwMounts(): boolean {
    return true
  }

  async getFileChecksum(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<string> {
    await this.ensureBucketExists(bucketId)
    // checksum can be obtained without consumerAddress, but if provided it is validated.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    PersistentStorageS3.validateFileName(fileName)

    const stream = await this.openObjectStream(bucketId, fileName)
    const hash = createHash('sha256')
    await pipeline(stream, hash)
    return hash.digest('hex')
  }

  async getFileInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<{ size: number; lastModified: number }> {
    await this.ensureBucketExists(bucketId)
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    PersistentStorageS3.validateFileName(fileName)
    return this.headObject(bucketId, fileName)
  }

  async getReadableStream(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<NodeJS.ReadableStream> {
    await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)

    // offset maps directly to a Range request; a missing file (NoSuchKey) and an out-of-range
    // offset (InvalidRange → "not satisfiable") are mapped by openObjectStream, satisfying the
    // base-class contract without extra HEAD round-trips.
    return this.openObjectStream(bucketId, fileName, offset)
  }

  /** Open a GetObject body as a readable stream, with an optional byte offset (Range). */
  private async openObjectStream(
    bucketId: string,
    fileName: string,
    offset: number = 0
  ): Promise<Readable> {
    const client = await this.getClient()
    try {
      const resp = await client.send(
        new GetObjectCommand({
          Bucket: this.s3Bucket(bucketId),
          Key: this.keyFor(bucketId, fileName),
          // Only pass Range for a real partial read; a 0 offset is the default full stream.
          Range: offset > 0 ? `bytes=${offset}-` : undefined
        })
      )
      if (!resp.Body) {
        throw new Error('S3 GetObject returned no body')
      }
      return resp.Body as Readable
    } catch (e: any) {
      if (e instanceof Error && e.message === 'S3 GetObject returned no body') {
        throw e
      }
      throw PersistentStorageS3.mapS3Error(e, fileName)
    }
  }
}
