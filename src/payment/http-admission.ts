/**
 * HTTP paid admission for job-creating routes (charge on success).
 *
 * A signed request is verified by the facilitator through the x402 HTTP
 * server (`authorization` flow, read-only /verify) and, if valid, admitted as a
 * queued job holding the signed payment. The request never settles: the worker
 * settles only after the check completes (see ./settlement.ts).
 */

import { randomUUID } from 'node:crypto'
import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { ExpressAdapter } from '@x402/express'
import type { x402HTTPResourceServer } from '@x402/core/server'
import type { JobRecord, PaymentMode } from '../types.js'
import { sameJobIntent } from '../idempotency-replay.js'
import { reconcileJobStatus } from '../job-reconciliation.js'
import { replayAllowed, describePayment, payerCustomerId, decodePaymentHeader, type PaymentDescription } from './identity.js'
import {
  admitVerifiedPayment,
  notAdmittedReply,
  type AdmissionContext,
  type AdmissionLimits,
} from './admission.js'
import { paymentFields, paymentHoldBody } from './delivery.js'
import type { JobStore } from '../db.js'

export interface HttpAdmissionOptions {
  store: JobStore
  httpServer: x402HTTPResourceServer
  mode: PaymentMode
  customerHashSecret?: string | undefined
  limits: AdmissionLimits
  retentionDays: number
  paymentAliases(req: Request): string[]
  /** Unsigned requests: the x402 challenge. */
  challenge: RequestHandler
}

/** Public body for a payment that already has a job. */
export function replayBody(job: JobRecord, mode: string): Record<string, unknown> {
  return (
    paymentHoldBody(job, mode) ?? {
      id: job.id,
      status: job.status,
      ...reconcileJobStatus(job.status),
      pollUrl: `/v1/checks/${job.id}`,
      paymentMode: mode,
      ...paymentFields(job),
    }
  )
}

export function createHttpAdmission(opts: HttpAdmissionOptions): RequestHandler {
  const { store, httpServer, mode, limits } = opts
  let initialized: Promise<void> | null = null
  const init = (): Promise<void> => {
    initialized ??= httpServer.initialize().catch((error: unknown) => {
      initialized = null
      throw error
    })
    return initialized
  }
  // Serializes one payment payload within this process. The durable unique
  // payment_id and BEGIN IMMEDIATE admission protect across processes.
  const inFlight = new Map<string, Promise<void>>()

  const answerExisting = (req: Request, res: Response, ids: string[], described: PaymentDescription): boolean => {
    let existing: JobRecord | null = null
    for (const id of ids) {
      existing = store.getJobByPaymentId(id)
      if (existing) break
    }
    if (!existing) return false
    // Only the exact signed payment that created the job may see it.
    if (!replayAllowed(existing, described) || !req.jobIntent || !sameJobIntent(existing, req.jobIntent)) {
      res.status(409).json({ error: 'payment_replay_conflict', code: 'payment_replay_conflict', nextAction: 'stop' })
      return true
    }
    res.status(202).json({ ...replayBody(existing, mode), paymentReplay: true })
    return true
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const paymentHeader = req.header('payment-signature') ?? req.header('x-payment')
    if (!paymentHeader) {
      await opts.challenge(req, res, next)
      return
    }
    const described = describePayment(decodePaymentHeader(paymentHeader))
    const customerId = described ? payerCustomerId(described.payer, opts.customerHashSecret) : undefined
    if (!described || (limits.payerUnresolvedLimit !== undefined && !customerId)) {
      // Without a stable payment id and payer the attempt could not be
      // deduplicated or bounded, so it never reaches the facilitator.
      res.status(400).json({
        error: 'payment_unrecognized',
        code: 'payment_unrecognized',
        detail: 'The payment could not be identified. Nothing was charged.',
      })
      return
    }
    const intent = req.jobIntent
    if (!intent) {
      res.status(500).json({ error: 'validation_state_missing', code: 'internal_error' })
      return
    }
    const paymentId = described.id
    const paymentAliases = opts.paymentAliases(req)
    const lookupIds = [paymentId, ...paymentAliases]

    // A retried payment never reaches the facilitator again: it gets its own
    // job back, and only for the same work.
    if (answerExisting(req, res, lookupIds, described)) return
    let waiting = inFlight.get(paymentId)
    while (waiting) {
      await waiting
      if (answerExisting(req, res, lookupIds, described)) return
      waiting = inFlight.get(paymentId)
    }
    if (store.countUnresolvedPayments() >= limits.unresolvedLimit) {
      res.setHeader('Retry-After', '300')
      res.status(503).json({
        error: 'payment_admission_paused',
        code: 'payment_admission_paused',
        detail: 'New paid work is paused while earlier payments are reconciled. Nothing was charged.',
      })
      return
    }

    let release!: () => void
    inFlight.set(paymentId, new Promise<void>((resolve) => { release = resolve }))
    try {
      let verified
      try {
        await init()
        verified = await httpServer.processHTTPRequest({
          adapter: new ExpressAdapter(req),
          path: req.path,
          method: req.method,
          paymentHeader,
        })
      } catch {
        // Verification is read-only and nothing was stored or settled.
        res.status(503).json({
          error: 'payment_verification_unavailable',
          code: 'payment_verification_unavailable',
          detail: 'Payment could not be verified. Nothing was charged; retry later.',
        })
        return
      }
      if (verified.type === 'payment-error') {
        const { response } = verified
        res.status(response.status)
        for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value)
        res.json(response.body ?? {})
        return
      }
      if (verified.type !== 'payment-verified') {
        res.status(500).json({ error: 'payment_route_unprotected', code: 'internal_error' })
        return
      }
      const rawKey = req.headers['idempotency-key']
      const idempotencyKey = Array.isArray(rawKey) ? rawKey[0] : rawKey
      const ctx: AdmissionContext = {
        jobId: randomUUID(),
        paymentId,
        paymentProof: described.proof,
        ...(paymentAliases.length ? { paymentAliases } : {}),
        intent,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(customerId ? { customerId } : {}),
        expiresAt: Date.now() + opts.retentionDays * 24 * 60 * 60 * 1000,
      }
      const admitted = admitVerifiedPayment(store, ctx, verified.paymentPayload, verified.paymentRequirements, limits)
      if (!admitted.admitted) {
        const { reason, existing } = admitted
        if (reason === 'payment_exists' && existing && sameJobIntent(existing, intent) && replayAllowed(existing, described)) {
          res.status(202).json({ ...replayBody(existing, mode), paymentReplay: true })
          return
        }
        const reply = notAdmittedReply(reason)
        if (reply.retryAfter) res.setHeader('Retry-After', reply.retryAfter)
        res.status(reply.status).json(reply.body)
        return
      }
      req.paymentResult = {
        settled: false,
        mode,
        paymentId,
        admittedJobId: ctx.jobId,
        ...(customerId ? { customerId } : {}),
      }
      next()
    } finally {
      inFlight.delete(paymentId)
      release()
    }
  }
}
