import { hasLimitedScan } from '../report-coverage.js'
import { hasTargetMismatch } from '../target-match.js'
import type { MachineVerdict, QAReport, Viewport, ViewportResult } from '../types.js'
import { VIEWPORT_NAMES } from '../types.js'
import { summarizeAccessibility } from './accessibility-summary.js'

// Decides PASS / FAIL / INCONCLUSIVE from the per-viewport results.
export function computeReportStatus(
  viewports: Partial<Record<Viewport, ViewportResult>>,
): 'PASS' | 'FAIL' | 'INCONCLUSIVE' {
  const results = Object.values(viewports).filter((v): v is ViewportResult => v !== undefined)

  if (results.length === 0 || results.some(hasLimitedScan) || results.some(hasTargetMismatch)) {
    return 'INCONCLUSIVE'
  }

  const hasLoadFailure = results.some((r) => r.loadStatus !== 'success')
  const hasCriticalViolations = results.some((r) =>
    r.accessibility.violations.some((v) => v.impact === 'critical' || v.impact === 'serious'),
  )

  const hasFunctionalFailure = results.some(
    (r) =>
      r.pageCrash ||
      (r.javascriptErrorCount ?? 0) > 0 ||
      r.consoleErrors.length > 0 ||
      r.failedRequests.length > 0 ||
      r.overflowDetected ||
      r.offscreenElements > 0,
  )

  if (hasLoadFailure || hasCriticalViolations || hasFunctionalFailure) return 'FAIL'

  const allViewportsCovered = VIEWPORT_NAMES.every((v) => viewports[v] !== undefined)
  if (!allViewportsCovered) return 'INCONCLUSIVE'

  const evidenceComplete = results.every(
    (r) => r.screenshotBytes > 0 && r.accessibility.completed && r.layoutObservation === 'measured',
  )
  if (!evidenceComplete) return 'INCONCLUSIVE'

  return 'PASS'
}

