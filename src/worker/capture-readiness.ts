import type { Page } from 'playwright'
import type { JobStore } from '../db.js'
import { VIEWPORT_NAMES, type CaptureReadiness, type JobRecord, type Viewport, type ViewportResult } from '../types.js'
import { withTimeout } from './timeout.js'

export function captureReadinessFor(store: Pick<JobStore, 'getJob'>, job: JobRecord) {
  // Compare inherits a Verify baseline's declared gate, never silently downgrades it.
  if (job.kind !== 'compare') return job.request.assertions?.find((check) => check.type === 'captureReady')
  const baseline = job.baselineJobId ? store.getJob(job.baselineJobId) : null
  if (!baseline?.reportPath || baseline.status !== 'complete' || baseline.expiresAt <= Date.now())
    throw new Error('baseline_unavailable')
  return baseline.request.assertions?.find((check) => check.type === 'captureReady')
}

export function unreadyViewports(
  results: Partial<Record<Viewport, ViewportResult>>,
  limitations: string[],
): boolean {
  const missing = VIEWPORT_NAMES.filter((viewport) => results[viewport]?.captureReadiness !== 'ready')
  for (const viewport of missing) {
    const state = results[viewport]?.captureReadiness ?? 'page_unavailable'
    limitations.push(`viewport:${viewport} required capture readiness could not be established (${state}).`)
  }
  return missing.length > 0
}

const MAX_WAIT_MS = 2_000

export async function observeCaptureReadiness(
  page: Page,
  selector: string,
  navigated: boolean,
  wait = true,
): Promise<CaptureReadiness> {
  if (!navigated) return 'page_unavailable'
  const startUrl = page.url()
  // Native CSS only. Inspect the first match without clicking or navigating.
  function probe(css: string): 'ready' | 'invalid_selector' | false {
    let element: Element | null
    try {
      element = document.querySelector(css)
    } catch {
      return 'invalid_selector'
    }
    if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    return Array.from(element.getClientRects()).some(({ width, height }) => width > 0 && height > 0)
      ? 'ready' : false
  }

  try {
    let result: Awaited<ReturnType<typeof probe>>
    if (wait) {
      const handle = await page.waitForFunction(probe, selector, { timeout: MAX_WAIT_MS, polling: 100 })
      try {
        result = await withTimeout(handle.jsonValue(), 500, 'readiness_read_timeout')
      } finally {
        void handle.dispose().catch(() => undefined)
      }
    } else {
      result = await withTimeout(page.evaluate(probe, selector), 500, 'readiness_read_timeout')
    }
    if (page.url() !== startUrl) return 'page_unavailable'
    return result || 'not_ready'
  } catch (error) {
    return error instanceof Error &&
      (error.name === 'TimeoutError' || error.message === 'readiness_read_timeout')
      ? 'not_ready' : 'page_unavailable'
  }
}
