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
  BucketIdConflictError,
  CreateBucketResult,
  PersistentStorageFactory,
  PersistentStorageFileInfo,
  PersistentStorageQuotaExceededError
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

// Bytes per paid GB tier when deriving a realBucket's hard RGW quota from its `sizeGB`. GiB (1024^3),
// matching the localfs kernel-quota basis so the same pack size means the same cap on either backend.
const BYTES_PER_GB = 1024 * 1024 * 1024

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
  // realBucket buckets whose required RGW hard quota could NOT be (re)applied — e.g. a crash left the
  // real bucket created but uncapped and the startup reconcile could not restore the cap. Writes to a
  // quarantined bucket are REFUSED (uploadFile) until the cap is applied, and getQuarantinedBuckets()
  // surfaces it so a running rw mount of it is stopped (C10). Cleared only on a successful apply.
  private quotaReconcileFailed: Set<string> = new Set()

  constructor(
    node: OceanNode,
    buckets: BucketRegistry,
    configOverride?: OceanNodeConfig
  ) {
    super(node, buckets, configOverride)
    // Snapshot the config at construction (default: the live config). A `configOverride` lets
    // pushConfig build this backend against the CANDIDATE config to validate init() (endpoint /
    // credentials / bucket / layout) before the candidate is published — init() reads only this
    // snapshot (this.options + this.config.allowedPrivateUrlRanges), never the live config.
    this.config = configOverride ?? node.getConfig()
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
      // Read the quota from THIS snapshot (`this.config`), not the inherited getPerBucketQuotaBytes()
      // which reads the LIVE config: when pushConfig builds this backend from a candidate config to
      // validate it pre-commit, the guard must judge the CANDIDATE's quota, not whatever the live
      // config happens to be (else a valid realBucket candidate is wrongly rejected when live quota is
      // 0/absent, or vice-versa). For normal live construction this.config === node.getConfig().
      const snapshotQuota = (
        this.config.persistentStorage as { maxBucketSizeBytes?: number } | undefined
      )?.maxBucketSizeBytes
      if (!(typeof snapshotQuota === 'number' && snapshotQuota > 0)) {
        throw new Error(
          "Persistent storage S3 mode 'realBucket' requires a positive maxBucketSizeBytes " +
            '(the per-bucket hard quota); refusing to start to avoid creating uncapped buckets'
        )
      }
    }
  }

  /**
   * A fresh, globally-unique real bucket name for a NEW realBucket-mode bucket: the configured prefix +
   * a random UUID that is INDEPENDENT of the logical bucket id. This is the cross-node namespace
   * isolation: because the real name is random (not derived from the id) and stored in the bucket's
   * registry row, two nodes that share an RGW data user + prefix can never address the SAME real bucket
   * for one logical id — even a caller-supplied (idempotency-key) id. The prefix is schema-validated to
   * leave room for the 36-char id within S3's 63-char DNS-safe limit, and randomUUID() is lowercase.
   */
  private newRealBucketName(): string {
    return (this.options.realBucketPrefix ?? DEFAULT_REAL_BUCKET_PREFIX) + randomUUID()
  }

  /**
   * Legacy real bucket name (prefix + lowercased logical id). realBucket rows created before random
   * names store exactly this in their marker, so it is used ONLY as a fallback when a row's marker is
   * somehow absent. New buckets use {@link newRealBucketName} and the stored marker is authoritative.
   */
  private legacyRealBucketName(bucketId: string): string {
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
    await this.verifyLayoutForMode()
    this.client = client
    CORE_LOGGER.info(
      `PersistentStorageS3 initialized (mode=${this.options.mode ?? 'prefix'}, ` +
        `bucket=${this.realBucketMode ? `${this.options.realBucketPrefix ?? DEFAULT_REAL_BUCKET_PREFIX}<random> per bucket` : this.options.bucket}, prefix='${this.prefix}')`
    )
  }

  private async getClient(): Promise<S3Client> {
    await this.init()
    return this.client as S3Client
  }

  /**
   * Guard against a silent `options.mode` (or `realBucketPrefix`) change on a populated node. In
   * `realBucket` mode each logical bucket is its own real bucket; in `prefix` mode they share one bucket
   * under a key prefix. If the registry already holds buckets but the storage layout does not match the
   * configured mode/prefix, every subsequent op would target the wrong bucket/key (NoSuchBucket /
   * NoSuchKey) and the existing data would be orphaned. Checked authoritatively from the persisted
   * per-bucket layout marker (`row.realBucketName`), so it refuses to start (fail closed) rather than
   * silently stranding data. Runs before `this.client` is published.
   */
  private async verifyLayoutForMode(): Promise<void> {
    // Authoritative, registry-only check against the persisted layout marker (row.realBucketName)
    // recorded at create time — no S3 probe, so it checks EVERY row (not just the first), needs no
    // ListBuckets permission, and is immune to a transient 5xx or a later realBucketPrefix change
    // mis-deriving a name. A registry read failure propagates (fail closed): init() clears its cached
    // promise on rejection, so the next op retries rather than serving on a wrong-layout assumption.
    //
    // The marker is the ground truth for the layout a bucket was created under: a non-null value means
    // 'realBucket' (and names the exact real bucket); null/undefined means 'prefix' (or a pre-marker
    // row — realBucket mode never shipped without the marker, so an absent marker is always prefix
    // data). Each existing row must match the configured MODE. The real bucket name is read from the
    // marker (not derived), so a later realBucketPrefix change does not strand existing buckets — it
    // only affects the random name of NEW buckets — and there is nothing to cross-check the marker
    // against here.
    const rows: BucketRow[] = await this.dbListAllBuckets()
    for (const row of rows) {
      const marker = row.realBucketName ?? null
      if (this.realBucketMode) {
        if (!marker) {
          throw new Error(
            "Persistent storage S3 mode is 'realBucket' but bucket " +
              `${row.bucketId} was created under 'prefix' mode (no real bucket). Refusing to start ` +
              'to avoid orphaning data; restore the previous options.mode or migrate the buckets.'
          )
        }
      } else if (marker) {
        throw new Error(
          "Persistent storage S3 mode is 'prefix' but bucket " +
            `${row.bucketId} was created under 'realBucket' mode (real bucket '${marker}'). Refusing ` +
            'to start to avoid stranding it; restore options.mode=realBucket or migrate the buckets.'
        )
      }
    }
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

  /**
   * Validate the bucketId format, require it to exist in the registry, and return the real S3 bucket
   * backing it: in realBucket mode the per-bucket real bucket read from the authoritative marker
   * (row.realBucketName), in prefix mode the one shared bucket. Reading the marker (not deriving from
   * the id) is what keeps two nodes sharing an RGW user+prefix from ever addressing the same real
   * bucket for one id. Every op resolves the bucket this way, so there is one registry read per op.
   */
  private async ensureBucketExists(bucketId: string): Promise<string> {
    this.validateBucket(bucketId)
    const row = await this.dbGetBucket(bucketId)
    if (!row) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
    if (!this.realBucketMode) return this.options.bucket
    return row.realBucketName ?? this.legacyRealBucketName(bucketId)
  }

  private async headObject(
    s3Bucket: string,
    bucketId: string,
    fileName: string
  ): Promise<{ size: number; lastModified: number }> {
    const client = await this.getClient()
    try {
      const data = await client.send(
        new HeadObjectCommand({
          Bucket: s3Bucket,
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
    writeAccessList?: AccessList[],
    sizeGB?: number | null,
    providedBucketId?: string
  ): Promise<CreateBucketResult> {
    // Verify S3 is reachable before registering a bucket the operator cannot actually serve.
    await this.init()
    // Caller-chosen id (idempotent create) must still be a valid UUIDv4 (it names the real bucket).
    if (providedBucketId !== undefined) this.validateBucket(providedBucketId)
    const bucketId = providedBucketId ?? randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })
    // The real bucket name is a FRESH random name (not derived from the logical id), so two nodes that
    // share an RGW data user + prefix can never pick the same real bucket for one logical id. It is
    // persisted as the authoritative marker and read back for every op.
    const realBucket = this.realBucketMode ? this.newRealBucketName() : null

    // RESERVE the id in the registry FIRST (conflict-safe insert), BEFORE provisioning or re-quota-ing
    // any real bucket — so a colliding id is rejected before we touch an existing tenant's bucket. The
    // insert is NOT an ACL-overwriting upsert: it never rewrites another tenant's row. realBucket is
    // recorded now as the persisted layout marker; sizeGB is the paid-bucket billing basis. maxSizeBytes
    // / projectId stay null (S3 applies no kernel disk quota).
    const inserted = await super.dbInsertBucketIfAbsent(
      bucketId,
      owner,
      JSON.stringify(accessList ?? []),
      JSON.stringify(writeAccessList ?? []),
      createdAt,
      finalLabel,
      null,
      null,
      realBucket,
      sizeGB ?? null
    )
    if (!inserted) throw new BucketIdConflictError(bucketId)

    // Only AFTER the id is reserved do we provision the real bucket + its hard quota (realBucket mode).
    // On ANY failure here, roll back BOTH the real bucket and the registry row — each created
    // exclusively by THIS request (the row was just inserted; the id was absent, so no other tenant owns
    // it). prefix mode needs no per-bucket object, so there is nothing to provision or roll back.
    if (this.realBucketMode) {
      const realBucketName = realBucket as string
      let realBucketCreated = false
      try {
        realBucketCreated = await this.createRealBucket(realBucketName)
        if (!realBucketCreated) {
          // The randomly-named real bucket already exists — astronomically unlikely for a fresh UUID, so
          // it means a name clash we cannot prove is ours (e.g. a pre-existing/foreign bucket). NOT ours
          // to reuse: adopting it would expose its objects under a new owner, and destroying it on a
          // later failure would delete data this request never created. Reject; roll back the reservation
          // row and leave the pre-existing real bucket untouched for manual reconciliation.
          CORE_LOGGER.error(
            `PersistentStorageS3: real bucket ${realBucketName} for ${bucketId} already exists ` +
              `(random-name clash) — refusing to reuse it; manual reconciliation needed`
          )
          throw new BucketIdConflictError(bucketId)
        }
        // Hard per-bucket quota: the paid pack size when given (paid mode), else the node-wide
        // per-bucket quota (free mode). Both are guaranteed > 0 (schema/constructor), so the
        // positive-only setBucketQuotaByName never locks the bucket.
        const quotaBytes =
          sizeGB != null && sizeGB > 0
            ? sizeGB * BYTES_PER_GB
            : this.getPerBucketQuotaBytes()
        await this.setBucketQuotaByName(realBucketName, quotaBytes)
      } catch (e) {
        // Roll back ONLY a real bucket THIS request created (realBucketCreated === true). A pre-existing
        // real bucket is never destroyed — it is not ours, so deleting it would erase another/earlier
        // tenant's objects. The reservation row we inserted is always dropped so a failed provision
        // leaves no half-created bucket.
        if (realBucketCreated) {
          await this.destroyRealBucket(realBucketName).catch((rollbackErr: any) => {
            // Rollback itself failed (e.g. RGW briefly unavailable): the real bucket may exist without a
            // registry row (that row is deleted next). Log it (generic: no endpoint/keys) so an operator
            // can reclaim the orphaned bucket and its RGW bucket slot. The original error is rethrown.
            CORE_LOGGER.error(
              `PersistentStorageS3: failed to roll back real bucket ${realBucketName} for ${bucketId} ` +
                `after a failed create (${rollbackErr?.name ?? 'Error'}); it may be orphaned and need manual cleanup`
            )
          })
        }
        // Drop the reservation row we inserted so a failed provision leaves no half-created bucket.
        await this.dbDeleteBucket(bucketId).catch(() => {})
        throw e
      }
    }
    return {
      bucketId,
      owner,
      accessList,
      writeAccessList: writeAccessList ?? [],
      label: finalLabel,
      sizeGB: sizeGB ?? null,
      expiresAt: null
    }
  }

  /**
   * Set (and enable) a hard per-bucket size quota, in bytes. realBucket mode (Ceph RGW) only — this
   * is the seam a paid-storage layer calls with a bucket's paid sizeGB. A no-op in prefix mode (there
   * is no per-logical-bucket object to attach a quota to; only the remote's shared-bucket quota).
   */
  public async setBucketQuota(bucketId: string, maxSizeBytes: number): Promise<void> {
    if (!this.realBucketMode) return
    this.validateBucket(bucketId)
    // Resolve the real bucket from the authoritative marker (not derived from the id), then apply.
    const row = await this.dbGetBucket(bucketId)
    if (!row) throw new Error(`Bucket not found: ${bucketId}`)
    await this.setBucketQuotaByName(
      row.realBucketName ?? this.legacyRealBucketName(bucketId),
      maxSizeBytes
    )
    // The cap was applied successfully for THIS bucket: lift any quarantine from a prior failed apply
    // (e.g. a transient reconcile failure). A paid upgrade must restore writability immediately — not
    // leave a now-capped, paid bucket upload-blocked until the next reconcile or a restart. Only reached
    // when setBucketQuotaByName resolved; a failed apply throws above and the quarantine is kept.
    this.quotaReconcileFailed.delete(bucketId)
  }

  /** Apply the hard quota to an already-resolved real bucket name (the self-call seam at create/upgrade
   *  time, where the name is known without a second registry read). */
  private async setBucketQuotaByName(
    realBucket: string,
    maxSizeBytes: number
  ): Promise<void> {
    if (!this.realBucketMode) return
    // Reject a non-positive quota: RGW treats max-size=0 with enabled=true as "block every write", so a
    // 0 (e.g. an unconfigured/paid-size-missing caller) would silently LOCK the bucket. A caller that
    // wants "no limit" must not call this. NOTE: this seam does no owner-match or tier-bounds check — it
    // is only self-called with the node-defined quota; a future tenant-facing route MUST enforce
    // owner-match + an upper bound at the call site before forwarding a caller-supplied size.
    if (!Number.isFinite(maxSizeBytes) || maxSizeBytes <= 0) {
      throw new Error('setBucketQuota: maxSizeBytes must be a positive number of bytes')
    }
    await this.getAdminClient().setBucketQuota(
      realBucket,
      this.options.bucketOwnerUid as string,
      maxSizeBytes
    )
  }

  /**
   * Re-apply every bucket's hard RGW quota at startup (realBucket mode only) from its recorded size —
   * the paid `sizeGB` when set, else the node-wide per-bucket quota. This self-heals a bucket whose
   * quota apply did not stick at create/upgrade (e.g. a transient RGW failure): without it the bucket
   * would stay at the old cap until the next successful `setBucketQuota`. Best-effort and idempotent:
   * a per-bucket failure is logged and skipped so one bad bucket never aborts startup. No-op in prefix
   * mode (no per-logical-bucket object to cap) and for non-realBucket/foreign rows.
   */
  // realBucket buckets whose required hard quota could not be applied — surfaced so the running-time
  // policy check (C10) stops an rw mount of a now-uncapped bucket, mirroring localfs.
  public getQuarantinedBuckets(): string[] {
    return [...this.quotaReconcileFailed]
  }

  public async reconcileQuotas(): Promise<void> {
    if (!this.realBucketMode) return
    let rows: BucketRow[]
    try {
      rows = await this.dbListAllBuckets()
    } catch (e: any) {
      // realBucket mode caps EVERY bucket via the RGW hard quota; if we cannot even enumerate the
      // buckets we cannot prove any of them is capped. FAIL CLOSED (throw) so the startup / reload
      // caller refuses rather than running with possibly-uncapped PAID buckets. Mirrors the localfs
      // reconcile. (Per-bucket apply failures below are non-fatal: they quarantine that one bucket.)
      throw new Error(
        `PersistentStorageS3 realBucket quota reconcile: cannot list buckets: ${e?.message ?? e}`
      )
    }
    const nodeWide = this.getPerBucketQuotaBytes()
    let applied = 0
    let failed = 0
    for (const row of rows) {
      // Only buckets created on THIS node under realBucket mode carry a real bucket to cap
      // (verifyLayoutForMode already refused startup on a mode mismatch, so a null marker is prefix data).
      if (!row.realBucketName) continue
      const bytes =
        typeof row.sizeGB === 'number' && row.sizeGB > 0
          ? row.sizeGB * BYTES_PER_GB
          : nodeWide
      if (!(bytes > 0)) continue
      try {
        await this.setBucketQuotaByName(row.realBucketName, bytes)
        applied++
        // Cap restored — lift any quarantine from a prior failed apply so writes resume.
        this.quotaReconcileFailed.delete(row.bucketId)
      } catch (e: any) {
        failed++
        // QUARANTINE: the real bucket exists but its required hard cap could not be (re)applied
        // (e.g. a crash left it created-but-uncapped and this restart could not restore the quota).
        // Refuse writes to it until the cap is applied, rather than leaving an uncapped bucket
        // available — see uploadFile / getQuarantinedBuckets. Cleared on a later successful apply.
        this.quotaReconcileFailed.add(row.bucketId)
        CORE_LOGGER.error(
          `PersistentStorageS3 realBucket quota reconcile: bucket ${row.bucketId} re-apply failed (${e?.name ?? 'Error'}); quarantined (writes refused until capped)`
        )
      }
    }
    CORE_LOGGER.info(
      `PersistentStorageS3 realBucket quota reconcile: re-applied ${applied} quota(s)` +
        (failed ? `, ${failed} failed` : '')
    )
  }

  /**
   * Create the given real bucket. Returns true ONLY when this call exclusively created it, false when a
   * real bucket of that name already exists (owned by us or someone else). The caller uses that to
   * decide reuse + rollback: a pre-existing real bucket must not be adopted (it could expose its objects
   * under a new owner), and only a bucket this request confirmed it created may be destroyed on a later
   * failure. The name is a fresh random UUID (newRealBucketName), so an "already exists" here is either a
   * near-impossible UUID clash or a foreign bucket — both rejected rather than adopted.
   *
   * Exclusivity cannot be inferred from CreateBucket alone: S3/Ceph RGW PUT Bucket is IDEMPOTENT for an
   * already-owned bucket — Ceph returns 200 (not an error), so a successful CreateBucket is NOT proof we
   * created it. So probe with HeadBucket first and create only when the name is confirmed ABSENT
   * (404/NotFound). Any other outcome — it exists (200) or is owned by another user (403) — means it is
   * not ours to create. The random name (not derived from the logical id) is the cross-node namespace
   * isolation: two nodes sharing an RGW user+prefix generate different real names for one logical id, so
   * the HeadBucket→CreateBucket window cannot make them converge on the same real bucket.
   */
  private async createRealBucket(Bucket: string): Promise<boolean> {
    const client = await this.getClient()
    try {
      await client.send(new HeadBucketCommand({ Bucket }))
      // HeadBucket succeeded => the real bucket already exists. Not ours to create or adopt.
      return false
    } catch (e: any) {
      const status = e?.$metadata?.httpStatusCode
      const name = e?.name
      if (status === 403 || name === 'Forbidden' || name === 'AccessDenied') {
        // Exists under another owner — never adopt it.
        return false
      }
      if (!(status === 404 || name === 'NotFound' || name === 'NoSuchBucket')) {
        // Not a clean "absent" (a transient/unknown error): do NOT guess it is free to create. Surface a
        // safe error so the caller aborts + retries rather than racing onto a possibly-existing bucket.
        throw PersistentStorageS3.mapS3Error(e)
      }
      // 404 => confirmed absent; fall through and create it exclusively.
    }
    try {
      await client.send(new CreateBucketCommand({ Bucket }))
      await this.applyAbortIncompleteUploadLifecycle(Bucket)
      return true
    } catch (e: any) {
      // A concurrent creator won the race between the HeadBucket probe and here. RGW may throw
      // BucketAlreadyOwnedByYou in that case — treat it as "not ours" so the caller rejects it rather
      // than adopting/quota-ing/deleting a bucket this request did not exclusively create.
      if (e?.name === 'BucketAlreadyOwnedByYou') {
        return false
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

  /** Empty and delete the given real bucket (realBucket mode teardown). Takes the resolved real bucket
   *  name — the caller reads it from the marker (or holds it from a just-created bucket). */
  private async destroyRealBucket(Bucket: string): Promise<void> {
    const client = await this.getClient()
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
    // validateBucket accepts a UUID case-insensitively; canonicalize to lowercase and use the SAME id
    // for both the storage teardown and the registry delete, so an uppercase argument cannot remove the
    // storage yet leave the lowercase registry row (returning false).
    const id = bucketId.toLowerCase()
    if (this.realBucketMode) {
      // Resolve the real bucket from the authoritative marker (random name, not derived) so teardown
      // targets the exact bucket this row owns; fall back to the legacy derived name for a pre-random
      // row, or when the row is already gone (idempotent NoSuchBucket teardown).
      const row = await this.dbGetBucket(id)
      await this.destroyRealBucket(row?.realBucketName ?? this.legacyRealBucketName(id))
    } else {
      await this.deleteAllObjects(this.options.bucket, this.bucketPrefix(id))
    }
    return super.dbDeleteBucket(id)
  }

  async listFiles(
    bucketId: string,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo[]> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)

    const client = await this.getClient()
    const prefix = this.bucketPrefix(bucketId)
    const out: PersistentStorageFileInfo[] = []
    let continuationToken: string | undefined

    try {
      do {
        const resp = await client.send(
          new ListObjectsV2Command({
            Bucket: s3Bucket,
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
    const s3Bucket = await this.ensureBucketExists(bucketId)
    // upload is a WRITE: require write access (owner or write-list member), not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    PersistentStorageS3.validateFileName(fileName)
    // Refuse writes to a QUARANTINED realBucket: its required RGW hard cap could not be (re)applied
    // (e.g. a crash left it created-but-uncapped and reconcile could not restore it). Allowing the
    // upload would store bytes with no remote size cap. The quarantine clears on a later successful
    // quota apply (reconcileQuotas); operators can re-run reconcile once RGW admin access is restored.
    if (this.realBucketMode && this.quotaReconcileFailed.has(bucketId)) {
      throw new PersistentStorageQuotaExceededError(
        `Bucket ${bucketId} is quarantined: its per-bucket disk quota could not be applied; ` +
          `refusing the upload until the cap is restored`
      )
    }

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
          Bucket: s3Bucket,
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
      const { size, lastModified } = await this.headObject(s3Bucket, bucketId, fileName)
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
    const s3Bucket = await this.ensureBucketExists(bucketId)
    // delete is a WRITE: require write access (owner or write-list member), not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    PersistentStorageS3.validateFileName(fileName)
    // Existence check: delete is idempotent on S3, but mirror localfs's "File not found".
    await this.headObject(s3Bucket, bucketId, fileName)

    const client = await this.getClient()
    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: s3Bucket,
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
    const s3Bucket = await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    await this.headObject(s3Bucket, bucketId, fileName)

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
    s3Bucket: string,
    bucketId: string,
    target: string,
    readOnly: boolean
  ): DockerMountObject {
    const plugin = getConfiguredVolumePlugin(this.config)
    // rclone remote path for this logical bucket. realBucket mode: the dedicated real bucket root (the
    // resolved real bucket name). prefix mode: `<sharedBucket>/<objectKey>/buckets/<bucketId>`, no
    // trailing slash.
    const remotePath = this.realBucketMode
      ? s3Bucket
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
    const s3Bucket = await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    // Fail early if the requested input file is missing (the whole bucket prefix is mounted, so the
    // file resolves at <target>/<fileName> inside the container — same path as the localfs backend).
    await this.headObject(s3Bucket, bucketId, fileName)
    return this.buildVolumeMount(
      s3Bucket,
      bucketId,
      `/data/persistentStorage/${bucketId}`,
      true
    )
  }

  async getDockerOutputMountObject(
    bucketId: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    // the output bucket is mounted READ-WRITE: require write access, not just read access.
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, 'rw')
    return this.buildVolumeMount(s3Bucket, bucketId, '/data/outputs', false)
  }

  // Whole-bucket user mount (buckets[]). A persistent-storage bucket behaves identically whether the
  // node's backend is localfs or s3 (the backend is operator config the user cannot see), so this
  // mirrors the localfs method: mode-aware ACL, then the whole bucket prefix mounted at the fixed
  // convention target `/data/persistentStorage/<bucketId>` (files resolve at <target>/<fileName>, the
  // same path localfs produces). The compute engine materialises the returned volume descriptor into a
  // per-job rclone volume and, for an rw mount, sets `vfs-cache-max-size` from the job disk quota —
  // a SOFT target on the plugin's steady-state cache, not a hard host-disk bound (see canBoundRwMounts).
  async getDockerBucketMountObject(
    bucketId: string,
    consumerAddress: string,
    mode: BucketMountMode
  ): Promise<DockerMountObject> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    // rw mount requires write access; ro requires read access (assert enforces the split).
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId, mode)
    return this.buildVolumeMount(
      s3Bucket,
      bucketId,
      `/data/persistentStorage/${bucketId}`,
      mode !== 'rw'
    )
  }

  // S3 admits an rw whole-bucket mount without a kernel quota: writes stream to the remote and the
  // read+write VFS cache gets `vfs-cache-max-size` set from the job disk quota
  // (materializePersistentStorageMount).
  //
  // CAVEAT (host-side cache is a SOFT bound): `vfs-cache-max-size` is a target rclone enforces by
  // periodically evicting CLOSED, CLEAN cache items. It cannot reclaim a file the workload holds
  // OPEN read-write, nor DIRTY (not-yet-uploaded) data, so a writable mount can transiently grow the
  // plugin's VFS cache past the reservation. Those bytes live in the rclone PLUGIN container —
  // outside the job's disk accounting — and need not have reached the remote quota yet. By design we
  // treat this as a soft bound and leave HARD isolation of the plugin cache (its own disk-quota'd /
  // isolated filesystem) to the operator's volume-plugin deployment, rather than rejecting rw mounts.
  // The logical bucket SIZE is still bounded by the backing store's quota: in `prefix` mode by the
  // shared bucket's remote quota (a global cap), and in `realBucket` mode by the per-bucket hard quota
  // the node sets via the RGW Admin Ops API at create time (guaranteed > 0 by the constructor/schema).
  public canBoundRwMounts(): boolean {
    return true
  }

  async getFileChecksum(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<string> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    // checksum can be obtained without consumerAddress, but if provided it is validated.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    PersistentStorageS3.validateFileName(fileName)

    const stream = await this.openObjectStream(s3Bucket, bucketId, fileName)
    const hash = createHash('sha256')
    await pipeline(stream, hash)
    return hash.digest('hex')
  }

  async getFileInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<{ size: number; lastModified: number }> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    PersistentStorageS3.validateFileName(fileName)
    return this.headObject(s3Bucket, bucketId, fileName)
  }

  async getReadableStream(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<NodeJS.ReadableStream> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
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
    return this.openObjectStream(s3Bucket, bucketId, fileName, offset)
  }

  /**
   * S3 override of the base getFileInfo + getReadableStream composition: read the size and
   * lastModified from the SAME GetObject response that yields the body, so the download handler's
   * Content-Length / Content-Range headers describe exactly the bytes being streamed. The base
   * default issues a separate HEAD then a GET — a TOCTOU on a writable bucket where a concurrent
   * re-upload between the two makes the headers describe a different object than the body.
   */
  async getReadableStreamWithInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string,
    offset: number = 0
  ): Promise<{ stream: NodeJS.ReadableStream; size: number; lastModified: number }> {
    const s3Bucket = await this.ensureBucketExists(bucketId)
    if (!consumerAddress) {
      throw new Error(
        'Access denied: consumerAddress is required to access persistent storage'
      )
    }
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    return this.openObjectStreamWithInfo(s3Bucket, bucketId, fileName, offset)
  }

  /** Open a GetObject body as a readable stream, with an optional byte offset (Range). */
  private async openObjectStream(
    s3Bucket: string,
    bucketId: string,
    fileName: string,
    offset: number = 0
  ): Promise<Readable> {
    return (await this.openObjectStreamWithInfo(s3Bucket, bucketId, fileName, offset))
      .stream
  }

  /**
   * One GetObject that returns the body AND the object's size + lastModified from the same response,
   * so a caller can report headers that match the streamed bytes without a second request. For a
   * ranged read (offset > 0) ContentLength is only the range length, so the TOTAL object size is
   * taken from ContentRange ("bytes start-end/total"); for a full read ContentLength is the size.
   */
  private async openObjectStreamWithInfo(
    s3Bucket: string,
    bucketId: string,
    fileName: string,
    offset: number = 0
  ): Promise<{ stream: Readable; size: number; lastModified: number }> {
    const client = await this.getClient()
    try {
      const resp = await client.send(
        new GetObjectCommand({
          Bucket: s3Bucket,
          Key: this.keyFor(bucketId, fileName),
          // Only pass Range for a real partial read; a 0 offset is the default full stream.
          Range: offset > 0 ? `bytes=${offset}-` : undefined
        })
      )
      if (!resp.Body) {
        throw new Error('S3 GetObject returned no body')
      }
      let size = resp.ContentLength ?? 0
      if (offset > 0 && resp.ContentRange) {
        const total = parseInt(resp.ContentRange.split('/')[1] ?? '', 10)
        if (Number.isFinite(total)) size = total
      }
      const lastModified = resp.LastModified ? resp.LastModified.getTime() : Date.now()
      return { stream: resp.Body as Readable, size, lastModified }
    } catch (e: any) {
      if (e instanceof Error && e.message === 'S3 GetObject returned no body') {
        throw e
      }
      throw PersistentStorageS3.mapS3Error(e, fileName)
    }
  }
}
