import { OceanNode } from '../../../OceanNode.js'
import {
  AlgoChecksums,
  ComputeAlgorithm,
  ComputeOutput
} from '../../../@types/C2D/C2D.js'
import type { BucketMount } from '../../../@types/PersistentStorage.js'
import { MAX_BUCKET_MOUNTS } from '../../../utils/constants.js'
import { getQuotaRuntimeSupport } from '../../persistentStorage/quotaSupport.js'
import {
  fileSetattrGuardEffective,
  isBucketQuotaSeccompEnabled
} from '../../c2d/seccomp.js'
import { OceanNodeConfig } from '../../../@types/OceanNode.js'
import {
  StorageObject,
  EncryptMethod,
  isPersistentStorageType
} from '../../../@types/fileObject.js'
import { getFile } from '../../../utils/file.js'
import { Storage } from '../../storage/index.js'

import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { errorSummary } from '../../../utils/logging/redact.js'
import { createHash } from 'crypto'
import { FindDdoHandler } from '../../core/handler/ddoHandler.js'
import { DDOManager, VersionedDDO, evaluateAlgorithmTrust } from '@oceanprotocol/ddo-js'

import { P2PCommandResponse } from '../../../@types/index.js'
import { PersistentStoragePaymentRequiredError } from '../../persistentStorage/PersistentStorageFactory.js'

export function generateUniqueID(jobStructure: any): string {
  const timestamp =
    BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n)
  const random = Math.random()
  const jobId = createHash('sha256')
    .update(JSON.stringify(jobStructure) + timestamp.toString() + random.toString())
    .digest('hex')
  return jobId
}

export async function getAlgoChecksums(
  algoDID: string | undefined,
  algoServiceId: string | undefined,
  oceanNode: OceanNode,
  config: OceanNodeConfig,
  consumerAddress?: string,
  // Optional already-resolved algorithm DDO. Passing it guarantees the checksums
  // validated here are computed from the SAME DDO that bindAlgorithmContainerToDDO
  // binds the container from (one fetch, no cross-version drift).
  resolvedAlgoDDO?: any
): Promise<AlgoChecksums> {
  const checksums: AlgoChecksums = {
    files: '',
    container: '',
    serviceId: algoServiceId
  }
  // Raw-code algorithms have no DDO to resolve - skip the lookup (no error logs, no DB hit)
  if (!algoDID) {
    return checksums
  }
  try {
    const algoDDO =
      resolvedAlgoDDO ?? (await new FindDdoHandler(oceanNode).findAndFormatDdo(algoDID))
    if (!algoDDO) {
      CORE_LOGGER.debug(`Algorithm with id: ${algoDID} not found!`)
      return checksums
    }
    const fileArray = await getFile(algoDDO, algoServiceId, oceanNode)
    for (const file of fileArray) {
      // persistent storage checksums require a consumerAddress (ACL); guard so a
      // missing consumer errors instead of silently producing an empty checksum
      if (isPersistentStorageType((file as any)?.type) && !consumerAddress) {
        throw new Error(
          'Unable to compute checksum for persistent storage algorithm file: missing consumerAddress'
        )
      }
      const storage = Storage.getStorageClass(
        file as StorageObject,
        config,
        consumerAddress
      )
      const fileInfo = await storage.fetchSpecificFileMetadata(
        file as StorageObject,
        true // force checksum
      )
      checksums.files = checksums.files.concat(fileInfo.checksum)
    }

    const ddoInstance = DDOManager.getDDOClass(algoDDO)
    const { metadata } = ddoInstance.getDDOFields()
    checksums.container = createHash('sha256')
      .update(
        metadata.algorithm.container.entrypoint + metadata.algorithm.container.checksum
      )
      .digest('hex')
    return checksums
  } catch (error) {
    CORE_LOGGER.error(
      `Fetching algorithm checksums failed for ${algoDID}: ${errorSummary(error)}`
    )
    return checksums
  }
}

