import { Readable } from 'stream'
import { randomUUID } from 'crypto'
import { getAddress } from 'ethers'

import type {
  PersistentStorageInitializePaymentCommand,
  PersistentStoragePayBucketCommand,
  PersistentStorageListPacksCommand
} from '../../../@types/commands.js'
import type { P2PCommandResponse } from '../../../@types/OceanNode.js'
import type { StoragePack } from '../../../@types/PersistentStorage.js'
import type { BucketRow } from '../../database/BucketRegistry.js'
import {
  PersistentStorageAccessDeniedError,
  type BucketPaymentRecord,
  type PersistentStorageFactory
} from '../../persistentStorage/PersistentStorageFactory.js'
import { JobType, ZERO_PAYMENT_TX, isZeroPaymentTx } from '../../../utils/constants.js'
import { resolveUserSubsidyProviders } from '../utils/subsidyProviders.js'
import { sleep } from '../../../utils/util.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import {
  validateCommandParameters,
  type ValidateParams
} from '../../httpRoutes/validateCommands.js'
import { CommandHandler } from './handler.js'

/** A pack resolved from config, carrying its chain + token. */
export type ResolvedPack = StoragePack & { chainId: number; feeToken: string }

export function requirePersistentStorage(
  handler: CommandHandler
): PersistentStorageFactory {
  const node = handler.getOceanNode() as any
  if (!node.getPersistentStorage) {
    throw new Error('Persistent storage is not available on this node')
  }
  const storage = node.getPersistentStorage()
  if (!storage) {
    throw new Error('Persistent storage is not configured or disabled')
  }
  return storage
}

function err(httpStatus: number, error: string): P2PCommandResponse {
  return { stream: null, status: { httpStatus, error } }
}

// The escrow lock is created and claimed back-to-back in the same request, so it only has to
// outlive the create -> mine -> claim window — NOT the paid period. We therefore lock for a small
// fixed minimum (+ the node's claimDurationTimeout headroom, added by getMinLockTime), so a payer
// only has to authorize a short `maxLockSeconds` (comparable to a compute job or service), not the
// whole pack duration. The paid validity (expiresAt) is tracked off-chain and is unaffected.
const STORAGE_LOCK_MIN_SECONDS = 300 // 5 minutes

const DAY_MS = 24 * 60 * 60 * 1000
// Bytes per paid GB tier: the pack `sizeGB` → bytes for the backend hard-quota seam (setBucketQuota).
// GiB (1024^3), matching the localfs kernel quota and the S3 realBucket quota bases.
const BYTES_PER_GB = 1024 * 1024 * 1024

// How many times to try (re)applying a bucket's hard quota on an upgrade before giving up for this
// request. A transient backend hiccup (kernel busy, RGW 5xx) should not leave the bucket capped at
// the OLD size when the caller already paid for the larger one.
const QUOTA_APPLY_ATTEMPTS = 3

/**
 * (Re)apply a bucket's hard size cap for a pack upgrade, retrying a few times on transient failure.
 * Returns true if the cap was applied. On ultimate failure the caller still records the paid size, so
 * the bucket is only *under*-provisioned (capped at the old, smaller size) — never over — until the
 * startup quota reconcile re-applies it from the recorded `sizeGB` (localfs and s3 `realBucket` both
 * reconcile from the row). Fail-safe for billing: the tenant can never exceed what they paid for.
 */
async function applyUpgradeQuota(
  storage: PersistentStorageFactory,
  bucketId: string,
  maxSizeBytes: number
): Promise<boolean> {
  for (let attempt = 1; attempt <= QUOTA_APPLY_ATTEMPTS; attempt++) {
    try {
      await storage.setBucketQuota(bucketId, maxSizeBytes)
      return true
    } catch (e: any) {
      if (attempt === QUOTA_APPLY_ATTEMPTS) {
        CORE_LOGGER.error(
          `Bucket ${bucketId}: re-applying the upgraded-size quota failed after ${QUOTA_APPLY_ATTEMPTS} attempts (${e?.message ?? e}); the paid size is recorded and the cap will be reconciled at startup`
        )
        return false
      }
      await sleep(250 * attempt)
    }
  }
  return false
}

export function parsePayments(paymentJson: string | null): BucketPaymentRecord[] {
  if (!paymentJson) return []
  try {
    const parsed = JSON.parse(paymentJson)
    return Array.isArray(parsed) ? (parsed as BucketPaymentRecord[]) : []
  } catch {
    return []
  }
}

/**
 * Resolve the caller-selected pack (chainId + feeToken + packId) against the node's config.
 * Returns the pack, or an error response describing the invalid/unknown selection.
 */
export function resolvePackOrError(
  storage: PersistentStorageFactory,
  chainId: unknown,
  feeToken: unknown,
  packId: unknown
): { pack?: ResolvedPack; response?: P2PCommandResponse } {
  if (!storage.isPaidMode()) {
    return { response: err(400, 'This node does not charge for buckets') }
  }
  if (
    typeof chainId !== 'number' ||
    !Number.isInteger(chainId) ||
    typeof feeToken !== 'string' ||
    !feeToken ||
    typeof packId !== 'string' ||
    !packId
  ) {
    return {
      response: err(
        400,
        'Invalid parameters: "chainId", "feeToken" and "packId" are required'
      )
    }
  }
  const pack = storage.resolvePack(chainId, feeToken, packId)
  if (!pack) {
    return {
      response: err(
        400,
        `Unknown pack: no pack "${packId}" for token ${feeToken} on chain ${chainId}`
      )
    }
  }
  return { pack }
}

/**
 * Enforce a pack's access gate for `buyer`. Returns an error response when the pack is restricted to
 * an access list and the buyer is not an on-chain member (fail-closed on lookup error); returns null
 * when the pack is public or the buyer is a member. Call after {@link resolvePackOrError}, before any
 * charge, on every purchase path (create, pay, and the read-only quote). This is the authoritative
 * gate — client-side checks are advisory only.
 */
