// Security-gate reports built by the real scanner, so a test's status and findings match production.
import { buildSecurityReport } from '../../src/web-security-gate.js'
import type { BoundedHtml } from '../../src/web-products.js'
import type { SecurityReport } from '../../src/types.js'

/** What the scanned page lacks: nothing (clean), only medium/low things, or a high severity thing. */
export type SecurityScan = 'clean' | 'medium_low' | 'high'

const CLEAN_HEADERS: Record<string, string> = {
  'content-type': 'text/html',
  'content-security-policy': "default-src 'self'",
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

export function fetchedPage(scan: SecurityScan): BoundedHtml {
  const headers = new Headers(CLEAN_HEADERS)
  if (scan === 'medium_low') headers.delete('strict-transport-security') // a medium finding
  if (scan === 'medium_low') headers.delete('referrer-policy') // a low finding
  if (scan === 'high') headers.delete('content-security-policy')
  const html = '<html><body>ok</body></html>'
  return {
    finalUrl: 'https://example.com/', html, inputBytes: html.length, contentType: 'text/html', redirects: 0, headers,
    fetchedAt: '2026-12-21T12:00:00.000Z',
  }
}

export function makeSecurityReport(id: string, scan: SecurityScan): SecurityReport {
  return buildSecurityReport(id, Date.UTC(2026, 11, 21, 12), Date.UTC(2026, 11, 28, 12), 'test', fetchedPage(scan))
}
