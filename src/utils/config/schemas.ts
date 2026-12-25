import { z } from 'zod'
import { getAddress } from 'ethers'
import { DATABASE_TYPES, dhtFilterMethod } from '../../@types/OceanNode.js'
import { C2DClusterType } from '../../@types/C2D/C2D.js'
import {
  DEFAULT_SERVICE_MAX_DURATION_SECONDS,
  DEFAULT_SERVICE_MIN_DURATION_SECONDS
} from '../../@types/C2D/ServiceOnDemand.js'
import { CONFIG_LOGGER } from '../logging/common.js'
import { parseMemoryTotalToBytes } from '../../components/c2d/gpu/types.js'
import { parsePassContainerEnvs } from '../../components/c2d/containerEnvs.js'
import { booleanFromString, jsonFromString } from './transforms.js'
import { parseAllowedRange } from '../safeUrl.js'
import { isValidRealBucketPrefix } from '../../components/persistentStorage/realBucketNaming.js'
import {
  DEFAULT_BOOTSTRAP_ADDRESSES,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  DEFAULT_MAX_CONNECTIONS_PER_MINUTE,
  DEFAULT_UNSAFE_URLS,
  DEFAULT_FILTER_ANNOUNCED_ADDRESSES,
  DEFAULT_DB_INIT_MAX_ATTEMPTS,
  DEFAULT_DB_INIT_RETRY_DELAY,
  DEFAULT_DB_INIT_MAX_RETRY_DELAY
} from './constants.js'
import {
  P2P_TIMEOUT_DEFAULTS,
  P2P_BUDGET_MIN_MS,
  SENDTO_MAX_ATTEMPTS_CAP,
  SENDTO_MAX_CONCURRENCY_CAP,
  normalizeP2pBudget
} from '../../components/P2P/timeouts.js'
import { MAX_SUBSIDY_PROVIDERS_PER_LOCK } from '../../components/core/utils/subsidyProviders.js'

// Smallest positive per-bucket disk quota the node will accept (bytes). A positive but tiny limit
// is dangerous: on XFS a block hard limit below the 512-byte basic block unit rounds down to 0,
// which XFS treats as UNLIMITED — an operator who typed a small number would silently get no cap at
// all. 1 MiB is comfortably above that granularity on both XFS and ext4 and is a sane floor for a
// real bucket. 0 stays valid (quota deliberately disabled).
export const PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES = 1024 * 1024

function isValidUrl(urlString: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new URL(urlString)
    return true
  } catch {
    return false
  }
}

// SERVICE_HF_MIRROR_URL: http(s) URL with a host, or undefined (unset, empty or invalid).
function parseServiceHfMirrorUrl(value: string | undefined): string | undefined {
  const v = value?.trim()
  if (!v) return undefined
  try {
    const url = new URL(v)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return v
  } catch {}
  CONFIG_LOGGER.error(
    `serviceHfMirrorUrl "${v}" is not an http(s) URL — services start without the HF mirror`
  )
  return undefined
}

/**
 * One schema shape for every P2P timeout / attempt budget.
 *
 * `z.coerce.number()` with no positivity constraint disagreed with `timeouts.ts` in two ways
 * that were both measured:
 *
 *   - `P2P_SENDTO_DIAL_MS=` (the empty-value idiom every line of `.env.example` uses) reached
 *     the schema as `''`, coerced to `0`, and passed validation - so `config` said 0ms while
 *     the code used 15000ms;
 *   - `P2P_SENDTO_DIAL_MS=15s` coerced to `NaN`, which `z.number()` rejects, so
 *     `buildConfig` threw and **the node refused to boot** - the exact opposite of the
 *     behaviour `timeouts.ts` documents ("a blank, malformed, zero or negative value is
 *     ignored"). Adding 13 keys to the schema had silently turned a lenient fallback into a
 *     startup-fatal for a typo in a tuning knob.
 *
 * The rule is now shared code, not a re-implementation: `normalizeP2pBudget` is the same
 * function the `P2P_TIMEOUTS` getters use, so the schema and the getters cannot drift. Anything
 * it rejects becomes `undefined` here, which lets `.default()` supply exactly the number the
 * getter would have fallen back to. `.int().positive()` is declared on the inner schema as
 * well - it can only ever be reached by a value that came straight from `config.json`, and it
 * keeps the constraint visible in the schema itself.
 *
 * `max` and `min` are the same bounds the matching getter passes, and they have to be passed
 * on both halves or the two disagree again - that drift is the whole reason the rule is shared
 * code. Millisecond budgets take `P2P_BUDGET_MIN_MS`; the two keys that are counts rather than
 * durations take no floor beyond the implicit 1.
 */
const p2pBudget = (fallback: number, max?: number, min?: number) =>
  z.preprocess(
    (value) => normalizeP2pBudget(value, max, min),
    z.number().int().positive().optional().default(fallback)
  )

export const SupportedNetworkSchema = z.object({
  chainId: z.number(),
  rpc: z.string(),
  network: z.string().optional(),
  chunkSize: z.number().optional(),
  startBlock: z.number().optional(),
  fallbackRPCs: z.array(z.string()).optional()
})

export const RPCSSchema = z.record(z.string(), SupportedNetworkSchema)

export const AccessListContractSchema = z.preprocess(
  (val) => {
    // If it's not a plain object, normalize to null
    if (val === null) return null
    // If it's a JSON string, try to parse it
    if (typeof val === 'string') {
      try {
        val = JSON.parse(val)
      } catch {
        return null
      }
    }

    if (typeof val !== 'object' || Array.isArray(val)) return null

    return val
  },
  z.record(z.string(), z.array(z.string())).nullable()
)

// Per-chain map of Subsidy Provider contract addresses `{ "<chainId>": ["0x.."] }`, passed to
// the escrow at lock and claim time. Same shape as AccessListContract, but each chain's addresses
// are normalized to their EIP-55 checksummed form via ethers `getAddress` and de-duplicated.
// Anything malformed (bad JSON, not a per-chain object, an invalid address, or more than
// `MAX_SUBSIDY_PROVIDERS_PER_LOCK` unique providers on a chain) collapses the whole map to `null`
// rather than throwing, so a typo in this optional knob can never keep the node from booting.
export const SubsidyProvidersSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return null
    if (typeof val === 'string') {
      try {
        val = JSON.parse(val)
      } catch {
        return null
      }
    }
    if (typeof val !== 'object' || Array.isArray(val)) return null
    try {
      const checksummed: Record<string, string[]> = {}
      for (const [chainId, addresses] of Object.entries(val as Record<string, unknown>)) {
        // Keys must be canonical decimal chain ids (matching `String(chainId)` used by
        // Escrow.getSubsidyProvidersForChain); reject hex/whitespace/leading-zero/non-numeric
        // keys that would otherwise be stored but never matched at claim time.
        if (!/^[1-9]\d*$/.test(chainId)) return null
        if (!Array.isArray(addresses)) return null
        // Checksum + de-duplicate: the escrow counts UNIQUE sponsors, so duplicates are one
        // sponsor. This is also the default list handed to createLock/claimLock when a request
        // supplies no override, so it must obey the same per-lock cap the request path enforces.
        const unique = Array.from(
          new Set(addresses.map((addr) => getAddress(addr as string)))
        )
        if (unique.length > MAX_SUBSIDY_PROVIDERS_PER_LOCK) {
          // A configured list above the escrow's `maxSponsorsPerLock()` would make every default
          // lock/claim for this chain revert "Too many sponsors"; treat it as invalid config.
          CONFIG_LOGGER.error(
            `SUBSIDY_PROVIDERS for chain ${chainId} has ${unique.length} unique providers; max is ${MAX_SUBSIDY_PROVIDERS_PER_LOCK} per lock`
          )
          return null
        }
        checksummed[chainId] = unique
      }
      return checksummed
    } catch (error) {
      CONFIG_LOGGER.error(`Invalid address in SUBSIDY_PROVIDERS: ${error.message}`)
      return null
    }
  },
  z.record(z.string(), z.array(z.string())).nullable()
)

// Map of Subsidy Provider contract address → the docker image references that address is allowed
// to subsidize: `{ "0x..": ["image:tag", "image@sha256:.."] }`. Modeled on SubsidyProvidersSchema:
// anything malformed (bad JSON, not an object, an invalid address key, or a non-array/non-string
// image list) collapses the WHOLE map to `null` rather than throwing, so a typo in this optional
// knob can never keep the node from booting. IMPORTANT: because this is an anti-abuse gate, `null`
// means the gate is OFF (no restrictions) — a malformed value is therefore fail-OPEN (every image
// stays subsidized), so each collapse is logged at `error` for the operator to notice. The address
// KEY is checksummed (EIP-55) so it matches the checksummed effective subsidy list at gate time,
// and keys that differ only in case are merged (de-duped) rather than silently overwriting; the
// image entries are trimmed (empties dropped) but NOT otherwise validated — they are docker
// references, not addresses. Note `{}` (zero keys) is a valid, boot-safe value meaning "no
// restrictions" (identical to unset), so it must NOT collapse to null.
export const SubsidyProviderAllowedImagesSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return null
    if (typeof val === 'string') {
      try {
        val = JSON.parse(val)
      } catch (error) {
        CONFIG_LOGGER.error(
          `SUBSIDY_PROVIDER_ALLOWED_IMAGES is not valid JSON — the image gate is DISABLED (no restrictions): ${error.message}`
        )
        return null
      }
    }
    if (typeof val !== 'object' || Array.isArray(val)) {
      CONFIG_LOGGER.error(
        'SUBSIDY_PROVIDER_ALLOWED_IMAGES must be a JSON object { "0x..": ["image:tag", ..] } — the image gate is DISABLED (no restrictions)'
      )
      return null
    }
    try {
      const checksummed: Record<string, string[]> = {}
      for (const [addr, images] of Object.entries(val as Record<string, unknown>)) {
        if (!Array.isArray(images)) {
          CONFIG_LOGGER.error(
            `SUBSIDY_PROVIDER_ALLOWED_IMAGES: the value for "${addr}" must be an array of image references — the image gate is DISABLED (no restrictions)`
          )
          return null
        }
        const cleaned: string[] = []
        for (const image of images) {
          if (typeof image !== 'string') {
            CONFIG_LOGGER.error(
              `SUBSIDY_PROVIDER_ALLOWED_IMAGES: the image list for "${addr}" must contain only strings — the image gate is DISABLED (no restrictions)`
            )
            return null
          }
          const trimmed = image.trim()
          if (trimmed.length > 0) cleaned.push(trimmed)
        }
        // getAddress throws on an invalid address key → the catch collapses the whole map to null.
        const key = getAddress(addr)
        // Two keys that checksum to the same address (e.g. differ only in case) are merged, not
        // overwritten, so one entry can't silently shadow another.
        const existing = checksummed[key]
        checksummed[key] = existing
          ? Array.from(new Set([...existing, ...cleaned]))
          : cleaned
      }
      return checksummed
    } catch (error) {
      CONFIG_LOGGER.error(
        `Invalid address key in SUBSIDY_PROVIDER_ALLOWED_IMAGES — the image gate is DISABLED (no restrictions): ${error.message}`
      )
      return null
    }
  },
  z.record(z.string(), z.array(z.string())).nullable()
)

