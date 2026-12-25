import type { Browser } from 'playwright'
import type { JobStore } from '../db.js'
import type { VerifyCheck, Viewport } from '../types.js'
import { VIEWPORT_NAMES } from '../types.js'
import { runViewportCheck } from './browser.js'

export type InternalViewportResult = Awaited<ReturnType<typeof runViewportCheck>>

interface ViewportEntry {
  viewport: Viewport
  result?: InternalViewportResult
  error?: unknown
}

/** Run all viewport checks with bounded concurrency while preserving deterministic output order. */
export async function runViewportBatch(
  browser: Browser,
  store: JobStore,
  screenshotsDir: string,
  jobId: string,
  url: string,
  signal: AbortSignal,
  assertions: VerifyCheck[],
  concurrency = 2,
  ownedOrigin?: string,
): Promise<{
  viewportResults: Partial<Record<Viewport, InternalViewportResult>>
  limitations: string[]
}> {
  const entries = new Array<ViewportEntry>(VIEWPORT_NAMES.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, VIEWPORT_NAMES.length))

  const runWorker = async (): Promise<void> => {
    while (nextIndex < VIEWPORT_NAMES.length) {
      if (signal.aborted) throw new Error('job_aborted')
      const idx = nextIndex++
      const viewport = VIEWPORT_NAMES[idx]!
      try {
        const result = await runViewportCheck(
          browser,
          viewport,
          url,
          screenshotsDir,
          jobId,
          signal,
          assertions,
          ownedOrigin,
        )
        if (ownedOrigin) {
          result.consoleErrors = []
          result.layoutLocatorHints = []
          for (const violation of result.accessibility.violations) violation.nodes = []
          delete result.annotations
        }
        entries[idx] = { viewport, result }
      } catch (err: unknown) {
        if (signal.aborted) throw new Error('job_aborted')
        entries[idx] = { viewport, error: err }
      }
    }
  }

  // Keep the runner's work promise pending until all browser work actually settles.
  const outcomes = await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()))
  if (signal.aborted) throw new Error('job_aborted')
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') throw outcome.reason
  }

  const viewportResults: Partial<Record<Viewport, InternalViewportResult>> = {}
  const limitations: string[] = []
  for (const entry of entries) {
    if (!entry) continue
    if (entry.result) {
      const { viewport, result } = entry
      viewportResults[viewport] = result
      if (
        !result.annotations &&
        (result.layoutLocatorHints.length > 0 ||
          result.accessibility.violations.some((v) => v.nodes.some((n) => n.locator)))
      ) {
        limitations.push(
          `viewport:${viewport} annotated screenshot unavailable; inspect original evidence.`,
        )
      }
      if (result.layoutObservation !== 'measured') {
        limitations.push(`viewport:${viewport} layout observation unavailable.`)
      }
      if (result.networkSettled === false) {
        limitations.push(
          `viewport:${viewport} page kept background network activity open past the settle window; captured after load.`,
        )
      }
      if (result.targetMismatch) {
        limitations.push(`viewport:${viewport} ${result.targetMismatch.detail}`)
      }
      if (result.screenshotBytes > 0) {
        store.recordScreenshot(
          jobId,
          viewport,
          result.screenshotPath,
          result.screenshotSha256,
          result.screenshotBytes,
        )
      }
    } else {
      limitations.push(
        `viewport:${entry.viewport} check failed: ${(entry.error as Error)?.message?.slice(0, 200) ?? 'unknown'}`,
      )
    }
  }

  return { viewportResults, limitations }
}