export async function assertPackAllowedOrError(
  storage: PersistentStorageFactory,
  pack: ResolvedPack,
  buyer: string
): Promise<P2PCommandResponse | null> {
  if (await storage.isPackPurchasable(pack, buyer)) return null
  // Fail-closed: `isPackPurchasable` also returns false when the on-chain membership lookup is
  // inconclusive (RPC/chain down), so the message allows for that rather than flatly asserting
  // non-membership — a genuine member hit by a transient failure should retry, not give up.
  return err(
    403,
    `Pack "${pack.id}" is restricted to an access list and ${buyer} is not a member ` +
      `(or membership could not be verified right now — if you are a member, retry shortly)`
  )
}

// Either `response` is set (a precondition failed; return it verbatim) or `bucket` is set.
// Plain nullable shape (not a discriminated union) because this project runs with strictNullChecks:false.
type LoadBucketResult = { response?: P2PCommandResponse; bucket?: BucketRow }

/**
 * Load a bucket owned by `consumer`. `requirePaid` (default true) gates the paid-mode + chargeable
 * (non-legacy) checks needed for a NEW purchase; pass false to authenticate the owner for a recovery
 * that must work even when the operator has removed every pack (isPaidMode() === false).
 */
async function loadOwnedBucket(
  storage: PersistentStorageFactory,
  bucketId: string,
  consumer: string,
  opts: { requirePaid?: boolean } = {}
): Promise<LoadBucketResult> {
  const requirePaid = opts.requirePaid !== false
  if (requirePaid && !storage.isPaidMode()) {
    return { response: err(400, 'This node does not charge for buckets') }
  }
  let owner: string
  try {
    storage.validateBucket(bucketId)
    owner = getAddress(consumer)
  } catch {
    return { response: err(400, 'Invalid parameter: "bucketId" or "consumerAddress"') }
  }
  const bucket = await storage.getBucket(bucketId)
  if (!bucket) return { response: err(404, `Bucket not found: ${bucketId}`) }
  if (getAddress(bucket.owner) !== owner) {
    return { response: err(403, 'Only the bucket owner can pay for a bucket') }
  }
  // A legacy bucket (created before pricing was enabled) has no size and keeps full free access —
  // it is not chargeable (a new purchase only; recovery of a prior claim is still allowed below).
  if (requirePaid && (bucket.sizeGB === null || bucket.sizeGB === undefined)) {
    return {
      response: err(400, 'This bucket predates billing and is not chargeable (no size)')
    }
  }
  return { bucket }
}

// Per-bucket mutex (this process). Held by a pay/extend/create-pay for its WHOLE lifecycle AND by the
// expiry sweep around its read+delete, so the two are mutually exclusive: a bucket can never be
// double-charged by two simultaneous payments, nor deleted by the sweep while a payment that will
// renew it is in flight. A contended bucket returns 409 (payment) or is skipped this run (sweep).
// Cross-process coordination (shared DB, multiple nodes) is a separate, documented limitation.
const bucketLocks = new Set<string>()

/** Acquire the per-bucket lock; false when already held (caller must not proceed). */
export function tryLockBucket(bucketId: string): boolean {
  if (bucketLocks.has(bucketId)) return false
  bucketLocks.add(bucketId)
  return true
}

/** Release the per-bucket lock. Safe to call even if not held. */
export function unlockBucket(bucketId: string): void {
  bucketLocks.delete(bucketId)
}

/**
 * Reserve a fresh, previously-unused bucket id BEFORE any backend creation. Generating the id here
 * (instead of inside createNewBucket) lets us take its per-bucket lock AND confirm it is not already
 * registered before a single byte is written — so a (practically impossible) UUID collision can never
 * reach the ACL-updating registry upsert that would overwrite an existing bucket's access lists, nor
 * the collision branch that would delete it. On the rare in-flight/registered clash it retries with a
 * new id and never touches the existing bucket. Returns the locked id (the caller releases it via
 * unlockBucket), or undefined if no free id was found in a few tries. Both backends (localfs + S3)
 * accept a caller-provided id, so createNewBucket uses it verbatim.
 */
export async function reserveFreshBucketId(
  storage: PersistentStorageFactory
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = randomUUID()
    if (!tryLockBucket(candidate)) continue // an in-flight create already holds this id
    // Use dbGetBucket (NOT getBucket, which swallows backend errors as null): a FAILED lookup must
    // ABORT the reservation, never be treated as "absent" — otherwise a transient registry error
    // could let creation proceed onto an id that is actually taken. Release the lock before
    // propagating so a retry is not blocked.
    let existing: BucketRow | null
    try {
      existing = await storage.dbGetBucket(candidate)
    } catch (e) {
      unlockBucket(candidate)
      throw e
    }
    if (existing) {
      unlockBucket(candidate) // already registered — release and try another id
      continue
    }
    return candidate
  }
  return undefined
}

/**
 * Cancel an escrow lock AND confirm the cancellation's RECEIPT succeeded. cancelExpiredLock only
 * SUBMITS a tx and returns its hash — not proof of refund — so the receipt status is verified through
 * the shared Escrow layer (confirmTransaction), which catches ethers v6 resolving on a reverted
 * status-0 receipt or returning null on timeout. Returns the CONFIRMED cancel tx hash, or null when the
 * refund is not confirmed on-chain. Never throws: a submit error, revert, timeout, or no-matching-lock
 * is treated as "not confirmed" (null) so the caller keeps the lock recoverable.
 */
async function confirmCancel(
  escrow: any,
  chainId: number,
  bucketId: string,
  feeToken: string,
  payer: string
): Promise<string | null> {
  try {
    const cancelTx = await escrow.cancelExpiredLock(chainId, bucketId, feeToken, payer)
    if (!cancelTx) return null
    const confirmed = await escrow.confirmTransaction(chainId, cancelTx)
    return confirmed ? cancelTx : null
  } catch (e: any) {
    CORE_LOGGER.error(
      `Bucket ${bucketId}: cancel of unconfirmed lock not confirmed on chain ${chainId}: ${e.message}`
    )
    return null
  }
}

