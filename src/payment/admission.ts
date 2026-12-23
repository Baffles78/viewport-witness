/**
 * Durable paid admission, shared by the HTTP routes and MCP tools.
 *
 * Charge on success (owner decision, Dec 21, 2026):
 * 1. The facilitator verifies the signed payment (read-only) before anything is
 *    stored. An invalid or unverifiable payment is rejected; nothing is charged.
 * 2. A verified payment is admitted, in one SQLite transaction, as a queued job
 *    row carrying the exact intent, key, job id and the signed payment itself
 *    (`authorized`). Nothing is settled at admission.
 * 3. The worker runs the check. Only a completed check is settled, through the
 *    single guard in `./settlement.ts`; a failed check is released unpaid.
 */

import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import type { AdmissionRefusal, JobStore } from '../db.js'
import type { JobIntent } from '../idempotency-replay.js'
import type { JobRecord } from '../types.js'

export interface AdmissionContext {
  jobId: string
  paymentId: string
  intent: JobIntent
  idempotencyKey?: string
  customerId?: string
  /** Hash of the full signed payment; replays must match it. */
  paymentProof?: string
  /** Ids this payment may have been stored under before ids were unified. */
  paymentAliases?: string[]
  expiresAt: number
}

export interface AdmissionLimits {
  unresolvedLimit: number
  payerUnresolvedLimit?: number | undefined
  /** Longest a Solana transaction is assumed to stay settleable after admission. */
  solanaSettleWindowMs: number
}

/** Settle must reach the facilitator before the authorization lapses. */
const SETTLE_MARGIN_MS = 15_000

/**
 * The time after which the stored authorization can no longer settle. EVM
 * authorizations carry `validBefore`; Solana transactions expire with their
 * blockhash, so a configured window from admission is used.
 */
export function settleDeadlineFor(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  admittedAt: number,
  solanaSettleWindowMs: number,
): number {
  const maxTimeoutMs = Number(requirements.maxTimeoutSeconds) > 0 ? Number(requirements.maxTimeoutSeconds) * 1000 : 60_000
  let deadline = admittedAt + maxTimeoutMs - SETTLE_MARGIN_MS
  if (String(requirements.network).startsWith('solana:')) {
    deadline = Math.min(deadline, admittedAt + solanaSettleWindowMs)
  }
  // Use the earliest expiry of every authorization present, so an envelope
  // carrying both Permit2 and EIP-3009 fields can never get a later deadline
  // than the one that is actually settled.
  const inner = (payload as { payload?: Record<string, unknown> }).payload ?? {}
  for (const field of ['permit2Authorization', 'authorization']) {
    const authorization = inner[field] as { validBefore?: unknown; deadline?: unknown } | undefined
    for (const value of [authorization?.validBefore, authorization?.deadline]) {
      const seconds = Number(value)
      if (value != null && Number.isFinite(seconds) && seconds > 0) {
        deadline = Math.min(deadline, seconds * 1000 - SETTLE_MARGIN_MS)
      }
    }
  }
  return deadline
}

/** The verified EVM authorization's own timestamp, separate from our send deadline. */
export function authorizationExpiryFor(
  payload: PaymentPayload, requirements: PaymentRequirements,
): number | undefined {
  if (requirements.scheme !== 'exact' || !String(requirements.network).startsWith('eip155:')) return undefined
  const inner = payload.payload ?? {}
  const permit2 = 'permit2Authorization' in inner
  const authorization = inner[permit2 ? 'permit2Authorization' : 'authorization']
  if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) return undefined
  const value = (authorization as Record<string, unknown>)[permit2 ? 'deadline' : 'validBefore']
  if (typeof value !== 'string' || !/^(?:[0-9]{1,16}|0x[0-9a-fA-F]{1,64})$/.test(value)) return undefined
  const milliseconds = BigInt(value) * 1000n
  return milliseconds > 0n && milliseconds <= 8_640_000_000_000_000n ? Number(milliseconds) : undefined
}

export type AdmissionOutcome =
  | { admitted: true }
  | { admitted: false; reason: AdmissionRefusal | 'store_error'; existing?: JobRecord }