/**
 * Binds the algorithm container to its published DDO.
 *
 * SECURITY: the trusted-algorithm checks (publisherTrustedAlgorithms /
 * publisherTrustedAlgorithmPublishers in `validateAlgoForDataset`) validate
 * checksums computed from the algorithm's DDO (see `getAlgoChecksums`), but the
 * container that actually RUNS is read from `algorithm.meta.container`
 * (see `getAlgorithmImage` in compute_engine_docker). Nothing otherwise binds
 * the two. If a client-supplied `meta.container` were trusted for a published
 * algorithm, a consumer could pass a trusted `documentId`+`serviceId` (so the
 * checksum check passes) together with a DIFFERENT image and run arbitrary code
 * on the dataset, exfiltrating `/data/inputs` through `/data/outputs`.
 *
 * Therefore, whenever the algorithm is a PUBLISHED one (`documentId` present)
 * and its DDO is of type `algorithm`, the container meta MUST be taken from the
 * DDO and any client-supplied `meta.container` ignored. The validated checksums
 * and the executed container then come from the same source. This mutates the
 * passed `algorithm` in place and is a no-op for raw-code algorithms.
 *
 * Field ownership decision:
 *  - DDO-OWNED: EVERYTHING under the DDO's `metadata.algorithm` - the whole
 *    `container` (entrypoint, image, tag, checksum and any DDO-declared
 *    `consumerParameters`), `language`, `version`, `format`, etc. We copy the
 *    DDO's `metadata.algorithm` wholesale rather than cherry-picking a handful of
 *    fields, because the security property is "everything comes from the DDO,
 *    nothing from the client" - a field-allowlist would silently drop legitimate
 *    published fields (e.g. container.consumerParameters) AND risk re-opening the
 *    hole if the allowlist ever misses a field getAlgorithmImage reads.
 *  - CLIENT-OWNED (left untouched, they live OUTSIDE `meta`): `transferTxId`,
 *    `serviceId`, `documentId`, `algocustomdata`, `userdata`, `envs`. `meta` is
 *    rebuilt from scratch (deep-cloned from the DDO, never spread from the client
 *    value) so NO client field survives for a published algorithm.
 *  - STRIPPED from the bound `meta` even though they come from the DDO: `rawcode`,
 *    `container.dockerfile` and `container.additionalDockerFiles`. These are NOT
 *    covered by the trusted-algorithm checksums (containerSectionChecksum only hashes
 *    entrypoint+checksum; filesChecksum only covers the service files), so leaving them
 *    in would let a published algorithm's code/image change without changing the trusted
 *    checksums. `rawcode` in particular IS a standard algorithm DDO field
 *    (MetadataAlgorithm.rawcode), so structuredClone would preserve it - we delete it (and
 *    the dockerfile build fields) so a bound algorithm always runs its checksummed service
 *    files via its pinned, checksummed image. (See the delete block below for the exact
 *    execution paths each field drives.)
 *  - DROPPED for a published algorithm: `fileObject`. It is client-owned and lives
 *    OUTSIDE `meta`, but it is the algorithm CODE file that resolveComputeFileObject
 *    executes (it wins over documentId+serviceId). Since the checksums are computed
 *    from the DDO's service files, leaving a client `fileObject` would validate the
 *    DDO's code but run the client's. We delete it so a bound algorithm's code also
 *    comes from the DDO service. (Raw-code algorithms keep it - they never reach here.)
 *
 * `resolvedAlgoDDO` lets callers that already fetched the algorithm DDO (the
 * compute handlers, via getAlgoChecksums / the asset-validation loop) pass it in,
 * so the container bound here and the checksums validated elsewhere come from ONE
 * fetch and can never be two different DDO versions.
 *
 * This mirrors ocean-provider's original
 * `if algorithm_did and not algo_data.get("meta")` behavior, but authoritative:
 * the DDO always wins for a published algorithm, not only when meta was omitted.
 *
 * Returns a discriminated outcome so callers can react:
 *  - 'bound'   : a published algorithm DDO was resolved and its container bound.
 *  - 'skipped' : nothing to bind - a raw-code/unpublished algorithm (no documentId,
 *                client meta is legitimate and governed by `allowRawAlgorithm`).
 *  - 'invalid' : the documentId could not be bound to a usable published algorithm -
 *                either it did NOT resolve to any DDO, or it resolved to a DDO that is
 *                NOT a usable algorithm (not type `algorithm`, or an algorithm with no
 *                container). In every case the client meta is left untouched and the
 *                caller MUST reject the request (HTTP 400) - we must not run a
 *                client-supplied container/code under a documentId we cannot verify.
 */
