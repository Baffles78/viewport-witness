import { hasLimitedScan } from '../report-coverage.js'
import { hasTargetMismatch } from '../target-match.js'
import type { AssertionResult, QAReport, Viewport, ViewportResult } from '../types.js'

export function coverageAssertions(
  assertions: AssertionResult[],
  limited: boolean,
): AssertionResult[] {
  return assertions.map((assertion) =>
    limited
      ? {
          ...assertion,
          passed: false,
          measured: false,
          detail: 'Scanner restrictions limited this assertion observation.',
        }
      : assertion,
  )
}

export function summarizeAssertions(
  viewports: Partial<Record<Viewport, ViewportResult>>,
): NonNullable<QAReport['assertions']> {
  const results: NonNullable<QAReport['assertions']>['results'] = {}
  let passed = 0
  let failed = 0
  let unavailable = 0
  for (const [viewport, result] of Object.entries(viewports) as Array<[Viewport, ViewportResult]>) {
    const viewportAssertions = coverageAssertions(
      result.assertions ?? [],
      hasLimitedScan(result) || hasTargetMismatch(result),
    )
    results[viewport] = viewportAssertions
    passed += viewportAssertions.filter(
      (assertion) => assertion.passed && assertion.measured !== false,
    ).length
    failed += viewportAssertions.filter(
      (assertion) => !assertion.passed && assertion.measured !== false,
    ).length
    unavailable += viewportAssertions.filter((assertion) => assertion.measured === false).length
  }
  return { passed, failed, unavailable, results }
}
