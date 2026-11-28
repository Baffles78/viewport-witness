import { Router, json, type ErrorRequestHandler } from 'express'
import { z } from 'zod'
import type { JobStore } from '../../db.js'
import { usefulnessInvitation } from '../../demand.js'
const schema = z
  .object({
    jobId: z.string().uuid(),
    useful: z.boolean(),
    reason: z.enum([
      'found_issue',
      'confirmed_ready',
      'saved_time',
      'missed_issue',
      'unclear',
      'already_covered',
      'other',
    ]),
  })
  .strict()
export function createReportFeedbackRouter(store: JobStore): Router {
  const router = Router()
  router.get('/v1/report-feedback', (_req, res) => {
    res.json(usefulnessInvitation)
  })
  router.post('/v1/report-feedback', json({ limit: '1kb' }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_report_feedback', ...usefulnessInvitation })
      return
    }
    try {
      const { jobId, useful, reason } = parsed.data
      const status = store.demand.feedback(jobId, useful, reason)
      res.status(status === 'accepted' ? 201 : status === 'duplicate' ? 200 : 404).json({ status })
    } catch {
      res.status(503).json({ error: 'feedback_unavailable' })
    }
  })
  const safeErrors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const large =
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      error.type === 'entity.too.large'
    res.status(large ? 413 : 400).json({ error: 'invalid_report_feedback' })
  }
  router.use(safeErrors)
  return router
}