export type BindAlgorithmOutcome = 'bound' | 'skipped' | 'invalid'

export async function bindAlgorithmContainerToDDO(
  algorithm: ComputeAlgorithm,
  oceanNode: OceanNode,
  resolvedAlgoDDO?: any
): Promise<BindAlgorithmOutcome> {
  // Raw-code / unpublished algorithms have no DDO: their client meta is
  // legitimate and governed by the dataset's `allowRawAlgorithm` flag.
  if (!algorithm?.documentId) {
    return 'skipped'
  }
  const algoDDO =
    resolvedAlgoDDO ??
    (await new FindDdoHandler(oceanNode).findAndFormatDdo(algorithm.documentId))
  if (!algoDDO) {
    // documentId was supplied but its DDO could not be resolved. We cannot verify what
    // container/code this "published" algorithm should run, so the client-supplied meta /
    // fileObject MUST NOT be trusted. Reject authoritatively (caller -> HTTP 400) instead
    // of returning 'skipped' and relying on downstream checks (the paid checksum gate / the
    // trust check) to catch it - the free path has no checksum gate, and a wildcard trusted
    // list would otherwise let a client container run under an unresolvable documentId.
    return 'invalid'
  }
  const ddoInstance = DDOManager.getDDOClass(algoDDO)
  const { metadata } = ddoInstance.getDDOFields() as any
  if (metadata?.type !== 'algorithm' || !metadata.algorithm?.container) {
    // Resolved but NOT a usable algorithm asset - reject instead of silently leaving
    // the client's meta.container in place.
    return 'invalid'
  }
  // Deep-clone so we take a faithful, DDO-owned snapshot and never alias (or later
  // mutate) the cached DDO object.
  algorithm.meta = structuredClone(metadata.algorithm)
  // SECURITY: strip build / raw-execution fields from the bound meta. These are NOT covered
  // by the trusted-algorithm checksums - `containerSectionChecksum` only hashes
  // (container.entrypoint + container.checksum) and `filesChecksum` only covers the DDO
  // service files - so if they survived the clone, a published algorithm's executed code or
  // image could change WITHOUT changing the checksums the dataset owner trusts. structuredClone
  // copies whatever the DDO carries, and `rawcode` IS part of the standard algorithm DDO
  // schema (MetadataAlgorithm.rawcode), so "the DDO never contains them" is not a safe
  // assumption - we remove them explicitly:
  //  - `rawcode`: uploadData writes meta.rawcode verbatim as the algorithm instead of the
  //    checksummed service files, AND the paid checksum gate (enforceAlgoChecksums) treats any
  //    rawcode as a raw algorithm and skips the checksum requirement entirely.
  //  - `container.dockerfile` / `container.additionalDockerFiles`: getAlgorithmImage +
  //    buildImage build a LOCAL image from the dockerfile instead of pulling the checksummed
  //    image.
  // A published (bound) algorithm must therefore always run its checksummed service files via
  // its pinned, checksummed image. Raw code and dockerfile builds remain available only to
  // raw/unpublished algorithms (no documentId, 'skipped' above), governed by allowRawAlgorithm.
  delete (algorithm.meta as any).rawcode
  if (algorithm.meta.container) {
    delete (algorithm.meta.container as any).dockerfile
    delete (algorithm.meta.container as any).additionalDockerFiles
  }
  // SECURITY: the container is not the only thing read from the client - the algorithm
  // CODE file is resolved by resolveComputeFileObject (uploadData), which honors a
  // client-supplied `fileObject` BEFORE falling back to documentId+serviceId. The
  // trusted-algorithm checksums are computed from the DDO's service files, so a published
  // algorithm that still carried a client `fileObject` would validate the DDO's files but
  // EXECUTE the client's code - the same bypass class as the container. Drop it so the
  // bound (published) algorithm resolves its code from the DDO service (documentId +
  // serviceId) only. Raw-code/unpublished algorithms keep their fileObject (early return
  // above), governed by the dataset's allowRawAlgorithm.
  delete algorithm.fileObject
  return 'bound'
}

