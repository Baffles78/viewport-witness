/**
 * Charge on success: the one guard that decides whether a paid job settles.
 *
 * Contract (see docs/PAID-ADMISSION-RECOVERY.md):
 * - A payment is settled only for a job whose check completed and whose report
 *   is stored, and only by moving that row authorized -> settling first, so a
 *   settle is dispatched at most once per job and payment.
 * - A failed check, or an authorization that can no longer settle, is released:
 *   settle is never called and the buyer is not charged.
 * - Any settle error, timeout or non-success leaves the row unknown: the
 *   report stays withheld until an operator proves the outcome.
 * - Never throws into the worker; every failure leaves a durable state that the
 *   sweep or an operator resolves.
 */

import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { isSignature } from '@solana/kit'
import { describePayment } from './identity.js'
import { AUTHORIZATION_EXPIRED } from './delivery.js'
import { readReportFile } from '../report-reader.js'

export { AUTHORIZATION_EXPIRED }
import type { JobStore } from '../db.js'
import type { JobRecord } from '../types.js'

export interface Settler {
  settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<{ success: boolean; transaction?: string; network?: string; errorReason?: string; payer?: string; amount?: string }>
}

export type SettlementOutcome = 'none' | 'pending' | 'settled' | 'released' | 'unknown' | 'busy'


/** Only locally defined text is stored: facilitator messages can echo signed payment data. */
function safeReason(reason: unknown): string {
  return typeof reason === 'string' && /^[a-z0-9_.:-]{1,64}$/i.test(reason) ? reason : 'unspecified'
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
  { timeoutMs = 30_000, now = Date.now }: { timeoutMs?: number; now?: () => number } = {},
): JobSettlement {
  const settleFinishedJob = async (jobId: string): Promise<SettlementOutcome> => {
    const job = store.getJob(jobId)
    if (!job || job.settlementState !== 'authorized') return 'none'
    if (job.status === 'failed') {
      return store.settlement.release(jobId, `check_failed:${(job.error ?? 'unknown').slice(0, 200)}`) ? 'released' : 'none'
    }
    if (authorizationExpired(job, now())) {
      // Settling now would fail; never dispatch it. The buyer is not charged.
      return store.settlement.release(jobId, AUTHORIZATION_EXPIRED) ? 'released' : 'pending'
    }
    if (job.status !== 'payment_pending' || !job.reportPath) return 'pending'
    if (!settler) return 'pending'
    const authorization = store.settlement.getAuthorization(jobId)
    if (!authorization) {
      // This process no longer holds the signed payment, so it cannot be collected.
      return store.settlement.release(jobId, 'payment_authorization_unavailable') ? 'released' : 'none'
    }
    if (!store.settlement.beginSettlement(jobId, now())) {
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
      return store.settlement.releaseUnsentClaim(jobId, AUTHORIZATION_EXPIRED) ? 'released' : 'busy'
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([
        settler.settle(
          authorization.payload as PaymentPayload,
          authorization.requirements as PaymentRequirements,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('settle_timeout')), timeoutMs)
        }),
      ])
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
      try {
        return await settleFinishedJob(jobId)
      } catch {
        // Store failure: the row keeps its last durable state for the sweep.
        return 'pending'
      }
    },
    async sweep() {
      let resolved = 0
      let ids: string[] = []
      try {
        ids = store.settlement.listPendingSettlementIds(now())
      } catch {
        return 0
      }
      for (const id of ids) {
        const outcome = await this.settleFinishedJob(id)
        if (outcome === 'settled' || outcome === 'released' || outcome === 'unknown') resolved++
      }
      return resolved
    },
  }
}

/** Worker hook: refuse to start paid work whose payment can no longer settle. */
export function refuseExpiredStart(store: JobStore, job: JobRecord): boolean {
  if (!authorizationExpired(job)) return false
  store.updateJobStatus(job.id, 'failed', { completedAt: Date.now(), error: AUTHORIZATION_EXPIRED })
  return true
}

/**
 * Worker hook for a finished check. Free jobs complete at once; a paid job's
 * report is held and released only if its settle succeeds. Returns whether
 * the report is now deliverable.
 */
export async function finishCheck(
  store: JobStore,
  settlement: JobSettlement | null,
  job: JobRecord,
  reportPath: string,
  screenshotsDir: string,
): Promise<boolean> {
  if (job.settlementState !== 'authorized') {
    store.updateJobStatus(job.id, 'complete', { completedAt: Date.now(), reportPath })
  } else if (!(await readReportFile({ ...job, reportPath }, screenshotsDir).then(() => true, () => false))) {
    // Never charge for a report the buyer could not then read.
    store.updateJobStatus(job.id, 'failed', { completedAt: Date.now(), error: 'report_unreadable' })
    await settlement?.settleFinishedJob(job.id)
  } else if (store.settlement.holdCompletedCheck(job.id, reportPath)) {
    await settlement?.settleFinishedJob(job.id)
  }
  return store.getJob(job.id)?.status === 'complete'
}
