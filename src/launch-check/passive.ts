import { randomUUID } from 'node:crypto'
import { fetchBoundedHtml, WEB_JOB_BUDGET_MS, type PublicResolver } from '../web-products.js'
import { runBoundedWebAnalysis } from '../web-analysis-runner.js'
import type { SecurityFinding } from '../types.js'

const quickCodes = new Set([
  'missing_csp', 'missing_hsts', 'missing_nosniff', 'missing_referrer_policy',
  'cookie_missing_secure', 'cookie_missing_httponly', 'cookie_missing_samesite',
])
const weights = { high: 20, medium: 10, low: 5 } as const

type Issue = Pick<SecurityFinding, 'code' | 'severity' | 'remediation'>

export async function passiveCheck(
  url: URL, signal: AbortSignal, resolver: PublicResolver, owned: boolean,
): Promise<{ score: number; issues: Issue[] }> {
  const start = Date.now()
  const fetched = await fetchBoundedHtml(url.href, signal, { resolver })
  const report = await runBoundedWebAnalysis({
    fetched, kind: 'security', id: randomUUID(), createdAt: start, expiresAt: start,
    paymentMode: 'test', maxOutputTokens: 4000,
  }, WEB_JOB_BUDGET_MS - (Date.now() - start), signal)
  if (report.kind !== 'security' || !('findings' in report)) throw new Error('security_report_unavailable')

  // The response carries fixed check summaries, with no raw header, cookie or URL evidence.
  const byCode = new Map<string, Issue>()
  for (const { code, severity, remediation } of report.findings) {
    if (owned || quickCodes.has(code)) byCode.set(code, { code, severity, remediation })
  }
  const issues = [...byCode.values()]
  const points = issues.filter(({ code }) => quickCodes.has(code))
    .reduce((total, { severity }) => total + weights[severity], 0)
  return { score: Math.max(0, 100 - points), issues }
}
