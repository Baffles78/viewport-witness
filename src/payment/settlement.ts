/**
 * Charge on success: the one guard that decides whether a paid job settles.
 *
 * Contract (see docs/PAID-ADMISSION-RECOVERY.md):
 * - A payment is settled only for a job whose check completed and whose report
 *   is stored, and only by moving that row authorized -> settling first, so a
 *   settle is dispatched at most once per job and payment.
 * - A failed check, or an authorization that can no longer settle, is released:
 *   settle is never called and the buyer is not charged.
 * - A completed check that reached no conclusion is waived: like a release,
 *   settle is never called and the buyer is not charged, but the report is
 *   delivered free. A definite answer is charged: PASS, FAIL, and a security
 *   scan that confirmed any finding (owner decision, Dec 21, 2026; the rule
 *   lives in charge-class.ts).
 * - Once a request may have left, errors and ambiguous results keep the report
 *   withheld until the outcome is proven. A provably unsent claim is released.
 * - Never throws into the worker; every failure leaves a durable state that the
 *   sweep or an operator resolves.
 */

import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { isSignature } from '@solana/kit'
import { describePayment } from './identity.js'
import { AUTHORIZATION_EXPIRED } from './delivery.js'
import { chargeClassOf } from './charge-class.js'
import { openReportHandles, readReportFile } from '../report-reader.js'
import { isTransientReadError } from '../report-read-errors.js'
import { reportResponse } from '../api/browser-report-response.js'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'

export { AUTHORIZATION_EXPIRED }
import type { JobStore } from '../db.js'
import type { JobRecord, StoredReport } from '../types.js'

export interface Settler {
  /** The transport calls the supplied guard before dispatching and stops if it throws. */
  tracksDispatch?: true
  /** `guard.beforeSend` runs right before the request leaves; if it throws, nothing was sent. */
  settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    guard?: { beforeSend(): void },
  ): Promise<{
    success: boolean; transaction?: string; network?: string; errorReason?: string; errorMessage?: string; payer?: string; amount?: string
  }>
}

/** Report reads that may be outstanding at once: a read that stalls cannot be cancelled, so they are bounded. */
const MAX_OUTSTANDING_READS = 8
/** After its deadline, a held report that stays unreadable for this long is no longer kept for delivery. */
const UNREADABLE_GRACE_MS = 10 * 60_000

export type SettlementOutcome = 'none' | 'pending' | 'settled' | 'waived' | 'released' | 'unknown' | 'busy'


/** Thrown by the send guard: the settle request was provably never sent. */
export class SettleNotSentError extends Error {
  constructor() {
    super('settle_deadline_passed_unsent')
  }
}

/** Facilitator reasons stored as-is; anything else (it can echo signed data) is stored generically. */
const KNOWN_SETTLE_REASONS = new Set([
  'insufficient_funds', 'invalid_network', 'invalid_payload', 'invalid_scheme', 'invalid_transaction_state',
  'invalid_exact_evm_payload_signature', 'invalid_exact_evm_payload_authorization_valid_before',
  'invalid_exact_evm_payload_authorization_valid_after', 'invalid_exact_evm_payload_authorization_value',
  'invalid_exact_svm_payload_transaction', 'unexpected_settle_error',
])
function safeReason(reason: unknown): string {
  return typeof reason === 'string' && KNOWN_SETTLE_REASONS.has(reason) ? reason : 'unspecified'
}

/**
 * Settlement evidence the service accepts: a well-formed transaction id on the
 * same network the payment was authorized for.
 */
export function settlementEvidenceProblem(expectedNetwork: string, network: string, transaction: string): string | null {
  if (network !== expectedNetwork) return 'settle_network_mismatch'
  const valid = network.startsWith('eip155:')
    ? /^0x[0-9a-fA-F]{64}$/.test(transaction)
    : network.startsWith('solana:') && solanaSignature(transaction)
  return valid ? null : 'settle_transaction_malformed'
}

function solanaSignature(value: string): boolean {
  try {
    return isSignature(value)
  } catch {
    return false // undecodable base58 is malformed evidence, not a crash
  }
}

