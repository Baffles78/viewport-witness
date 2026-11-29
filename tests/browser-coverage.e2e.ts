import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as dns } from 'node:dns'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from 'playwright'
import { runViewportCheck } from '../src/worker/browser.js'
import { installDemoFixtureTransport } from '../scripts/lib/demo-fixture-transport.mjs'

// The real worker validates every URL before the existing test-only transport fulfills it.
// No server, private-network exception, production job or payment is used.
describe('worker coverage and crash provenance', () => {
  let browser: Browser
  let dir: string
  let html = ''
  beforeAll(async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34'])
    vi.spyOn(dns, 'resolve6').mockRejectedValue(
      Object.assign(new Error('no AAAA'), { code: 'ENODATA' }),
    )
    browser = await chromium.launch({ headless: true })
    installDemoFixtureTransport(browser, async () => html)
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-coverage-repro-'))
  })
  afterAll(async () => {
    await browser?.close()
    vi.restoreAllMocks()
    if (
      dir &&
      path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) &&
      path.basename(dir).startsWith('vw-coverage-repro-')
    ) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
  const document = (content: string) =>
    '<!doctype html><html lang="en"><head><title>Coverage fixture</title></head><body><main><h1>Coverage</h1>' +
    content +
    '</main></body></html>'

  it('retains the 100-request cap and explicitly records incomplete service coverage', async () => {
    html = document(
      Array.from(
        { length: 110 },
        (_, i) => `<img alt="" src="https://example.com/asset-${i}.png">`,
      ).join(''),
    )
    const result = await runViewportCheck(
      browser,
      'phonePortrait',
      'https://example.com',
      dir,
      randomUUID(),
    )
    expect(result.performance.resources.requestCount).toBe(101)
    expect(result).toMatchObject({ scanCoverage: { complete: false } })
    expect(result.scanCoverage?.blockedRequests).toBeGreaterThan(0)
    expect(result.scanCoverage?.reasons).toContain('request_limit')
    expect(result.pageCrash).toBe(false)
  })

  it('records an uncaught JavaScript exception without inventing a renderer crash', async () => {
    html = document(
      '<script>throw new Error("fixture runtime exception")</script><p>The renderer is still alive.</p>',
    )
    const result = await runViewportCheck(
      browser,
      'desktop',
      'https://example.com',
      dir,
      randomUUID(),
      undefined,
      [{ type: 'noConsoleErrors' }],
    )
    expect(result.assertions?.[0]?.passed).toBe(false)
    expect(result.loadStatus).toBe('success')
    expect(result.screenshotBytes).toBeGreaterThan(0)
    expect(result.pageCrash).toBe(false)
    expect(result).toMatchObject({ javascriptErrorCount: 1, scanCoverage: { complete: true } })
  })

  it('keeps private subrequests blocked and distinguishes policy-limited coverage', async () => {
    html = document('<img alt="" src="https://127.0.0.1/private">')
    const result = await runViewportCheck(
      browser,
      'desktop',
      'https://example.com',
      dir,
      randomUUID(),
      undefined,
      [{ type: 'visibleSelectorCount', selector: 'img' }],
    )
    expect(
      result.failedRequests.some((r) => r.status === null && r.reason.includes('blocked')),
    ).toBe(true)
    expect(result).toMatchObject({ scanCoverage: { complete: false } })
    expect(result.scanCoverage?.reasons).toContain('url_policy')
    expect(result.visibleSelectorCount).toEqual({
      measured: false, count: null, finalUrl: null, observedAt: null, reason: 'scan_limited',
    })
  })
})