/**
 * Decides whether an algorithm may run on a dataset service. The trust rules
 * (access service, trusted algorithms, trusted publishers, raw algorithms) are
 * evaluated by ddo.js `evaluateAlgorithmTrust`; the node only resolves the
 * algorithm's NFT address for `publisherTrustedAlgorithmPublishers`.
 */
export async function validateAlgoForDataset(
  algoDID: string,
  algoChecksums: {
    files: string
    container: string
    serviceId?: string
  },
  ddoInstance: VersionedDDO,
  datasetServiceId: string,
  oceanNode: OceanNode
): Promise<boolean> {
  const logPrefix = `validateAlgoForDataset (dataset ${ddoInstance?.getDid?.()}, algo ${algoDID})`
  try {
    const datasetService = ddoInstance.getService(datasetServiceId)
    if (!datasetService) {
      CORE_LOGGER.error(`${logPrefix}: Dataset service not found`)
      return false
    }
    return await evaluateAlgorithmTrust(
      datasetService,
      algoDID,
      algoChecksums,
      async (did) => {
        try {
          const algoDDO = await new FindDdoHandler(oceanNode).findAndFormatDdo(did)
          if (!algoDDO) return null
          return DDOManager.getDDOClass(algoDDO).getDDOFields().nftAddress
        } catch (error) {
          CORE_LOGGER.error(`${logPrefix}: ${error.message}`)
          return null
        }
      }
    )
  } catch (error) {
    CORE_LOGGER.error(`${logPrefix}: ${error.message}`)
    return false
  }
}