/** A facilitator response that names a different payer or amount than the authorized payment. */
function responseContradicts(
  result: { payer?: string; amount?: string },
  payload: unknown,
  requirements: { amount?: unknown; network?: unknown },
): string | null {
  if (result.amount != null && String(result.amount) !== String(requirements.amount)) return 'settle_amount_mismatch'
  if (result.payer != null) {
    const payer = describePayment(payload)?.payer
    const evm = String(requirements.network).startsWith('eip155:')
    const same = evm ? payer?.toLowerCase() === String(result.payer).toLowerCase() : payer === String(result.payer)
    if (!same) return 'settle_payer_mismatch'
  }
  return null
}

export function authorizationExpired(job: Pick<JobRecord, 'settlementState' | 'settleDeadline'>, now = Date.now()): boolean {
  return job.settlementState === 'authorized' && typeof job.settleDeadline === 'number' && now >= job.settleDeadline
}

export interface JobSettlement {
  /** Settle or release a paid job whose check finished. Safe to call repeatedly. */
  settleFinishedJob(jobId: string): Promise<SettlementOutcome>
  /** Resolve every authorized job that is finished or expired. */
  sweep(): Promise<number>
}

export function createJobSettlement(
  store: JobStore,
  settler: Settler | null,
  {
    timeoutMs = 30_000, now = Date.now, screenshotsDir, runningGraceMs = 5 * 60_000, readTimeoutMs = 5_000,
  }: {
    timeoutMs?: number; now?: () => number; screenshotsDir?: string; runningGraceMs?: number; readTimeoutMs?: number
  } = {},
): JobSettlement {
  // The report must read back and build the exact response the buyer will
  // get (HTTP and MCP share reportResponse), right before each claim.
  const outstandingReads = new Set<string>()
  // null = not the report the check wrote (or unusable); 'transient' = an I/O error (or a stall) that may pass.
  const readVerifiedReport = async (job: JobRecord, digest: string | undefined): Promise<StoredReport | 'transient' | null> => {
    let timer: NodeJS.Timeout | undefined
    // At most one read per job is outstanding (a stalled one is not repeated) and only a few overall.
    // Reads in flight and handles whose close is still pending share one cap (an opened read is counted twice: conservative).
    if (digest && (outstandingReads.has(job.id) || outstandingReads.size + openReportHandles() >= MAX_OUTSTANDING_READS)) return 'transient'
    try {
      // Byte-for-byte the report the check wrote: any later change, even one
      // that still parses and serializes, is not what the buyer paid for.
      if (!digest) return null
      const dir = screenshotsDir ?? path.dirname(path.dirname(job.reportPath ?? '.'))
      // A stalled read is bounded; a late result is ignored (it decides nothing).
      outstandingReads.add(job.id)
      const read = readReportFile(job, dir, digest)
      void read.then(() => undefined, () => undefined).then(() => outstandingReads.delete(job.id))
      const report = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('report_read_timeout'), { code: 'ETIMEDOUT' })), readTimeoutMs)
        }),
      ])
      JSON.stringify(reportResponse(report, '0'))
      return report
    } catch (error) {
      return isTransientReadError(error) ? 'transient' : null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  // The one digest-verified read of an attempt: it decides waive, charge or release, and the claim follows it with
  // nothing awaited in between. An I/O error that may pass is never final: the report is kept pending and the next
  // sweep reads it again (the worker is never held up by retries).
  const verifyHeld = (job: JobRecord): Promise<StoredReport | 'transient' | null | 'none'> =>
    job.status !== 'payment_pending' || !job.reportPath ? Promise.resolve('none') : readVerifiedReport(job, job.reportDigest ?? undefined)
  // Only a report the check wrote (digest-verified) can waive a charge, and
  // only one that reached no conclusion does (an INCONCLUSIVE browser
  // check; see charge-class.ts). No signed payment is needed, so
  // it also works after a restart. The waiver keeps that digest.
  const waive = (job: JobRecord, report: StoredReport): SettlementOutcome | null => {
    if (!job.reportDigest || chargeClassOf(report) !== 'waive') return null
    return store.settlement.waiveInconclusive(job.id, job.reportDigest) ? 'waived' : 'busy'
  }
  const active = new Set<string>()
  const settleFinishedJob = async (jobId: string): Promise<SettlementOutcome> => {
    const job = store.getJob(jobId)
    if (!job || job.settlementState !== 'authorized') return 'none'
    if (job.status === 'failed') {
      return store.settlement.release(jobId, `check_failed:${(job.error ?? 'unknown').slice(0, 200)}`) ? 'released' : 'none'
    }
    // Free either way, so it comes before the deadline check: a slow check is
    // the usual cause of an undetermined result, and nothing is collected.
    const held = await verifyHeld(job)
    const waived = held && held !== 'none' && held !== 'transient' ? waive(job, held) : null
    if (waived) return waived
    // An I/O error that may pass never discards a held report; it stays pending (bounded: past its deadline plus a grace it is final).
    if (held === 'transient' && now() < (job.settleDeadline ?? job.createdAt) + UNREADABLE_GRACE_MS) return 'pending'
    if (authorizationExpired(job, now())) {
      // The worker may still be finishing this check (a late undetermined result is free): wait out its timeout.
      if (job.status === 'running' && now() - (job.startedAt ?? job.createdAt) < runningGraceMs) return 'pending'
      // Settling now would fail; never dispatch it. The buyer is not charged.
      // Only the status observed: a report the worker held meanwhile may be free to deliver (no conclusion).
      return store.settlement.release(jobId, AUTHORIZATION_EXPIRED, job.status) ? 'released' : 'pending'
    }
    if (job.status !== 'payment_pending' || !job.reportPath) return 'pending'
    const authorization = store.settlement.getAuthorization(jobId)
    if (!authorization) {
      // This process no longer holds the signed payment, so it cannot be collected.
      return store.settlement.release(jobId, 'payment_authorization_unavailable') ? 'released' : 'none'
    }
    if (!settler) return 'pending'
    // That one verified read decides the payment: a charge needs a definite
    // answer (charge-class.ts); anything else is never charged for.
    if (!held || held === 'none' || held === 'transient' || chargeClassOf(held) !== 'charge') {
      return store.settlement.release(jobId, 'report_unreadable') ? 'released' : 'none'
    }
    if (!store.settlement.beginSettlement(jobId, now(), settler.tracksDispatch)) {
      // The deadline is checked again inside the claim: a lapsed one is released.
      const latest = store.getJob(jobId)
      if (latest && authorizationExpired(latest, now())) {
        return store.settlement.release(jobId, AUTHORIZATION_EXPIRED) ? 'released' : 'busy'
      }
      return 'busy'
    }
    // Re-read the clock after the claim: a slow store can push it past the
    // deadline. Nothing was sent yet, so the claim is released unpaid.
    if (authorizationExpired({ settlementState: 'authorized', settleDeadline: job.settleDeadline }, now())) {
      return store.settlement.releaseUnsentClaim(jobId, AUTHORIZATION_EXPIRED, settler.tracksDispatch) ? 'released' : 'busy'
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([
        settler.settle(
          authorization.payload as PaymentPayload,
          authorization.requirements as PaymentRequirements,
          {
            beforeSend: () => {
              if (authorizationExpired({ settlementState: 'authorized', settleDeadline: job.settleDeadline }, now())) {
                throw new SettleNotSentError()
              }
              if (settler.tracksDispatch && !store.settlement.permitDispatch(jobId)) throw new Error('settle_dispatch_refused')
              if (authorizationExpired({ settlementState: 'authorized', settleDeadline: job.settleDeadline }, now()))
                throw new SettleNotSentError()
            },
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('settle_timeout')), timeoutMs)
        }),
      ])
      if (result.success && (result.errorReason || result.errorMessage)) {
        // Success with an error is contradictory: hold it, never deliver on it (the text is not stored).
        store.settlement.markUnknown(jobId, 'settle_contradictory_response')
        return 'unknown'
      }
      if (result.success && result.transaction) {
        const expected = String((authorization.requirements as { network?: string }).network ?? '')
        const network = String(result.network ?? expected)
        const problem =
          settlementEvidenceProblem(expected, network, String(result.transaction)) ??
          responseContradicts(result, authorization.payload, authorization.requirements as { amount?: unknown }) ??
          (store.settlement.transactionUsedBy(network, String(result.transaction), jobId) ? 'settle_transaction_reused' : null)
        if (problem) {
          // Contradictory evidence is held for an operator, never delivered on.
          store.settlement.markUnknown(jobId, problem)
          return 'unknown'
        }
        if (store.settlement.recordSettlement(jobId, { network, transaction: result.transaction })) {
          return 'settled'
        }
        console.error(`[payment] settled job ${jobId} (${String(result.transaction)}) could not be recorded; reconcile`)
        store.settlement.markUnknown(jobId, 'settled_but_not_recorded')
        return 'unknown'
      }
      store.settlement.markUnknown(jobId, `settle_not_success:${safeReason(result.errorReason)}`)
      return 'unknown'
    } catch (error) {
      if (error instanceof SettleNotSentError
        && store.settlement.releaseUnsentClaim(jobId, AUTHORIZATION_EXPIRED, settler.tracksDispatch))
        return 'released'
      if (settler.tracksDispatch && store.settlement.releaseUnsentClaim(jobId, 'settlement_not_dispatched', true))
        return 'released'
      const note = error instanceof Error && error.message === 'settle_timeout' ? 'settle_timeout' : 'settle_exception'
      try {
        store.settlement.markUnknown(jobId, note)
      } catch {
        /* startup recovery turns settling into unknown */
      }
      return 'unknown'
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    async settleFinishedJob(jobId) {
      // One attempt per job at a time, so overlapping callers cannot burn the read retries together.
      if (active.has(jobId)) return 'busy'
      active.add(jobId)
      try {
        const outcome = await settleFinishedJob(jobId)
        return outcome
      } catch {
        // Store failure: the row keeps its last durable state for the sweep.
        return 'pending'
      } finally {
        active.delete(jobId)
      }
    },
    async sweep() {
      let resolved = 0
      let ids: string[] = []
      try {
        resolved = store.settlement.releaseUndispatchedClaims(now() - timeoutMs)
        ids = store.settlement.listPendingSettlementIds(now())
      } catch {
        return 0
      }
      for (const id of ids) {
        const outcome = await this.settleFinishedJob(id)
        if (outcome === 'settled' || outcome === 'waived' || outcome === 'released' || outcome === 'unknown') resolved++
      }
      return resolved
    },
  }
}

