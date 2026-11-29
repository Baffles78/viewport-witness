import { usefulnessInvitation } from '../../demand.js'
import { promises as fs } from 'fs'
import { UNRESOLVED_PAYMENT_DETAIL, unresolvedReplayBody } from '../../payment/admission.js'
import path from 'path'
import type { Request, Response, Router, RequestHandler, NextFunction } from 'express'
import { Router as createRouter } from 'express'
import { z } from 'zod'
import { v4 as uuidv4 } from 'uuid'
import { validatePublicHttpsUrl } from '../../ssrf.js'
import type { JobStore } from '../../db.js'
import type { WorkerRunner } from '../../worker/runner.js'
import type { Config } from '../../config.js'
import { VIEWPORT_NAMES, type StoredReport, type Viewport } from '../../types.js'
import { FEEDBACK_URL } from '../../public.js'
import { buildAgentResult } from '../../agent-result.js'
import { reconcileJobStatus } from '../../job-reconciliation.js'
import { canReplayJob } from '../../idempotency-replay.js'
import { activateAdmittedJob, challengeIfUnsigned, requireWorkerAvailable } from './products.js'
import { asyncHandler, readIdempotencyKey } from '../http-helpers.js'

const VALID_VIEWPORTS = new Set<string>(VIEWPORT_NAMES)

const createCheckSchema = z.object({ url: z.string().url().max(2048) }).strict()

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      validatedCheckUrl?: string
    }
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

