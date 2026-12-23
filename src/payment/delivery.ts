/**
 * What a buyer may see of a paid job before and after settlement.
 *
 * Invariant: a paid job's report, screenshots and derived evidence are served
 * only once its payment is settled. Free (test-mode) and legacy rows carry no
 * settlement state and are unaffected.
 */

import type { JobRecord } from '../types.js'
import { AUTHORIZED_PAYMENT_DETAIL, unresolvedPaymentBody } from './admission.js'
import { isTransientReadError } from '../report-read-errors.js'

export const AUTHORIZATION_EXPIRED = 'payment_authorization_expired'

export function reportDeliverable(job: Pick<JobRecord, 'settlementState'>): boolean {
  return job.settlementState == null || job.settlementState === 'settled' || job.settlementState === 'waived'
}

export const INCONCLUSIVE_FREE_DETAIL =
  'The check completed but could not reach a conclusion (its overall result is INCONCLUSIVE), ' +
  'so you were not charged. The payment authorization was released and never collected. The report is free of ' +
  'charge. You may run the check again with a new payment.'

export const NOT_CHARGED_DETAIL =
  'The check did not complete, so the payment was never collected and you were not charged. ' +
  'You may retry with a new payment.'
export const EXPIRED_DETAIL =
  'The settlement deadline (set before the payment authorization expires) passed before the result could be ' +
  'verified and the payment sent for settlement, so the payment was not collected and no report is delivered. You ' +
  'were not charged. You may retry with a new payment.'
export const EXPIRED_BEFORE_START_DETAIL =
  'The settlement deadline (set before the payment authorization expires) passed before the check could start, so the check was not run and the payment was ' +
  'not collected. You were not charged. You may retry with a new payment.'
export const EXPIRED_BEFORE_FINISH_DETAIL =
  'The settlement deadline (set before the payment authorization expires) passed before the check could finish, so no report is delivered and the payment was ' +
  'not collected. You were not charged. You may retry with a new payment.'
export const RESTART_DETAIL =
  'The service restarted before your payment could be collected, so it was released and no report is delivered. ' +
  'You were not charged. You may retry with a new payment.'
export const NOT_SETTLED_DETAIL =
  'The check completed, but the payment was confirmed as not collected, so no report is delivered. ' +
  'You were not charged. You may retry with a new payment.'

function releasedDetail(job: JobRecord): string {
  if (job.settlementState === 'rejected') return NOT_SETTLED_DETAIL
  if (job.error === AUTHORIZATION_EXPIRED) {
    if (job.reportPath) return EXPIRED_DETAIL
    return job.startedAt || job.retryCount > 0 ? EXPIRED_BEFORE_FINISH_DETAIL : EXPIRED_BEFORE_START_DETAIL
  }
  if (job.error === 'payment_authorization_lost_on_restart' || job.error === 'payment_authorization_unavailable') {
    return RESTART_DETAIL
  }
  return NOT_CHARGED_DETAIL
}
export const RELEASING_DETAIL =
  'The check failed, so its payment is being released and will not be collected. Poll again for the final outcome.'
export const VERIFYING_DETAIL =
  'The check finished and its report is being verified. If it could not reach a conclusion it is delivered at ' +
  'once, free of charge; otherwise (a definite answer: PASS, FAIL, or a security scan with findings) the payment is ' +
  'sent for settlement if that can happen before the settlement deadline, and the report is released once the settlement is ' +
  'confirmed.'
export const SETTLING_DETAIL =
  'The check finished and the payment is being collected. The report is released once the payment settles.'

/**
 * The public body for a paid job whose payment is not settled, or null when
 * the job's ordinary status (plus `paymentFields`) applies.
 */
export function paymentHoldBody(job: JobRecord, paymentMode: string): Record<string, unknown> | null {
  const base = (): Record<string, unknown> => ({
    id: job.id,
    createdAt: new Date(job.createdAt).toISOString(),
    pollUrl: `/v1/checks/${job.id}`,
    paymentMode,
  })
  switch (job.settlementState) {
    case 'unknown':
      return { ...unresolvedPaymentBody(job.id, paymentMode), createdAt: base().createdAt }
    case 'authorized':
    case 'settling':
      // A failed check whose release has not committed yet (the sweep
      // finishes it): never a terminal answer without the payment outcome.
      if (job.settlementState === 'authorized' && job.status === 'failed') {
        return {
          ...base(),
          status: 'failed',
          jobStatus: 'failed',
          nextAction: 'poll_same_job',
          retryAfterSeconds: 5,
          paymentOutcome: 'releasing',
          detail: RELEASING_DETAIL,
        }
      }
      if (job.status !== 'payment_pending') return null
      return {
        ...base(),
        status: 'payment_pending',
        jobStatus: 'payment_pending',
        nextAction: 'poll_same_job',
        retryAfterSeconds: 5,
        paymentOutcome: 'settling',
        // Until the settle is claimed, an INCONCLUSIVE result can still turn out free.
        detail: job.settlementState === 'authorized' ? VERIFYING_DETAIL : SETTLING_DETAIL,
      }
    case 'released':
    case 'rejected': {
      const expired = job.error === AUTHORIZATION_EXPIRED
      return {
        ...base(),
        status: 'failed',
        jobStatus: 'failed',
        nextAction: 'stop',
        error: job.settlementState === 'rejected' ? 'payment_not_settled' : expired ? AUTHORIZATION_EXPIRED : 'check_failed',
        paymentOutcome: 'not_charged',
        detail: releasedDetail(job),
      }
    }
    default:
      return null
  }
}

/** Payment outcome for a job in progress or a report ready for delivery. */
export function paymentFields(job: JobRecord): Record<string, unknown> {
  if (job.settlementState === 'settled') return { paymentOutcome: 'settled' }
  if (job.settlementState === 'waived') return { paymentOutcome: 'not_charged', paymentDetail: INCONCLUSIVE_FREE_DETAIL }
  return job.settlementState === 'authorized'
    ? { paymentOutcome: 'authorized', paymentDetail: AUTHORIZED_PAYMENT_DETAIL }
    : {}
}

/** Idempotency-key replay of a paid job whose payment is not settled. */
export function unresolvedReplayBody(job: JobRecord, paymentMode: string): Record<string, unknown> | null {
  const held = paymentHoldBody(job, paymentMode)
  return held ? { ...held, idempotent: true } : null
}

/**
 * The answer when a deliverable report cannot be read. The confirmed payment
 * outcome (for example `not_charged` for a free report that reached no conclusion) is kept.
 * An I/O error that may pass says to poll the same job again; a report that
 * is missing or fails its digest check is final (its bytes are never served).
 */
export function reportReadFailure(job: JobRecord, error: unknown): { status: number; body: Record<string, unknown> } {
  if (isTransientReadError(error)) {
    return {
      status: 503,
      body: {
        id: job.id, error: 'report_temporarily_unavailable', code: 'report_temporarily_unavailable', nextAction: 'poll_same_job',
        retryAfterSeconds: 5, detail: 'The report could not be read just now. Poll the same job again; do not pay again.',
        ...paymentFields(job),
      },
    }
  }
  return {
    status: 500,
    body: { id: job.id, error: 'report_unavailable', code: 'report_unavailable', detail: 'Report file could not be read.', nextAction: 'stop', ...paymentFields(job) },
  }
}
