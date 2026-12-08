import { createHash, randomUUID } from 'crypto'
import { Readable } from 'stream'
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
  PersistentStorageBucketRecord,
  PersistentStorageFactory,
  PersistentStorageFileInfo
} from './PersistentStorageFactory.js'

import type { AccessList } from '../../@types/AccessList.js'
import type {
  DockerMountObject,
  PersistentStorageS3Options,
  PersistentStorageObject
} from '../../@types/PersistentStorage.js'
import { OceanNode } from '../../OceanNode.js'
import type { BucketRegistry } from '../database/BucketRegistry.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import { checkUrlHost, createSafeHttpAgents } from '../../utils/safeUrl.js'

function normalizeEndpoint(endpoint: string): string {
  return endpoint.startsWith('http') ? endpoint : `https://${endpoint}`
}

/** Error thrown when compute-mount methods are called on the S3 backend (Phase 3, not yet done). */
export class PersistentStorageS3MountNotSupportedError extends Error {
  constructor(
    message = 'S3 persistent storage cannot yet be mounted into compute jobs or services; ' +
      'use it as a file store via the persistent-storage API (upload/list/download/delete)'
  ) {
    super(message)
    this.name = 'PersistentStorageS3MountNotSupportedError'
  }
}

/**
 * S3-compatible persistent-storage backend (AWS S3, Ceph RGW, MinIO, …).
 *
 * Mapping: every logical bucket lives inside ONE real S3 bucket (`options.bucket`), with the
 * logical `bucketId` as a key prefix: `<objectKey>/buckets/<bucketId>/<fileName>` (the optional
 * `objectKey` prefix is trimmed of surrounding slashes). The bucket registry (node DB) remains the
 * source of truth for bucket ownership / access lists exactly as for the localfs backend.
 *
 * Compute mounting (`getDockerMountObject` / `getDockerOutputMountObject`) is Phase 3 and throws
 * here; this backend currently serves the plain file-store surface.
 */
export class PersistentStorageS3 extends PersistentStorageFactory {
  private options: PersistentStorageS3Options
  private client: S3Client | null = null
  private initialized = false
  /** Key prefix inside the real S3 bucket, trimmed of surrounding slashes ('' when unset). */
  private prefix: string

  constructor(node: OceanNode, buckets: BucketRegistry) {
    super(node, buckets)
    this.options = node.getConfig().persistentStorage
      .options as PersistentStorageS3Options
    this.prefix = (this.options.objectKey ?? '').replace(/^\/+|\/+$/g, '')
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return
    }
    const endpoint = normalizeEndpoint(this.options.endpoint)
    // SSRF: the endpoint is operator-supplied. Resolve it through the validating lookup so a
    // name that points at a private address is refused at connect time.
    const config = this.getNode().getConfig()
    const hostError = checkUrlHost(endpoint, config)
    if (hostError) {
      throw new Error(`Invalid persistent storage S3 endpoint: ${hostError}`)
    }
    const { httpAgent, httpsAgent } = createSafeHttpAgents(
      config?.allowedPrivateUrlRanges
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
    // Verify the real bucket is reachable / credentials valid before serving requests.
    await client.send(new HeadBucketCommand({ Bucket: this.options.bucket }))
    this.client = client
    this.initialized = true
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
      const status = e?.$metadata?.httpStatusCode
      if (status === 404 || e?.name === 'NotFound' || e?.name === 'NoSuchKey') {
        throw new Error(`File not found: ${fileName}`)
      }
      throw e
    }
  }

  async listBuckets(owner: string): Promise<PersistentStorageBucketRecord[]> {
    await this.init()
    return super.listBuckets(owner)
  }

  async createNewBucket(
    accessList: AccessList[],
    owner: string,
    label?: string
  ): Promise<CreateBucketResult> {
    await this.init()
    // S3 needs no per-bucket object: the key prefix is implicit. Only the registry row is written.
    const bucketId = randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })
    await super.dbUpsertBucket(
      bucketId,
      owner,
      JSON.stringify(accessList ?? []),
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

    return out
  }

  async uploadFile(
    bucketId: string,
    fileName: string,
    content: NodeJS.ReadableStream,
    consumerAddress: string
  ): Promise<PersistentStorageFileInfo> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)

    const client = await this.getClient()
    // Streaming multipart upload so large files are not buffered in memory.
    const upload = new Upload({
      client,
      params: {
        Bucket: this.options.bucket,
        Key: this.keyFor(bucketId, fileName),
        Body: content as Readable,
        ContentType: 'application/octet-stream'
      },
      queueSize: 4,
      partSize: 5 * 1024 * 1024, // 5MB minimum for S3 multipart
      leavePartsOnError: false
    })
    await upload.done()

    const { size, lastModified } = await this.headObject(bucketId, fileName)
    return { bucketId, name: fileName, size, lastModified }
  }

  async deleteFile(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<void> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    PersistentStorageS3.validateFileName(fileName)
    // Existence check: delete is idempotent on S3, but mirror localfs's "File not found".
    await this.headObject(bucketId, fileName)

    const client = await this.getClient()
    await client.send(
      new DeleteObjectCommand({
        Bucket: this.options.bucket,
        Key: this.keyFor(bucketId, fileName)
      })
    )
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

  // eslint-disable-next-line require-await
  async getDockerMountObject(
    _bucketId: string,
    _fileName: string,
    _consumerAddress: string
  ): Promise<DockerMountObject> {
    throw new PersistentStorageS3MountNotSupportedError()
  }

  // eslint-disable-next-line require-await
  async getDockerOutputMountObject(
    _bucketId: string,
    _consumerAddress: string
  ): Promise<DockerMountObject> {
    throw new PersistentStorageS3MountNotSupportedError()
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
    await this.headObject(bucketId, fileName)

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

    // Reject an out-of-range offset ourselves (the base-class contract requires this; localfs
    // relies on the handler pre-validating, but a non-localfs backend must self-check).
    if (offset > 0) {
      const { size } = await this.headObject(bucketId, fileName)
      if (offset >= size) {
        throw new Error(
          `Requested range not satisfiable (offset ${offset}, size ${size})`
        )
      }
    } else {
      await this.headObject(bucketId, fileName)
    }

    return this.openObjectStream(bucketId, fileName, offset)
  }

  /** Open a GetObject body as a readable stream, with an optional byte offset (Range). */
  private async openObjectStream(
    bucketId: string,
    fileName: string,
    offset: number = 0
  ): Promise<Readable> {
    const client = await this.getClient()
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
  }
}
