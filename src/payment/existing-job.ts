import type { Request, Response } from 'express'
import type { Config } from '../config.js'
import type { JobStore } from '../db.js'
import type { JobRecord } from '../types.js'
import { readIdempotencyKey } from '../api/http-helpers.js'
import { canReplayJob, sameJobIntent, type JobIntent } from '../idempotency-replay.js'
import { reconcileJobStatus } from '../job-reconciliation.js'
import { paymentFields, unresolvedReplayBody } from './delivery.js'
import { replayBody } from './http-admission.js'
import { decodePaymentHeader, describePayment, replayAllowed } from './identity.js'
import { paymentFingerprintAliases } from './index.js'

/** Public body for an idempotency-key replay of an existing job. */
export function keyReplayBody(existing: JobRecord, mode: string): Record<string, unknown> {
  return unresolvedReplayBody(existing, mode) ?? {
    id: existing.id,
    status: existing.status,
    ...reconcileJobStatus(existing.status),
    pollUrl: `/v1/checks/${existing.id}`,
    paymentMode: mode,
    idempotent: true,
    ...paymentFields(existing),
  }
}

/**
 * Answers a retry of a request that already created a job, by its idempotency
 * key or its exact signed payment, before any check that can lapse after
 * admission (DNS, a comparison baseline). A buyer who lost the first response
 * can always recover the job they paid for. The answer comes from this one
 * lookup: when it returns false the request continues through full
 * validation, so a job that disappears meanwhile never skips a check.
 */
export function answerExistingRequest(store: JobStore, req: Request, res: Response, cfg: Config, intent: JobIntent): boolean {
  const key = readIdempotencyKey(req)
  // An over-long key is refused by the preflight (key_too_long) before any replay.
  if (key && key.length > 128) return false
  const byKey = key ? store.getJobByIdempotencyKey(key) : null
  if (byKey && canReplayJob(byKey, req, cfg, intent)) {
    res.status(202).json(keyReplayBody(byKey, cfg.PAYMENT_MODE))
    return true
  }
  // A key held by a different job is not an answer yet: the exact signed
  // payment may belong to an earlier job that released the key (a failed
  // check), and that payment must still recover its own job.
  if (answerByPayment(store, req, res, cfg, intent, byKey?.id)) return true
  if (byKey) {
    res.status(409).json({ error: 'idempotency_key_conflict', code: 'idempotency_key_conflict' })
    return true
  }
  return false
}

/**
 * Replays the job created by this exact signed payment, if one exists. While a
 * job holds the key (`keyJobId`), this answers only when the payment proof and
 * the request intent both match; anything else is left to the key conflict.
 */
function answerByPayment(store: JobStore, req: Request, res: Response, cfg: Config, intent: JobIntent, keyJobId?: string): boolean {
  const header = req.header('payment-signature') ?? req.header('x-payment')
  const described = header ? describePayment(decodePaymentHeader(header)) : null
  if (!described || cfg.PAYMENT_MODE === 'test') return false
  for (const id of [described.id, ...paymentFingerprintAliases(req)]) {
    const byPayment = store.getJobByPaymentId(id)
    if (!byPayment) continue
    if (byPayment.id === keyJobId) return false
    const matches = replayAllowed(byPayment, described) && sameJobIntent(byPayment, intent)
    if (keyJobId && !matches) return false
    if (matches) {
      res.status(202).json({ ...replayBody(byPayment, cfg.PAYMENT_MODE), paymentReplay: true })
    } else {
      res.status(409).json({ error: 'payment_replay_conflict', code: 'payment_replay_conflict', nextAction: 'stop' })
    }
    return true
  }
  return false
}
