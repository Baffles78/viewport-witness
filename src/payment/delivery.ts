/**
 * What a buyer may see of a paid job before and after settlement.
 *
 * Invariant: a paid job's report, screenshots and derived evidence are served
 * only once its payment is settled. Free (test-mode) and legacy rows carry no
 * settlement state and are unaffected.
 */

import type { JobRecord } from '../types.js'
import { AUTHORIZATION_EXPIRED } from './settlement.js'
import { AUTHORIZED_PAYMENT_DETAIL, unresolvedPaymentBody } from './admission.js'

export function reportDeliverable(job: Pick<JobRecord, 'settlementState'>): boolean {
  return job.settlementState == null || job.settlementState === 'settled'
}

export const NOT_CHARGED_DETAIL =
  'The check did not complete, so the payment was never collected and you were not charged. ' +
  'You may retry with a new payment.'
export const EXPIRED_DETAIL =
  'The check finished after the payment authorization expired, so the payment was not collected and no report is ' +
  'delivered. You were not charged. You may retry with a new payment.'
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
      if (job.status !== 'payment_pending') return null
      return {
        ...base(),
        status: 'payment_pending',
        jobStatus: 'payment_pending',
        nextAction: 'poll_same_job',
        retryAfterSeconds: 5,
        paymentOutcome: 'settling',
        detail: SETTLING_DETAIL,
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
        detail: expired ? EXPIRED_DETAIL : NOT_CHARGED_DETAIL,
      }
    }
    default:
      return null
  }
}

/** Extra fields for a paid job that is still queued or running. */
export function paymentFields(job: JobRecord): Record<string, unknown> {
  return job.settlementState === 'authorized'
    ? { paymentOutcome: 'authorized', paymentDetail: AUTHORIZED_PAYMENT_DETAIL }
    : {}
}

/** Idempotency-key replay of a paid job whose payment is not settled. */
export function unresolvedReplayBody(job: JobRecord, paymentMode: string): Record<string, unknown> | null {
  const held = paymentHoldBody(job, paymentMode)
  return held ? { ...held, idempotent: true } : null
}