export const OceanNodeConfigKeysSchema = z.object({
  privateKey: z.any().optional().nullable(),
  type: z.string().optional().default('raw')
})

export const DenyListSchema = z.object({
  peers: z.array(z.string()).default([]),
  ips: z.array(z.string()).default([])
})

export const FeeAmountSchema = z.object({
  amount: z.number(),
  unit: z.string()
})

export const FeeTokensSchema = z.object({
  chain: z.string(),
  token: z.string()
})

export const FeeStrategySchema = z.object({
  feeTokens: z.array(FeeTokensSchema).optional(),
  feeAmount: FeeAmountSchema.optional()
})

export const OceanNodeDBConfigSchema = z.object({
  dbType: z.enum(DATABASE_TYPES, {
    error: `DB_TYPE is required and must be one of: ${DATABASE_TYPES.join(', ')}`
  }),
  url: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional()
})

export const PersistentStorageConfigSchema = z
  .object({
    enabled: z.boolean().optional().default(false),
    type: z.enum(['localfs', 's3']).optional().default('localfs'),
    accessLists: jsonFromString(
      z.array(z.record(z.string(), z.array(z.string()))),
      'accessLists'
    )
      .optional()
      .default([]),
    // Unless true, bucket accessLists are ignored and only the bucket owner can use it.
    allowBucketSharing: booleanFromString.optional().default(false),
    // When true, the node refuses to start unless kernel project quotas are available on the
    // localfs folder. Default false (warn + fall back to soft du accounting).
    quotaEnforced: booleanFromString.optional().default(false),
    // Node-defined per-bucket disk quota (bytes) applied to every bucket. 0 = no quota.
    maxBucketSizeBytes: z.coerce.number().int().nonnegative().optional().default(0),
    // Max buckets per owner; 0 = unlimited (default). Bounds row/inode growth from repeated creates.
    maxBucketsPerOwner: z.coerce.number().int().nonnegative().optional().default(0),
    // Optional paid-bucket billing as operator-defined PACKS, configured like compute env `fees`:
    // keyed by chainId -> list of per-token groups -> list of packs. Absent / no packs => free mode.
    pricing: z
      .object({
        // { [chainId]: [ { feeToken, packs: [ { id, sizeGB, durationDays, price } ] } ] }
        packs: z.record(
          z.string(),
          z.array(
            z.object({
              feeToken: z.string().min(1),
              packs: z
                .array(
                  z.object({
                    id: z.string().min(1),
                    // Whole GB (the sizeGB column is an integer: BIGINT / ES long).
                    sizeGB: z.coerce.number().int().positive(),
                    durationDays: z.coerce.number().int().positive(),
                    // Price may be fractional (e.g. 0.5 token); charged whole per purchase.
                    // 0 = FREE pack (no escrow payment; may be gated by `accessList`).
                    price: z.coerce.number().nonnegative(),
                    // Optional access gate: array of { [chainId]: [accessListContractAddress, ...] }.
                    // When present (non-empty), only on-chain members of one of these access lists may
                    // buy/renew this pack. Omitted/empty => public pack.
                    accessList: z
                      .array(z.record(z.string(), z.array(z.string())))
                      .optional()
                  })
                )
                .min(1, 'each pricing.packs group must list at least one pack')
            })
          )
        ),
        deleteGraceDays: z.coerce.number().int().nonnegative().optional().default(7),
        maxValidityDays: z.coerce.number().int().positive().optional().default(365)
      })
      .optional(),
    options: z.any().optional()
  })
  .superRefine((data, ctx) => {
    if (!data.enabled) return

    // Reject a positive-but-tiny per-bucket quota: on XFS a block hard limit below 512 bytes
    // becomes "unlimited", so an operator who meant to cap buckets would silently get no cap.
    if (
      typeof data.maxBucketSizeBytes === 'number' &&
      data.maxBucketSizeBytes > 0 &&
      data.maxBucketSizeBytes < PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `persistentStorage.maxBucketSizeBytes must be 0 (no quota) or at least ` +
          `${PERSISTENT_STORAGE_MIN_BUCKET_SIZE_BYTES} bytes (1 MiB); a smaller positive value ` +
          `can round down to an unlimited quota on XFS`,
        path: ['maxBucketSizeBytes']
      })
    }

    // Validate packs: numeric chain keys, one group per token per chain (resolvePack takes the FIRST
    // matching token group, so a second group for the same token — even case-variant — would hide its
    // packs), unique ids within each group, and no pack whose single duration exceeds the max validity
    // window (it could then never be purchased).
    if (data.pricing && data.pricing.packs) {
      const maxValidityDays = data.pricing.maxValidityDays ?? 365
      const isAddr = (a: unknown): boolean =>
        typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)
      // Track whether any PUBLIC (ungated) free pack (price 0) is offered — combined with an
      // unlimited per-owner cap it is a free-bucket flood DoS (checked after the loop).
      let hasPublicFreePack = false
      for (const [chainId, groups] of Object.entries(data.pricing.packs)) {
        if (!/^\d+$/.test(chainId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `persistentStorage.pricing.packs: chain key "${chainId}" must be a numeric chain id`,
            path: ['pricing', 'packs', chainId]
          })
        }
        const seenTokens = new Set<string>()
        for (const group of groups as any[]) {
          const tokenKey = String(group.feeToken ?? '').toLowerCase()
          if (seenTokens.has(tokenKey)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `persistentStorage.pricing.packs: duplicate feeToken group "${group.feeToken}" on chain ${chainId} (merge them — later groups are unreachable)`,
              path: ['pricing', 'packs', chainId]
            })
          }
          seenTokens.add(tokenKey)
          const seen = new Set<string>()
          for (const pack of group.packs as any[]) {
            if (seen.has(pack.id)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `persistentStorage.pricing.packs: duplicate pack id "${pack.id}" for token ${group.feeToken} on chain ${chainId}`,
                path: ['pricing', 'packs', chainId]
              })
            }
            seen.add(pack.id)
            if (pack.durationDays > maxValidityDays) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `persistentStorage.pricing: pack "${pack.id}" duration (${pack.durationDays}d) exceeds maxValidityDays (${maxValidityDays}d) — it could never be purchased`,
                path: ['pricing', 'packs', chainId]
              })
            }
            // Validate an optional access gate: if `accessList` is present, it must actually gate —
            // at least one entry carrying at least one valid contract address. A non-empty list with
            // no usable address (`[{}]`, `[{ "8996": [] }]`, a bad address) would make the pack
            // silently unbuyable by EVERYONE (fail-closed deny-all) with no startup signal, so reject
            // it at config time instead.
            const lists = pack.accessList
            const gated = Array.isArray(lists) && lists.length > 0
            if (gated) {
              const anyAddress = (lists as any[]).some(
                (m) =>
                  m &&
                  typeof m === 'object' &&
                  Object.values(m).some(
                    (addrs) => Array.isArray(addrs) && (addrs as any[]).some(isAddr)
                  )
              )
              if (!anyAddress) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: `persistentStorage.pricing: pack "${pack.id}" has an accessList with no valid contract address — it would be unbuyable by everyone. Add an access-list contract address, or remove accessList to make the pack public.`,
                  path: ['pricing', 'packs', chainId]
                })
              }
            }
            // A public (ungated) free pack has no barrier to creation at all.
            if (pack.price === 0 && !gated) hasPublicFreePack = true
          }
        }
      }
      // DoS guard: a public free pack with an unlimited per-owner cap lets one address create
      // unbounded free buckets (each reserving its full sizeGB quota) — the escrow charge that
      // otherwise bounds creation is absent at price 0. Require a finite cap in that pairing. (A
      // GATED free pack is bounded to its on-chain access-list members, so it is exempt.)
      if (hasPublicFreePack && (data.maxBucketsPerOwner ?? 0) === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'persistentStorage: a public (ungated) free pack (price 0) requires a non-zero ' +
            'maxBucketsPerOwner, otherwise one address can create unlimited free buckets. Set ' +
            'maxBucketsPerOwner > 0, or gate the free pack with an accessList.',
          path: ['maxBucketsPerOwner']
        })
      }
    }

    if (data.type === 'localfs') {
      if (!data.options || typeof data.options !== 'object') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'persistentStorage.options must be an object for localfs',
          path: ['options']
        })
        return
      }
      if (
        typeof (data.options as any).folder !== 'string' ||
        !(data.options as any).folder
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'persistentStorage.options.folder is required for localfs',
          path: ['options', 'folder']
        })
      }
    }

    if (data.type === 's3') {
      if (!data.options || typeof data.options !== 'object') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'persistentStorage.options must be an object for s3',
          path: ['options']
        })
        return
      }
      const required = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey']
      for (const key of required) {
        if (
          typeof (data.options as any)[key] !== 'string' ||
          !(data.options as any)[key]
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `persistentStorage.options.${key} is required for s3`,
            path: ['options', key]
          })
        }
      }
      // objectKey is an optional key prefix; when present it must be a string.
      const { objectKey } = data.options as any
      if (objectKey !== undefined && typeof objectKey !== 'string') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'persistentStorage.options.objectKey must be a string when provided',
          path: ['options', 'objectKey']
        })
      }
      // volumePlugin is the optional Docker volume plugin name (Phase 3 mounting); a string.
      const { volumePlugin } = data.options as any
      if (volumePlugin !== undefined && typeof volumePlugin !== 'string') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'persistentStorage.options.volumePlugin must be a string when provided',
          path: ['options', 'volumePlugin']
        })
      }
      // vfsCacheMaxSize is the optional fallback cap for the compute-mount VFS cache; a string.
      const { vfsCacheMaxSize } = data.options as any
      if (vfsCacheMaxSize !== undefined && typeof vfsCacheMaxSize !== 'string') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'persistentStorage.options.vfsCacheMaxSize must be a string when provided',
          path: ['options', 'vfsCacheMaxSize']
        })
      }
      // Optional string fields for the S3 backend layout / RGW Admin Ops.
      for (const key of [
        'adminEndpoint',
        'adminPath',
        'adminAccessKeyId',
        'adminSecretAccessKey',
        'bucketOwnerUid',
        'realBucketPrefix'
      ]) {
        const v = (data.options as any)[key]
        if (v !== undefined && typeof v !== 'string') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `persistentStorage.options.${key} must be a string when provided`,
            path: ['options', key]
          })
        }
      }
      // mode selects the backend layout; only two values are valid.
      const { mode } = data.options as any
      if (mode !== undefined && mode !== 'prefix' && mode !== 'realBucket') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "persistentStorage.options.mode must be 'prefix' or 'realBucket'",
          path: ['options', 'mode']
        })
      }
      // realBucket mode (Ceph RGW) hard-caps each bucket via the Admin Ops API, which needs admin
      // credentials and the owning uid. Fail fast at startup if any is missing.
      if (mode === 'realBucket') {
        for (const key of [
          'adminAccessKeyId',
          'adminSecretAccessKey',
          'bucketOwnerUid'
        ]) {
          const v = (data.options as any)[key]
          if (typeof v !== 'string' || !v) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `persistentStorage.options.${key} is required when mode is 'realBucket'`,
              path: ['options', key]
            })
          }
        }
        // realBucket mode's whole purpose is a hard per-bucket cap, so a positive maxBucketSizeBytes is
        // required — but that check is deferred to builder.ts, AFTER the PERSISTENT_STORAGE_MAX_BUCKET_SIZE
        // env override is applied: this refinement runs on the parsed JSON only, where an env-supplied
        // quota is not yet visible and would be wrongly seen as the default 0. The backend constructor
        // also enforces it (defence in depth, post-override).
        // realBucketPrefix is concatenated with a 36-char UUID to form the real bucket name, so it must
        // yield a DNS-compliant name. Validate with the SAME rule the backend constructor enforces.
        const { realBucketPrefix } = data.options as any
        if (
          realBucketPrefix !== undefined &&
          !isValidRealBucketPrefix(realBucketPrefix)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "persistentStorage.options.realBucketPrefix must be a lowercase DNS-safe prefix (only [a-z0-9.-], starting alphanumeric, no '..', short enough to leave room for the 36-char bucket id)",
            path: ['options', 'realBucketPrefix']
          })
        }
      }
    }
  })

