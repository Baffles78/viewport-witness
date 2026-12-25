import { describe, expect, it } from 'vitest'
import {
  classifyNavigationRedirect,
  classifyTargetMismatch,
  detectChallengePage,
  siteKey,
} from '../src/target-match.js'
import { computeReportStatus, buildVerdict } from '../src/worker/verdict.js'
import { buildDiagnosis } from '../src/report-guidance.js'
import { buildAgentResult } from '../src/agent-result.js'
import { buildReleaseCheck } from '../src/release-brief.js'
import { buildRepairVerification } from '../src/worker/repair-verification.js'
import { summarizeAssertions } from '../src/worker/assertions.js'
import { chargeClassOf } from '../src/payment/charge-class.js'
import { makeReport, NOW } from './helpers/qa-report-fixtures.js'

describe('target matching and redirect classification', () => {
  it('computes site keys consistently across apex, www, multi-label suffixes, and PaaS hosts', () => {
    expect(siteKey('www.zombabiez.com')).toBe('zombabiez.com')
    expect(siteKey('zombabiez.com')).toBe('zombabiez.com')
    expect(siteKey('qa.honeygate.app')).toBe('honeygate.app')
    expect(siteKey('www.shop.co.uk')).toBe('shop.co.uk')
    expect(siteKey('other.co.uk')).toBe('other.co.uk')
    expect(siteKey('app-a.vercel.app')).toBe('app-a.vercel.app')
    expect(siteKey('app-b.vercel.app')).toBe('app-b.vercel.app')
    expect(siteKey('app-a.vercel.app')).not.toBe(siteKey('vercel.com'))
  })

  it('allows canonical same-site redirects', () => {
    expect(classifyNavigationRedirect('https://www.zombabiez.com', 'https://zombabiez.com/')).toBeNull()
    expect(classifyNavigationRedirect('https://example.com/pricing', 'https://example.com/pricing/')).toBeNull()
    expect(classifyNavigationRedirect('https://example.com/', 'https://example.com/en-us/')).toBeNull()
    expect(classifyNavigationRedirect('https://example.com/pricing', 'https://example.com/en/pricing')).toBeNull()
  })

  it('flags cross-site redirects and same-site login, error, or root-fallback redirects', () => {
    expect(classifyNavigationRedirect('https://example.com/', 'https://auth.other.example/signin')).toMatchObject({
      reason: 'cross_site_redirect',
    })
    expect(classifyNavigationRedirect('https://app-a.vercel.app/', 'https://vercel.com/login')).toMatchObject({
      reason: 'cross_site_redirect',
    })
    expect(classifyNavigationRedirect('https://example.com/dashboard', 'https://example.com/login')).toMatchObject({
      reason: 'unexpected_redirect',
    })
    expect(classifyNavigationRedirect('https://app.example.com/settings', 'https://auth.example.com/authorize')).toMatchObject({
      reason: 'unexpected_redirect',
    })
    expect(classifyNavigationRedirect('https://example.com/pricing', 'https://example.com/')).toMatchObject({
      reason: 'unexpected_redirect',
    })
    expect(classifyNavigationRedirect('https://example.com/pricing', 'https://example.com/404')).toMatchObject({
      reason: 'unexpected_redirect',
    })
  })

  it('allows checking a login page when the caller explicitly requested that login page', () => {
    expect(classifyNavigationRedirect('https://example.com/login', 'https://example.com/login/')).toBeNull()
  })

  it('detects bot challenge pages without flagging ordinary content', () => {
    expect(detectChallengePage({
      title: 'Just a moment...',
      hasChallengeMarker: false,
      finalUrl: 'https://example.com/',
    })).toMatchObject({ reason: 'challenge_page' })
    expect(detectChallengePage({
      title: 'My App',
      hasChallengeMarker: true,
      finalUrl: 'https://example.com/',
    })).toMatchObject({ reason: 'challenge_page' })
    expect(detectChallengePage({
      title: 'Welcome to Example',
      hasChallengeMarker: false,
      finalUrl: 'https://example.com/',
    })).toBeNull()
  })

  it('classifies non-2xx main document status codes as http_error', () => {
    for (const status of [401, 403, 404, 407, 429, 500, 503]) {
      expect(classifyTargetMismatch({
        requestedUrl: 'https://example.com/',
        finalUrl: 'https://example.com/',
        httpStatus: status,
        title: 'Error',
        hasChallengeMarker: false,
      })).toMatchObject({ reason: 'http_error', httpStatus: status })
    }
  })
})

describe('target mismatch produces free INCONCLUSIVE verdict without blaming target page', () => {
  it('waives payment, withholds target defect attribution, and marks evidence incomplete', () => {
    const before = makeReport()
    const report = makeReport()
    const desktop = report.viewports.desktop!
    desktop.httpStatus = 403
    desktop.targetMismatch = {
      reason: 'http_error',
      httpStatus: 403,
      detail: 'Main document returned HTTP 403; the target page was refused or unavailable.',
    }
    desktop.failedRequests = [{ url: 'https://example.com', status: 403, reason: 'http_403' }]
    desktop.accessibility.violations = [{
      id: 'color-contrast',
      impact: 'serious',
      description: 'Low contrast on 403 page',
      helpUrl: 'https://dequeuniversity.com/rules/axe/4.10/color-contrast',
      nodes: [],
      count: 1,
    }]
    desktop.assertions = [
      { assertion: { type: 'titleIncludes', value: 'Home' }, passed: false, detail: 'Mismatch' },
    ]

    const status = computeReportStatus(report.viewports)
    expect(status).toBe('INCONCLUSIVE')
    expect(chargeClassOf({ ...report, status })).toBe('waive')

    const verdict = buildVerdict(status, report.viewports)
    expect(verdict.decision).toBe('review')
    expect(verdict.blockingIssues).toBe(0)
    expect(verdict.recommendedActions.map((a) => a.code)).toContain('target_mismatch')
    expect(verdict.recommendedActions.map((a) => a.code)).not.toContain('accessibility')

    const diagnosis = buildDiagnosis(status, report.viewports)
    expect(diagnosis.findings.map((f) => f.code)).toContain('target-mismatch')
    expect(diagnosis.findings.map((f) => f.code)).not.toContain('accessibility:color-contrast')

    const assertions = summarizeAssertions(report.viewports)
    expect(assertions).toMatchObject({ passed: 0, failed: 0, unavailable: 1 })

    const updated = { ...report, status, verdict, diagnosis }
    const agent = buildAgentResult(updated, { now: NOW })
    expect(agent.evidenceBound).toBe(false)
    expect(agent.decision).toBe('inconclusive')

    const brief = buildReleaseCheck(updated, NOW)
    expect(brief.evidenceComplete).toBe(false)
    expect(brief.decision).toBe('inconclusive')

    before.viewports.desktop!.overflowDetected = true
    expect(buildRepairVerification(before, updated).findings).toContainEqual(
      expect.objectContaining({ key: 'desktop:responsive-layout', state: 'could_not_verify' }),
    )
  })
})
