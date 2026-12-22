import type { Page } from 'playwright'
import type { ViewportResult } from '../types.js'
import {
  MAX_BROWSER_RESPONSE_BYTES,
  type ScanCoverage,
  type PassiveOmission,
  type PassiveOmissions,
  type ScanRestriction,
} from '../report-coverage.js'

export function redactOrigin(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.hostname}`
  } catch {
    return '[redacted]'
  }
}

/** Bounded raw observations and explicit scanner abort provenance; no policy decisions. */
export class BrowserObservation {
  readonly consoleErrors: string[] = []
  readonly failedRequests: ViewportResult['failedRequests'] = []
  readonly passiveOmissions: PassiveOmissions = {}
  javascriptErrorCount = 0
  pageCrash = false
  responseBytes = 0
  private blockedRequests = 0
  private restrictions = new Set<ScanRestriction>()

  constructor(page: Page) {
    page.on('console', (msg) => {
      if (msg.type() === 'error' && this.consoleErrors.length < 50)
        this.consoleErrors.push(
          msg
            .text()
            .slice(0, 500)
            .replace(/https?:\/\/[^\s"')]+/g, '[url]'),
        )
    })
    page.on('pageerror', () => {
      this.javascriptErrorCount = Math.min(50000, this.javascriptErrorCount + 1)
    })
    page.on('crash', () => {
      this.pageCrash = true
    })
    page.on('response', (response) => {
      if (response.status() >= 400)
        this.failure(response.url(), `http_${response.status()}`, response.status())
    })
  }

  failure(url: string, reason: string, status: number | null = null): void {
    if (this.failedRequests.length < 50)
      this.failedRequests.push({ url: redactOrigin(url), status, reason })
  }

  blocked(reason: ScanRestriction, url: string, detail = ''): void {
    this.restrictions.add(reason)
    this.blockedRequests = Math.min(50000, this.blockedRequests + 1)
    this.failure(url, `scanner_${reason}${detail ? ':' + detail.slice(0, 120) : ''}`)
  }

  omit(reason: PassiveOmission): void {
    this.passiveOmissions[reason] = Math.min(50000, (this.passiveOmissions[reason] ?? 0) + 1)
  }

  transferred(bytes: number, page: Page): void {
    this.responseBytes += Math.max(0, bytes)
    if (this.responseBytes > MAX_BROWSER_RESPONSE_BYTES) {
      this.restrictions.add('response_limit')
      void page.close({ runBeforeUnload: false }).catch(() => undefined)
    }
  }

  coverage(): ScanCoverage {
    return {
      complete: this.restrictions.size === 0,
      blockedRequests: this.blockedRequests,
      reasons: [...this.restrictions],
    }
  }
}