/** Store a verified, not yet settled payment as one queued job. Never throws. */
export function admitVerifiedPayment(
  store: JobStore,
  ctx: AdmissionContext,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  limits: AdmissionLimits,
): AdmissionOutcome {
  if (limits.payerUnresolvedLimit !== undefined && !ctx.customerId) {
    // The per-payer bound cannot be applied, so the attempt is refused.
    return { admitted: false, reason: 'store_error' }
  }
  try {
    return store.admitPaymentAttempt({
      id: ctx.jobId,
      url: ctx.intent.url,
      kind: ctx.intent.kind,
      request: {
        ...(ctx.intent.assertions ? { assertions: ctx.intent.assertions } : {}),
        ...(ctx.intent.maxOutputTokens ? { maxOutputTokens: ctx.intent.maxOutputTokens } : {}),
        ...(ctx.intent.visualExclusions ? { visualExclusions: ctx.intent.visualExclusions } : {}),
      },
      ...(ctx.intent.baselineJobId ? { baselineJobId: ctx.intent.baselineJobId } : {}),
      ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
      paymentId: ctx.paymentId,
      ...(ctx.paymentProof ? { paymentProof: ctx.paymentProof } : {}),
      ...(ctx.paymentAliases?.length ? { paymentAliases: ctx.paymentAliases } : {}),
      ...(ctx.customerId ? { customerId: ctx.customerId } : {}),
      network: String(requirements.network),
      expiresAt: ctx.expiresAt,
      unresolvedLimit: limits.unresolvedLimit,
      ...(limits.payerUnresolvedLimit !== undefined ? { payerUnresolvedLimit: limits.payerUnresolvedLimit } : {}),
      payload,
      requirements,
      settleDeadline: settleDeadlineFor(payload, requirements, Date.now(), limits.solanaSettleWindowMs),
      authorizationExpiresAt: authorizationExpiryFor(payload, requirements),
    })
  } catch {
    return { admitted: false, reason: 'store_error' }
  }
}

/** A refused admission: what to tell the buyer. Nothing was charged. */
export function notAdmittedReply(reason: AdmissionRefusal | 'store_error'): {
  status: number
  retryAfter?: string
  body: Record<string, unknown>
} {
  if (reason === 'payer_busy' || reason === 'payer_cooldown') {
    const code = reason === 'payer_busy' ? 'payment_payer_busy' : 'payment_payer_cooldown'
    return {
      status: 429,
      retryAfter: '60',
      body: { error: code, code, retryAfterSeconds: 60, detail: PAYER_BUSY_DETAIL },
    }
  }
  if (reason === 'payment_used') {
    return {
      status: 409,
      body: {
        error: 'payment_already_used', code: 'payment_already_used',
        detail: 'This payment was already used for an earlier request. If that request was not charged, sign a new ' +
          'payment to retry; if it was charged, keep that job ID and do not pay again. Nothing was charged for this request.',
      },
    }
  }
  if (reason === 'key_bound' || reason === 'payment_exists') {
    const code = reason === 'key_bound' ? 'idempotency_key_conflict' : 'payment_replay_conflict'
    return { status: 409, body: { error: code, code, detail: 'Nothing was charged for this request.' } }
  }
  const code = reason === 'capacity' ? 'payment_admission_paused' : 'payment_admission_unavailable'
  return {
    status: 503,
    retryAfter: reason === 'capacity' ? '300' : '30',
    body: { error: code, code, detail: 'Nothing was charged for this request. Retry later.' },
  }
}

export const AUTHORIZED_PAYMENT_DETAIL =
  'Payment verified, not yet charged. It is collected only if the check completes; a failed check is not charged.'

export const UNRESOLVED_PAYMENT_DETAIL =
  'The payment outcome is being confirmed. Do not send another payment for this request. ' +
  'Poll pollUrl, or repeat the original request with the same payment to see its status.'

export function unresolvedPaymentBody(jobId: string, paymentMode: string): Record<string, unknown> {
  return {
    id: jobId,
    status: 'payment_pending',
    jobStatus: 'payment_pending',
    nextAction: 'poll_same_job',
    retryAfterSeconds: 60,
    pollUrl: `/v1/checks/${jobId}`,
    paymentMode,
    paymentOutcome: 'unresolved',
    detail: UNRESOLVED_PAYMENT_DETAIL,
  }
}

export const PAYER_BUSY_DETAIL =
  'Paid checks are temporarily paused for this payer. Keep existing job IDs and wait before retrying. Nothing was charged for this request.'

const storagePressure = new WeakMap<object, boolean>()

/** Set by storage cleanup when paid jobs it may not evict keep storage over its ceiling. */
export function setStoragePressure(store: object, over: boolean): void {
  storagePressure.set(store, over)
}

/**
 * The 503 body when new paid work must pause before any facilitator call, or
 * null. Pauses while too many payments are unresolved, or while storage is
 * over its ceiling (evicting paid jobs would drop the keys that stop a buyer
 * paying twice).
 */
export function admissionPausedBody(store: JobStore, unresolvedLimit: number): Record<string, unknown> | null {
  const storage = storagePressure.get(store) === true
  if (!storage && store.countUnresolvedPayments() < unresolvedLimit) return null
  return {
    error: 'payment_admission_paused',
    code: 'payment_admission_paused',
    detail: storage
      ? 'New paid work is paused while storage is full. Nothing was charged.'
      : 'New paid work is paused while earlier payments are reconciled. Nothing was charged.',
  }
}