export const DockerRegistryAuthSchema = z
  .object({
    username: z.string().optional(),
    password: z.string().optional(),
    auth: z.string().optional()
  })
  .refine(
    (data) => {
      // Either 'auth' is provided, OR both 'username' and 'password' are provided
      return (
        (data.auth !== undefined && data.auth !== '') ||
        (data.username !== undefined &&
          data.username !== '' &&
          data.password !== undefined &&
          data.password !== '')
      )
    },
    {
      message:
        "Either 'auth' must be provided, or both 'username' and 'password' must be provided"
    }
  )

export const DockerRegistrysSchema = z.record(z.string(), DockerRegistryAuthSchema)

// A constraint targets EITHER a single resource by `id` OR a group of resources by `type`
// (aggregated). `perUnit` (default true) keeps the historical ratio semantics
// (requiredMin = parentAmount * min); `perUnit:false` makes min/max an absolute floor/ceiling
// enforced only when the parent resource is requested.
// NOTE: keep `perUnit` optional() with no .default() — a default would inject `perUnit:true`
// into every parsed constraint and break existing deep-equal expectations on constraints.
const ResourceConstraintSchema = z
  .object({
    id: z.string().optional(),
    type: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    perUnit: z.boolean().optional(),
    aggregate: z.boolean().optional()
  })
  .refine((c) => c.id !== undefined || c.type !== undefined, {
    message: 'Each resource constraint must specify either "id" or "type"'
  })
  .refine((c) => !(c.id !== undefined && c.type !== undefined), {
    message: '"id" and "type" are mutually exclusive in a resource constraint'
  })
  .refine((c) => !(c.aggregate === true && c.type !== undefined), {
    message: 'aggregate constraints must target a single "id", not a "type" group'
  })

// cpuList shape: comma-separated core IDs and/or integer ranges ("3", "0-1,3") — no
// spaces, signs or floats. Every dash-separated piece of a part must be a plain
// integer; the semantic rules (range right > left, parts ascending and
// non-overlapping) are checked in validateCpuList below.
const CPU_ID_REGEX = /^\d+$/

export function validateCpuList(
  value: string,
  ctx: z.RefinementCtx,
  path: (string | number)[]
): void {
  let prevEnd = -1
  let prevPart = ''
  for (const part of value.split(',')) {
    const pieces = part.split('-')
    if (pieces.length > 2 || !pieces.every((p) => CPU_ID_REGEX.test(p))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cpuList "${value}" is invalid: expected comma-separated core IDs and/or integer ranges like "3", "0-1,3" or "0-15,32-47" (spaces, floats and negative values are not allowed)`,
        path
      })
      return
    }
    const isRange = pieces.length === 2
    const [start, end] = isRange
      ? pieces.map(Number)
      : [Number(pieces[0]), Number(pieces[0])]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cpuList range "${part}": core IDs are too large to be valid CPU IDs`,
        path
      })
      continue
    }
    if (isRange && end <= start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cpuList range "${part}": right side must be strictly greater than left side`,
        path
      })
    }
    if (prevPart && start <= prevEnd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cpuList ranges "${prevPart}" and "${part}": ranges must be ascending and non-overlapping`,
        path
      })
    }
    if (end > 8192) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cpuList range "${part}": core ID exceeds maximum supported limit`,
        path
      })
    }
    prevEnd = Math.max(prevEnd, end)
    prevPart = part
  }
}

export const ComputeResourceSchema = z
  .object({
    id: z.string(),
    total: z.number().optional(),
    cpuList: z.string().optional(),
    description: z.string().optional(),
    type: z.string().optional(),
    kind: z.enum(['discrete', 'fungible']).optional(),
    shareable: z.boolean().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    inUse: z.number().optional(),
    init: z.any().optional(),
    platform: z.string().optional(),
    memoryTotal: z.string().optional(),
    driverVersion: z.string().optional(),
    constraints: z.array(ResourceConstraintSchema).optional()
  })
  .superRefine((res, ctx) => {
    // GPU resources must declare their VRAM (`memoryTotal`): consumers rely on it to size
    // workloads, and it is exposed verbatim in getComputeEnvironments. It is only informational
    // for other resource kinds, so the requirement is gated on `type: "gpu"`.
    if (String(res.type ?? '').toLowerCase() === 'gpu') {
      if (res.memoryTotal === undefined || String(res.memoryTotal).trim() === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `GPU resource "${res.id}": "memoryTotal" (VRAM, e.g. "16 GiB" or "40960 MiB") is required`,
          path: ['memoryTotal']
        })
      } else {
        const bytes = parseMemoryTotalToBytes(res.memoryTotal)
        if (bytes === undefined || bytes <= 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `GPU resource "${res.id}": "memoryTotal" ("${res.memoryTotal}") is not a valid VRAM amount — use a number with an optional unit, e.g. "16 GiB", "40960 MiB" or "8GB"`,
            path: ['memoryTotal']
          })
        }
      }
    }
    if (res.cpuList === undefined) return
    if (res.id !== 'cpu') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource "${res.id}": "cpuList" is only valid on the cpu resource`,
        path: ['cpuList']
      })
      return
    }
    if (res.total !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Resource "cpu": specify either "total" or "cpuList", not both`,
        path: ['cpuList']
      })
    }
    validateCpuList(res.cpuList, ctx, ['cpuList'])
  })

export const EnvironmentResourceRefSchema = z
  .object({
    id: z.string(),
    total: z.number().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    constraints: z.array(ResourceConstraintSchema).optional()
  })
  .passthrough()

// ── Per-environment capability flags ──────────────────────────────────

const ComputeEnvFeaturesSchema = z
  .object({
    computeJobs: z.boolean().optional().default(true),
    services: z.boolean().optional().default(true),
    // Per-service persistent cache volume (SERVICE_CACHE_PATH). Enabled unless explicitly
    // set to false; left undefined, the runtime treats it as enabled.
    serviceCache: z.boolean().optional()
  })
  .strict() // reject unknown feature keys (catches typos like "computejobs")

// ── Template resource requirements ────────────────────────────────────

// Advisory recommendations only: the node never gates SERVICE_START on them (choosing an
// environment is the client's job). There is no `min` — environment minima, granularity and
// constraints are what the node enforces. A template still using the retired
// `requiredResources` / `min` shape fails here and the loader skips it with a warning.

const NonNegativeNumber = z.number().finite().min(0)
const PositiveNumber = z.number().finite().positive()

// One allowed way to spread the recommended VRAM over identical GPUs of one type on one host.
const GpuLayoutSchema = z
  .object({
    gpuCount: z.number().int().min(1).max(64),
    vramPerGpu: PositiveNumber.optional()
  })
  .strict()
  .superRefine((l, ctx) => {
    if (l.gpuCount === 1 && l.vramPerGpu !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a one-GPU layout uses "recommended" as its VRAM; omit vramPerGpu',
        path: ['vramPerGpu']
      })
    }
    if (l.gpuCount > 1 && l.vramPerGpu === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a multi-GPU layout must state vramPerGpu (GB per GPU)',
        path: ['vramPerGpu']
      })
    }
  })

const CpuRequirementSchema = z
  .object({
    id: z.literal('cpu'),
    recommended: NonNegativeNumber,
    unit: z.literal('cores'),
    description: z.string().optional()
  })
  .strict()

const MemoryRequirementSchema = z
  .object({
    id: z.enum(['ram', 'disk']),
    recommended: NonNegativeNumber, // decimal GB
    unit: z.literal('GB'),
    description: z.string().optional()
  })
  .strict()

const GpuRequirementSchema = z
  .object({
    kind: z.literal('discrete'),
    type: z.literal('gpu'),
    recommended: PositiveNumber, // TOTAL VRAM, decimal GB
    unit: z.literal('GB'),
    layouts: z.array(GpuLayoutSchema).nonempty().max(8),
    gpuCountEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    description: z.string().optional()
  })
  .strict()
  .superRefine((r, ctx) => {
    r.layouts.forEach((l, i) => {
      if (i > 0 && l.gpuCount <= r.layouts[i - 1].gpuCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'layouts must be strictly ascending by gpuCount',
          path: ['layouts', i]
        })
      }
      const total = l.gpuCount * (l.vramPerGpu ?? r.recommended)
      // Compare with a small tolerance (1e-6 GB ≈ 1 KB — far below any real VRAM granularity).
      if (total < r.recommended - 1e-6) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'gpuCount x vramPerGpu is below the recommended total VRAM',
          path: ['layouts', i]
        })
      }
    })
  })

export const TemplateResourceRequirementSchema = z.union([
  CpuRequirementSchema,
  MemoryRequirementSchema,
  GpuRequirementSchema
])

export const RecommendedResourcesSchema = z
  .array(TemplateResourceRequirementSchema)
  .superRefine((list, ctx) => {
    const seen = new Set<string>()
    list.forEach((r, i) => {
      const key = 'id' in r ? r.id : 'gpu'
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate "${key}" requirement`,
          path: [i]
        })
      }
      seen.add(key)
    })
  })