// Turns the report status and viewport results into the machine verdict agents act on.
export function buildVerdict(
  status: QAReport['status'],
  viewports: Partial<Record<Viewport, ViewportResult>>,
): MachineVerdict {
  const actions: MachineVerdict['recommendedActions'] = []
  const reasons: string[] = []
  const coverage = summarizeAccessibility(viewports)
  let blockingIssues = 0
  let warnings = 0
  for (const [viewport, result] of Object.entries(viewports) as Array<[Viewport, ViewportResult]>) {
    if (hasLimitedScan(result)) {
      warnings++
      reasons.push(
        `${viewport}: scanner safety or resource restrictions limited coverage; target errors are not conclusively attributed.`,
      )
      actions.push({
        code: 'scan_coverage_limited',
        priority: 'high',
        viewport,
        detail:
          'Inspect restrictions and raw evidence before target changes; do not automatically retry or relax protections.',
      })
      continue
    }
    if (result.targetMismatch) {
      warnings++
      reasons.push(`${viewport}: ${result.targetMismatch.detail}`)
      actions.push({
        code: 'target_mismatch',
        priority: 'high',
        viewport,
        detail:
          'Confirm the requested URL returns an HTTP 2xx target page without redirecting to another site, login gate, error page, or bot challenge; do not treat wrong-page observations as target defects.',
      })
      continue
    }
    if (result.loadStatus !== 'success' || result.pageCrash) {
      blockingIssues++
      reasons.push(`${viewport}: page did not load cleanly.`)
      actions.push({
        code: 'load_failure',
        priority: 'high',
        viewport,
        detail: 'Fix the page load or crash.',
      })
    }
    const severe = result.accessibility.violations.filter(
      (violation) => violation.impact === 'critical' || violation.impact === 'serious',
    ).length
    if (severe > 0) {
      blockingIssues += severe
      reasons.push(`${viewport}: ${severe} serious or critical accessibility rule finding(s).`)
      actions.push({
        code: 'accessibility',
        priority: 'high',
        viewport,
        detail: 'Fix serious accessibility violations.',
      })
    }
    if (
      result.consoleErrors.length +
        result.failedRequests.length +
        (result.javascriptErrorCount ?? 0) >
      0
    ) {
      blockingIssues++
      reasons.push(`${viewport}: browser or network errors were observed.`)
      actions.push({
        code: 'browser_errors',
        priority: 'high',
        viewport,
        detail: 'Review console errors and failed requests.',
      })
    }
    if (result.overflowDetected || result.offscreenElements > 0) {
      blockingIssues++
      const hasLocators = (result.layoutLocatorHints ?? []).length > 0
      if (result.overflowDetected && !hasLocators) {
        reasons.push(
          `${viewport}: whole-page horizontal overflow detected with no child element locator.`,
        )
        actions.push({
          code: 'layout',
          priority: 'high',
          viewport,
          detail:
            'Inspect root/body widths, 100vw wrappers, or negative horizontal margins across this viewport.',
        })
      } else if (result.overflowDetected) {
        reasons.push(
          `${viewport}: whole-page horizontal overflow detected (offending element locators recorded).`,
        )
        actions.push({
          code: 'layout',
          priority: 'high',
          viewport,
          detail: 'Constrain the overflowing elements recorded in layoutLocatorHints.',
        })
      } else {
        reasons.push(
          `${viewport}: uncontained off-screen content detected outside legal scrollers.`,
        )
        actions.push({
          code: 'layout',
          priority: 'high',
          viewport,
          detail: 'Correct the off-screen element layout.',
        })
      }
    } else if ((result.layoutDetails?.clippedElements ?? 0) > 0) {
      warnings++
      reasons.push(
        `${viewport}: potential meaningful content clipping was observed; automated evidence cannot determine whether it is intentional.`,
      )
      actions.push({
        code: 'layout_clipping',
        priority: 'medium',
        viewport,
        detail: 'Review clipped content and confirm whether the crop is intentional.',
      })
    }
    const moderate = result.accessibility.violations.filter(
      (violation) => violation.impact === 'moderate' || violation.impact === 'minor',
    ).length
    warnings += moderate
    if (moderate > 0) {
      actions.push({
        code: 'accessibility_warnings',
        priority: 'medium',
        viewport,
        detail:
          'Review moderate and minor accessibility findings. These warnings do not independently fail the current blocking-check policy.',
      })
    }
  }
  if (status === 'INCONCLUSIVE') {
    warnings++
    reasons.push('The evidence set is incomplete.')
    actions.push({
      code: 'incomplete_evidence',
      priority: 'medium',
      detail:
        'Inspect existing evidence and limitations before shipping. Obtain independent verification where needed; do not automatically repay, retry or relax protections.',
    })
  }
  if (coverage.violationRuleOccurrences > 0) {
    reasons.push(
      `Accessibility: ${coverage.distinctViolationRules} distinct violation rule(s), ${coverage.violationRuleOccurrences} rule occurrences across viewports. A rule repeated in three viewports counts as three occurrences, not three distinct rules or affected elements.`,
    )
  }
  if (warnings > 0 && status === 'PASS')
    reasons.unshift(
      'Blocking checks passed, but non-blocking warnings remain. Review the recommended actions; PASS does not mean warning-free.',
    )
  if (coverage.incompleteRuleOccurrences > 0) {
    reasons.push(
      `Accessibility manual review: ${coverage.incompleteRuleOccurrences} inconclusive rule checks across ${coverage.viewportsWithIncompleteChecks.length} viewport(s). These are not confirmed violations and do not independently change PASS/FAIL.`,
    )
    actions.push({
      code: 'accessibility_manual_review',
      priority: 'medium',
      detail:
        'Manually inspect accessibility checks marked incomplete in the affected viewports. A completed automated scan does not mean every rule was conclusively assessed.',
    })
  }
  if (coverage.incompleteRuleOccurrences > 0 || coverage.scanUnavailableViewports.length > 0)
    reasons.push(
      `Accessibility scan coverage: ${coverage.scanCompletedViewports} of ${coverage.expectedViewports} viewport scans completed. Missing scans are unassessed, not a zero-violation result.`,
    )
  if (reasons.length === 0)
    reasons.push(
      'Blocking checks passed in the collected evidence; no confirmed accessibility warnings or incomplete rule checks were reported.',
    )
  // Warnings must not displace high-priority blockers when the output cap is reached.
  const priority = { high: 0, medium: 1, low: 2 }
  actions.sort((a, b) => priority[a.priority] - priority[b.priority])
  return {
    decision: status === 'PASS' ? 'safe_to_ship' : status === 'FAIL' ? 'failed' : 'review',
    blockingIssues,
    warnings,
    reasons: reasons.slice(0, 12),
    recommendedActions: actions.slice(0, 12),
  }
}
