import type { Request } from 'express'
import type { JobStore } from '../db.js'
import type { JobRecord } from '../types.js'
import { readIdempotencyKey } from '../api/http-helpers.js'
import { decodePaymentHeader, describePayment } from './identity.js'
import { paymentFingerprintAliases } from './index.js'

/**
 * The job this exact request already created, by its signed payment or its
 * idempotency key. A retry of a paid request must reach the replay answer even
 * when an admission condition (such as a comparison baseline) has since lapsed;
 * the replay middleware still checks that the payment and intent match.
 */
export function existingJobFor(store: JobStore, req: Request): JobRecord | null {
  const header = req.header('payment-signature') ?? req.header('x-payment')
  const described = header ? describePayment(decodePaymentHeader(header)) : null
  for (const id of described ? [described.id, ...paymentFingerprintAliases(req)] : []) {
    const job = store.getJobByPaymentId(id)
    if (job) return job
  }
  const key = readIdempotencyKey(req)
  return key && key.length <= 128 ? store.getJobByIdempotencyKey(key) : null
}