/** Persist a bucket's billing (expiresAt + ledger, optionally a new size), retrying transient failures. */
async function persistBilling(
  storage: PersistentStorageFactory,
  bucket: BucketRow,
  expiresAt: number | null,
  payments: BucketPaymentRecord[],
  sizeGB?: number | null
): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await storage.dbUpdateBucketBilling(
        bucket.bucketId,
        bucket.owner,
        expiresAt,
        JSON.stringify(payments),
        sizeGB
      )
    } catch (e: any) {
      CORE_LOGGER.error(
        `Bucket ${bucket.bucketId}: billing write attempt ${attempt} failed: ${e.message}`
      )
      if (attempt < 3) await sleep(500)
    }
  }
  return false
}

/**
 * Credit any CLAIMED-but-not-CREDITED payments on a bucket — funds already moved on a prior attempt,
 * only the validity bump failed to persist. Idempotent and charges nothing, so it needs neither a
 * valid pack nor an access-list check: the granted terms (size + duration) are read from each ledger
 * record, NOT from config. That is why recovery still works after the operator removes the pack, and
 * why the pay handler runs it BEFORE resolving/validating a pack for a new purchase — otherwise a
 * removed pack would strand an owner's already-paid-but-uncredited payment. The caller MUST hold the
 * per-bucket lock. Returns a settle-style result when a recovery was applied/attempted (`committed`
 * set when funds already moved), or null when there is nothing to recover.
 */
export async function recoverClaimedUncredited(
  node: any,
  storage: PersistentStorageFactory,
  bucket: BucketRow
): Promise<{
  response?: P2PCommandResponse
  newExpiresAt?: number
  claimTx?: string
  recovered?: boolean
  committed?: boolean
  packId?: string
  sizeGB?: number | null
  chainId?: number
  token?: string
} | null> {
  const { escrow } = node
  const { bucketId } = bucket
  const payments = parsePayments(bucket.paymentJson)
  const claimedUncredited = payments.filter(
    (p) => p.claimTx && !p.cancelTx && p.credited === false
  )
  if (claimedUncredited.length === 0) return null

  // A record carries `claimTx` as soon as the claim was SUBMITTED — not once it settled. Before
  // crediting, re-confirm each claim RECEIPT (status === 1) against chain state: `claimLock` only
  // submits the tx and ethers v6 resolves even a reverted (status 0) receipt, so a reverted, dropped
  // or not-yet-mined claim must NOT grant validity. `confirmTransaction` reads the live receipt (the
  // zero-payment sentinel counts as confirmed) and is safe to re-run.
  const confirmed: BucketPaymentRecord[] = []
  let anyUnconfirmed = false
  for (const rec of claimedUncredited) {
    let ok = false
    try {
      ok = await escrow.confirmTransaction(rec.chainId, rec.claimTx)
    } catch (e: any) {
      CORE_LOGGER.error(
        `Bucket ${bucketId}: claim ${rec.claimTx} receipt re-check inconclusive on chain ${rec.chainId}: ${e.message}`
      )
    }
    if (ok) confirmed.push(rec)
    else anyUnconfirmed = true
  }
  if (confirmed.length === 0) {
    // A claim reference exists but none has settled on-chain yet (reverted, dropped, or still mining).
    // Do NOT credit, and do NOT return null — returning null would let the caller charge fresh and risk
    // a double charge if the submitted claim later settles. Report it as pending so the owner retries
    // (a settling claim then credits; a genuinely failed one needs operator reconciliation of the lock).
    return {
      committed: true,
      response: err(
        402,
        'A previous payment for this bucket was submitted but has not confirmed on-chain yet — retry ' +
          'shortly to apply it; if it does not resolve, contact the node operator'
      )
    }
  }
  const now = Date.now()
  let newExpiresAt = bucket.expiresAt && bucket.expiresAt > now ? bucket.expiresAt : now
  let upgradeSize: number | null | undefined
  for (const rec of confirmed) {
    newExpiresAt += (rec.durationDays || 0) * DAY_MS
    rec.credited = true
    // Apply the size the customer PAID for, read from the record itself so a later pack edit
    // (pack removed, or its id reused for a different size) cannot change what recovery grants.
    // Fall back to re-resolving the pack only for a legacy record with no recorded `sizeGB`.
    let recSize = rec.sizeGB
    if (recSize === undefined) {
      const recPack = storage.resolvePack(rec.chainId, rec.token, rec.packId)
      recSize = recPack ? recPack.sizeGB : undefined
    }
    if (recSize !== undefined && recSize > (bucket.sizeGB ?? 0)) upgradeSize = recSize
  }
  // Cap the recovered validity too.
  const maxAt = now + storage.maxValidityMs()
  if (newExpiresAt > maxAt) newExpiresAt = maxAt
  if (upgradeSize) await applyUpgradeQuota(storage, bucketId, upgradeSize * BYTES_PER_GB)
  const applied = await persistBilling(
    storage,
    bucket,
    newExpiresAt,
    payments,
    upgradeSize
  )
  if (!applied) {
    // Funds already moved on the ORIGINAL attempt; the claimed record is still on the row, so a
    // later retry can credit it. committed:true keeps a pay-at-create caller from deleting the row.
    return {
      committed: true,
      response: err(
        500,
        'A previous payment for this bucket is paid but its validity could not be applied — retry shortly or contact the node operator'
      )
    }
  }
  CORE_LOGGER.info(
    `Bucket ${bucketId}: applied ${confirmed.length} previously-claimed payment(s) on retry` +
      (anyUnconfirmed
        ? ' (one or more other claim references are still unconfirmed and left for a later retry)'
        : '')
  )
  const last = confirmed[confirmed.length - 1]
  return {
    newExpiresAt,
    claimTx: last.claimTx,
    recovered: true,
    packId: last.packId,
    sizeGB: upgradeSize !== undefined ? upgradeSize : (bucket.sizeGB ?? null),
    chainId: last.chainId,
    token: last.token
  }
}

