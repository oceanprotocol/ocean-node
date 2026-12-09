import { deleteKeysFromObject, sanitizeServiceFiles } from '../../utils/util.js'

import { BaseFileObject, EncryptMethod } from '../../@types/fileObject.js'
import { DDO, Service } from '@oceanprotocol/ddo-js'
import { validateFilesStructure } from '../../utils/asset.js'
import { CORE_LOGGER } from '../../utils/logging/common.js'
import { errorSummary } from '../../utils/logging/redact.js'
import { DBComputeJob } from '../../@types/index.js'
import type {
  ContainerMetricsSnapshot,
  DBComputeJobMetadata,
  PublicComputeJob
} from '../../@types/C2D/C2D.js'
import { OceanNode } from '../../OceanNode.js'
export { C2DEngine } from './compute_engine_base.js'

// Max JSON-serialized size of the user-supplied `metadata` bag carried by a compute job
// (DBComputeJob) or a service job (ServiceJob). Metadata is meant for small labels/tags,
// not payloads.
export const MAX_JOB_METADATA_SIZE = 1024

// Validates the user-supplied metadata (untrusted HTTP/P2P input) against the
// DBComputeJobMetadata contract — a flat object of string/number/boolean values — and the
// MAX_JOB_METADATA_SIZE cap. Single source of truth shared by the request handlers (which
// turn a false into a 400) and the engine guard below, so the two paths cannot drift.
//   - undefined/null → valid ("absent"; the compute routes pass `null` for no metadata).
//   - anything else must be a plain object (not an array) whose values are all scalars.
//   - then the JSON-serialized form must be within the size cap.
export function isJobMetadataSizeValid(metadata?: DBComputeJobMetadata): boolean {
  if (metadata === undefined || metadata === null) return true
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return false
  const scalar = (v: unknown) =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
  if (!Object.values(metadata).every(scalar)) return false
  return JSON.stringify(metadata).length <= MAX_JOB_METADATA_SIZE
}

// Message used for every metadata rejection (shape or size), so the engine throw and the
// handlers' 400 responses stay identical.
export const INVALID_JOB_METADATA_MESSAGE =
  'Invalid metadata: expected an object of string/number/boolean values, at most 1 KB'

// Throwing guard for the engine paths (compute startComputeJob + service create/restart) —
// defense-in-depth behind the handlers' fail-fast 400. Throws when isJobMetadataSizeValid
// is false so the two paths cannot drift.
export function validateJobMetadataSize(metadata?: DBComputeJobMetadata): void {
  if (!isJobMetadataSizeValid(metadata)) {
    throw new Error(INVALID_JOB_METADATA_MESSAGE)
  }
}

// Decrypts a node-encrypted files blob (a DDO service's `files`) and returns its first file
// object. SECURITY: the node key decrypts every asset's files, so decrypting alone proves
// nothing about entitlement. The decrypted payload MUST be bound to the DDO + service it is
// being consumed under (`validateFilesStructure` on the embedded nftAddress/datatokenAddress),
// exactly as the download path does — otherwise one asset's encrypted files could be replayed
// into another asset and read via compute. Therefore:
//   - `ddo` + `service` are REQUIRED; the decrypted payload is rejected unless it binds to them.
//   - a caller that has no owning DDO/service (e.g. a raw, caller-supplied encrypted
//     `fileObject`) cannot bind it and so is refused by design — such blobs must be published
//     and referenced by documentId+serviceId, not handed in opaque.
export async function decryptFilesObject(
  serviceFiles: any,
  ddo?: DDO,
  service?: Service
): Promise<BaseFileObject | null> {
  // No binding context => we cannot prove the caller is entitled to this blob. Refuse rather
  // than decrypt-and-serve (closes the raw-`fileObject` compute exfiltration vector). Checked
  // before touching the node/key so it holds even with no decryption performed.
  if (!ddo || !service) {
    CORE_LOGGER.error(
      'Refusing to decrypt a files object with no owning DDO/service to bind it to. ' +
        'Datasets/algorithms must be referenced by documentId+serviceId (or a plaintext file object).'
    )
    return null
  }

  const node = OceanNode.getInstance()

  try {
    // 2. Decrypt the url
    const decryptedUrlBytes = await node
      .getKeyManager()
      .decrypt(
        Uint8Array.from(Buffer.from(sanitizeServiceFiles(serviceFiles), 'hex')),
        EncryptMethod.ECIES
      )

    // 3. Convert the decrypted bytes back to a string
    const decryptedFilesString = Buffer.from(decryptedUrlBytes).toString()
    const decryptedFileArray = JSON.parse(decryptedFilesString)

    // 4. Bind the decrypted files to the DDO/service being consumed. A blob whose embedded
    // nftAddress/datatokenAddress do not match belongs to a DIFFERENT asset and must not be
    // served here, even though the node key decrypted it successfully.
    if (!validateFilesStructure(ddo, service, decryptedFileArray)) {
      CORE_LOGGER.warn(
        `Decrypted files object does not belong to DDO ${ddo.id} service ${service.id} ` +
          '(nftAddress/datatokenAddress mismatch); refusing to use it.'
      )
      return null
    }

    return decryptedFileArray.files[0]
  } catch (err) {
    // err.message can quote a snippet of the decrypted payload (JSON.parse on Node >= 24)
    CORE_LOGGER.error(`Error decrypting files object: ${errorSummary(err)}`)
    return null
  }
}

// Returns a runtime-metrics snapshot safe to expose in a response: drops the internal `prev`
// accumulator (delta bookkeeping meaningless to callers). Returns undefined for a missing snapshot.
export function sanitizePublicMetrics(
  snapshot: ContainerMetricsSnapshot | undefined
): ContainerMetricsSnapshot | undefined {
  if (!snapshot) return undefined
  const { prev, ...pub } = snapshot
  return pub as ContainerMetricsSnapshot
}

// Maps a DBComputeJob to the public ComputeJob shape by stripping node-internal fields.
//
// By DEFAULT `runtimeMetrics` is stripped — this same default-shape is serialized into the
// on-chain escrow claim proof (compute_engine_docker.ts), which MUST stay deterministic and
// metrics-free. Pass { includeMetrics: true } ONLY on the authenticated owner status path to
// keep a sanitized snapshot; never for the proof.
export function omitDBComputeFieldsFromComputeJob(
  dbCompute: DBComputeJob,
  opts: { includeMetrics?: boolean } = {}
): PublicComputeJob {
  const keysToOmit = [
    'clusterHash',
    'configlogURL',
    'publishlogURL',
    'algologURL',
    'outputsURL',
    'algorithm',
    'assets',
    'isRunning',
    'isStarted',
    'containerImage',
    'encryptedDockerRegistryAuth',
    'output',
    'outputBucketId'
  ]
  if (!opts.includeMetrics) keysToOmit.push('runtimeMetrics')
  const job = deleteKeysFromObject(dbCompute, keysToOmit) as PublicComputeJob
  if (opts.includeMetrics && dbCompute.runtimeMetrics) {
    job.runtimeMetrics = sanitizePublicMetrics(dbCompute.runtimeMetrics)
  }
  return job
}
