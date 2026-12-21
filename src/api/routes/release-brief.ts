import { growthSource } from '../../growth.js'
import { reconcileJobStatus } from '../../job-reconciliation.js'
import { Router } from 'express'
import type { JobStore } from '../../db.js'
import type { Config } from '../../config.js'
import { readBrowserReport } from '../../report-reader.js'
import { buildReleaseCheck } from '../../release-brief.js'
import { comparisonOffer } from '../../comparison-offer.js'
import { usefulnessInvitation } from '../../demand.js'
import { asyncHandler } from '../http-helpers.js'
import { paymentFields, reportReadFailure } from '../../payment/delivery.js'

export function createReleaseBriefRouter(store: JobStore, cfg: Config): Router {
  const router = Router()
  router.get(
    '/v1/checks/:id/release-brief',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store')
      const job = req.params.id ? store.getJob(req.params.id) : null
      if (
        !job ||
        job.expiresAt <= Date.now() ||
        !['check', 'verify', 'compare'].includes(job.kind)
      ) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      if (job.status !== 'complete') {
        res.status(409).json({
          error: 'report_not_complete',
          ...reconcileJobStatus(job.status),
          pollUrl: `/v1/checks/${job.id}`,
        })
        return
      }
      try {
        const report = await readBrowserReport(job, cfg.SCREENSHOTS_DIR)
        const baseline =
          job.kind === 'compare' && job.baselineJobId ? store.getJob(job.baselineJobId) : null
        let before
        if (baseline?.status === 'complete' && baseline.expiresAt > Date.now()) {
          try {
            before = await readBrowserReport(baseline, cfg.SCREENSHOTS_DIR)
          } catch {
            /* Comparison remains explicitly unavailable. */
          }
        }
        const brief = buildReleaseCheck(report, new Date().toISOString(), before)
        const nextComparison = comparisonOffer(report, cfg.COMPARE_PRICE_USDC)
        if (nextComparison)
          res.once('finish', () => {
            if (res.statusCode === 200)
              store.demand.retrieved(
                job.id,
                'comparison-offer',
                growthSource(req.headers['x-viewportwitness-source']),
              )
          })
        res.once('finish', () => {
          if (res.statusCode === 200)
            store.demand.retrieved(
              job.id,
              'release-brief',
              growthSource(req.headers['x-viewportwitness-source']),
            )
        })
        res.json({
          ...brief,
          ...(nextComparison ? { nextComparison } : {}),
          pilot: true,
          paymentRequired: false,
          additionalScan: false,
          comparisonAvailability:
            job.kind !== 'compare'
              ? 'not_requested'
              : before
                ? 'available'
                : 'baseline_unavailable',
          reportUrl: `/v1/checks/${job.id}`,
          ...paymentFields(job), // a free INCONCLUSIVE report says so
          usefulnessFeedback: { ...usefulnessInvitation, jobId: job.id },
        })
      } catch (error) {
        res.status(503).json(reportReadFailure(job, error).body)
      }
    }),
  )
  return router
}
