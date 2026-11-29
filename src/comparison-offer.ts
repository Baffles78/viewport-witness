import { CLIENT_PREVIEW_COMMAND } from './client-distribution.js'
import { buildAgentResult } from './agent-result.js'
import type { QAReport } from './types.js'

/** Server-generated plan only. No target text/URL becomes a shell command or authority. */
export function comparisonOffer(report: QAReport, priceUsdc: string, now = new Date()) {
  const baseline = buildAgentResult(report, { now: now.toISOString() }).comparisonBaseline
  if (!baseline || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(baseline.jobId))
    return undefined
  if (!/^\d+(\.\d{1,6})?$/.test(priceUsdc) || Number(priceUsdc) <= 0) return undefined
  return {
    schema: 'viewport-witness-next-comparison/v1',
    baselineJobId: baseline.jobId,
    baselineExpiresAt: baseline.expiresAt,
    priceUsdc,
    endpoint: 'POST /v1/compare',
    previewCommand: `${CLIENT_PREVIEW_COMMAND} --url https://YOUR-PUBLIC-PAGE.example --baseline-job-id ${baseline.jobId} --run-id next-deployment --output out/next-deployment --budget ${priceUsdc}`,
    minimumClientVersion: '0.4.0',
    spendingApproved: false,
    requiresFreshSpendingApproval: true,
    instruction:
      'Replace the placeholder with your public HTTPS page and use a new run ID/output for each new comparison. This command only previews; review the quote and independently approve the recipient, network and budget before execution. The baseline must remain available and unexpired. Keep the checkpoint and reconcile any uncertain payment; do not retry with a new ID to bypass it. Baseline IDs grant access to evidence: share privately.',
  }
}
