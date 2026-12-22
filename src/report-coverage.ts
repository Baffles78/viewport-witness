import { VIEWPORT_NAMES, type QAReport, type ViewportResult } from './types.js'

export const MAX_BROWSER_REQUESTS = 100
export const MAX_BROWSER_RESPONSE_BYTES = 15 * 1024 * 1024
export type ScanRestriction =
  'request_limit' | 'response_limit' | 'redirect_limit' | 'url_policy' | 'validation_error'
export type PassiveOmission = 'non_get_request' | 'third_party_frame' | 'websocket'
export type PassiveOmissions = Partial<Record<PassiveOmission, number>>

export interface ScanCoverage {
  complete: boolean
  blockedRequests: number
  reasons: ScanRestriction[]
}

// Old retained reports did not record abort provenance, but did retain capped counters.
// Infer restriction conservatively; never invent which particular error it caused.
export function hasLimitedScan(result: ViewportResult | undefined): boolean {
  if (!result) return false
  const coverage = result.scanCoverage
  return (
    (coverage !== undefined &&
      (!coverage ||
        coverage.complete !== true ||
        !Number.isInteger(coverage.blockedRequests) ||
        coverage.blockedRequests !== 0 ||
        !Array.isArray(coverage.reasons) ||
        coverage.reasons.length !== 0)) ||
    (result.performance?.resources?.requestCount ?? 0) > MAX_BROWSER_REQUESTS ||
    (result.performance?.resources?.transferredBytes ?? 0) >= MAX_BROWSER_RESPONSE_BYTES
  )
}

export function renderedOrigin(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null
  } catch {
    return null
  }
}

export function coverageFindings(
  viewports: QAReport['viewports'],
  findings: QAReport['diagnosis']['findings'],
): QAReport['diagnosis']['findings'] {
  const limited = VIEWPORT_NAMES.filter((v) => hasLimitedScan(viewports?.[v]))
  if (!limited.length) return findings
  return [
    {
      code: 'scan-coverage-limited',
      severity: 'high',
      viewports: limited,
      diagnosis:
        'Scanner safety or resource restrictions limited the page observation. Raw browser errors may be consequences of blocked requests; they are not attributed to target defects.',
      fix: 'Inspect the recorded restrictions and raw observations. Verify coverage independently before editing the target; do not relax protections or automatically pay for another scan.',
      locatorHints: [],
    },
    ...findings
      .filter((f) => f.code !== 'scan-coverage-limited')
      .map((f) => ({
        ...f,
        viewports: (Array.isArray(f.viewports) ? f.viewports : []).filter(
          (v) => !limited.includes(v),
        ),
      }))
      .filter((f) => f.viewports.length),
  ]
}
