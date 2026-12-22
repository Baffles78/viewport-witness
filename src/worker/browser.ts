import { installLaunchNetwork } from './launch-network.js'
import { coverageAssertions } from './assertions.js'
import crypto from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import type { Browser, Page } from 'playwright'
import { validatePublicHttpsUrl } from '../ssrf.js'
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
): Promise<ViewportResult & { screenshotPath: string; visibleSelectorCount?: VisibleSelectorCount }> {
  const dimensions = VP[viewport]
  const context = await browser.newContext({
    viewport: dimensions,
    userAgent: 'Mozilla/5.0 (compatible; ViewportWitness/0.1)',
    ignoreHTTPSErrors: false,
    javaScriptEnabled: true,
    ...(ownedOrigin ? { serviceWorkers: 'block' as const, acceptDownloads: false } : {}),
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
    let requestCount = 0
    let redirectCount = 0
    let loadStatus: 'success' | 'timeout' | 'error' = 'error'
    let loadTimeMs = 0
    let finalUrl = targetUrl
    let successfulNavigation = false
    const startTime = Date.now()

    // Track actual transferred bytes without using route.fetch(). route.fetch()
    // follows redirects internally and can bypass per-request destination checks.
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    cdp.on('Network.dataReceived', (event) =>
      observation.transferred(event.encodedDataLength, page),
    )

    // Request interception for SSRF and resource limiting
    if (ownedOrigin) await installLaunchNetwork(context, page, ownedOrigin, observation, signal)
    else await page.route('**/*', async (route) => {
      const request = route.request()
      const reqUrl = request.url()

      requestCount++
      if (requestCount > MAX_REQUESTS) {
        observation.blocked('request_limit', reqUrl)
        await route.abort('blockedbyclient')
        return
      }

      if (observation.responseBytes > MAX_RESPONSE_BYTES) {
        observation.blocked('response_limit', reqUrl)
        await route.abort('blockedbyclient')
        return
      }

      // Apply the complete URL policy to the initial navigation, redirects, and
      // every subrequest. This includes schemes, ports, URL credentials, local
      // names, inline IPs, and DNS-resolved IPs.
      try {
        const urlCheck = await validatePublicHttpsUrl(reqUrl)
        if (!urlCheck.valid) {
          await route.abort('blockedbyclient')
          observation.blocked('url_policy', reqUrl, urlCheck.reason ?? 'blocked_url')
          return
        }
      } catch {
        observation.blocked('validation_error', reqUrl)
        await route.abort('blockedbyclient')
        return
      }

      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        let redirect = request.redirectedFrom()
        let depth = 0
        while (redirect) {
          depth++
          redirect = redirect.redirectedFrom()
        }
        if (depth > 5) {
          observation.blocked('redirect_limit', reqUrl)
          await route.abort('blockedbyclient')
          return
        }
      }

      await route.continue()
    })

    // Navigation
    try {
      const response = await page.goto(targetUrl, {
        timeout: 30000,
        waitUntil: 'networkidle',
      })

      loadTimeMs = Date.now() - startTime
      loadStatus = 'success'
      finalUrl = page.url()
      successfulNavigation = response?.ok() === true
      if (ownedOrigin && !successfulNavigation) loadStatus = 'error'

      // Count redirects
      if (response) {
        const chain = response.request().redirectedFrom()
        let r = chain
        while (r) {
          redirectCount++
          r = r.redirectedFrom()
        }
      }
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
      requestCount: Math.min(requestCount, MAX_REQUESTS + 1),
      transferredBytes: Math.min(
        MAX_RESPONSE_BYTES,
        Math.max(0, Math.round(observation.responseBytes)),
      ),
    })

    // Declarative, read-only assertions (src/worker/page-assertions.ts).
    const assertions = checks.filter((check) => check.type !== 'visibleSelectorCount' && check.type !== 'captureReady')
    const countCheck = checks.find((check) => check.type === 'visibleSelectorCount')
    const assertionResults = captureReadiness && captureReadiness !== 'ready'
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
      ...(captureReadiness && captureReadiness !== 'ready' && assertions.length
        ? { assertions: assertions.map((assertion) => ({
          assertion, passed: false, measured: false,
          detail: 'Assertion not measured because required capture readiness was not established.',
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