// ── Template ──────────────────────────────────────────────────────────

const UserConfigurableEnvVarSchema = z
  .object({
    key: z.string().min(1),
    validation: z.string().optional(),
    sensitive: z.boolean().optional(),
    // Advisory only — the node never rejects a start for a missing value; clients use it to
    // decide whether to prompt (e.g. HF_TOKEN for a gated model).
    required: z.boolean().optional()
  })
  .strict()

// Catalogue classification. Purely descriptive: none of it changes how the container runs,
// it travels to clients through the sanitizer and drives how the entry is presented.
const TemplateIncludedItemSchema = z
  .object({
    name: z.string().min(1),
    kind: z.enum(['model', 'workflow', 'customnode', 'other']),
    sizeGb: z.number().positive().optional(),
    repoId: z.string().min(1).optional(),
    url: z.string().url().optional()
  })
  .strict()

const ServiceTemplateWorkflowSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_.-]+$/, {
      message: 'Workflow id must match [A-Za-z0-9_.-]+'
    }),
    name: z.string().min(1),
    description: z.string().optional(),
    file: z.string().min(1).optional(),
    graph: z.unknown().optional()
  })
  .strict()
  .refine((w) => !!w.file !== !!w.graph, {
    message: 'A workflow must set exactly one of "file" or "graph"'
  })

// template ids (and command index) already warned about for shell invocation
const shellTemplateWarnings = new Set<string>()

