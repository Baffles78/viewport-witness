import type { Page } from 'playwright'
import type { QAReport, Viewport, VisibleSelectorCount, VisibleSelectorCountUnavailableReason } from '../types.js'
import type { VerifyCheck, VisibleSelectorCountRequest } from '../verify-checks.js'
import { withTimeout } from './timeout.js'

export function unavailableSelectorCount(
  reason: VisibleSelectorCountUnavailableReason,
): VisibleSelectorCount {
  return { measured: false, count: null, finalUrl: null, observedAt: null, reason }
}

export function summarizeVisibleSelectorCount(
  checks: VerifyCheck[] | undefined,
  results: Partial<Record<Viewport, { visibleSelectorCount?: VisibleSelectorCount }>>,
): QAReport['visibleSelectorCount'] {
  const requested = checks?.find((check) => check.type === 'visibleSelectorCount')
  if (!requested) return undefined
  const result = (viewport: Viewport) =>
    results[viewport]?.visibleSelectorCount ?? unavailableSelectorCount('page_unavailable')
  return {
    selector: requested.selector,
    viewports: {
      phonePortrait: result('phonePortrait'),
      phoneLandscape: result('phoneLandscape'),
      desktop: result('desktop'),
    },
  }
}

const MAX_MATCHES = 5_000

export async function observeVisibleSelectorCount(
  page: Page,
  requestedUrl: string,
  check: VisibleSelectorCountRequest,
): Promise<VisibleSelectorCount> {
  try {
    const before = page.url()
    const final = new URL(before)
    const requested = new URL(requestedUrl)
    if (final.protocol !== 'https:' || final.username || final.password) {
      return unavailableSelectorCount('page_unavailable')
    }
    if (final.origin !== requested.origin) return unavailableSelectorCount('navigation_changed')

    const snapshot = await withTimeout(
      page.evaluate(({ selector, matchLimit }) => {
        let matches: NodeListOf<Element>
        try {
          matches = document.querySelectorAll(selector)
        } catch {
          return { reason: 'invalid_selector' as const }
        }
        if (matches.length > matchLimit) return { reason: 'match_limit' as const }

        let count = 0
        for (const element of Array.from(matches)) {
          // Visibility is based on CSS and layout. Below-fold matches count too.
          if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
          if (Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)) {
            count++
          }
        }
        return { count, url: window.location.href }
      }, { selector: check.selector, matchLimit: MAX_MATCHES }),
      2_000,
      'selector_count_timeout',
    )
    if (snapshot.reason) return unavailableSelectorCount(snapshot.reason)
    if (snapshot.url !== before || snapshot.url !== page.url()) {
      return unavailableSelectorCount('navigation_changed')
    }

    const reported = new URL(final.origin)
    if (final.pathname === requested.pathname || final.pathname === check.publicFinalPath) {
      reported.pathname = final.pathname
      // Only echo query pairs explicitly named by the caller and present in
      // both the submitted URL and the measured URL.
      for (const [key, value] of final.searchParams) {
        if (check.publicQueryKeys?.includes(key) && requested.searchParams.getAll(key).includes(value)) {
          reported.searchParams.append(key, value)
        }
      }
    }
    return {
      measured: true,
      count: snapshot.count,
      observedAt: new Date().toISOString(),
      finalUrl: reported.href,
      finalUrlRedacted:
        reported.pathname !== final.pathname || reported.searchParams.size !== final.searchParams.size || Boolean(final.hash),
    }
  } catch (error) {
    return unavailableSelectorCount(
      error instanceof Error && error.message === 'selector_count_timeout' ? 'timeout' : 'evaluation_unavailable',
    )
  }
}
