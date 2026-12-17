import { describe, it, expect } from 'vitest'
import { buildReleaseCheck } from '../src/release-brief.js'
import { buildDiagnosis } from '../src/report-guidance.js'
import { makeReport, makeViewport, NOW, PAST } from './helpers/qa-report-fixtures.js'
describe('private release brief', () => {
  it.each([
    [1, 0, 'resolved'],
    [0, 1, 'newFindings'],
    [1, 1, 'stillPresent'],
    [undefined, 1, 'needsReview'],
    [1, undefined, 'needsReview'],
  ] as const)('compares clipping %s to %s as %s', (beforeCount, afterCount, outcome) => {
    const report = (count?: number) => {
      const value = makeReport()
      if (count !== undefined) {
        value.viewports.desktop!.layoutDetails = {
          clippedElements: count, uncontainedOffscreenElements: 0, legalNestedScrollers: [],
        }
      }
      return value
    }
    const review = buildReleaseCheck(report(afterCount), NOW, report(beforeCount)).repairReview!
    expect(review[outcome]).toContainEqual(expect.objectContaining({ key: 'desktop:layout-clipping' }))
  })

  it('classifies clipping from each finding viewport instead of the first matching diagnosis', () => {
    const report = makeReport()
    report.viewports.phonePortrait = {
      ...makeViewport('phonePortrait'),
      layoutDetails: {
        clippedElements: 1,
        uncontainedOffscreenElements: 0,
        legalNestedScrollers: [],
      },
    }
    report.viewports.desktop = {
      ...makeViewport('desktop'),
      dimensions: { width: 375, height: 812 },
      overflowDetected: true,
      offscreenElements: 1,
    }
    report.diagnosis.findings = buildDiagnosis('FAIL', report.viewports).findings
    const actions = buildReleaseCheck(report, NOW).actions.filter(
      (action) => action.code === 'responsive-layout',
    )
    expect(
      actions
        .map((action) => [action.evidence[0]?.viewport, action.observationType])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['desktop', 'automated_finding'],
      ['phonePortrait', 'clipped_overflow'],
    ])
  })

  it('distinguishes offscreen candidates from measured horizontal overflow', () => {
    const report = makeReport()
    report.diagnosis.findings = [
      {
        code: 'responsive-layout',
        severity: 'high',
        viewports: ['desktop'],
        diagnosis: 'candidate',
        fix: 'fix',
        locatorHints: [],
      },
    ]
    report.viewports.desktop = {
      ...makeViewport('desktop'),
      offscreenElements: 1,
      overflowDetected: false,
    }
    const potential = buildReleaseCheck(report, NOW).actions[0]
    expect(potential?.severity).toBe('medium')
    expect(potential?.observationType).toBe('potential_offscreen_content')
    expect(potential?.evidence[0]?.observed).toMatchObject({
      horizontalOverflow: false,
      offscreenElementCandidates: 1,
    })
    report.viewports.desktop.overflowDetected = true
    expect(buildReleaseCheck(report, NOW).actions[0]?.severity).toBe('high')
  })
  it('withholds repair claims when current evidence is stale or dates are malformed', () => {
    const before = makeReport(),
      after = makeReport()
    before.viewports.desktop = { ...makeViewport('desktop'), overflowDetected: true }
    after.expiresAt = PAST
    expect(buildReleaseCheck(after, NOW, before).repairReview?.resolved).toHaveLength(0)
    after.expiresAt = before.expiresAt
    before.createdAt = 'invalid'
    expect(buildReleaseCheck(after, NOW, before).repairReview?.resolved).toHaveLength(0)
  })
  it('does not hide a severe finding after the input normalization cap', () => {
    const report = makeReport()
    report.diagnosis.findings = Array.from({ length: 13 }, (_, i) => ({
      code: 'finding-' + i,
      severity: i === 12 ? ('high' as const) : ('low' as const),
      viewports: ['desktop' as const],
      diagnosis: 'fixture',
      fix: 'review fixture',
      locatorHints: [],
    }))
    const r = buildReleaseCheck(report, NOW)
    expect(r.actions[0]?.code).toBe('finding-12')
    expect(r.remainingFindingGroups).toBe(8)
  })
  it('qualifies a clean result and never promises release safety', () => {
    const r = buildReleaseCheck(makeReport(), NOW)
    expect(r.decision).toBe('no_blockers_observed')
    expect(r.actions).toHaveLength(0)
    expect(r.limitations.join(' ')).toContain('do not establish release safety')
  })
  it('ranks findings, attaches observed screenshot paths and bounds the action list', () => {
    const report = makeReport()
    report.diagnosis.findings = Array.from({ length: 8 }, (_, i) => ({
      code: 'finding-' + i,
      severity: i === 7 ? ('high' as const) : ('low' as const),
      viewports: ['desktop' as const],
      diagnosis: 'fixture',
      fix: 'review fixture',
      locatorHints: ['untrusted'],
    }))
    const r = buildReleaseCheck(report, NOW)
    expect(r.actions[0]?.code).toBe('finding-7')
    expect(r.actions).toHaveLength(5)
    expect(r.remainingFindingGroups).toBe(3)
    expect(r.actions[0]?.evidence[0]?.screenshot).toContain('/screenshots/desktop')
  })
  it('never converts missing or expired evidence into a clean result', () => {
    expect(buildReleaseCheck(makeReport({ expiresAt: PAST }), NOW).decision).toBe('inconclusive')
  })
  it('compares measured before-and-after checks and rejects reversed/stale baselines', () => {
    const before = makeReport(),
      after = makeReport()
    before.viewports.desktop = { ...makeViewport('desktop'), overflowDetected: true }
    after.viewports.phonePortrait = { ...makeViewport('phonePortrait'), consoleErrors: ['fixture'] }
    const r = buildReleaseCheck(after, NOW, before)
    expect(r.repairReview?.resolved.some((f) => f.check === 'responsive-layout')).toBe(true)
    expect(r.repairReview?.newFindings.some((f) => f.check === 'console-errors')).toBe(true)
    before.expiresAt = PAST
    expect(buildReleaseCheck(after, NOW, before).repairReview?.resolved).toHaveLength(0)
  })
})
