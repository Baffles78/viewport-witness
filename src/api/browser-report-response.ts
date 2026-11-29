import { buildAgentResult } from '../agent-result.js'
import { comparisonOffer } from '../comparison-offer.js'
import { usefulnessInvitation } from '../demand.js'
import { reconcileJobStatus } from '../job-reconciliation.js'
import { FEEDBACK_URL } from '../public.js'
import type { QAReport } from '../types.js'

/** Public HTTP browser-report envelope, kept separate from route admission. */
export function browserReportResponse(report: QAReport, comparePriceUsdc: string) {
  const nextComparison = comparisonOffer(report, comparePriceUsdc)
  return {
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
    ...(nextComparison ? { nextComparison } : {}),
    releaseBriefUrl: `/v1/checks/${report.id}/release-brief`,
    ...(report.assertions ? { assertions: report.assertions } : {}),
    ...(report.visibleSelectorCount ? { visibleSelectorCount: report.visibleSelectorCount } : {}),
    ...(report.comparison ? { comparison: report.comparison } : {}),
    usefulnessFeedback: usefulnessInvitation,
    feedbackUrl: FEEDBACK_URL,
    ...reconcileJobStatus('complete'),
  }
}