// checks if the encrypted string sent by the user is a valid ComputeOutput object
export async function validateOutput(
  node: OceanNode,
  output: string,
  config: OceanNodeConfig
): Promise<P2PCommandResponse> {
  // null output is valid, because it's optional
  if (!output) {
    return {
      status: {
        httpStatus: 200,
        error: null,
        headers: null
      },
      stream: null
    }
  }

  try {
    const decrypted = await node
      .getKeyManager()
      .decrypt(Buffer.from(output, 'hex'), EncryptMethod.ECIES)

    const obj = JSON.parse(decrypted.toString()) as ComputeOutput
    const storage = Storage.getStorageClass(obj.remoteStorage, config)

    const hasUploadSupport =
      storage.hasUpload && 'upload' in storage && typeof storage.upload === 'function'

    // Only validate output-encryption semantics if backend can actually upload results.
    if (!hasUploadSupport) {
      return {
        status: {
          httpStatus: 400,
          error: `Storage class has no support for upload`,
          headers: null
        },
        stream: null
      }
    }
    const [isValidStorage, storageValidationError] = storage.validate()
    if (!isValidStorage) {
      return {
        status: {
          httpStatus: 400,
          error: storageValidationError || 'Invalid remote storage configuration',
          headers: null
        },
        stream: null
      }
    }
    if (obj.encryption && !obj.encryption.key) {
      return {
        status: {
          httpStatus: 400,
          error: `Encryption required, but no key`,
          headers: null
        },
        stream: null
      }
    }
    if (obj.encryption && obj.encryption.encryptMethod !== EncryptMethod.AES) {
      return {
        status: {
          httpStatus: 400,
          error: `Only AES encryption is supported`,
          headers: null
        },
        stream: null
      }
    }
    if (obj.encryption?.key) {
      const keyBytes = Buffer.from(obj.encryption.key, 'hex')
      if (keyBytes.length < 32) {
        return {
          status: {
            httpStatus: 400,
            error: `AES key must be at least 32 bytes (64 hex chars), got ${keyBytes.length} bytes`,
            headers: null
          },
          stream: null
        }
      }
    }

    return {
      status: {
        httpStatus: 200,
        error: null,
        headers: null
      },
      stream: null
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return {
      status: {
        httpStatus: 400,
        error: `Invalid output: ${message}`,
        headers: null
      },
      stream: null
    }
  }
}

export async function validateOutputBucket(
  node: OceanNode,
  outputBucketId: string,
  output: string,
  consumerAddress: string
): Promise<P2PCommandResponse> {
  const success: P2PCommandResponse = {
    status: {
      httpStatus: 200,
      error: null,
      headers: null
    },
    stream: null
  }
  const failure = (httpStatus: number, error: string): P2PCommandResponse => ({
    status: {
      httpStatus,
      error,
      headers: null
    },
    stream: null
  })

  if (!outputBucketId) {
    return success
  }
  if (output) {
    return failure(400, 'output and outputBucketId are mutually exclusive')
  }
  const persistentStorage = node.getPersistentStorage()
  if (!persistentStorage) {
    return failure(400, 'Persistent storage is not enabled on this node')
  }
  try {
    persistentStorage.validateBucket(outputBucketId)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return failure(400, message)
  }
  try {
    // The output bucket is mounted read-write at /data/outputs, so it needs write access.
    await persistentStorage.assertConsumerAllowedForBucket(
      consumerAddress,
      outputBucketId,
      'rw'
    )
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return failure(403, message)
  }
  // Paid mode: an output bucket is mounted read-WRITE, so it must be paid (not unpaid/expired),
  // exactly like the uploadFile/deleteFile write paths. Otherwise a job could write into an
  // unpaid bucket for free. No-op in free mode.
  try {
    await persistentStorage.assertBucketWritable(outputBucketId)
  } catch (e) {
    if (e instanceof PersistentStoragePaymentRequiredError) {
      return failure(402, e.message)
    }
    const message = e instanceof Error ? e.message : String(e)
    return failure(400, message)
  }
  return success
}

// A plain path segment: no separators, no traversal, no NUL. The bucketId becomes a segment
// of both the host path and the container mount target, so this is the only injection vector
// left once the mount target is server-derived.
function isPathSafeBucketId(bucketId: unknown): bucketId is string {
  if (typeof bucketId !== 'string' || bucketId.length === 0) return false
  if (bucketId === '.' || bucketId === '..') return false
  if (bucketId.includes('/') || bucketId.includes('\\')) return false
  if (bucketId.includes('..') || bucketId.includes('\0')) return false
  return true
}

/**
 * Validate a user-declared `buckets[]` list for compute-start / service-start. Runs BEFORE
 * escrow is claimed (same call sites as validateOutputBucket), so a bad bucket never burns
 * the caller's payment. The mount target is server-derived (/data/persistentStorage/<bucketId>/),
 * so there is no path/mountPath surface to validate — only identity, ACL, dup and a count cap.
 *
 * Also runs the existing output/outputBucketId mutual-exclusion check so callers get one gate.
 */
export async function validateBucketMounts(
  node: OceanNode,
  buckets: BucketMount[] | undefined,
  outputBucketId: string | undefined,
  output: string | undefined,
  consumerAddress: string
): Promise<P2PCommandResponse> {
  const success: P2PCommandResponse = {
    status: { httpStatus: 200, error: null, headers: null },
    stream: null
  }
  const failure = (httpStatus: number, error: string): P2PCommandResponse => ({
    status: { httpStatus, error, headers: null },
    stream: null
  })

  // Keep the output vs outputBucketId mutual-exclusion gate (previously in validateOutputBucket).
  const outputCheck = await validateOutputBucket(
    node,
    outputBucketId,
    output,
    consumerAddress
  )
  if (outputCheck.status.httpStatus !== 200) return outputCheck

  // The output bucket (`outputBucketId`) is ALWAYS mounted read-write at /data/outputs. Unlike
  // buckets[] mounts — which are EXCLUDED from the job's disk accounting (see getBucketMountsDiskUsage
  // in compute_engine_docker.ts) and so need a per-bucket kernel quota to bound them — the output
  // bucket's bytes ARE counted against the job's disk quota, so it does NOT require a quota-capable
  // node. But WHEN per-bucket project quotas are in effect the output bucket is also given one, and a
  // file_setattr(2) re-tag (Linux >= 6.17) could escape that quota or charge another tenant — so in
  // that case apply the same file_setattr guard check as for rw buckets[]: refuse unless the operator
  // asserts a runtime whose libseccomp installs the deny. Skipped when no per-bucket quota is in
  // effect (nothing to escape). See the finding in components/c2d/seccomp.ts.
  if (outputBucketId) {
    const ps = node.getPersistentStorage()
    const quotaInEffect =
      !!getQuotaRuntimeSupport()?.ok && (ps?.hasPerBucketQuota?.() ?? false)
    if (quotaInEffect) {
      const cfg = node.getConfig()
      const guardRelied = isBucketQuotaSeccompEnabled(cfg?.c2dBucketSeccompGuard, true)
      if (
        guardRelied &&
        !fileSetattrGuardEffective(cfg?.c2dSeccompFileSetattrSupported)
      ) {
        return failure(
          400,
          'The output bucket is mounted read-write and is refused on this Linux >= 6.17 host: the ' +
            'per-bucket quota guard cannot confirm the container runtime blocks file_setattr(2) ' +
            '(needs libseccomp >= 2.6.1). Set C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true after ' +
            'confirming `runc --version`.'
        )
      }
    }
  }

  if (buckets === undefined || buckets === null) return success
  if (!Array.isArray(buckets)) {
    return failure(400, 'buckets must be an array of { bucketId, mode }')
  }
  if (buckets.length === 0) return success

  const persistentStorage = node.getPersistentStorage()
  if (!persistentStorage) {
    return failure(400, 'Persistent storage is not enabled on this node')
  }
  if (buckets.length > MAX_BUCKET_MOUNTS) {
    return failure(
      400,
      `Too many bucket mounts: ${buckets.length} (max ${MAX_BUCKET_MOUNTS})`
    )
  }

  // A read-write buckets[] mount lets the workload write bytes straight into the bucket, bypassing the
  // upload API. Unlike the output bucket, these bytes are EXCLUDED from the job's disk accounting (see
  // getBucketMountsDiskUsage), so the node must have a mechanism to bound them. That mechanism is
  // backend-specific: localfs uses a kernel per-bucket disk quota; s3 streams writes to the remote and
  // caps the writable VFS cache from the job disk quota. Refuse rw mounts only when the backend cannot
  // bound them at all; ro mounts are always allowed. (A persistent-storage bucket behaves identically
  // on either backend, so this keeps whole-bucket mounts backend-transparent to the caller.)
  const wantsRw = buckets.some(
    (b) => b && typeof b === 'object' && (b.mode ?? 'ro') === 'rw'
  )
  if (wantsRw) {
    if (!persistentStorage.canBoundRwMounts()) {
      return failure(
        400,
        'Read-write bucket mounts cannot be bounded on this node: set ' +
          'PERSISTENT_STORAGE_MAX_BUCKET_SIZE on a quota-capable localfs node, enable paid pricing ' +
          '(each bucket is then capped at its paid sizeGB), or request mode "ro"'
      )
    }
    // The localfs kernel cap is escapable via an owner project-id re-tag that can go through
    // file_setattr(2) on Linux >= 6.17 (see components/c2d/seccomp.ts); the node cannot confirm the
    // runtime installs that name-based deny, so it refuses the rw mount on such a kernel unless the
    // operator asserts a capable runtime. This concern is localfs-only — S3 has no kernel project id
    // to re-tag — so gate it on the kernel-quota state, not on canBoundRwMounts.
    //
    // Use hasPerBucketQuota() (the SAME predicate provisioning uses to decide a kernel cap applies),
    // not getPerBucketQuotaBytes() > 0: in PAID mode the flat quota is 0 while per-bucket caps come
    // from each bucket's paid sizeGB, so getPerBucketQuotaBytes() > 0 would wrongly SKIP this guard at
    // admission even though provisioning WILL apply (and escapably-enforce) a kernel cap. S3 stays
    // excluded because it never sets the quota runtime support (getQuotaRuntimeSupport()?.ok is false).
    const kernelQuota =
      !!getQuotaRuntimeSupport()?.ok && persistentStorage.hasPerBucketQuota()
    if (kernelQuota) {
      const cfg = node.getConfig()
      const guardRelied = isBucketQuotaSeccompEnabled(cfg?.c2dBucketSeccompGuard, true)
      if (
        guardRelied &&
        !fileSetattrGuardEffective(cfg?.c2dSeccompFileSetattrSupported)
      ) {
        return failure(
          400,
          'Read-write bucket mounts are refused on this Linux >= 6.17 host: the per-bucket quota ' +
            'guard cannot confirm the container runtime blocks file_setattr(2) (needs libseccomp ' +
            '>= 2.6.1). Set C2D_SECCOMP_FILE_SETATTR_SUPPORTED=true after confirming `runc --version`, ' +
            'or request mode "ro"'
        )
      }
    }
  }

  const seen = new Set<string>()
  for (const entry of buckets) {
    if (!entry || typeof entry !== 'object') {
      return failure(400, 'Each buckets[] entry must be an object { bucketId, mode }')
    }
    const { bucketId } = entry
    if (!isPathSafeBucketId(bucketId)) {
      return failure(400, 'Invalid bucketId in buckets[]')
    }
    const mode = entry.mode ?? 'ro'
    if (mode !== 'ro' && mode !== 'rw') {
      return failure(400, `Invalid bucket mode "${mode}": must be "ro" or "rw"`)
    }
    if (seen.has(bucketId)) {
      return failure(400, `Duplicate bucketId in buckets[]: ${bucketId}`)
    }
    // The output bucket is already bind-mounted (at /data/outputs); mounting the SAME bucket
    // again through buckets[] (at /data/persistentStorage/<bucketId>) would bind the one host
    // directory into the container twice. Reject it — a bucket may be mounted at most once.
    if (outputBucketId && bucketId === outputBucketId) {
      return failure(
        400,
        `Bucket ${bucketId} is already mounted as the output bucket; it cannot also appear in buckets[]`
      )
    }
    seen.add(bucketId)

    try {
      persistentStorage.validateBucket(bucketId)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return failure(400, message)
    }
    try {
      // Enforce the ACL at the requested mode: a read-only member asking for rw is denied (403).
      await persistentStorage.assertConsumerAllowedForBucket(
        consumerAddress,
        bucketId,
        mode
      )
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return failure(403, message)
    }
    // Per-bucket rw cap (pre-escrow): in paid mode a bucket is capped at its paid sizeGB, so a
    // legacy (unsized) bucket has no cap and an rw mount of it would be unbounded host writes. The
    // blanket wantsRw gate above only proves the node CAN cap buckets; verify THIS bucket can be,
    // before any payment is claimed, so a mount that would fail at ensureRwBucketQuota never strands
    // an escrow lock. FREE mode has no per-bucket sizes — rw mounts are bounded by the backend's own
    // mechanism (localfs flat quota / S3 VFS-cache cap, both already asserted by the wantsRw gate),
    // so this per-bucket-size check must NOT run there (it would reject valid free S3 rw mounts).
    if (
      mode === 'rw' &&
      persistentStorage.isPaidMode() &&
      !(await persistentStorage.bucketIsHardCappable(bucketId))
    ) {
      return failure(
        400,
        `Read-write mount of bucket ${bucketId} is refused: it is not covered by a per-bucket ` +
          `disk quota (an unsized/legacy bucket in paid mode). Request mode "ro", or use a bucket ` +
          `created with a paid size.`
      )
    }
    // Paid mode: a read-WRITE mount is a write path, exactly like an output bucket or an upload, so
    // the bucket must be currently payable-to-write (not unpaid/expired/grace-readonly). Without this
    // a job could mount an unpaid or lapsed paid bucket rw and write into it for free. ro mounts are
    // reads and stay open through the grace window. No-op in free mode.
    if (mode === 'rw') {
      try {
        await persistentStorage.assertBucketWritable(bucketId)
      } catch (e) {
        if (e instanceof PersistentStoragePaymentRequiredError) {
          return failure(402, e.message)
        }
        const message = e instanceof Error ? e.message : String(e)
        return failure(400, message)
      }
    }
  }

  return success
}