/**
 * Settle one pack purchase against an EXISTING bucket row (used by both create-pay and renew/upgrade).
 * Runs the escrow createLock -> wait -> claim, then extends the bucket's expiresAt by the pack's
 * duration (capped at maxValidityDays ahead of now) and, on an upgrade, raises its size + re-applies
 * the hard quota. The payment INTENT (lockTx) is persisted before the claim so a crash is auditable
 * and a retry refunds/credits rather than re-charges. The caller MUST hold the per-bucket lock.
 *
 * Returns `{ response }` on any failure (return it verbatim), else `{ newExpiresAt, claimTx, recovered }`.
 */
export async function settlePackPayment(
  node: any,
  storage: PersistentStorageFactory,
  bucket: BucketRow,
  pack: ResolvedPack,
  payer: string,
  subsidyProviders: string[] | null
): Promise<{
  response?: P2PCommandResponse
  newExpiresAt?: number
  claimTx?: string
  recovered?: boolean
  // True when escrow funds have (or may have) moved for this bucket — i.e. a claim succeeded, OR a
  // claim threw and could not be positively refunded. A caller that creates a bucket on the fly
  // (pay-at-create) MUST NOT delete the bucket row when this is set: the row carries the only record
  // of the claimed payment, and deleting it makes the funds unrecoverable. Only a clean PRE-claim
  // failure (committed falsy) is safe to roll back.
  committed?: boolean
}> {
  const { escrow } = node
  const { bucketId } = bucket
  const cost = pack.price
  const durationMs = pack.durationDays * DAY_MS
  const payments = parsePayments(bucket.paymentJson)

  // ── Recovery BEFORE charging again, so a crash in a prior attempt is never a double-charge. ──
  // A CLAIMED-but-not-CREDITED record means funds moved but the validity bump did not persist:
  // complete it idempotently and return — do NOT create a new lock or charge again.
  const recoveredResult = await recoverClaimedUncredited(node, storage, bucket)
  if (recoveredResult) return recoveredResult

  // A prior attempt's pending lock: a lock submitted (lockTx set) OR a durable pre-lock guard whose
  // lockTx stayed '' because the hash-stamp write never landed — both are neither claimed nor
  // cancelled, so a lock may be live on-chain for this bucketId and must be refunded/reconciled before
  // charging again. The empty-lockTx guard is matched via credited===false (set only at intent time);
  // cancelExpiredLock works by bucketId, so the exact hash is not needed to cancel it. Refund it here,
  // THEN charge fresh below.
  const unresolved = payments.find(
    (p) => !p.claimTx && !p.cancelTx && (p.lockTx || p.credited === false)
  )
  if (unresolved) {
    if (isZeroPaymentTx(unresolved.lockTx)) {
      unresolved.cancelTx = ZERO_PAYMENT_TX
    } else {
      let cancelTx: string | null
      try {
        cancelTx = await escrow.cancelExpiredLock(
          unresolved.chainId,
          bucketId,
          unresolved.token,
          payer
        )
      } catch (e: any) {
        CORE_LOGGER.error(
          `Bucket ${bucketId}: cancelExpiredLock failed for unresolved lock ${unresolved.lockTx}: ${e.message}`
        )
        return {
          response: err(
            409,
            `A previous payment for this bucket is unresolved (lock ${unresolved.lockTx}) and could not be auto-refunded — retry later or contact the node operator`
          )
        }
      }
      if (cancelTx) {
        // A returned hash is only a SUBMITTED tx — confirm its receipt (status === 1) before recording
        // the refund, else a reverted/pending/dropped cancel would be wrongly marked "cancelled" and
        // the still-live lock lost. Not confirmed => keep the record and halt (409), do not charge anew.
        let cancelConfirmed = false
        try {
          cancelConfirmed = await escrow.confirmTransaction(unresolved.chainId, cancelTx)
        } catch (e: any) {
          CORE_LOGGER.error(
            `Bucket ${bucketId}: cancel receipt for unresolved lock ${unresolved.lockTx} not confirmed: ${e.message}`
          )
        }
        if (!cancelConfirmed) {
          return {
            response: err(
              409,
              `A previous payment for this bucket is unresolved (lock ${unresolved.lockTx}); its refund (cancel ${cancelTx}) is not yet confirmed — retry later or contact the node operator`
            )
          }
        }
        unresolved.cancelTx = cancelTx
        CORE_LOGGER.info(
          `Bucket ${bucketId}: refunded unresolved payment lock ${unresolved.lockTx} (cancel ${cancelTx})`
        )
      } else {
        CORE_LOGGER.error(
          `Bucket ${bucketId}: unresolved lock ${unresolved.lockTx} has no claimTx and no active ` +
            `on-chain lock — ambiguous (claimed-before-record vs reaped); halting for operator reconciliation`
        )
        return {
          response: err(
            409,
            `A previous payment for this bucket is in an ambiguous state (lock ${unresolved.lockTx}) and cannot be auto-resolved without risking a double charge — contact the node operator`
          )
        }
      }
    }
    await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
  }

  // Pre-charge cap check: refuse a renewal that would push validity beyond the max window.
  const now0 = Date.now()
  const base0 = bucket.expiresAt && bucket.expiresAt > now0 ? bucket.expiresAt : now0
  if (base0 + durationMs > now0 + storage.maxValidityMs()) {
    return {
      response: err(
        400,
        `Renewal rejected: it would extend validity beyond the ${
          storage.maxValidityMs() / DAY_MS
        }-day maximum — renew closer to expiry`
      )
    }
  }

  // ── FREE pack (price 0): no escrow lock/claim at all. ─────────────────────────────────────────
  // A zero-price pack grants (or renews) validity for free — optionally gated by the pack's
  // accessList, enforced upstream. Record a zero-cost, already-credited payment (sentinel txs), bump
  // expiresAt (capped), and apply the size on an upgrade. No funds move, so a failure here is safely
  // rolled back by a pay-at-create caller (committed stays falsy).
  if (cost === 0) {
    const freeRecord: BucketPaymentRecord = {
      chainId: pack.chainId,
      token: pack.feeToken,
      lockTx: ZERO_PAYMENT_TX,
      claimTx: ZERO_PAYMENT_TX,
      cancelTx: '',
      cost: 0,
      packId: pack.id,
      durationDays: pack.durationDays,
      sizeGB: pack.sizeGB,
      paidAt: Date.now(),
      credited: true,
      ...(subsidyProviders && subsidyProviders.length ? { subsidyProviders } : {})
    }
    payments.push(freeRecord)
    const nowFree = Date.now()
    const baseFree =
      bucket.expiresAt && bucket.expiresAt > nowFree ? bucket.expiresAt : nowFree
    let freeExpiresAt = baseFree + durationMs
    const maxAtFree = nowFree + storage.maxValidityMs()
    if (freeExpiresAt > maxAtFree) freeExpiresAt = maxAtFree
    let freeSize: number | null | undefined
    if (pack.sizeGB > (bucket.sizeGB ?? 0)) {
      freeSize = pack.sizeGB
      await applyUpgradeQuota(storage, bucketId, freeSize * BYTES_PER_GB)
    }
    const freeOk = await persistBilling(
      storage,
      bucket,
      freeExpiresAt,
      payments,
      freeSize
    )
    if (!freeOk) {
      return {
        response: err(
          500,
          'Free pack could not be applied to the bucket — retry shortly or contact the node operator'
        )
      }
    }
    CORE_LOGGER.info(
      `Bucket ${bucketId}: free pack=${pack.id} applied (expires ${new Date(
        freeExpiresAt
      ).toISOString()})`
    )
    return { newExpiresAt: freeExpiresAt, claimTx: ZERO_PAYMENT_TX, recovered: false }
  }

  // ── PRICED pack: write a durable pre-lock guard, THEN create/claim the escrow lock. ───────────
  // Record the payment INTENT in the ledger BEFORE submitting the escrow lock, so a submitted lock
  // ALWAYS has a durable reference even if every later write fails. lockTx stays '' until the lock is
  // submitted; an empty-lockTx record (no claim, no cancel) still counts as a pending payment, so the
  // unpaid/expired sweep skips the bucket (hasPendingPayment) and a retry detects + cancels the lock
  // by bucketId. This closes the window where a lock could be submitted with no ledger record at all.
  const intent: BucketPaymentRecord = {
    chainId: pack.chainId,
    token: pack.feeToken,
    lockTx: '',
    claimTx: '',
    cancelTx: '',
    cost,
    packId: pack.id,
    durationDays: pack.durationDays,
    sizeGB: pack.sizeGB,
    paidAt: Date.now(),
    credited: false,
    ...(subsidyProviders && subsidyProviders.length ? { subsidyProviders } : {})
  }
  payments.push(intent)
  const guardPersisted = await persistBilling(
    storage,
    bucket,
    bucket.expiresAt ?? null,
    payments
  )
  if (!guardPersisted) {
    // Could not even record the intent — nothing has been submitted, so no funds can move. Abort
    // before locking (committed stays falsy, so a pay-at-create caller safely rolls the bucket back).
    return {
      response: err(
        500,
        'Payment could not be started: the payment intent could not be recorded — retry shortly or contact the node operator'
      )
    }
  }

  // Escrow lock. Past this point a lock MAY be live on-chain, referenced by the durable guard above.
  let lockTx: string | null
  try {
    lockTx = await escrow.createLock(
      pack.chainId,
      bucketId,
      pack.feeToken,
      payer,
      cost,
      escrow.getMinLockTime(STORAGE_LOCK_MIN_SECONDS),
      JobType.STORAGE,
      subsidyProviders
    )
  } catch (e: any) {
    CORE_LOGGER.error(
      `Bucket ${bucketId} payment createLock failed (chain ${pack.chainId}): ${e.message}`
    )
    // The lock was not submitted — resolve the guard (sentinel cancel; nothing on-chain) so it does
    // not falsely keep the bucket pending. Best-effort: if this write also fails no funds moved, so
    // the worst case is operator reconciliation, never a double charge.
    intent.cancelTx = ZERO_PAYMENT_TX
    await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
    return { response: err(402, e.message) }
  }
  // No lock submitted (null), or a priced pack whose amount rounded to 0 wei (the zero sentinel): no
  // funds moved. Resolve the guard and abort rather than record an intent and grant a free bucket.
  if (!lockTx || (isZeroPaymentTx(lockTx) && cost > 0)) {
    if (lockTx) {
      CORE_LOGGER.error(
        `Bucket ${bucketId}: pack cost ${cost} rounded to 0 wei (chain ${pack.chainId}, token ${pack.feeToken}) — refusing a zero charge`
      )
    }
    intent.cancelTx = ZERO_PAYMENT_TX
    await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
    return {
      response: lockTx
        ? err(
            400,
            'Configured pack price rounds to zero at the payment token precision — contact the node operator'
          )
        : err(402, 'Escrow lock failed')
    }
  }

  // Lock submitted — stamp its hash onto the in-memory guard. The durable row still carries the
  // empty-lockTx guard until the next successful persist (the claimTx write below); either way the
  // bucket is already pending-protected and cancelExpiredLock cancels by bucketId, so the exact hash
  // is not needed to recover it.
  intent.lockTx = lockTx

  // Wait for the lock to be mined before claiming (same-signer back-to-back txs).
  try {
    await escrow.waitForTransaction(pack.chainId, lockTx)
  } catch (e: any) {
    CORE_LOGGER.error(
      `Bucket ${bucketId} lock ${lockTx} not confirmed on chain ${pack.chainId}: ${e.message}`
    )
    // Try to refund the (possibly still-pending) lock, confirming the cancel RECEIPT (status === 1)
    // through the shared Escrow layer — cancelExpiredLock only SUBMITS a tx and returns its hash, and
    // ethers v6 resolves even on a reverted status-0 receipt (and returns null on timeout). Only a
    // CONFIRMED cancel lets us report "cancelled" and the caller roll the bucket back.
    const cancelConfirmed = await confirmCancel(
      escrow,
      pack.chainId,
      bucketId,
      pack.feeToken,
      payer
    )
    if (cancelConfirmed) {
      // Positively refunded — record the cancel on the guard so the bucket is no longer pending.
      intent.cancelTx = cancelConfirmed
      await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
      return { response: err(402, 'Escrow lock not confirmed — lock cancelled') }
    }
    // Cancellation NOT confirmed: the lock may still settle on-chain. The durable guard persisted
    // BEFORE the lock already keeps the bucket pending (the sweep's hasPendingPayment skips it) and
    // recoverable (a retry's unresolved-lock path cancels by bucketId) — even if this hash-stamp write
    // fails. committed:true so a pay-at-create caller keeps the row rather than deleting the only
    // reference to the lock.
    await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
    CORE_LOGGER.error(
      `Bucket ${bucketId}: lock ${lockTx} not confirmed and not cancelled (chain ${pack.chainId}, ` +
        `token ${pack.feeToken}) — left as a durable unresolved guard for recovery/reconciliation`
    )
    return {
      committed: true,
      response: err(
        402,
        'Escrow lock not confirmed and could not be refunded — the lock may still settle; retry shortly or contact the node operator'
      )
    }
  }

  // Claim
  let claimTx: string | null
  let claimThrew = false
  try {
    claimTx = await escrow.claimLock(
      pack.chainId,
      bucketId,
      pack.feeToken,
      payer,
      cost,
      `storage-pay:${bucketId}`,
      JobType.STORAGE,
      subsidyProviders,
      lockTx
    )
  } catch (e: any) {
    claimTx = null
    claimThrew = true
    CORE_LOGGER.error(
      `Bucket ${bucketId} claimLock failed for lock ${lockTx} (chain ${pack.chainId}): ${e.message}`
    )
  }
  if (!claimTx) {
    if (!claimThrew) {
      CORE_LOGGER.error(
        `Bucket ${bucketId}: claimLock returned no tx for lock ${lockTx} (chain ${pack.chainId})`
      )
    }
    // Confirm the refund RECEIPT (status === 1), not just a submitted hash, before treating the lock
    // as refunded and rolling a pay-at-create bucket back.
    const cancelledTx = await confirmCancel(
      escrow,
      pack.chainId,
      bucketId,
      pack.feeToken,
      payer
    )
    if (cancelledTx) {
      // Lock positively refunded — no funds moved, safe to roll back a pay-at-create bucket.
      intent.cancelTx = cancelledTx
      await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
      return { response: err(402, 'Escrow claim failed — lock cancelled') }
    }
    // Could NOT refund the lock: the claim may actually have settled on-chain (e.g. the node lost
    // the tx response). Persist the intent (lockTx recorded, no claim/cancel) so the unresolved-lock
    // recovery path / operator can resolve it, and mark committed so a pay-at-create caller keeps the
    // row rather than deleting the only record of a possibly-debited payment.
    await persistBilling(storage, bucket, bucket.expiresAt ?? null, payments)
    return {
      committed: true,
      response: err(
        402,
        'Escrow claim failed and the lock could not be refunded — retry shortly; if funds were debited contact the node operator'
      )
    }
  }

  // Claim SUBMITTED (claimLock returns the tx hash without waiting for a receipt). Settle in TWO
  // durable writes so a crash between them is recoverable WITHOUT a re-charge: (A) claimTx alone, then
  // (B) expiresAt bump + credited. Record the claim reference (write A) BEFORE confirming, so even a
  // reverted/slow claim leaves a durable reference the /pay retry can re-confirm and reconcile.
  intent.claimTx = claimTx
  const claimRecorded = await persistBilling(
    storage,
    bucket,
    bucket.expiresAt ?? null,
    payments
  )
  if (!claimRecorded) {
    // The claim reference could not be persisted (DB outage past persistBilling's internal retries).
    // Crediting now would grant validity with no durable record to reconcile against, so refuse and
    // surface it; chain state remains the source of truth for operator reconciliation. committed:true
    // keeps a pay-at-create caller from deleting the row.
    CORE_LOGGER.error(
      `Bucket ${bucketId}: claim ${claimTx} submitted but the claim reference could not be persisted — not crediting; recover on retry or via operator reconciliation`
    )
    return {
      committed: true,
      response: err(
        500,
        'Payment was submitted but could not be recorded yet — retry shortly to apply it, or contact the node operator'
      )
    }
  }

  // Confirm the claim RECEIPT (status === 1) before granting any validity: ethers v6 resolves even a
  // reverted (status 0) receipt, so submission is not settlement. A not-yet-confirmed claim leaves the
  // recorded claimTx for the /pay retry (recoverClaimedUncredited re-confirms before it credits).
  let claimConfirmed = false
  try {
    claimConfirmed = await escrow.confirmTransaction(pack.chainId, claimTx)
  } catch (e: any) {
    CORE_LOGGER.error(
      `Bucket ${bucketId}: claim ${claimTx} receipt not confirmed on chain ${pack.chainId}: ${e.message}`
    )
  }
  if (!claimConfirmed) {
    return {
      committed: true,
      response: err(
        402,
        'Escrow claim was submitted but has not confirmed on-chain yet — retry shortly to apply it; ' +
          'if it does not resolve and funds were debited, contact the node operator'
      )
    }
  }

  const now = Date.now()
  const base = bucket.expiresAt && bucket.expiresAt > now ? bucket.expiresAt : now
  let newExpiresAt = base + durationMs
  const maxAt = now + storage.maxValidityMs()
  if (newExpiresAt > maxAt) newExpiresAt = maxAt
  intent.credited = true

  // Upgrade: a pack larger than the bucket's current size raises the size + re-applies the quota.
  let newSize: number | null | undefined
  if (pack.sizeGB > (bucket.sizeGB ?? 0)) {
    newSize = pack.sizeGB
    await applyUpgradeQuota(storage, bucketId, newSize * BYTES_PER_GB)
  }

  const finalized = await persistBilling(storage, bucket, newExpiresAt, payments, newSize)
  if (!finalized) {
    CORE_LOGGER.error(
      `Bucket ${bucketId}: claim ${claimTx} succeeded but the validity write failed — recoverable on retry`
    )
    // Funds moved and the claimTx is recorded (write A above). committed:true so a pay-at-create
    // caller keeps the row; the claimed-uncredited recovery path credits it on the next retry.
    return {
      committed: true,
      response: err(
        500,
        'Payment claimed but the bucket validity could not be updated yet — retry shortly to apply it, or contact the node operator'
      )
    }
  }

  CORE_LOGGER.info(
    `Bucket ${bucketId} paid: pack=${pack.id} (expires ${new Date(
      newExpiresAt
    ).toISOString()}, claimTx=${claimTx})`
  )
  return { newExpiresAt, claimTx, recovered: false }
}

