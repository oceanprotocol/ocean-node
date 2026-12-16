import { createHash, randomUUID } from 'crypto'
import { IncomingMessage } from 'http'
import { PassThrough, Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator'

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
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
import type { BucketRegistry } from '../database/BucketRegistry.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import { checkUrlHost, createSafeHttpAgents } from '../../utils/safeUrl.js'
import { getConfiguredVolumePlugin } from './volumePlugin.js'

function normalizeEndpoint(endpoint: string): string {
  // Only treat the value as already-schemed if it has a real http(s):// prefix (case-insensitive);
  // a scheme-less host such as `httpstore.example.com` must still get `https://` prepended.
  return /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`
}

/**
 * S3-compatible persistent-storage backend (AWS S3, Ceph RGW, MinIO, …).
 *
 * Mapping: every logical bucket lives inside ONE real S3 bucket (`options.bucket`), with the
 * logical `bucketId` as a key prefix: `<objectKey>/buckets/<bucketId>/<fileName>` (the optional
 * `objectKey` prefix is trimmed of surrounding slashes). The bucket registry (node DB) remains the
 * source of truth for bucket ownership / access lists exactly as for the localfs backend.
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

  constructor(node: OceanNode, buckets: BucketRegistry) {
    super(node, buckets)
    this.config = node.getConfig()
    this.options = this.config.persistentStorage.options as PersistentStorageS3Options
    this.prefix = (this.options.objectKey ?? '').replace(/^\/+|\/+$/g, '')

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
    // Verify the real bucket is reachable / credentials valid before serving requests. Map any
    // failure to a safe, bucket-specific error: a raw SDK message can carry the endpoint/bucket and
    // reaches callers (createNewBucket, the first file op) and startup logs. init() clears the
    // cached promise on rejection, so a later call still retries.
    try {
      await client.send(new HeadBucketCommand({ Bucket: this.options.bucket }))
    } catch (e: any) {
      CORE_LOGGER.error(
        `PersistentStorageS3 init failed: ${e?.name ?? 'Error'}${
          e?.$metadata?.httpStatusCode ? ` (HTTP ${e.$metadata.httpStatusCode})` : ''
        }`
      )
      throw new Error(
        'Persistent storage S3 bucket is not reachable or the credentials are invalid'
      )
    }
    this.client = client
    CORE_LOGGER.info(
      `PersistentStorageS3 initialized (bucket=${this.options.bucket}, prefix='${this.prefix}')`
    )
  }

  private async getClient(): Promise<S3Client> {
    await this.init()
    return this.client as S3Client
  }

  /** Key prefix for a logical bucket's files (always ends with '/'). */
  private bucketPrefix(bucketId: string): string {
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
          Bucket: this.options.bucket,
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
    // S3 needs no per-bucket object: the key prefix is implicit. Only the registry row is written.
    const bucketId = randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })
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
    return { bucketId, owner, accessList, label: finalLabel }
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
            Bucket: this.options.bucket,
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
          Bucket: this.options.bucket,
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
          Bucket: this.options.bucket,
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
    // `.../buckets/<bucketId>` inside the real bucket, no trailing slash for the rclone remote path.
    const remotePath = `${this.options.bucket}/${this.bucketPrefix(bucketId).replace(
      /\/+$/,
      ''
    )}`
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
  // bucket size is enforced by the remote store's own quota, not by the node.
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
          Bucket: this.options.bucket,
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