export const ServiceTemplateSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
      message: 'Template id must match [a-z0-9][a-z0-9_-]{0,63}'
    }),
    name: z.string().optional(),
    description: z.string().optional(),
    // Catalogue metadata (all optional; absent `kind` means 'service'). 'bundle' and 'curated' are
    // both built on a parent `service`; 'curated' is a hand-picked model template: a fixed model +
    // fixed serve args, no user command/model override (e.g. a vLLM-served model).
    kind: z.enum(['service', 'bundle', 'curated']).optional(),
    service: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
        message: '"service" must be a template id matching [a-z0-9][a-z0-9_-]{0,63}'
      })
      .optional(),
    outcome: z.string().min(1).optional(),
    category: z
      .enum([
        'image',
        'video',
        'llm',
        'serving',
        'notebook',
        'embeddings',
        'app',
        'other'
      ])
      .optional(),
    includes: z.array(TemplateIncludedItemSchema).optional(),
    // true: left out of the dashboard catalogue, still reachable by a direct link
    unlisted: z.boolean().optional(),
    // catalogue position, lowest first; entries without one follow, in node order
    order: z.number().int().optional(),
    image: z.string().min(1),
    tag: z.string().min(1).optional(),
    checksum: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    dockerfile: z.string().min(1).optional(),
    additionalDockerFiles: z.record(z.string(), z.string()).optional(),
    exposedPorts: z.array(z.number().int().min(1).max(65535)).min(1),
    secureTls: z.array(z.number().int()).optional(),
    envVars: z.record(z.string(), z.string()).optional(),
    userConfigurableEnvVars: z.array(UserConfigurableEnvVarSchema).optional(),
    command: z.array(z.string()).optional(),
    commandFile: z.string().min(1).optional(),
    entrypoint: z.array(z.string()).optional(),
    recommendedResources: RecommendedResourcesSchema.optional(),
    workflows: z.array(ServiceTemplateWorkflowSchema).optional()
  })
  // Not .strict(): the catalogue ships on its own schedule, so a key added for a newer node
  // (one this node's schema does not yet know) must be dropped here, not make this node skip
  // the whole template.
  .superRefine((tmpl, ctx) => {
    // Validate each regex in userConfigurableEnvVars.validation compiles
    ;(tmpl.userConfigurableEnvVars ?? []).forEach((uvar, i) => {
      if (uvar.validation) {
        try {
          // eslint-disable-next-line no-new
          new RegExp(uvar.validation)
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `userConfigurableEnvVars[${i}].validation is not a valid regex: "${uvar.validation}"`,
            path: ['userConfigurableEnvVars', i, 'validation']
          })
        }
      }
    })

    // Duplicate userConfigurableEnvVars keys are ambiguous: a client cannot tell which
    // declaration (and which validation regex) applies, and the gpuCountEnv layout check below
    // resolves the key with .find(), so it would only ever see the first. Reject duplicates,
    // pointing at each later occurrence, so every linked variable has one authoritative regex.
    const seenEnvKeys = new Set<string>()
    ;(tmpl.userConfigurableEnvVars ?? []).forEach((uvar, i) => {
      if (seenEnvKeys.has(uvar.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `userConfigurableEnvVars[${i}].key "${uvar.key}" is declared more than once — keys must be unique`,
          path: ['userConfigurableEnvVars', i, 'key']
        })
      } else {
        seenEnvKeys.add(uvar.key)
      }
    })

    // A GPU recommendation's `gpuCountEnv` names the user-set env var that forces the exact
    // GPU width at runtime, so clients can only offer layouts that var accepts.
    const gpu = (tmpl.recommendedResources ?? []).find(
      (r): r is Extract<typeof r, { type: 'gpu' }> => 'type' in r && r.type === 'gpu'
    )
    if (gpu?.gpuCountEnv) {
      const key = gpu.gpuCountEnv
      const env = (tmpl.userConfigurableEnvVars ?? []).find((v) => v.key === key)
      if (!env) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'gpuCountEnv must reference a declared userConfigurableEnvVars key',
          path: ['recommendedResources']
        })
      } else if (env.validation) {
        // an uncompilable regex is already reported by the loop above
        let re: RegExp | undefined
        try {
          // eslint-disable-next-line security/detect-non-literal-regexp
          re = new RegExp(env.validation)
        } catch {
          re = undefined
        }
        gpu.layouts.forEach((l, i) => {
          if (re && !re.test(String(l.gpuCount))) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `layouts[${i}].gpuCount ${l.gpuCount} is not accepted by ${key}'s validation`,
              path: ['recommendedResources']
            })
          }
        })
      }
      // envVars values are stripped before templates reach clients (compute_engines.ts), so
      // an operator-fixed forced width would be invisible to every planner.
      if (tmpl.envVars && Object.hasOwn(tmpl.envVars, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'gpuCountEnv must not be an operator-fixed envVars key: clients cannot see its value',
          path: ['recommendedResources']
        })
      }
    }

    // Warn on shell-injection-prone command patterns (security plan #3)
    ;(tmpl.command ?? []).forEach((arg, i) => {
      if (/sh\s+-c|`/.test(arg)) {
        // templates are re-parsed on every getTemplates request: warn once per template
        const warnKey = `${tmpl.id}:${i}`
        const message =
          `Template "${tmpl.id}" command[${i}] contains shell invocation. ` +
          'This enables injection when userData values are substituted.'
        if (shellTemplateWarnings.has(warnKey)) {
          CONFIG_LOGGER.debug(message)
        } else {
          shellTemplateWarnings.add(warnKey)
          CONFIG_LOGGER.warn(message)
        }
      }
    })

    // Image spec mutual exclusion
    const imageModesSet = [!!tmpl.tag, !!tmpl.checksum, !!tmpl.dockerfile].filter(
      Boolean
    ).length
    if (imageModesSet > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          '"tag", "checksum", and "dockerfile" are mutually exclusive — set at most one',
        path: ['image']
      })
    }
    if (tmpl.additionalDockerFiles && !tmpl.dockerfile) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"additionalDockerFiles" requires "dockerfile"',
        path: ['additionalDockerFiles']
      })
    }

    // A bundle or curated template without a parent id renders as a plain service in clients (they
    // key the grouping off `service`), so a half-declared one is a template bug, not a variant.
    const hasParent = tmpl.kind === 'bundle' || tmpl.kind === 'curated'
    if (hasParent && !tmpl.service) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `"service" (the parent template id) is required when kind is "${tmpl.kind}"`,
        path: ['service']
      })
    }
    if (tmpl.service && !hasParent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          '"service" only applies to a bundle or curated template — set kind accordingly or drop it',
        path: ['service']
      })
    }

    if (tmpl.command && tmpl.commandFile) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"command" and "commandFile" are mutually exclusive — set at most one',
        path: ['commandFile']
      })
    }
  })

// ── Per-daemon service config (no templates here) ─────────────────────

export const ServiceOnDemandConfigSchema = z
  .object({
    enabled: z.boolean(),
    nodeHost: z.string().min(1),
    letsEncryptAcmePath: z.string().startsWith('/').optional(),
    hostPortRange: z
      .tuple([z.number().int().min(1024), z.number().int().max(65535)])
      .refine((r) => !r || r[0] < r[1], {
        message: 'hostPortRange[0] must be less than hostPortRange[1]'
      })
      .optional(),
    minDurationSeconds: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(DEFAULT_SERVICE_MIN_DURATION_SECONDS),
    maxDurationSeconds: z
      .number()
      .int()
      .min(60)
      .optional()
      .default(DEFAULT_SERVICE_MAX_DURATION_SECONDS),
    allowImageBuild: z.boolean().optional().default(false),
    // No schema default: the 300s fallback is applied once at runtime
    // (resolveBuildTimeoutSeconds), so an operator's value can win the resolution chain.
    buildTimeoutSeconds: z.number().int().min(1).optional()
  })
  .strict()

export const ComputeResourcesPricingInfoSchema = z.object({
  id: z.string(),
  price: z.number()
})

export const ComputeEnvFeesSchema = z.object({
  feeToken: z.string().optional(),
  prices: z.array(ComputeResourcesPricingInfoSchema).optional()
})

export const ComputeEnvironmentFreeOptionsSchema = z.object({
  minJobDuration: z.number().int().optional().default(60),
  maxJobDuration: z.number().int().optional().default(3600),
  maxJobs: z.number().int().optional().default(3),
  resources: z.array(ComputeResourceSchema).optional(),
  access: z
    .object({
      addresses: z.array(z.string()),
      accessLists: z
        .array(z.record(z.string(), z.array(z.string())))
        .nullable()
        .optional()
    })
    .optional(),
  allowImageBuild: z.boolean().optional().default(false),
  // No schema default: the 300s fallback is applied once at runtime
  // (resolveBuildTimeoutSeconds), so an operator's value can win the resolution chain.
  buildTimeoutSeconds: z.number().int().min(1).optional()
})

// Config-time schema for the free block — resources are refs, not full ComputeResource objects.
export const C2DEnvironmentFreeConfigSchema = z.object({
  minJobDuration: z.number().int().optional().default(60),
  maxJobDuration: z.number().int().optional().default(3600),
  maxJobs: z.number().int().optional().default(3),
  resources: z.array(EnvironmentResourceRefSchema).optional(),
  access: z
    .object({
      addresses: z.array(z.string()),
      accessLists: z
        .array(z.record(z.string(), z.array(z.string())))
        .nullable()
        .optional()
    })
    .optional(),
  allowImageBuild: z.boolean().optional().default(false),
  // No schema default: the 300s fallback is applied once at runtime
  // (resolveBuildTimeoutSeconds), so an operator's value can win the resolution chain.
  buildTimeoutSeconds: z.number().int().min(1).optional()
})

export const C2DEnvironmentConfigSchema = z
  .object({
    id: z.string().optional(),
    description: z.string().optional(),
    storageExpiry: z.number().int().optional().default(604800),
    minJobDuration: z.number().int().optional().default(60),
    maxJobDuration: z.number().int().optional().default(3600),
    // No default: absent means "fall back to this env's minJobDuration", resolved at engine
    // start and clamped up there if it sits below the daemon's serviceOnDemand.minDurationSeconds.
    minServiceDuration: z.number().int().min(0).optional(),
    // No default: absent means "inherit the daemon's serviceOnDemand.maxDurationSeconds",
    // which is resolved at engine start and clamped there if this exceeds it.
    maxServiceDuration: z.number().int().min(1).optional(),
    maxJobs: z.number().int().optional(),
    // No schema default: the 300s fallback is applied once at runtime
    // (resolveBuildTimeoutSeconds), so an operator's value can win the resolution chain.
    buildTimeoutSeconds: z.number().int().min(1).optional(),
    fees: z.record(z.string(), z.array(ComputeEnvFeesSchema)).optional(),
    access: z
      .object({
        addresses: z.array(z.string()),
        accessLists: z
          .array(z.record(z.string(), z.array(z.string())))
          .nullable()
          .optional()
      })
      .optional(),
    free: C2DEnvironmentFreeConfigSchema.optional(),
    resources: z.array(EnvironmentResourceRefSchema).optional(),
    enableNetwork: z.boolean().optional().default(false),
    features: ComputeEnvFeaturesSchema.optional().default({
      computeJobs: true,
      services: true
    })
  })
  .refine(
    (data) =>
      (data.fees !== undefined && Object.keys(data.fees).length > 0) ||
      (data.free !== undefined && data.free !== null),
    {
      message:
        'Each environment must have either a non-empty "fees" configuration or a "free" configuration'
    }
  )
  .refine((data) => data.storageExpiry >= data.maxJobDuration, {
    message: '"storageExpiry" should be greater than "maxJobDuration"'
  })

export const C2DDockerConfigSchema = z.array(
  z
    .object({
      socketPath: z.string().optional(),
      protocol: z.string().optional(),
      host: z.string().optional(),
      port: z.number().optional(),
      caPath: z.string().optional(),
      certPath: z.string().optional(),
      keyPath: z.string().optional(),
      imageRetentionDays: z.number().int().min(1).optional().default(7),
      imageCleanupInterval: z.number().int().min(3600).optional().default(86400),
      paymentClaimInterval: z.number().int().min(60).optional().default(3600),
      scanImages: z.boolean().optional().default(false),
      scanImageDBUpdateInterval: z.number().int().min(3600).optional().default(43200),
      resources: z.array(ComputeResourceSchema).optional(),
      environments: z.array(C2DEnvironmentConfigSchema).min(1),
      serviceOnDemand: ServiceOnDemandConfigSchema.optional()
    })
    .superRefine((dockerConfig, ctx) => {
      // Reject old format: env-level resources with init/driverVersion/platform indicate full ComputeResource objects
      // that should have been moved to connection-level resources.
      dockerConfig.environments.forEach((env, envIdx) => {
        ;(env.resources || []).forEach((ref, i) => {
          if (
            (ref as any).init !== undefined ||
            (ref as any).driverVersion !== undefined
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `environments[${envIdx}].resources[${i}]: hardware fields (init, driverVersion, platform, etc.) must be defined at connection level in "resources", not inside an environment. See migration guide.`,
              path: ['environments', envIdx, 'resources', i]
            })
          }
        })
      })

      // Validate env resource refs point to known pool ids.
      // cpu, ram, disk are always valid (auto-detected from host).
      const autoDetected = new Set(['cpu', 'ram', 'disk'])
      const poolIds = new Set([
        ...autoDetected,
        ...(dockerConfig.resources ?? []).map((r) => r.id)
      ])
      dockerConfig.environments.forEach((env, envIdx) => {
        ;(env.resources || []).forEach((ref, i) => {
          if (!poolIds.has(ref.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `environments[${envIdx}].resources[${i}].id "${ref.id}" not found in connection-level resources`,
              path: ['environments', envIdx, 'resources', i, 'id']
            })
          }
        })
      })

      // Connection-level cpu entry must define its size exactly one way: total or cpuList.
      // (Having both is already rejected by ComputeResourceSchema.)
      ;(dockerConfig.resources ?? []).forEach((res, i) => {
        if (res.id === 'cpu' && res.total === undefined && res.cpuList === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `resources[${i}]: the cpu resource must specify either "total" or "cpuList"`,
            path: ['resources', i]
          })
        }
      })

      // cpuList is a connection-level hardware field — reject it in env-level refs,
      // same as init/driverVersion above.
      dockerConfig.environments.forEach((env, envIdx) => {
        ;(env.resources || []).forEach((ref, i) => {
          if ((ref as any).cpuList !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `environments[${envIdx}].resources[${i}]: "cpuList" must be defined at connection level in "resources", not inside an environment`,
              path: ['environments', envIdx, 'resources', i]
            })
          }
        })
      })

      // Reject shareable:true on gpu/fpga type resources — these require exclusive access.
      ;(dockerConfig.resources ?? []).forEach((res, i) => {
        if (res.shareable === true && (res.type === 'gpu' || res.type === 'fpga')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Resource "${res.id}": shareable:true is not allowed for type "${res.type}" — GPUs and FPGAs require exclusive access per job`,
            path: ['resources', i]
          })
        }
      })

      // Warn (not error) if shareable:true on a fungible resource — it has no effect.
      ;(dockerConfig.resources ?? []).forEach((res) => {
        if (res.shareable === true && res.kind === 'fungible') {
          CONFIG_LOGGER.warn(
            `Resource "${res.id}": shareable:true has no effect on fungible resources`
          )
        }
      })
    })
)

export const C2DClusterInfoSchema = z.object({
  type: z.nativeEnum(C2DClusterType),
  hash: z.string(),
  connection: z.any().optional(),
  tempFolder: z.string().optional()
})