/** SHA-256 of a report's stored text (the bytes written to disk). */
export function reportDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Worker hook: refuse to start paid work whose payment can no longer settle. */
export function refuseExpiredStart(store: JobStore, job: JobRecord): boolean {
  if (!authorizationExpired(job)) return false
  store.updateJobStatus(job.id, 'failed', { completedAt: Date.now(), error: AUTHORIZATION_EXPIRED })
  return true
}

/**
 * Worker hook for a finished check. Free jobs complete at once; a paid job's
 * report is held and released only if its settle succeeds (or it is waived
 * as undetermined). Returns whether the report is now deliverable.
 */
export async function finishCheck(
  store: JobStore,
  settlement: JobSettlement | null,
  job: JobRecord,
  reportPath: string,
  reportText?: string,
): Promise<boolean> {
  if (job.settlementState !== 'authorized') {
    store.updateJobStatus(job.id, 'complete', { completedAt: Date.now(), reportPath })
  } else if (store.settlement.holdCompletedCheck(job.id, reportPath, reportText === undefined ? undefined : reportDigest(reportText))) {
    await settlement?.settleFinishedJob(job.id)
  } else {
    // Released while it ran (deadline passed): the report was never published.
    await rm(reportPath, { force: true }).catch(() => undefined)
  }
  return store.getJob(job.id)?.status === 'complete'
}
