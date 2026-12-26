import { installLaunchNetwork } from './launch-network.js'
import { installPaidNetwork, PAID_CONTEXT_OPTIONS } from './paid-network.js'
import { coverageAssertions } from './assertions.js'
import crypto from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import type { Browser, Page } from 'playwright'
import { observeInteraction } from './interaction.js'
import { observeLayout } from './layout.js'
import { runAccessibilityCheck } from './accessibility.js'
import { evaluatePageAssertions } from './page-assertions.js'
import { withTimeout } from './timeout.js'
import { installPerformanceObservers, collectPerformanceEvidence } from './performance.js'
import { createScreenshotAnnotations, type ScreenshotAnnotations } from './annotations.js'
import type { Viewport, ViewportResult, VerifyCheck, VisibleSelectorCount } from '../types.js'
import { observeVisibleSelectorCount, unavailableSelectorCount } from './visible-selector-count.js'
import { VIEWPORTS as VP } from '../types.js'
import { observeCaptureReadiness } from './capture-readiness.js'
import { classifyTargetMismatch, type TargetMismatch } from '../target-match.js'

import { BrowserObservation, redactOrigin as redactUrl } from './browser-observation.js'
import {
  MAX_BROWSER_REQUESTS as MAX_REQUESTS,
  MAX_BROWSER_RESPONSE_BYTES as MAX_RESPONSE_BYTES,
} from '../report-coverage.js'
const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function runViewportCheck(
  browser: Browser,
  viewport: Viewport,
  targetUrl: string,
  screenshotsDir: string,
  jobId: string,
  signal?: AbortSignal,
  checks: VerifyCheck[] = [],
  ownedOrigin?: string,
): Promise<
  ViewportResult & {
    screenshotPath: string
    visibleSelectorCount?: VisibleSelectorCount
    networkSettled?: boolean
  }