export const OceanNodeP2PConfigSchema = z.object({
  bootstrapNodes: jsonFromString(z.array(z.string()), 'bootstrapNodes').default([
    ...DEFAULT_BOOTSTRAP_ADDRESSES
  ]),
  bootstrapTimeout: z.coerce.number().optional().default(10000),
  bootstrapTagName: z.string().optional().default('bootstrap'),
  bootstrapTagValue: z.coerce.number().optional().default(50),
  bootstrapTTL: z.coerce.number().optional(),
  enableIPV4: booleanFromString.optional().default(true),
  enableIPV6: booleanFromString.optional().default(true),
  ipV4BindAddress: z.string().nullable().optional().default('0.0.0.0'),
  ipV4BindTcpPort: z.coerce.number().nullable().optional().default(9000),
  ipV4BindWsPort: z.coerce.number().nullable().optional().default(9001),
  ipV4BindWssPort: z.coerce.number().nullable().optional().default(9005),
  ipV6BindAddress: z.string().nullable().optional().default('::'),
  ipV6BindTcpPort: z.coerce.number().nullable().optional().default(9002),
  ipV6BindWsPort: z.coerce.number().nullable().optional().default(9003),
  dhtMaxInboundStreams: z.coerce.number().optional().default(500),
  dhtMaxOutboundStreams: z.coerce.number().optional().default(500),
  dhtFilter: z
    .union([z.nativeEnum(dhtFilterMethod), z.string(), z.number(), z.null()])
    .transform((v) => {
      if (v === null) {
        return dhtFilterMethod.filterNone
      }
      // The readable enum name, e.g. from `config.json` or a `P2P_DHT_FILTER=filterPrivate`
      // env var - match it directly, before ever reaching for parseInt.
      if (
        typeof v === 'string' &&
        (Object.values(dhtFilterMethod) as string[]).includes(v)
      ) {
        return v as dhtFilterMethod
      }
      // Legacy numeric form, string or number: 0 = filterNone, 1 = filterPrivate,
      // 2 = filterPublic. Only reach for parseInt when the string actually looks numeric,
      // so a misspelled enum name (e.g. "filterPrivatte") can't be coerced into NaN and
      // silently misread as a filter level.
      const isNumericString = typeof v === 'string' && /^-?\d+$/.test(v.trim())
      if (typeof v === 'number' || isNumericString) {
        switch (typeof v === 'string' ? parseInt(v, 10) : v) {
          case 0:
            return dhtFilterMethod.filterNone
          case 1:
            return dhtFilterMethod.filterPrivate
          case 2:
            return dhtFilterMethod.filterPublic
        }
      }
      // Unrecognised value (bad enum name, out-of-range number, or non-numeric junk).
      // Fall back to the documented default rather than the previous behaviour of
      // silently landing on filterNone - the least safe choice for a typo on a knob
      // that controls whether private addresses get stripped from the DHT.
      CONFIG_LOGGER.warn(
        `Unrecognised dhtFilter value "${v}", falling back to the default (${dhtFilterMethod.filterPrivate})`
      )
      return dhtFilterMethod.filterPrivate
    })
    .optional()
    // Filtering private addresses out of the DHT is the highest-fanout code path in the
    // network - it runs on every peer this node's kad-dht learns about, not just the ones it
    // dials. filterPrivate is also kad-dht's own upstream default (removePrivateAddressesMapper);
    // ocean-node was overriding it down to filterNone. announcePrivateIp still forces
    // passthroughMapper back on for local/test networks - see dhtOptions below.
    .default(dhtFilterMethod.filterPrivate),
  mDNSInterval: z.coerce.number().optional().default(20e3),
  // Passing `clientMode` to kad-dht at all - even `false` - suppresses the listener that
  // promotes this node to a DHT server once it has a public address (see dhtOptions below).
  // This only forces server mode for an operator who already knows they are reachable.
  dhtForceServer: booleanFromString.optional().default(false),
  connectionsMaxParallelDials: z.coerce.number().optional().default(50),
  connectionsDialTimeout: z.coerce.number().optional().default(15e3),
  // libp2p's own default; not previously exposed as config.
  maxDialQueueLength: z.coerce.number().optional().default(500),
  upnp: booleanFromString.optional().default(true),
  autoNat: booleanFromString.optional().default(true),
  enableCircuitRelayServer: booleanFromString.optional().default(false),
  enableCircuitRelayClient: booleanFromString.optional().default(false),
  circuitRelays: z.coerce.number().optional().default(0),
  announcePrivateIp: booleanFromString.optional().default(false),
  announceAddresses: jsonFromString(z.array(z.string()), 'announceAddresses')
    .optional()
    .default([]),
  filterAnnouncedAddresses: jsonFromString(
    z.array(z.string()),
    'filterAnnouncedAddresses'
  )
    .optional()
    .default([...DEFAULT_FILTER_ANNOUNCED_ADDRESSES]),
  minConnections: z.coerce.number().optional().default(1),
  maxConnections: z.coerce.number().optional().default(300),
  autoDialPeerRetryThreshold: z.coerce.number().optional().default(120000),
  autoDialConcurrency: z.coerce.number().optional().default(5),
  // The dial budget is spent per address before the transport check runs, so even an
  // instantly-skipped address counts against it - and a single bootstrap peer now has
  // around 6 addresses (tcp/ws/wss x v4/v6).
  maxPeerAddrsToDial: z.coerce.number().optional().default(30),
  autoDialInterval: z.coerce.number().optional().default(5000),
  enableNetworkStats: booleanFromString.optional().default(false),
  // P2P timeout / attempt budgets. The defaults are imported from
  // src/components/P2P/timeouts.ts so there is exactly one source of truth - the values
  // values shared with ocean.js and ocean-node-bootstrap are marked there.
  // Declaring them here makes them real, validated, documented configuration keys that
  // ENVIRONMENT_VARIABLES sync can find. See the config seam note in
  // timeouts.ts: consumption is via the P2P_* environment variables, because the typed
  // OceanNodeP2PConfig interface lives in src/@types/OceanNode.ts.
  findPeerTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.findPeerMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  findProvidersTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.findProvidersMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  streamIdleTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.streamIdleMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // ceiling on a whole response body, on top of the per-frame idle budget above. Read by
  // `timeouts.ts` from `P2P_STREAM_BODY_TIMEOUT_MS`, which `ENV_TO_CONFIG_MAPPING` maps here,
  // so an env override moves the validated config and the running code together.
  streamBodyTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.streamBodyMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  sendToResolveTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToResolveMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  sendToDialTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToDialMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  sendToStreamTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToStreamMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // floored at 1 but not capped, so a fat-fingered value multiplied the whole sendTo
  // budget. The cap is shared with the getter, hence the same constant. A count, not a
  // duration, so it keeps the floor of 1 rather than the millisecond floor.
  sendToMaxAttempts: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToMaxAttempts,
    SENDTO_MAX_ATTEMPTS_CAP
  ),
  // overall deadline for one sendTo setup phase. Mapped from `P2P_SENDTO_TOTAL_MS` in
  // `ENV_TO_CONFIG_MAPPING`, so the validated config and `timeouts.ts` - which reads
  // `process.env` directly - always report the same number.
  sendToTotalTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToTotalMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  advertiseTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.advertiseMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  peerStoreGetTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.peerStoreGetMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  discoveryDialTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.discoveryDialMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // also a count rather than a duration: 1 inbound stream is a valid, if austere, setting.
  commandMaxInboundStreams: p2pBudget(P2P_TIMEOUT_DEFAULTS.commandMaxInboundStreams),
  findDdoTimeout: p2pBudget(P2P_TIMEOUT_DEFAULTS.findDdoMs, undefined, P2P_BUDGET_MIN_MS),
  // Per-provider budget inside FindDDO. Providers are queried concurrently and the first
  // legitimate answer wins, so this bounds one branch rather than dividing the overall
  // deadline. It replaces the fixed inter-provider back-off, which no longer exists: nothing
  // sleeps between providers now, so there is no interval left to configure.
  findDdoProviderTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.findDdoProviderMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // How long a "no provider had this DDO" answer is remembered, to blunt a hot re-query loop.
  ddoNotFoundCacheTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.ddoNotFoundCacheMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // Lifetimes of the app-level peer-address cache and of its negative half. Both are short by
  // design and neither is load-bearing for correctness - a stale entry is corrected by
  // invalidation on dial failure.
  resolveCacheTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.resolveCacheMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  resolveNegativeCacheTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.resolveNegativeCacheMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // Ceiling on concurrent outbound sendTo calls. A count, so it keeps the implicit floor of 1
  // rather than the millisecond floor, and it is clamped to a cap for the same reason
  // sendToMaxAttempts is - see the constants in timeouts.ts.
  sendToMaxConcurrency: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.sendToMaxConcurrency,
    SENDTO_MAX_CONCURRENCY_CAP
  ),
  // Routing-table size at which this node reports its P2P interface ready. Also a count.
  readyMinRoutingPeers: p2pBudget(P2P_TIMEOUT_DEFAULTS.dhtReadyMinPeers),
  // Delay before kad-dht's first self-query, the one that populates the routing table. Raised
  // above kad-dht's own 1s so it runs after bootstrap connections exist rather than before.
  initialQuerySelfTimeout: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.initialQuerySelfMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  // How long the peer store keeps addresses, and how long it keeps a peer record. Both
  // default to the 48h lifetime of a DHT provider record, against libp2p's own 1h and 6h, so
  // a provider record and the addresses it points at stop being valid at the same moment.
  // `peerStoreAgeLimits()` in timeouts.ts holds them to `maxPeerAge >= maxAddressAge` at the
  // point they are handed to libp2p; this half only validates each value on its own.
  peerStoreMaxAddressAge: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.peerStoreMaxAddressAgeMs,
    undefined,
    P2P_BUDGET_MIN_MS
  ),
  peerStoreMaxPeerAge: p2pBudget(
    P2P_TIMEOUT_DEFAULTS.peerStoreMaxPeerAgeMs,
    undefined,
    P2P_BUDGET_MIN_MS
  )
})