/**
 * Preview the escrow authorization + amount to buy a pack, for a NEW bucket (omit bucketId) or to
 * renew/upgrade an existing one (give bucketId). Read-only; charges nothing.
 */
export class PersistentStorageInitializePaymentHandler extends CommandHandler {
  validate(command: PersistentStorageInitializePaymentCommand): ValidateParams {
    return validateCommandParameters(command, ['chainId', 'feeToken', 'packId'])
  }

  async handle(
    task: PersistentStorageInitializePaymentCommand
  ): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    try {
      const storage = requirePersistentStorage(this)
      const resolved = resolvePackOrError(
        storage,
        task.chainId,
        task.feeToken,
        task.packId
      )
      if (resolved.response) return resolved.response
      const { pack } = resolved

      // Access gate: a restricted pack cannot be quoted for a non-member (same answer /pay gives).
      const gate = await assertPackAllowedOrError(
        storage,
        pack,
        isAuthRequestValid.consumerAddress
      )
      if (gate) return gate

      // Renewal preview: the chosen pack must be same-or-larger than the current bucket size.
      if (task.bucketId) {
        const loaded = await loadOwnedBucket(
          storage,
          task.bucketId,
          isAuthRequestValid.consumerAddress
        )
        if (loaded.response) return loaded.response
        if (pack.sizeGB < (loaded.bucket.sizeGB ?? 0)) {
          return err(
            400,
            `Downgrade not allowed: pack size ${pack.sizeGB} GB is smaller than the bucket's ${loaded.bucket.sizeGB} GB`
          )
        }
        // Mirror the maxValidity cap that /pay enforces, so a preview never returns 200 for a
        // renewal that the subsequent /pay would reject with 400.
        const now = Date.now()
        const base =
          loaded.bucket.expiresAt && loaded.bucket.expiresAt > now
            ? loaded.bucket.expiresAt
            : now
        if (base + pack.durationDays * DAY_MS > now + storage.maxValidityMs()) {
          return err(
            400,
            `Renewal rejected: it would extend validity beyond the ${
              storage.maxValidityMs() / DAY_MS
            }-day maximum — renew closer to expiry`
          )
        }
      }

      const node = this.getOceanNode()

      // FREE pack (price 0): no escrow is involved, so the quote must NOT require an escrow contract
      // (create/pay take the cost===0 branch and never touch escrow). Return a zero-cost quote with no
      // escrow fields, so a free pack on a chain with no escrow configured still previews cleanly and a
      // client does not set up an authorization it will never use.
      if (pack.price === 0) {
        const freePayload = {
          packId: pack.id,
          sizeGB: pack.sizeGB,
          durationDays: pack.durationDays,
          chainId: pack.chainId,
          token: pack.feeToken,
          payee: node.getKeyManager().getEthAddress(),
          cost: 0,
          amount: '0',
          free: true
        }
        return {
          stream: Readable.from(JSON.stringify(freePayload)),
          status: { httpStatus: 200, error: null }
        }
      }

      const escrowAddress = node.escrow.getEscrowContractAddressForChain(pack.chainId)
      if (!escrowAddress) {
        return err(400, `No escrow contract configured for chain ${pack.chainId}`)
      }
      // Human-readable amount in the feeToken's own units (NOT wei): clients get chainId + feeToken,
      // so decimals are resolvable and there is no reason to expose base units. It is the exact
      // amount the escrow locks (rounded to the token's decimals).
      const amount = await node.escrow.getPaymentAmount(
        pack.price,
        pack.chainId,
        pack.feeToken
      )
      if (pack.price > 0 && Number(amount) === 0) {
        return err(
          400,
          'Configured pack price rounds to zero at the payment token precision — contact the node operator'
        )
      }

      const payload = {
        packId: pack.id,
        sizeGB: pack.sizeGB,
        durationDays: pack.durationDays,
        chainId: pack.chainId,
        token: pack.feeToken,
        escrowAddress,
        payee: node.getKeyManager().getEthAddress(),
        // `cost` is the configured pack price; `amount` is the same value normalised to the token's
        // decimals (what actually gets locked). Both are human units in the feeToken — no wei.
        cost: pack.price,
        amount,
        // Lock window the payer must authorize (short — claimed immediately), NOT the pack duration.
        minLockSeconds: node.escrow.getMinLockTime(STORAGE_LOCK_MIN_SECONDS)
      }
      return {
        stream: Readable.from(JSON.stringify(payload)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) return err(403, e.message)
      const message = e instanceof Error ? e.message : String(e)
      CORE_LOGGER.error(`PersistentStorageInitializePaymentHandler error: ${message}`)
      return err(500, message)
    }
  }
}

