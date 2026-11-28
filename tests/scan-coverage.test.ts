import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Page } from 'playwright'
import { BrowserObservation } from '../src/worker/browser-observation.js'
import { MAX_BROWSER_RESPONSE_BYTES } from '../src/worker/scan-coverage.js'
import { computeReportStatus, buildVerdict } from '../src/worker/verdict.js'
import { buildReleaseCheck } from '../src/release-brief.js'
import { buildRepairVerification } from '../src/worker/repair-verification.js'
import { summarizeAssertions } from '../src/worker/assertions.js'
import { makeReport, NOW } from './helpers/qa-report-fixtures.js'

describe('restricted browser evidence', () => {
  it.each(['explicit', 'legacy'] as const)(
    'withholds attribution and repair clearance for %s restrictions',
    (mode) => {
      const before = makeReport(),
        after = makeReport()
      before.viewports.desktop!.overflowDetected = true
      const view = after.viewports.desktop!
      if (mode === 'explicit')
        view.scanCoverage = { complete: false, blockedRequests: 1, reasons: ['request_limit'] }
      else view.performance!.resources.requestCount = 101
      view.consoleErrors = ['net::ERR_BLOCKED_BY_CLIENT']
      after.diagnosis.findings = [
        {
          code: 'console-errors',
          severity: 'high',
          viewports: ['desktop'],
          diagnosis: 'Target error',
          fix: 'Edit target',
          locatorHints: [],
        },
      ]
      expect(computeReportStatus(after.viewports)).toBe('INCONCLUSIVE')
      expect(
        buildVerdict('INCONCLUSIVE', after.viewports).recommendedActions.every(
          (a) => !/^(Retry|Create a new)/.test(a.detail),
        ),
      ).toBe(true)
      const brief = buildReleaseCheck(after, NOW)
      expect(brief.evidenceComplete).toBe(false)
      expect(brief.decision).toBe('inconclusive')
      expect(brief.actions.map((a) => a.code)).toEqual(['scan-coverage-limited'])
      expect(buildRepairVerification(before, after).findings).toContainEqual(
        expect.objectContaining({ key: 'desktop:responsive-layout', state: 'could_not_verify' }),
      )
    },
  )

  it('does not count restricted assertion observations as passed or failed', () => {
    const report = makeReport(),
      view = report.viewports.desktop!
    view.scanCoverage = { complete: false, blockedRequests: 1, reasons: ['url_policy'] }
    view.assertions = [
      { assertion: { type: 'noConsoleErrors' }, passed: true, detail: 'No errors' },
    ]
    expect(summarizeAssertions(report.viewports)).toMatchObject({
      passed: 0,
      failed: 0,
      unavailable: 1,
    })
  })

  it('requires matching final origins and disambiguated legacy crash evidence for repair claims', () => {
    const before = makeReport(),
      after = makeReport()
    before.viewports.desktop!.overflowDetected = true
    after.viewports.desktop!.finalUrl = 'https://other.example.com/path?secret=hidden'
    expect(buildRepairVerification(before, after).findings).toContainEqual(
      expect.objectContaining({ key: 'desktop:responsive-layout', state: 'could_not_verify' }),
    )
    before.viewports.desktop!.pageCrash = true
    after.viewports.desktop!.finalUrl = before.viewports.desktop!.finalUrl
    expect(buildRepairVerification(before, after).findings).toContainEqual(
      expect.objectContaining({ key: 'desktop:page-load', state: 'could_not_verify' }),
    )
    const brief = buildReleaseCheck(after, NOW)
    expect(brief.renderedPages.find((v) => v.viewport === 'desktop')?.finalOrigin).toBe(
      'https://example.com',
    )
  })

  it('retains genuine HTTP failures and distinguishes script errors from renderer crashes', () => {
    const events = new EventEmitter(),
      observation = new BrowserObservation(events as unknown as Page)
    events.emit('pageerror', new Error('uncaught'))
    expect(observation.javascriptErrorCount).toBe(1)
    expect(observation.pageCrash).toBe(false)
    events.emit('response', {
      status: () => 404,
      url: () => 'https://user:secret@example.com/path?token=hidden',
    })
    expect(observation.failedRequests).toEqual([
      { url: 'https://example.com', status: 404, reason: 'http_404' },
    ])
    const report = makeReport()
    report.viewports.desktop!.failedRequests = observation.failedRequests
    expect(computeReportStatus(report.viewports)).toBe('FAIL')
    events.emit('crash')
    expect(observation.pageCrash).toBe(true)
    expect(observation.coverage().complete).toBe(true)
  })

  it('closes the page at the unchanged response ceiling and records the restriction', () => {
    const events = new EventEmitter(),
      observation = new BrowserObservation(events as unknown as Page)
    let closed = false
    const page = {
      close: async () => {
        closed = true
      },
    } as unknown as Page
    observation.transferred(MAX_BROWSER_RESPONSE_BYTES, page)
    expect(closed).toBe(false)
    observation.transferred(1, page)
    expect(closed).toBe(true)
    expect(observation.coverage()).toMatchObject({ complete: false, reasons: ['response_limit'] })
  })
})