const addressArrayFromString = (field: string) =>
  jsonFromString(z.array(z.string()), field).transform((addresses) => {
    if (!Array.isArray(addresses)) return []
    try {
      return addresses.map((addr) => getAddress(addr))
    } catch (error) {
      CONFIG_LOGGER.error(`Invalid address in ${field}: ${error.message}`)
      return []
    }
  })

/**
 * `unsafeURLs`: operator regexes extend the built-in defaults (cloud metadata endpoints
 * and loopback). Setting UNSAFE_URLS used to replace the defaults, so an operator adding
 * one pattern silently dropped the metadata-endpoint protection.
 */
function withDefaultUnsafeUrls(value: unknown): string[] {
  const defaults: string[] = [...DEFAULT_UNSAFE_URLS]
  if (value === undefined || value === null) {
    return defaults
  }
  if (!Array.isArray(value)) {
    CONFIG_LOGGER.error(
      'unsafeURLs must be a JSON array of regex strings; using the built-in defaults'
    )
    return defaults
  }
  const extra = value.filter((entry) => typeof entry === 'string' && entry.length > 0)
  return Array.from(new Set([...defaults, ...extra]))
}

/**
 * `allowedPrivateUrlRanges`: keep only valid CIDR / IP entries, log and drop the rest.
 * Invalid input never widens the allow-list.
 */
function normalizeAllowedPrivateUrlRanges(value: unknown): string[] {
  if (value === undefined || value === null) {
    return []
  }
  if (!Array.isArray(value)) {
    CONFIG_LOGGER.error(
      'allowedPrivateUrlRanges must be a JSON array of CIDR strings; ignoring it'
    )
    return []
  }
  const valid: string[] = []
  for (const entry of value) {
    if (parseAllowedRange(entry)) {
      valid.push(String(entry).trim())
    } else {
      CONFIG_LOGGER.error(
        `Ignoring invalid ALLOWED_PRIVATE_URL_RANGES entry (expected CIDR or IP): ${String(entry)}`
      )
    }
  }
  return valid
}