/** Renew or upgrade an existing paid bucket with a pack (same-or-larger size). */
export class PersistentStoragePayBucketHandler extends CommandHandler {
  validate(command: PersistentStoragePayBucketCommand): ValidateParams {
    return validateCommandParameters(command, [
      'bucketId',
      'chainId',
      'feeToken',
      'packId'
    ])
  }

  async handle(task: PersistentStoragePayBucketCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    const isAuthRequestValid = await this.validateTokenOrSignature(
      task.authorization,
      task.consumerAddress,
      task.nonce,
      task.signature,
      task.command
    )
    if (isAuthRequestValid.status.httpStatus !== 200) return isAuthRequestValid

    let storage: PersistentStorageFactory
    try {
      storage = requirePersistentStorage(this)
    } catch (e) {
      return err(500, e instanceof Error ? e.message : String(e))
    }

    // Owner-check the bucket FIRST, WITHOUT the paid-mode / chargeable gate (requirePaid: false), so an
    // owner can recover an already-paid-but-uncredited payment even after the operator removed every
    // pack (isPaidMode() === false). The paid-mode + pack checks are re-applied below, only for a NEW
    // purchase.
    let loaded: LoadBucketResult
    try {
      loaded = await loadOwnedBucket(
        storage,
        task.bucketId,
        isAuthRequestValid.consumerAddress,
        { requirePaid: false }
      )
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) return err(403, e.message)
      const message = e instanceof Error ? e.message : String(e)
      CORE_LOGGER.error(`PersistentStoragePayBucketHandler error: ${message}`)
      return err(500, message)
    }
    if (loaded.response) return loaded.response

