import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { pipeline } from 'stream/promises'
import { createHash, randomUUID } from 'crypto'
import { uniqueNamesGenerator, adjectives, animals } from 'unique-names-generator'

import type { AccessList } from '../../@types/AccessList.js'
import type {
  DockerMountObject,
  PersistentStorageLocalFSOptions,
  PersistentStorageObject
} from '../../@types/PersistentStorage.js'

import {
  CreateBucketResult,
  PersistentStorageBucketRecord,
  PersistentStorageFactory,
  PersistentStorageFileInfo
} from './PersistentStorageFactory.js'
import { OceanNode } from '../../OceanNode.js'
import type { BucketRegistry } from '../database/BucketRegistry.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'

export class PersistentStorageLocalFS extends PersistentStorageFactory {
  /* eslint-disable security/detect-non-literal-fs-filename -- localfs backend operates on filesystem paths */
  private baseFolder: string

  constructor(node: OceanNode, buckets: BucketRegistry) {
    super(node, buckets)
    const options = node.getConfig().persistentStorage
      .options as PersistentStorageLocalFSOptions

    // Resolve to an absolute path so all derived paths (incl. Docker bind-mount Source,
    // which must be absolute) are absolute even when a relative folder is configured.
    this.baseFolder = path.resolve(options.folder)

    // Ensure base folder exists and is a directory (sync to avoid startup races).
    try {
      fs.mkdirSync(this.baseFolder, { recursive: true })
      const st = fs.statSync(this.baseFolder)
      if (!st.isDirectory()) {
        throw new Error(
          `Persistent storage folder is not a directory: ${this.baseFolder}`
        )
      }
      fs.mkdirSync(path.join(this.baseFolder, 'buckets'), { recursive: true })
    } catch (e: any) {
      if (e?.code === 'EACCES') {
        throw new Error(
          `Persistent storage folder is not accessible (EACCES): ${this.baseFolder}. ` +
            `Configure 'persistentStorage.options.folder' to a writable path inside the container and mount it as a volume.`
        )
      }
      throw e
    }
  }

  private bucketPath(bucketId: string): string {
    return path.join(this.baseFolder, 'buckets', bucketId)
  }

  private async ensureBucketExists(bucketId: string): Promise<void> {
    this.validateBucket(bucketId)
    const bucketsRoot = path.resolve(this.baseFolder, 'buckets')
    const resolvedBucketPath = path.resolve(this.bucketPath(bucketId))
    if (
      resolvedBucketPath !== bucketsRoot &&
      !resolvedBucketPath.startsWith(bucketsRoot + path.sep)
    ) {
      throw new Error('Invalid bucketId')
    }
    const row = await this.dbGetBucket(bucketId)
    if (!row) {
      throw new Error(`Bucket not found: ${bucketId}`)
    }
  }

  private async ensureFileExists(bucketId: string, fileName: string): Promise<void> {
    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      throw new Error('Invalid fileName')
    }
    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    try {
      const st = await fsp.stat(targetPath)
      if (!st.isFile()) {
        throw new Error(`File not found: ${fileName}`)
      }
    } catch {
      throw new Error(`File not found: ${fileName}`)
    }
  }

  // eslint-disable-next-line require-await
  async listBuckets(owner: string): Promise<PersistentStorageBucketRecord[]> {
    return super.listBuckets(owner)
  }

  async createNewBucket(
    accessList: AccessList[],
    owner: string,
    label?: string
  ): Promise<CreateBucketResult> {
    const bucketId = randomUUID()
    const createdAt = Math.floor(Date.now() / 1000)
    const finalLabel =
      label && label.trim()
        ? label.trim()
        : uniqueNamesGenerator({ dictionaries: [adjectives, animals], separator: '-' })
    const path = this.bucketPath(bucketId)
    CORE_LOGGER.debug(`Creating ${path} folder for new bucket`)
    await fsp.mkdir(path)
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

    const dir = this.bucketPath(bucketId)
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    const out: PersistentStorageFileInfo[] = []

    for (const ent of entries) {
      if (!ent.isFile()) continue
      const filePath = path.join(dir, ent.name)
      const st = await fsp.stat(filePath)
      out.push({
        bucketId,
        name: ent.name,
        size: st.size,
        lastModified: Math.floor(st.mtimeMs)
      })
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
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)

    if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
      throw new Error('Invalid fileName')
    }

    const targetDir = this.bucketPath(bucketId)
    await fsp.mkdir(targetDir, { recursive: true })
    const targetPath = path.join(targetDir, fileName)

    await pipeline(content, fs.createWriteStream(targetPath))

    const st = await fsp.stat(targetPath)
    return {
      bucketId,
      name: fileName,
      size: st.size,
      lastModified: Math.floor(st.mtimeMs)
    }
  }

  async deleteFile(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<void> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    await fsp.rm(targetPath)
  }

  async getFileObject(
    bucketId: string,
    fileName: string,
    consumerAddress: string
  ): Promise<PersistentStorageObject> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    await this.ensureFileExists(bucketId, fileName)

    // This is intentionally not a downloadable URL; compute backends can interpret this object.
    const obj: PersistentStorageObject = {
      type: 'nodePersistentStorage',
      bucketId,
      fileName
    }
    return obj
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
    await this.ensureFileExists(bucketId, fileName)

    const source = path.join(this.bucketPath(bucketId), fileName)
    const target = path.posix.join('/data', 'persistentStorage', bucketId, fileName)

    return {
      Type: 'bind',
      Source: source,
      Target: target,
      ReadOnly: true
    }
  }

  async getDockerOutputMountObject(
    bucketId: string,
    consumerAddress: string
  ): Promise<DockerMountObject> {
    await this.ensureBucketExists(bucketId)
    await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)

    const source = path.resolve(this.bucketPath(bucketId))
    await fsp.chmod(source, 0o777)

    return {
      Type: 'bind',
      Source: source,
      Target: '/data/outputs',
      ReadOnly: false
    }
  }

  async getFileChecksum(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<string> {
    await this.ensureBucketExists(bucketId)
    // file checksum can be obtained without consumerAddress, but if provided, it will be validated for access.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const hash = createHash('sha256')
    await pipeline(fs.createReadStream(targetPath), hash)
    return hash.digest('hex')
  }

  async getFileInfo(
    bucketId: string,
    fileName: string,
    consumerAddress?: string
  ): Promise<{ size: number; lastModified: number }> {
    await this.ensureBucketExists(bucketId)
    // fileInfo can be obtained without consumerAddress, but if provided, it will be validated for access.
    if (consumerAddress) {
      await this.assertConsumerAllowedForBucket(consumerAddress, bucketId)
    }
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    const st = await fsp.stat(targetPath)
    return { size: st.size, lastModified: Math.floor(st.mtimeMs) }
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
    await this.ensureFileExists(bucketId, fileName)

    const targetPath = path.join(this.bucketPath(bucketId), fileName)
    // Only pass `start` for a real partial read; a 0 start is the default full stream.
    return fs.createReadStream(targetPath, offset > 0 ? { start: offset } : undefined)
  }
}
/* eslint-enable security/detect-non-literal-fs-filename */