> {
  const dimensions = VP[viewport]
  const context = await browser.newContext({
    viewport: dimensions,
    userAgent: 'Mozilla/5.0 (compatible; ViewportWitness/0.1)',
    ignoreHTTPSErrors: false,
    javaScriptEnabled: true,
    ...PAID_CONTEXT_OPTIONS,
  })

  const abortHandler = (): void => {
    void context.close().catch(() => undefined)
  }
  signal?.addEventListener('abort', abortHandler, { once: true })
  if (signal?.aborted) {
    await context.close()
    throw new Error('job_aborted')
  }

  try {
    const page: Page = await context.newPage()
    await installPerformanceObservers(page)
    const observation = new BrowserObservation(page)
    const { consoleErrors, failedRequests } = observation
    let redirectCount = 0
    let loadStatus: 'success' | 'timeout' | 'error' = 'error'
    let httpStatus: number | null = null
    let networkSettled = true
    let loadTimeMs = 0
    let finalUrl = targetUrl
    let successfulNavigation = false
    let targetMismatch: TargetMismatch | undefined
    const startTime = Date.now()

    // Track actual transferred bytes without using route.fetch(). route.fetch()
    // follows redirects internally and can bypass per-request destination checks.
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    cdp.on('Network.dataReceived', (event) =>
      observation.transferred(event.encodedDataLength, page),
    )

    // Request interception for SSRF and resource limiting
    let requestCount = (): number => 0
    if (ownedOrigin) await installLaunchNetwork(context, page, ownedOrigin, observation, signal)
    else requestCount = await installPaidNetwork(context, page, observation)

    // Navigation: wait for load first, then allow a bounded settle window for
    // networkidle so pages with persistent analytics/chat streams do not fail as timeouts.
    try {
      const response = await page.goto(targetUrl, {
        timeout: 25_000,
        waitUntil: 'load',
      })

      httpStatus = response ? response.status() : null
      finalUrl = page.url()
      if (response?.ok() === true) {
        try {
          await page.waitForLoadState('networkidle', { timeout: 5_000 })
        } catch {
          networkSettled = false
        }
        finalUrl = page.url()
      }

      loadTimeMs = Date.now() - startTime
      loadStatus = 'success'
      successfulNavigation = response?.ok() === true

      // Count redirects
      if (response) {
        const chain = response.request().redirectedFrom()
        let r = chain
        while (r) {
          redirectCount++
          r = r.redirectedFrom()
        }
      }

      let title = ''
      let hasChallengeMarker = false
      try {
        const meta = await withTimeout(
          page.evaluate(() => ({
            title: document.title || '',
            hasChallengeMarker: Boolean(
              document.querySelector(
                '#challenge-running, #cf-challenge-running, #challenge-stage, form#challenge-form[action*="__cf_chl"]',
              ) || '_cf_chl_opt' in window,
            ),
          })),
          2_000,
          'target_meta_timeout',
        )
        title = meta.title
        hasChallengeMarker = meta.hasChallengeMarker
      } catch {
        // Metadata probe failed; rely on URL and status classification.
      }
      const mismatch = classifyTargetMismatch({
        requestedUrl: targetUrl,
        finalUrl,
        httpStatus,
        title,
        hasChallengeMarker,
      })
      if (mismatch) {
        targetMismatch = mismatch
        successfulNavigation = false
      }
      if (ownedOrigin && !successfulNavigation) loadStatus = 'error'
    } catch (err: unknown) {
      loadTimeMs = Date.now() - startTime
      const msg = (err as Error).message ?? ''
      if (msg.includes('timeout') || msg.includes('Timeout')) {
        loadStatus = 'timeout'
        // Try to capture partial page
        try {
          finalUrl = page.url()
        } catch {
          // ignore
        }
      } else {
        loadStatus = 'error'
      }
    }

    const readinessCheck = checks.find((check) => check.type === 'captureReady')
    const readinessUrl = page.url()
    let captureReadiness = readinessCheck
      ? await observeCaptureReadiness(page, readinessCheck.selector, successfulNavigation && observation.coverage().complete)
      : undefined

    // Accessibility check
    const accessibilityResult = await runAccessibilityCheck(page)

    // Layout checks
    const layoutData = await observeLayout(page)
    const {
      overflowDetected,
      offscreenElements,
      layoutLocatorHints,
      layoutDetails,
      layoutObservation,
    } = layoutData

    const performanceEvidence = await collectPerformanceEvidence(page, {
      requestCount: Math.min(requestCount(), MAX_REQUESTS + 1),
      transferredBytes: Math.min(
        MAX_RESPONSE_BYTES,
        Math.max(0, Math.round(observation.responseBytes)),
      ),
    })

    // Declarative, read-only assertions (src/worker/page-assertions.ts).
    const assertions = checks.filter((check) => check.type !== 'visibleSelectorCount' && check.type !== 'captureReady')
    const countCheck = checks.find((check) => check.type === 'visibleSelectorCount')
    const skipTargetAssertions = Boolean(targetMismatch) || Boolean(captureReadiness && captureReadiness !== 'ready')
    const assertionResults = skipTargetAssertions
      ? undefined : await evaluatePageAssertions(page, assertions, layoutData, [
      ...consoleErrors,
      ...Array.from(
        { length: Math.min(50, observation.javascriptErrorCount) },
        () => 'Uncaught JavaScript exception observed.',
      ),
    ])
    // Interaction observations
    let interactionObservations: ViewportResult['interactionObservations'] = {
      visibleControls: 0,
      focusableControls: 0,
      keyboardReachable: false,
      keyboardObservation: 'unavailable',
    }

    try {
      const interactionData = await withTimeout(
        observeInteraction(page),
        5_000,
        'interaction_timeout',
      )
      interactionObservations = {
        visibleControls: interactionData.visible,
        focusableControls: interactionData.focusable,
        keyboardReachable: interactionData.anyFocusable,
        keyboardObservation: 'focusability_heuristic',
      }
    } catch {
      // Observation unavailable; no Tab traversal or activation is claimed.
    }

    // Screenshot
    if (!JOB_ID_PATTERN.test(jobId)) throw new Error('invalid_job_id')
    const screenshotsRoot = path.resolve(screenshotsDir)
    const jobScreenshotsDir = path.resolve(screenshotsRoot, jobId)
    if (path.dirname(jobScreenshotsDir) !== screenshotsRoot) throw new Error('invalid_job_path')
    await fs.mkdir(jobScreenshotsDir, { recursive: true })

    const screenshotFilename = `${viewport}-${Date.now()}.png`
    const screenshotPath = path.join(jobScreenshotsDir, screenshotFilename)

    let annotations: ScreenshotAnnotations | undefined
    let screenshotBytes = 0
    let screenshotSha256 = ''
    let screenshotDimensions = { w: dimensions.width, h: dimensions.height }

    if (captureReadiness === 'ready' && readinessCheck) {
      captureReadiness = await observeCaptureReadiness(
        page, readinessCheck.selector, page.url() === readinessUrl && observation.coverage().complete, false,
      )
    }

    try {
      if (captureReadiness && captureReadiness !== 'ready') throw new Error('capture_not_ready')
      await page.screenshot({
        path: screenshotPath,
        fullPage: false,
        type: 'png',
      })

      if (readinessCheck && (page.url() !== readinessUrl || observation.pageCrash || !observation.coverage().complete)) {
        captureReadiness = 'page_unavailable'
        await fs.unlink(screenshotPath).catch(() => undefined)
        throw new Error('capture_page_unavailable')
      }
      const fileData = await fs.readFile(screenshotPath)
      screenshotBytes = fileData.length
      screenshotSha256 = crypto.createHash('sha256').update(fileData).digest('hex')

      // Get actual dimensions from viewport
      screenshotDimensions = { w: dimensions.width, h: dimensions.height }
      try {
        const hints = [
          ...layoutLocatorHints.map((selector) => ({
            code: 'responsive-layout',
            selector,
            explanation: 'Content extends beyond the tested viewport.',
          })),
          ...accessibilityResult.violations.flatMap((violation) =>
            violation.nodes.flatMap((node) =>
              node.locator
                ? [
                    {
                      code: `accessibility:${violation.id}`,
                      selector: node.locator,
                      explanation: violation.description,
                    },
                  ]
                : [],
            ),
          ),
        ]
        if (hints.length > 0) {
          annotations = await createScreenshotAnnotations(
            page,
            fileData,
            path.join(jobScreenshotsDir, `annotations-${viewport}.png`),
            `/v1/checks/${jobId}/annotations/${viewport}`,
            hints,
          )
        }
      } catch {
        // Derivative failure never discards the original screenshot evidence.
      }
    } catch {
      // Screenshot failed - create placeholder path
    }

    // The count runs last so the context closes after a timeout instead of
    // sending more browser work to a potentially busy renderer.
    let visibleSelectorCount: VisibleSelectorCount | undefined
    if (countCheck && (!captureReadiness || captureReadiness === 'ready')
      && successfulNavigation && !observation.pageCrash && observation.coverage().complete) {
      visibleSelectorCount = await observeVisibleSelectorCount(page, targetUrl, countCheck)
    }
    const scanCoverage = observation.coverage()
    if (countCheck && !scanCoverage.complete) {
      visibleSelectorCount = unavailableSelectorCount('scan_limited')
    } else if (countCheck && (!visibleSelectorCount || observation.pageCrash)) {
      visibleSelectorCount = unavailableSelectorCount('page_unavailable')
    }

    return {
      viewport,
      dimensions,
      loadStatus,
      ...(httpStatus !== null ? { httpStatus } : {}),
      ...(targetMismatch ? { targetMismatch } : {}),
      networkSettled,
      loadTimeMs,
      finalUrl: redactUrl(finalUrl),
      redirectCount,
      screenshotPath,
      screenshotUrl: `/v1/checks/${jobId}/screenshots/${viewport}`,
      screenshotDimensions,
      screenshotBytes,
      screenshotSha256,
      ...(annotations ? { annotations } : {}),
      ...(captureReadiness ? { captureReadiness } : {}),
      consoleErrors,
      pageCrash: observation.pageCrash,
      javascriptErrorCount: observation.javascriptErrorCount,
      scanCoverage,
      ...(ownedOrigin ? { passiveOmissions: observation.passiveOmissions } : {}),
      ...(visibleSelectorCount ? { visibleSelectorCount } : {}),
      failedRequests,
      overflowDetected,
      offscreenElements,
      layoutLocatorHints,
      ...(layoutDetails ? { layoutDetails } : {}),
      layoutObservation,
      performance: performanceEvidence,
      accessibility: accessibilityResult,
      interactionObservations,
      ...(skipTargetAssertions && assertions.length
        ? { assertions: assertions.map((assertion) => ({
          assertion, passed: false, measured: false,
          detail: targetMismatch
            ? 'Assertion not measured because the requested target page did not load.'
            : 'Assertion not measured because required capture readiness was not established.',
        })) }
        : assertionResults
          ? { assertions: coverageAssertions(assertionResults, !scanCoverage.complete) }
          : {}),
    }
  } finally {
    signal?.removeEventListener('abort', abortHandler)
    await context.close().catch(() => undefined)
  }
}