    const { bucketId } = task
    if (!tryLockBucket(bucketId)) {
      return err(409, 'A payment for this bucket is already in progress — retry shortly')
    }
    try {
      // Re-read inside the guard so we act on the freshest validity/size.
      const bucket = await storage.getBucket(bucketId)
      if (!bucket) return err(404, `Bucket not found: ${bucketId}`)

      // RECOVERY FIRST: credit any already-claimed-but-uncredited payment. Needs no valid pack and no
      // access-list check — the granted terms come from the ledger record — so this path survives the
      // operator removing the pack. Only when there is nothing to recover do we validate a new pack.
      const recovered = await recoverClaimedUncredited(
        this.getOceanNode(),
        storage,
        bucket
      )
      if (recovered) {
        if (recovered.response) return recovered.response
        return {
          stream: Readable.from(
            JSON.stringify({
              bucketId,
              packId: recovered.packId,
              sizeGB: recovered.sizeGB ?? null,
              expiresAt: recovered.newExpiresAt,
              chainId: recovered.chainId,
              token: recovered.token,
              claimTx: recovered.claimTx,
              recovered: true
            })
          ),
          status: { httpStatus: 200, error: null }
        }
      }

      // NEW purchase from here: re-apply the gates loadOwnedBucket skipped for the recovery path —
      // this node must charge (packs configured) and the bucket must be chargeable (non-legacy size).
      if (!storage.isPaidMode()) {
        return err(400, 'This node does not charge for buckets')
      }
      if (bucket.sizeGB === null || bucket.sizeGB === undefined) {
        return err(400, 'This bucket predates billing and is not chargeable (no size)')
      }

      // Resolve + validate the chosen pack now (inside the lock).
      const resolved = resolvePackOrError(
        storage,
        task.chainId,
        task.feeToken,
        task.packId
      )
      if (resolved.response) return resolved.response
      const { pack } = resolved

      // Access gate: only a member may renew/upgrade with a restricted pack (owner-check is separate).
      const payGate = await assertPackAllowedOrError(
        storage,
        pack,
        isAuthRequestValid.consumerAddress
      )
      if (payGate) return payGate

      if (pack.sizeGB < (bucket.sizeGB ?? 0)) {
        return err(
          400,
          `Downgrade not allowed: pack size ${pack.sizeGB} GB is smaller than the bucket's ${bucket.sizeGB} GB`
        )
      }

      const subsidyResolution = resolveUserSubsidyProviders(
        task.subsidyProviders,
        pack.chainId,
        this.getOceanNode().getConfig()
      )
      if (!subsidyResolution.valid) {
        return err(400, subsidyResolution.reason || 'Invalid subsidyProviders')
      }
      const subsidyProviders = subsidyResolution.resolved ?? null

      const settled = await settlePackPayment(
        this.getOceanNode(),
        storage,
        bucket,
        pack,
        getAddress(isAuthRequestValid.consumerAddress),
        subsidyProviders
      )
      if (settled.response) return settled.response
      return {
        stream: Readable.from(
          JSON.stringify({
            bucketId,
            packId: pack.id,
            sizeGB: pack.sizeGB,
            expiresAt: settled.newExpiresAt,
            chainId: pack.chainId,
            token: pack.feeToken,
            claimTx: settled.claimTx,
            recovered: settled.recovered === true
          })
        ),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      if (e instanceof PersistentStorageAccessDeniedError) return err(403, e.message)
      const message = e instanceof Error ? e.message : String(e)
      CORE_LOGGER.error(`PersistentStoragePayBucketHandler error: ${message}`)
      return err(500, message)
    } finally {
      unlockBucket(bucketId)
    }
  }
}

/** List the storage packs this node offers (per chain + token). Public read; no payment. */
export class PersistentStorageListPacksHandler extends CommandHandler {
  validate(command: PersistentStorageListPacksCommand): ValidateParams {
    return validateCommandParameters(command, [])
  }

  async handle(task: PersistentStorageListPacksCommand): Promise<P2PCommandResponse> {
    const validationResponse = await this.verifyParamsAndRateLimits(task)
    if (this.shouldDenyTaskHandling(validationResponse)) return validationResponse

    try {
      const storage = requirePersistentStorage(this)
      let packs = storage.listPacks()
      if (task.chainId !== undefined && task.chainId !== null) {
        packs = packs.filter((p) => p.chainId === task.chainId)
      }
      const payload = {
        paid: storage.isPaidMode(),
        deleteGraceDays: storage.graceMs() / DAY_MS,
        maxValidityDays: storage.maxValidityMs() / DAY_MS,
        packs
      }
      return {
        stream: Readable.from(JSON.stringify(payload)),
        status: { httpStatus: 200, error: null }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      CORE_LOGGER.error(`PersistentStorageListPacksHandler error: ${message}`)
      return err(500, message)
    }
  }
}