export function createChecksRouter(
  store: JobStore,
  runner: WorkerRunner,
  cfg: Config,
  paymentMiddleware: RequestHandler,
): Router {
  const router = createRouter()
  const inFlightIdempotencyKeys = new Set<string>()

  const validationPreflight = asyncHandler(async (req, res, next) => {
    const parsed = createCheckSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(422).json({
        error: 'validation_error',
        detail: parsed.error.issues.map((issue) => issue.message).join('; '),
        code: 'invalid_body',
      })
      return
    }

    const urlCheck = await validatePublicHttpsUrl(parsed.data.url)
    if (!urlCheck.valid) {
      res.status(400).json({
        error: 'invalid_url',
        detail: `URL rejected: ${urlCheck.reason ?? 'blocked_destination'}`,
        code: urlCheck.reason ?? 'blocked_destination',
      })
      return
    }

    req.validatedCheckUrl = parsed.data.url
    req.jobIntent = { kind: 'check', url: parsed.data.url }
    next()
  })

  const idempotencyPreflight = (req: Request, res: Response, next: NextFunction): void => {
    const key = readIdempotencyKey(req)
    if (!key) {
      next()
      return
    }
    if (key.length > 128) {
      res.status(400).json({
        error: 'invalid_idempotency_key',
        detail: 'Key too long',
        code: 'key_too_long',
      })
      return
    }
    const existing = store.getJobByIdempotencyKey(key)
    if (existing) {
      if (!canReplayJob(existing, req, cfg, { kind: 'check', url: req.validatedCheckUrl ?? '' })) {
        res.status(409).json({ error: 'idempotency_key_conflict', code: 'idempotency_key_conflict' })
        return
      }
      const unresolved = unresolvedReplayBody(existing, cfg.PAYMENT_MODE)
      if (unresolved) {
        res.status(202).json(unresolved)
        return
      }
      res.status(202).json({
        id: existing.id,
        status: existing.status,
        ...reconcileJobStatus(existing.status),
        pollUrl: `/v1/checks/${existing.id}`,
        paymentMode: cfg.PAYMENT_MODE,
        idempotent: true,
      })
      return
    }

    if (inFlightIdempotencyKeys.has(key)) {
      res.setHeader('Retry-After', '1')
      res.status(409).json({
        error: 'idempotency_in_progress',
        detail: 'A request with this idempotency key is already being processed.',
        code: 'idempotency_in_progress',
      })
      return
    }

    inFlightIdempotencyKeys.add(key)
    const release = (): void => {
      inFlightIdempotencyKeys.delete(key)
    }
    res.once('finish', release)
    res.once('close', release)
    next()
  }

  router.post(
    '/v1/checks',
    requireWorkerAvailable(runner),
    challengeIfUnsigned(paymentMiddleware, cfg),
    validationPreflight,
    idempotencyPreflight,
    paymentMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const url = req.validatedCheckUrl
      if (!url) {
        res.status(500).json({ error: 'validation_state_missing', code: 'internal_error' })
        return
      }

      // Production mode: payment must have settled
      const paymentResult = (
        req as Request & {
          paymentResult?: {
            settled: boolean
            mode: string
            paymentId?: string
            customerId?: string
          }
        }
      ).paymentResult
      if (cfg.PAYMENT_MODE !== 'test' && (!paymentResult || !paymentResult.settled)) {
        res.status(402).json({
          error: 'payment_required',
          detail: 'A valid x402 payment is required in production mode.',
          code: 'payment_required',
        })
        return
      }

      const admittedJobId = (req.paymentResult?.settled && req.paymentResult.admittedJobId) || undefined
      if (admittedJobId) {
        const accepted = await activateAdmittedJob(store, runner, cfg, admittedJobId)
        res.status(202).json({
          ...accepted,
          ...reconcileJobStatus(accepted.status as import('../../types.js').JobStatus),
        })
        return
      }

      const paymentId = paymentResult?.settled ? paymentResult.paymentId : undefined
      const customerId = paymentResult?.settled ? paymentResult.customerId : undefined
      if (cfg.PAYMENT_MODE !== 'test' && !paymentId) {
        res.status(503).json({
          error: 'payment_identity_unavailable',
          detail: 'The verified payment could not be bound to this job.',
          code: 'payment_identity_unavailable',
        })
        return
      }
      if (paymentId) {
        const existingPaymentJob = store.getJobByPaymentId(paymentId)
        if (existingPaymentJob) {
          if (!canReplayJob(existingPaymentJob, req, cfg, { kind: 'check', url })) {
            res.status(409).json({ error: 'payment_replay_conflict', code: 'payment_replay_conflict' })
            return
          }
          res.status(202).json({
            id: existingPaymentJob.id,
            status: existingPaymentJob.status,
        ...reconcileJobStatus(existingPaymentJob.status),
            pollUrl: `/v1/checks/${existingPaymentJob.id}`,
            paymentMode: cfg.PAYMENT_MODE,
            paymentReplay: true,
          })
          return
        }
      }

      // Idempotency key
      const idempotencyKey = readIdempotencyKey(req)
      if (idempotencyKey) {
        const existing = store.getJobByIdempotencyKey(idempotencyKey)
        if (existing) {
          if (!canReplayJob(existing, req, cfg, { kind: 'check', url })) {
            res.status(409).json({ error: 'idempotency_key_conflict', code: 'idempotency_key_conflict' })
            return
          }
          res.status(202).json({
            id: existing.id,
            status: existing.status,
        ...reconcileJobStatus(existing.status),
            pollUrl: `/v1/checks/${existing.id}`,
            paymentMode: cfg.PAYMENT_MODE,
            idempotent: true,
          })
          return
        }
      }

      // Create job
      const jobId = uuidv4()
      const expiresAt = Date.now() + cfg.RETENTION_DAYS * 24 * 60 * 60 * 1000
      try {
        store.createJob({
          id: jobId,
          url,
          idempotencyKey: idempotencyKey ?? null,
          ...(paymentId ? { paymentId } : {}),
          ...(customerId ? { customerId } : {}),
          expiresAt,
        })
      } catch {
        const existing = idempotencyKey
          ? store.getJobByIdempotencyKey(idempotencyKey)
          : paymentId
            ? store.getJobByPaymentId(paymentId)
            : null
        if (existing) {
          if (!canReplayJob(existing, req, cfg, { kind: 'check', url })) {
            res.status(409).json({ error: 'idempotency_key_conflict', code: 'idempotency_key_conflict' })
            return
          }
          res.status(202).json({
            id: existing.id,
            status: existing.status,
        ...reconcileJobStatus(existing.status),
            pollUrl: `/v1/checks/${existing.id}`,
            paymentMode: cfg.PAYMENT_MODE,
            idempotent: true,
          })
          return
        }
        res.status(503).json({
          error: 'job_store_unavailable',
          detail: 'The job could not be recorded safely. Please retry later.',
          code: 'job_store_unavailable',
        })
        return
      }

      try {
        await runner.enqueue(jobId)
      } catch (err: unknown) {
        if (!runner.isHealthy()) {
          // Admission may close after payment settles. Keep the paid queued row
          // durable so the restarted worker can recover this exact job.
          res.status(202).json({
            id: jobId,
            status: 'queued',
            ...reconcileJobStatus('queued'),
            pollUrl: `/v1/checks/${jobId}`,
            paymentMode: cfg.PAYMENT_MODE,
          })
          return
        }
        store.updateJobStatus(jobId, 'failed', {
          completedAt: Date.now(),
          error: (err as Error).message,
        })
        res.status(503).json({
          error: 'worker_unavailable',
          detail: 'Worker is not accepting new jobs.',
          code: 'worker_unavailable',
        })
        return
      }

      res.status(202).json({
        id: jobId,
        status: 'queued',
        ...reconcileJobStatus('queued'),
        pollUrl: `/v1/checks/${jobId}`,
        paymentMode: cfg.PAYMENT_MODE,
      })
    }),
  )

  router.get(
    '/v1/checks/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const { id } = req.params
      if (!id) {
        res.status(400).json({ error: 'missing_id', code: 'missing_id' })
        return
      }

      const job = store.getJob(id)
      if (!job) {
        res.status(404).json({ error: 'not_found', detail: 'Job not found or expired', code: 'not_found', nextAction: 'stop' })
        return
      }

      if (job.status === 'complete' && job.reportPath) {
        try {
          const jobRoot = path.join(cfg.SCREENSHOTS_DIR, job.id)
          if (!isPathInside(jobRoot, job.reportPath)) throw new Error('unsafe_report_path')
          const reportJson = await fs.readFile(job.reportPath, 'utf8')
          const report = JSON.parse(reportJson) as StoredReport
          res.locals['demandReportDelivered'] = true
          if (report.kind === 'extract' || report.kind === 'security') {
            res.json({ ...report, usefulnessFeedback: usefulnessInvitation, feedbackUrl: FEEDBACK_URL, ...reconcileJobStatus('complete') })
            return
          }
          res.json({
            id: report.id,
            url: report.url,
            kind: report.kind,
            status: report.status,
            paymentMode: report.paymentMode,
            createdAt: report.createdAt,
            expiresAt: report.expiresAt,
            checksPerformed: report.checksPerformed,
            limitations: report.limitations,
            contentHash: report.contentHash,
            viewports: report.viewports,
            summary: report.summary,
            verdict: report.verdict,
            diagnosis: report.diagnosis,
            agent: buildAgentResult(report),
            releaseBriefUrl: `/v1/checks/${job.id}/release-brief`,
            ...(report.assertions ? { assertions: report.assertions } : {}),
            ...(report.visibleSelectorCount ? { visibleSelectorCount: report.visibleSelectorCount } : {}),
            ...(report.comparison ? { comparison: report.comparison } : {}),
            usefulnessFeedback: usefulnessInvitation, feedbackUrl: FEEDBACK_URL,
            ...reconcileJobStatus('complete'),
          })
          return
        } catch {
          res.status(500).json({
            error: 'report_unavailable',
            detail: 'Report file could not be read.',
            code: 'report_unavailable',
            nextAction: 'stop',
          })
          return
        }
      }

      if (job.status === 'complete') {
        res.status(500).json({
          error: 'report_unavailable',
          code: 'report_unavailable',
          nextAction: 'stop',
        })
        return
      }

      if (job.status === 'failed') {
        res.json({
          id: job.id,
          status: 'failed',
          createdAt: new Date(job.createdAt).toISOString(),
          error: 'check_failed',
          ...reconcileJobStatus('failed'),
        })
        return
      }

      res.json({
        id: job.id,
        status: job.status,
        createdAt: new Date(job.createdAt).toISOString(),
        pollUrl: `/v1/checks/${job.id}`,
        ...reconcileJobStatus(job.status),
        ...(job.status === 'payment_pending'
          ? { paymentOutcome: 'unresolved', detail: UNRESOLVED_PAYMENT_DETAIL }
          : {}),
      })
    }),
  )

  router.get(
    '/v1/checks/:id/screenshots/:viewport',
    asyncHandler(async (req: Request, res: Response) => {
      const { id, viewport } = req.params
      if (!id || !viewport) {
        res.status(400).json({ error: 'missing_params', code: 'missing_params' })
        return
      }

      if (!VALID_VIEWPORTS.has(viewport)) {
        res.status(400).json({
          error: 'invalid_viewport',
          detail: `viewport must be one of: ${[...VALID_VIEWPORTS].join(', ')}`,
          code: 'invalid_viewport',
        })
        return
      }

      const job = store.getJob(id)
      if (!job) {
        res.status(404).json({ error: 'not_found', code: 'not_found' })
        return
      }
      if (job.kind === 'extract' || job.kind === 'security') {
        res.status(400).json({ error: 'artifact_not_available', code: 'non_browser_job' })
        return
      }

      const screenshot = store.getScreenshot(id, viewport as Viewport)
      if (!screenshot) {
        res.status(404).json({
          error: 'screenshot_not_found',
          detail: 'Screenshot not yet available or job not complete.',
          code: 'screenshot_not_found',
        })
        return
      }

      try {
        const jobRoot = path.join(cfg.SCREENSHOTS_DIR, job.id)
        if (!isPathInside(jobRoot, screenshot.path)) throw new Error('unsafe_screenshot_path')
        const data = await fs.readFile(screenshot.path)
        res
          .status(200)
          .set({
            'Content-Type': 'image/png',
            'Content-Security-Policy': "default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600',
            'Content-Disposition': `inline; filename="${viewport}-screenshot.png"`,
            'Content-Length': String(data.length),
          })
          .send(data)
      } catch {
        res.status(404).json({
          error: 'screenshot_file_missing',
          detail: 'Screenshot file not found on disk.',
          code: 'screenshot_file_missing',
        })
      }
    }),
  )

  router.get(
    '/v1/checks/:id/diffs/:viewport',
    asyncHandler(async (req: Request, res: Response) => {
      const { id, viewport } = req.params
      if (!id || !viewport || !VALID_VIEWPORTS.has(viewport)) {
        res.status(400).json({ error: 'invalid_params', code: 'invalid_params' })
        return
      }
      const job = store.getJob(id)
      if (!job || job.kind !== 'compare') {
        res.status(404).json({ error: 'not_found', code: 'not_found' })
        return
      }
      const jobRoot = path.join(cfg.SCREENSHOTS_DIR, job.id)
      const diffPath = path.join(jobRoot, `diff-${viewport}.png`)
      if (!isPathInside(jobRoot, diffPath)) {
        res.status(404).json({ error: 'not_found', code: 'not_found' })
        return
      }
      try {
        const data = await fs.readFile(diffPath)
        res
          .status(200)
          .set({
            'Content-Type': 'image/png',
            'Content-Security-Policy': "default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=3600',
            'Content-Disposition': `inline; filename="${viewport}-diff.png"`,
            'Content-Length': String(data.length),
          })
          .send(data)
      } catch {
        res.status(404).json({ error: 'diff_not_found', code: 'diff_not_found' })
      }
    }),
  )

  return router
}
