import { describe, expect, it } from 'vitest'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { authorizationExpiryFor, settleDeadlineFor } from '../src/payment/admission.js'
import { paymentHoldBody, reportDeliverable } from '../src/payment/delivery.js'
import { readStoredReport } from '../src/report-reader.js'
import type { JobRecord } from '../src/types.js'

const T = Date.UTC(2026, 11, 21, 12)
const evm = (validBefore: number) =>
  ({ payload: { authorization: { validBefore: String(validBefore) } } }) as unknown as PaymentPayload
const req = (network: string, maxTimeoutSeconds = 300) =>
  ({ scheme: 'exact', network, maxTimeoutSeconds }) as unknown as PaymentRequirements

describe('settle deadline', () => {
  it('stops before the EVM authorization or the quoted timeout lapses, whichever is first', () => {
    expect(settleDeadlineFor(evm(9_999_999_999), req('eip155:8453'), T, 45_000)).toBe(T + 300_000 - 15_000)
    expect(settleDeadlineFor(evm(T / 1000 + 60), req('eip155:8453'), T, 45_000)).toBe(T + 60_000 - 15_000)
  })
  it('bounds Solana by the configured blockhash window', () => {
    const payload = { payload: { transaction: 'x' } } as unknown as PaymentPayload
    expect(settleDeadlineFor(payload, req('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'), T, 45_000)).toBe(T + 45_000)
  })
})

describe('verified authorization expiry', () => {
  it('keeps the EVM timestamp separate from the local dispatch deadline', () => {
    const requirements = req('eip155:8453', 60)
    const fiveMinutesFromNow = evm(T / 1000 + 300)
    expect(authorizationExpiryFor(fiveMinutesFromNow, requirements)).toBe(T + 300_000)
    const padded = { payload: { authorization: { validBefore: String(T / 1000 + 300).padStart(78, '0') } } } as unknown as PaymentPayload
    expect(authorizationExpiryFor(padded, requirements)).toBe(T + 300_000)
    expect(settleDeadlineFor(fiveMinutesFromNow, requirements, T, 45_000)).toBe(T + 45_000)
  })

  it('uses the verified EVM scheme and does not infer expiry from a Solana window or an unrecognized value', () => {
    const payload = { payload: { permit2Authorization: { deadline: String(T / 1000 + 400) },
      authorization: { validBefore: String(T / 1000 + 200) } } } as unknown as PaymentPayload
    expect(authorizationExpiryFor(payload, req('eip155:8453'))).toBe(T + 400_000)
    expect(authorizationExpiryFor(payload, req('solana:fixture'))).toBeUndefined()
    expect(authorizationExpiryFor(evm(9_999_999_999_999_999), req('eip155:8453'))).toBeUndefined()
  })
})

describe('paid job views', () => {
  const job = (over: Partial<JobRecord>): JobRecord =>
    ({ id: 'j', status: 'queued', createdAt: T, kind: 'check', reportPath: null, error: null, ...over }) as JobRecord

  it('delivers reports only for free or settled jobs', () => {
    expect(reportDeliverable(job({ settlementState: null }))).toBe(true)
    expect(reportDeliverable(job({ settlementState: 'settled' }))).toBe(true)
    expect(reportDeliverable(job({ settlementState: 'waived' }))).toBe(true) // INCONCLUSIVE: free, delivered
    for (const state of ['authorized', 'settling', 'unknown', 'released', 'rejected'] as const) {
      expect(reportDeliverable(job({ settlementState: state }))).toBe(false)
    }
  })

  it('tells the buyer the honest payment outcome', () => {
    expect(paymentHoldBody(job({ settlementState: 'authorized' }), 'production')).toBeNull()
    expect(paymentHoldBody(job({ settlementState: 'settling', status: 'payment_pending' }), 'production'))
      .toMatchObject({ status: 'payment_pending', paymentOutcome: 'settling', nextAction: 'poll_same_job' })
    expect(paymentHoldBody(job({ settlementState: 'unknown', status: 'payment_pending' }), 'production'))
      .toMatchObject({ paymentOutcome: 'unresolved' })
    expect(paymentHoldBody(job({ settlementState: 'released', status: 'failed', error: 'browser_crashed' }), 'production'))
      .toMatchObject({ status: 'failed', error: 'check_failed', paymentOutcome: 'not_charged', nextAction: 'stop' })
    expect(paymentHoldBody(job({ settlementState: 'released', status: 'failed', error: 'payment_authorization_expired' }), 'production'))
      .toMatchObject({ error: 'payment_authorization_expired', paymentOutcome: 'not_charged' })
    expect(paymentHoldBody(job({ settlementState: 'settled', status: 'complete' }), 'production')).toBeNull()
    expect(paymentHoldBody(job({ settlementState: 'waived', status: 'complete' }), 'production')).toBeNull()
  })

  it('refuses to read a paid report before settlement', async () => {
    await expect(readStoredReport(job({ settlementState: 'settling', reportPath: '/tmp/j/report.json' }), '/tmp'))
      .rejects.toThrow('report_unavailable')
  })
})
