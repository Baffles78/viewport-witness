import { describe, expect, it } from 'vitest'
import { buildDiagnosis } from '../src/report-guidance.js'
import type { QAReport, Viewport, ViewportResult } from '../src/types.js'

function result(overrides: Partial<ViewportResult> = {}): ViewportResult {
  return {
    viewport: 'phonePortrait',
    dimensions: { width: 375, height: 812 },
    loadStatus: 'success',
    loadTimeMs: 500,
    finalUrl: 'https://example.com',
    redirectCount: 0,
    screenshotUrl: '/shot',
    screenshotDimensions: { w: 375, h: 812 },
    screenshotBytes: 100,
    screenshotSha256: 'a'.repeat(64),
    consoleErrors: [],
    pageCrash: false,
    failedRequests: [],
    overflowDetected: false,
    offscreenElements: 0,
    layoutLocatorHints: [],
    performance: {
      navigation: {},
      paint: {},
      resources: { requestCount: 4, transferredBytes: 2048 },
    },
    accessibility: { completed: true, violations: [], passes: 1, incomplete: 0, impact: {} },
    interactionObservations: {
      visibleControls: 0,
      focusableControls: 0,
      keyboardReachable: false,
    },
    ...overrides,
  }
}

describe('buildDiagnosis', () => {
  it('uses layout details attached to each viewport and keeps clipping non-blocking', () => {
    const diagnosis = buildDiagnosis('PASS', {
      phonePortrait: result({
        layoutDetails: {
          clippedElements: 1,
          uncontainedOffscreenElements: 0,
          legalNestedScrollers: [],
        },
      }),
      desktop: result({
        viewport: 'desktop',
        dimensions: { width: 375, height: 812 },
        layoutDetails: {
          clippedElements: 0,
          uncontainedOffscreenElements: 0,
          legalNestedScrollers: [],
        },
      }),
    })
    expect(diagnosis.findings).toHaveLength(1)
    expect(diagnosis.findings[0]).toMatchObject({
      severity: 'medium',
      viewports: ['phonePortrait'],
      diagnosis: expect.stringContaining('Hidden clipping:'),
    })
  })

  it('keeps clipping and page-wide overflow as separate findings across viewports', () => {
    const diagnosis = buildDiagnosis('FAIL', {
      phonePortrait: result({
        layoutDetails: {
          clippedElements: 1,
          uncontainedOffscreenElements: 0,
          legalNestedScrollers: [],
        },
      }),
      desktop: result({
        viewport: 'desktop',
        overflowDetected: true,
        offscreenElements: 1,
        layoutLocatorHints: ['body:nth-of-type(1) > button:nth-of-type(1)'],
      }),
    })

    expect(diagnosis.findings).toHaveLength(2)
    expect(diagnosis.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'responsive-layout',
          severity: 'medium',
          viewports: ['phonePortrait'],
          diagnosis: expect.stringContaining('Hidden clipping:'),
        }),
        expect.objectContaining({
          code: 'responsive-layout',
          severity: 'high',
          viewports: ['desktop'],
          diagnosis: expect.stringContaining('Whole-page horizontal overflow:'),
        }),
      ]),
    )
  })

  it('keeps mixed off-screen evidence separate from clipping-only evidence', () => {
    const diagnosis = buildDiagnosis('FAIL', {
      phonePortrait: result({
        layoutDetails: {
          clippedElements: 1,
          uncontainedOffscreenElements: 0,
          legalNestedScrollers: [],
        },
      }),
      desktop: result({
        viewport: 'desktop',
        offscreenElements: 1,
        layoutDetails: {
          clippedElements: 1,
          uncontainedOffscreenElements: 1,
          legalNestedScrollers: [],
        },
      }),
    })

    expect(diagnosis.findings).toHaveLength(2)
    expect(diagnosis.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'medium',
          viewports: ['phonePortrait'],
          diagnosis: expect.stringContaining('Hidden clipping:'),
        }),
        expect.objectContaining({
          severity: 'high',
          viewports: ['desktop'],
          diagnosis: expect.stringContaining('Uncontained off-screen content'),
        }),
      ]),
    )
  })

  it('returns concise all-clear guidance when collected evidence passes', () => {
    expect(buildDiagnosis('PASS', { phonePortrait: result() })).toEqual({
      overview: 'No actionable problems were found in the collected evidence.',
      findings: [],
    })
  })

  it('reports failed product assertions without repeating customer-supplied values', () => {
    const diagnosis = buildDiagnosis(
      'FAIL',
      { phonePortrait: result() },
      {
        assertions: {
          passed: 0,
          failed: 1,
          results: {
            phonePortrait: [
              {
                assertion: { type: 'textVisible', value: 'private customer phrase' },
                passed: false,
                detail: 'Expected visible text not found.',
              },
            ],
          },
        },
      },
    )
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({
        code: 'failed-assertions',
        severity: 'high',
        viewports: ['phonePortrait'],
      }),
    )
    expect(JSON.stringify(diagnosis)).not.toContain('private customer phrase')
  })

  it('excludes unmeasured assertions from failed viewport guidance', () => {
    const diagnosis = buildDiagnosis(
      'FAIL',
      { phonePortrait: result(), desktop: result({ viewport: 'desktop' }) },
      {
        assertions: {
          passed: 0,
          failed: 1,
          unavailable: 1,
          results: {
            phonePortrait: [{
              assertion: { type: 'textVisible', value: 'missing' },
              passed: false,
              detail: 'Expected visible text not found.',
            }],
            desktop: [{
              assertion: { type: 'noHorizontalOverflow' },
              passed: false,
              measured: false,
              detail: 'Horizontal overflow could not be measured.',
            }],
          },
        },
      },
    )
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({ code: 'failed-assertions', viewports: ['phonePortrait'] }),
    )
  })

  it('reports incomplete baseline comparison evidence', () => {
    const comparison: NonNullable<QAReport['comparison']> = {
      baselineJobId: 'baseline-id',
      evidenceComplete: false,
      evidenceLimitations: ['desktop: screenshot evidence is missing.'],
      visual: {
        phonePortrait: {
          viewport: 'phonePortrait',
          changedPixels: 0,
          changedPercent: 0,
          diffImageUrl: '/diff/phone',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'a'.repeat(64),
        },
        phoneLandscape: {
          viewport: 'phoneLandscape',
          changedPixels: 0,
          changedPercent: 0,
          diffImageUrl: '/diff/landscape',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'a'.repeat(64),
        },
      },
      accessibility: { newViolationIds: [], resolvedViolationIds: [] },
      errors: { baseline: 0, current: 0, delta: 0 },
    }
    const diagnosis = buildDiagnosis('INCONCLUSIVE', { phonePortrait: result() }, { comparison })
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({
        code: 'incomplete-comparison-evidence',
        severity: 'high',
        viewports: ['desktop'],
      }),
    )
  })

  it('reports detected visual changes only for changed viewports', () => {
    const comparison: NonNullable<QAReport['comparison']> = {
      baselineJobId: 'baseline-id',
      evidenceComplete: true,
      evidenceLimitations: [],
      visual: {
        phonePortrait: {
          viewport: 'phonePortrait',
          changedPixels: 42,
          changedPercent: 0.5,
          diffImageUrl: '/diff/phone',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'b'.repeat(64),
        },
        phoneLandscape: {
          viewport: 'phoneLandscape',
          changedPixels: 0,
          changedPercent: 0,
          diffImageUrl: '/diff/landscape',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'a'.repeat(64),
        },
        desktop: {
          viewport: 'desktop',
          changedPixels: 0,
          changedPercent: 0,
          diffImageUrl: '/diff/desktop',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'a'.repeat(64),
        },
      },
      accessibility: { newViolationIds: [], resolvedViolationIds: [] },
      errors: { baseline: 0, current: 0, delta: 0 },
    }
    const diagnosis = buildDiagnosis('PASS', { phonePortrait: result() }, { comparison })
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({
        code: 'visual-changes',
        severity: 'medium',
        viewports: ['phonePortrait'],
      }),
    )
  })

  it('ranks product evidence ahead of 12 or more earlier low-priority findings', () => {
    const lowPriorityViolations: ViewportResult['accessibility']['violations'] = Array.from(
      { length: 15 },
      (_, index) => ({
        id: `minor-rule-${index}`,
        impact: 'minor' as const,
        description: `Minor rule ${index}`,
        helpUrl: 'https://example.com/help',
        nodes: [],
        count: 1,
      }),
    )
    const comparison: NonNullable<QAReport['comparison']> = {
      baselineJobId: 'baseline-id',
      evidenceComplete: false,
      evidenceLimitations: ['desktop: screenshot evidence is missing.'],
      visual: {
        phonePortrait: {
          viewport: 'phonePortrait',
          changedPixels: 10,
          changedPercent: 0.1,
          diffImageUrl: '/diff/phone',
          baselineScreenshotSha256: 'a'.repeat(64),
          currentScreenshotSha256: 'b'.repeat(64),
        },
      },
      accessibility: { newViolationIds: [], resolvedViolationIds: [] },
      errors: { baseline: 0, current: 0, delta: 0 },
    }

    const diagnosis = buildDiagnosis(
      'INCONCLUSIVE',
      {
        phonePortrait: result({
          accessibility: {
            completed: true,
            violations: lowPriorityViolations,
            passes: 0,
            incomplete: 0,
            impact: { minor: lowPriorityViolations.length },
          },
        }),
      },
      {
        assertions: {
          passed: 0,
          failed: 1,
          results: {
            phonePortrait: [
              {
                assertion: { type: 'noHorizontalOverflow' },
                passed: false,
                detail: 'Horizontal overflow detected.',
              },
            ],
          },
        },
        comparison,
      },
    )

    const codes = diagnosis.findings.map((finding) => finding.code)
    expect(diagnosis.findings).toHaveLength(12)
    expect(codes).toContain('failed-assertions')
    expect(codes).toContain('incomplete-comparison-evidence')
    expect(codes).toContain('visual-changes')
    expect(diagnosis.findings.slice(0, 2).every((finding) => finding.severity === 'high')).toBe(
      true,
    )
    expect(diagnosis.findings[2]?.severity).toBe('medium')
    expect(diagnosis.findings.slice(3).every((finding) => finding.severity === 'low')).toBe(true)
  })

  it('combines matching problems across viewports and preserves bounded structural hints', () => {
    const viewports: Partial<Record<Viewport, ViewportResult>> = {
      phonePortrait: result({
        overflowDetected: true,
        offscreenElements: 2,
        layoutLocatorHints: ['body:nth-of-type(1) > main:nth-of-type(1) > div:nth-of-type(2)'],
      }),
      desktop: result({
        viewport: 'desktop',
        dimensions: { width: 1440, height: 900 },
        overflowDetected: true,
        offscreenElements: 1,
        layoutLocatorHints: ['body:nth-of-type(1) > main:nth-of-type(1) > table:nth-of-type(1)'],
      }),
    }
    const diagnosis = buildDiagnosis('FAIL', viewports)
    expect(diagnosis.findings).toHaveLength(1)
    expect(diagnosis.findings[0]).toMatchObject({
      code: 'responsive-layout',
      severity: 'high',
      viewports: ['phonePortrait', 'desktop'],
    })
    expect(diagnosis.findings[0]?.locatorHints).toHaveLength(2)
  })

  it('uses specific accessibility repair advice without exposing page markup', () => {
    const diagnosis = buildDiagnosis('FAIL', {
      phonePortrait: result({
        accessibility: {
          completed: true,
          passes: 0,
          incomplete: 0,
          impact: { serious: 1 },
          violations: [
            {
              id: 'image-alt',
              impact: 'serious',
              description: 'Ensure images have alternative text',
              helpUrl: 'https://example.com/help',
              count: 1,
              nodes: [
                {
                  html: '[redacted]',
                  failureSummary: 'Fix the image',
                  locator: 'body:nth-of-type(1) > img:nth-of-type(1)',
                },
              ],
            },
          ],
        },
      }),
    })
    expect(diagnosis.findings[0]).toMatchObject({
      code: 'accessibility:image-alt',
      fix: 'Add useful alt text to informative images and alt="" to decorative images.',
      locatorHints: ['body:nth-of-type(1) > img:nth-of-type(1)'],
    })
    expect(JSON.stringify(diagnosis)).not.toContain('<img')
  })
})
