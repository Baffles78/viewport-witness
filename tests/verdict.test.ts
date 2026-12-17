import { describe, expect, it } from 'vitest'
import { buildVerdict as build, computeReportStatus } from '../src/worker/verdict.js'
import { makeViewport } from './helpers/qa-report-fixtures.js'

type Verdict = {
  decision: string
  blockingIssues: number
  warnings: number
  reasons: string[]
  recommendedActions: Array<{ code: string; viewport?: string }>
}
const buildVerdict = (status: string, viewports: Record<string, unknown>): Verdict =>
  build(status as never, viewports as never) as Verdict

function clean(overrides: Record<string, unknown> = {}) {
  return {
    loadStatus: 'success',
    pageCrash: false,
    consoleErrors: [],
    failedRequests: [],
    overflowDetected: false,
    offscreenElements: 0,
    accessibility: { completed: true, violations: [] },
    ...overrides,
  }
}

describe('machine verdict', () => {
  it('explains the blocking off-screen issue when clipping also occurs', () => {
    const desktop = clean({ offscreenElements: 1, layoutDetails: { clippedElements: 1 } })
    expect(buildVerdict('FAIL', { desktop }).reasons.join(' ')).toContain('uncontained off-screen')
  })

  it('keeps clipping as a non-blocking review warning', () => {
    const phonePortrait = {
      ...makeViewport('phonePortrait'),
      layoutDetails: {
        clippedElements: 1,
        uncontainedOffscreenElements: 0,
        legalNestedScrollers: [],
      },
    }
    const viewports = {
      phonePortrait,
      phoneLandscape: makeViewport('phoneLandscape'),
      desktop: makeViewport('desktop'),
    }
    expect(computeReportStatus(viewports)).toBe('PASS')
    const verdict = buildVerdict('PASS', viewports)
    expect(verdict.blockingIssues).toBe(0)
    expect(verdict.warnings).toBe(1)
    expect(verdict.recommendedActions).toContainEqual(
      expect.objectContaining({ code: 'layout_clipping', priority: 'medium' }),
    )
  })

  it('is safe to ship when every viewport is clean', () => {
    const verdict = buildVerdict('PASS', { phonePortrait: clean(), desktop: clean() })
    expect(verdict).toEqual({
      decision: 'safe_to_ship',
      blockingIssues: 0,
      warnings: 0,
      reasons: [
        'Accessibility scan coverage: 2 of 3 viewport scans completed. Missing scans are unassessed, not a zero-violation result.',
      ],
      recommendedActions: [],
    })
  })

  it('counts each blocking problem and names the viewport', () => {
    const verdict = buildVerdict('FAIL', {
      phonePortrait: clean({
        loadStatus: 'timeout',
        consoleErrors: ['boom'],
        overflowDetected: true,
        accessibility: {
          completed: true,
          violations: [{ impact: 'serious' }, { impact: 'critical' }, { impact: 'minor' }],
        },
      }),
    })
    expect(verdict.decision).toBe('failed')
    expect(verdict.blockingIssues).toBe(5)
    expect(verdict.warnings).toBe(1)
    expect(verdict.recommendedActions.map((a) => a.code)).toEqual([
      'load_failure',
      'accessibility',
      'browser_errors',
      'layout',
      'accessibility_warnings',
    ])
    expect(verdict.recommendedActions.every((a) => a.viewport === 'phonePortrait')).toBe(true)
  })

  it('asks for evidence review without an automatic retry when evidence is incomplete', () => {
    const verdict = buildVerdict('INCONCLUSIVE', { desktop: clean() })
    expect(verdict.decision).toBe('review')
    expect(verdict.warnings).toBe(1)
    expect(verdict.recommendedActions).toEqual([
      {
        code: 'incomplete_evidence',
        priority: 'medium',
        detail:
          'Inspect existing evidence and limitations before shipping. Obtain independent verification where needed; do not automatically repay, retry or relax protections.',
      },
    ])
  })
})