export const OceanNodeConfigSchema = z
  .object({
    // `jsonFromString` JSON-parses the env-var string but does NOT re-validate the parsed
    // value against the inner schema (its union matches `z.string()`, then the transform
    // returns the parsed object as-is). A config.json array is validated by the union's first
    // member, but a `DOCKER_COMPUTE_ENVIRONMENTS` env-var string skips validation entirely, so
    // a GPU missing `memoryTotal` — or any other C2DDockerConfigSchema violation — slipped
    // through. We re-validate here with `safeParse` and surface the issues, but deliberately
    // keep the ORIGINAL parsed value (we do not swap in `safeParse`'s output): piping through
    // the schema would also inject its operational defaults (e.g. `paymentClaimInterval: 3600`)
    // onto env-var configs that previously carried none, which changes runtime behaviour — the
    // engine-creation guard in compute_engines.ts treats an unset paymentClaimInterval as "no
    // limit", so defaulting it there wrongly blocks engine creation. Validation only, no defaults.
    dockerComputeEnvironments: jsonFromString(
      C2DDockerConfigSchema,
      'dockerComputeEnvironments'
    )
      .superRefine((val, ctx) => {
        // config.json (array) input was already validated by the union above; only the
        // env-var (JSON-parsed) path needs re-checking. undefined is handled by the
        // optional/default wrappers below.
        if (val === undefined) return
        const result = C2DDockerConfigSchema.safeParse(val)
        if (!result.success) {
          for (const issue of result.error.issues) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: issue.message,
              path: issue.path as (string | number)[]
            })
          }
        }
      })
      .optional()
      .default([]),

    serviceTemplatesPath: z.string().optional().default('databases/serviceTemplates/'),

    // Service-on-Demand Hugging Face mirror (docs/services.md). Both are optional and
    // fail soft: an invalid value is logged and dropped, which turns the feature (or the
    // patch) off instead of refusing to start the node.
    serviceHfMirrorUrl: z
      .string()
      .optional()
      .transform((v) => parseServiceHfMirrorUrl(v)),
    serviceHfClientPatch: z.preprocess(
      (v) => (v === '' ? undefined : v),
      booleanFromString.optional()
    ),

    // Node-owner env vars injected into every spawned container (C2D + services). Accepts a
    // JSON object or a JSON array of KEY=value strings; fail-soft to {} on anything invalid.
    passContainerEnvs: z
      .unknown()
      .optional()
      .transform((v) => parsePassContainerEnvs(v)),

    dockerRegistrysAuth: jsonFromString(DockerRegistrysSchema, 'dockerRegistrysAuth')
      .optional()
      .default({}),

    authorizedDecrypters: addressArrayFromString('authorizedDecrypters')
      .optional()
      .default([]),
    authorizedDecryptersList: jsonFromString(
      AccessListContractSchema,
      'authorizedDecryptersList'
    ).optional(),

    allowedValidators: addressArrayFromString('allowedValidators').optional().default([]),
    allowedValidatorsList: jsonFromString(
      AccessListContractSchema,
      'allowedValidatorsList'
    ).optional(),

    authorizedPublishers: addressArrayFromString('authorizedPublishers')
      .optional()
      .default([]),
    authorizedPublishersList: jsonFromString(
      AccessListContractSchema,
      'authorizedPublishersList'
    ).optional(),

    keys: OceanNodeConfigKeysSchema.optional(),

    INTERFACES: z.string().optional(),
    hasP2P: booleanFromString.optional().default(true),
    hasHttp: booleanFromString.optional().default(true),
    enableBenchmark: booleanFromString.optional().default(false),

    p2pConfig: OceanNodeP2PConfigSchema.nullable().optional(),
    hasIndexer: booleanFromString.default(true),

    DB_URL: z.string().optional(),
    DB_USERNAME: z.string().optional(),
    DB_PASSWORD: z.string().optional(),
    DB_TYPE: z.string().optional(),
    dbConfig: OceanNodeDBConfigSchema,
    // Accept either an object (config file) or a JSON string (env var `PERSISTENT_STORAGE`),
    // and validate the parsed value against the PersistentStorage schema.
    persistentStorage: z
      .preprocess((val) => {
        if (val === undefined || val === null) return val
        if (typeof val === 'string') {
          const tryParse = (s: string) => {
            try {
              return JSON.parse(s)
            } catch {
              return undefined
            }
          }

          // 1) Normal JSON string
          const parsed = tryParse(val)
          if (parsed !== undefined) {
            // 2) Handle double-encoded JSON (e.g. "\"{...}\"")
            if (typeof parsed === 'string') {
              const parsedTwice = tryParse(parsed)
              if (parsedTwice !== undefined) return parsedTwice
            }
            return parsed
          }

          // 3) Common docker-compose/shell mistake: single quotes inside JSON
          const normalized = val.replace(/'/g, '"')
          const parsedNormalized = tryParse(normalized)
          if (parsedNormalized !== undefined) return parsedNormalized

          return val
        }
        return val
      }, PersistentStorageConfigSchema)
      .optional(),

    FEE_AMOUNT: z.string().optional(),
    FEE_TOKENS: z.string().optional(),
    feeStrategy: FeeStrategySchema.optional(),

    httpPort: z.coerce.number().optional().default(3000),
    rateLimit: z.coerce.number().optional().default(DEFAULT_RATE_LIMIT_PER_MINUTE),
    // Express `trust proxy` value. Env vars arrive as strings, so normalise: 'true'/'false'
    // -> boolean, a numeric value -> number (so a bad hop count is caught below), anything else
    // (e.g. 'loopback' or a CIDR list) passed through as a string for Express to interpret.
    // Defaults to false (do not trust any proxy / ignore X-Forwarded-For) so address-based
    // limits are not spoofable by default.
    trustProxy: z
      .preprocess(
        (val) => {
          if (val === undefined || val === null || val === '') return false
          if (typeof val !== 'string') return val
          const v = val.trim()
          if (v.toLowerCase() === 'true') return true
          if (v.toLowerCase() === 'false') return false
          // Numeric-looking values (incl. signed/decimal) become numbers so the refine below
          // can reject a fractional or negative hop count. A dotted IP or CIDR is not a finite
          // number, so it stays a string for Express to interpret.
          const asNumber = Number(v)
          if (Number.isFinite(asNumber)) return asNumber
          return v
        },
        z.union([z.boolean(), z.number(), z.string()])
      )
      // Reject bare `true`. In Express, trust proxy === true trusts the WHOLE chain and makes
      // req.ip the left-most, client-claimed X-Forwarded-For address — which silently re-opens
      // the exact spoofing DoS this setting exists to prevent. Operators must instead name what
      // they actually trust: a hop count, a preset, or an explicit IP/CIDR list.
      .refine((val) => val !== true, {
        message:
          'TRUST_PROXY=true is not allowed: it trusts the entire proxy chain and lets clients ' +
          'spoof their IP via X-Forwarded-For. Use the number of trusted proxy hops (e.g. 1), ' +
          'a preset (loopback/linklocal/uniquelocal), or a comma-separated list of trusted ' +
          'proxy IPs/CIDRs.'
      })
      // A numeric hop count must be a non-negative integer. Fractional or negative values are
      // operator typos, not valid Express config. (String presets and IP/CIDR lists are left
      // untouched — Express validates those, and they are the most precise, safest option.)
      .refine((val) => typeof val !== 'number' || (Number.isInteger(val) && val >= 0), {
        message:
          'TRUST_PROXY as a number must be a non-negative integer hop count (e.g. 0, 1, 2).'
      })
      .optional()
      .default(false),

    // Startup database-init retry knobs. int().min(1) is load-bearing, not decoration:
    // maxAttempts of 0 would skip Database.init() altogether and boot the node with no
    // database, and a 0 delay would turn the backoff into a hot loop. A non-numeric or
    // out-of-range value fails validation, so the node refuses to start instead of silently
    // running with retrying disabled.
    dbInitMaxAttempts: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .default(DEFAULT_DB_INIT_MAX_ATTEMPTS),
    dbInitRetryDelay: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .default(DEFAULT_DB_INIT_RETRY_DELAY),
    dbInitMaxRetryDelay: z.coerce
      .number()
      .int()
      .min(1)
      .optional()
      .default(DEFAULT_DB_INIT_MAX_RETRY_DELAY),

    ipfsGateway: z.string().nullable().optional(),
    arweaveGateway: z.string().nullable().optional(),

    supportedNetworks: jsonFromString(RPCSSchema, 'supportedNetworks').optional(),

    claimDurationTimeout: z.coerce.number().default(3600),
    // When false (default) a zero-amount escrow lock/claim is NOT sent on-chain — the node records
    // the `0xempty` sentinel instead of a tx hash, so a node whose resources are priced 0 burns no
    // gas. Set true to submit the real zero-value transactions on-chain (legacy behaviour).
    escrowEmptyTx: booleanFromString.optional().default(false),
    indexingNetworks: z
      .union([
        jsonFromString(RPCSSchema, 'indexingNetworks'),
        z.array(z.union([z.string(), z.number()]))
      ])
      .optional(),

    c2dClusters: z.array(C2DClusterInfoSchema).optional(),
    accountPurgatoryUrl: z
      .string()
      .nullable()
      .refine((url) => !url || isValidUrl(url), {
        message: 'accountPurgatoryUrl must be a valid URL'
      }),
    assetPurgatoryUrl: z
      .string()
      .nullable()
      .refine((url) => !url || isValidUrl(url), {
        message: 'assetPurgatoryUrl must be a valid URL'
      }),
    allowedAdmins: addressArrayFromString('allowedAdmins').optional(),
    allowedAdminsList: jsonFromString(
      AccessListContractSchema,
      'allowedAdminsList'
    ).optional(),
    subsidyProviders: SubsidyProvidersSchema.optional().default(null),
    // When ON, a user-supplied subsidy-provider list may only contain addresses that are
    // already in this node's `subsidyProviders` whitelist for the request's chain; anything
    // else is rejected. Default OFF (users may send any valid address).
    subsidyProviderFilter: booleanFromString.optional().default(false),
    // Per-subsidy-address docker-image allowlist (SUBSIDY_PROVIDER_ALLOWED_IMAGES). null/`{}` =
    // gate OFF (no restrictions); populated = a listed subsidy address only applies to a job
    // running one of its allowed images with no custom entrypoint/cmd (and, for compute, no
    // external algorithm). Parsed by SubsidyProviderAllowedImagesSchema (checksummed keys).
    subsidyProviderAllowedImages:
      SubsidyProviderAllowedImagesSchema.optional().default(null),

    codeHash: z.string().optional(),
    // Node-wide request throughput ceiling per minute (sum across all clients). Defaulted
    // here so the schema and the runtime fallback in checkGlobalConnectionsRateLimit agree
    // on a single value instead of silently diverging.
    maxConnections: z.coerce
      .number()
      .optional()
      .default(DEFAULT_MAX_CONNECTIONS_PER_MINUTE),
    denyList: jsonFromString(DenyListSchema, 'denyList')
      .optional()
      .default({ peers: [], ips: [] }),
    // operator patterns are added to the built-in defaults (cloud metadata endpoints),
    // never replace them
    unsafeURLs: jsonFromString(z.array(z.string()), 'unsafeURLs')
      .optional()
      .transform(withDefaultUnsafeUrls),
    allowedPrivateUrlRanges: jsonFromString(
      z.array(z.string()),
      'allowedPrivateUrlRanges'
    )
      .optional()
      .transform(normalizeAllowedPrivateUrlRanges),
    // ON-18: opt-in Docker registry allow-list (JSON array of registry host strings, e.g.
    // ["registry-1.docker.io","ghcr.io"]). Unset (undefined) keeps current behaviour: any public
    // registry allowed. But this is a SECURITY control: a value that is PRESENT-but-malformed must
    // NOT silently collapse to [] (which checkRegistryAllowList reads as "allow any registry") —
    // that fail-open would let a typo disable the restriction. So invalid input fails config load
    // (fail-closed); getConfiguration() surfaces the issue and refuses to start.
    allowedDockerRegistries: jsonFromString(
      z.array(z.string()),
      'allowedDockerRegistries'
    )
      .transform((val, ctx) => {
        if (val === undefined) return []
        if (!Array.isArray(val) || !val.every((v) => typeof v === 'string')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'Invalid ALLOWED_DOCKER_REGISTRIES: expected a JSON array of registry host strings'
          })
          return z.NEVER
        }
        return val
      })
      .optional()
      .default([]),
    // ON-18: extra token-realm hosts trusted to receive the operator's registry credentials,
    // kept SEPARATE from the registry allow-list so trusting a realm never enables allow-list
    // mode. JSON array of host strings. Invalid input is logged and dropped to [].
    allowedDockerRegistryRealms: jsonFromString(
      z.array(z.string()),
      'allowedDockerRegistryRealms'
    )
      .transform((val) => {
        if (val === undefined) return []
        if (!Array.isArray(val) || !val.every((v) => typeof v === 'string')) {
          CONFIG_LOGGER.error(
            'Invalid ALLOWED_DOCKER_REGISTRY_REALMS: expected a JSON array of realm host strings, dropping to []'
          )
          return []
        }
        return val
      })
      .optional()
      .default([]),
    // ON-07: extra request-header names forwarded to the upstream when a caller supplies
    // `file.headers`. EXTENDS the built-in default allow-list. Invalid input is logged and
    // dropped to [] (fail-closed to only the defaults, never crash config load).
    fileInfoAllowedHeaders: jsonFromString(z.array(z.string()), 'fileInfoAllowedHeaders')
      .transform((val) => {
        if (val === undefined) return []
        if (!Array.isArray(val) || !val.every((v) => typeof v === 'string')) {
          CONFIG_LOGGER.error(
            'Invalid FILEINFO_ALLOWED_HEADERS: expected a JSON array of header-name strings, dropping to []'
          )
          return []
        }
        return val
      })
      .optional()
      .default([]),
    // ON-07: dedicated stricter per-caller rate limit for the raw-`file` fileInfo path
    // (separate bucket). 0 = disabled. A negative/non-numeric value fails validation.
    fileInfoRateLimit: z.coerce.number().int().min(0).optional().default(0),
    isBootstrap: booleanFromString.optional().default(false),
    isEnterprise: booleanFromString.optional().default(false),
    validateUnsignedDDO: booleanFromString.optional().default(true),
    jwtSecret: z.string(),
    instanceId: z.string().optional(),
    // Scoped auth tokens (plan §8). All seconds.
    // Hard cap on token lifetime — kills never-expiring tokens. Default 24h.
    maxTokenLifetime: z.coerce.number().int().min(1).optional().default(86400),
    // Behaviour when a foreign token's issuer is unreachable for the revocation dial (plan §7/§8.1).
    tokenRevocationFallback: z
      .enum(['closed', 'cache', 'open'])
      .optional()
      .default('cache'),
    // Soft-fail grace: how long a still-valid positive cache entry is honored during an issuer
    // outage, in `cache` mode only. 0 = fail-closed in cache mode. Default 5 min.
    tokenSoftFailGrace: z.coerce.number().int().min(0).optional().default(300),
    // How long a positive verdict suppresses re-dialing the issuer (success-path freshness).
    // 0 = re-dial every request. Default 60s.
    tokenRevalidateInterval: z.coerce.number().int().min(0).optional().default(60),
    // Operator federation — lever B (plan §17.1). Master switch for honoring FOREIGN tokens.
    allowCrossNodeTokens: booleanFromString.optional().default(false),
    // Federation allowlist of issuer peerIds. Malformed entries are logged and dropped.
    trustedTokenIssuers: jsonFromString(z.array(z.string()), 'trustedTokenIssuers')
      .transform((val) => {
        if (val === undefined) return []
        if (!Array.isArray(val) || !val.every((v) => typeof v === 'string')) {
          CONFIG_LOGGER.error(
            'Invalid TRUSTED_TOKEN_ISSUERS: expected a JSON array of peerId strings, dropping to []'
          )
          return []
        }
        return val
      })
      .optional()
      .default([]),
    // OJ-03 (plan §14.4): dedicated per-caller rate limit (req/min) for the status
    // challenge-signing path, separate bucket. 0 = disabled. Default small.
    statusChallengeRateLimit: z.coerce.number().int().min(0).optional().default(10),
    httpCertPath: z.string().optional(),
    httpKeyPath: z.string().optional()
  })
  .passthrough()
  .superRefine((data, ctx) => {
    // Lever B (plan §17.1): enabling cross-node tokens with an EMPTY allowlist is a clear
    // misconfiguration (it would honor any foreign issuer) — fail fast, the node must not start.
    if (
      data.allowCrossNodeTokens === true &&
      (!Array.isArray(data.trustedTokenIssuers) || data.trustedTokenIssuers.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'ALLOW_CROSS_NODE_TOKENS is true but TRUSTED_TOKEN_ISSUERS is empty. Enabling cross-node ' +
          'token validation requires a non-empty allowlist of issuer peerIds. Set TRUSTED_TOKEN_ISSUERS ' +
          'or disable ALLOW_CROSS_NODE_TOKENS.',
        path: ['trustedTokenIssuers']
      })
    }
    if (!data.hasHttp && !data.hasP2P) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one interface (HTTP or P2P) must be enabled',
        path: ['hasHttp']
      })
    }

    if (data.hasP2P && !data.p2pConfig) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'P2P configuration is required when hasP2P is true',
        path: ['p2pConfig']
      })
    }
  })

export type OceanNodeConfigParsed = z.infer<typeof OceanNodeConfigSchema>
