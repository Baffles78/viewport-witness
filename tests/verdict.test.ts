import { describe, expect, it } from 'vitest'
import { buildVerdict as build } from '../src/worker/verdict.js'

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
