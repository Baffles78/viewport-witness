import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as dns } from 'node:dns'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser, type BrowserContext } from 'playwright'
import { runViewportCheck } from '../src/worker/browser.js'
import { computeReportStatus } from '../src/worker/verdict.js'
import { chargeClassOf } from '../src/payment/charge-class.js'
import { makeReport } from './helpers/qa-report-fixtures.js'

type FixtureResponse = {
  status: number
  headers?: Record<string, string>
  body: string
  delayMs?: number
}

function installFixtureResponder(
  browser: Browser,
  respond: (url: string) => FixtureResponse,
): void {
  const wrapRoute = (context: BrowserContext): BrowserContext => {
    const register = context.route.bind(context)
    context.route = (async (pattern, handler, options) =>
      register(
        pattern,
        (route, request) =>
          handler(
            new Proxy(route, {
              get(target, key) {
                if (key === 'continue') {
                  return async () => {
                    const reply = respond(route.request().url())
                    if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs))
                    await route.fulfill({
                      status: reply.status,
                      headers: { 'content-type': 'text/html; charset=utf-8', ...reply.headers },
                      body: reply.body,
                    })
                  }
                }
                const value = Reflect.get(target, key)
                return typeof value === 'function' ? value.bind(target) : value
              },
            }),
            request,
          ),
        options,
      )) as BrowserContext['route']
    return context
  }
  const original = browser.newContext.bind(browser)
  browser.newContext = (async (...args: Parameters<Browser['newContext']>) =>
    wrapRoute(await original(...args))) as Browser['newContext']
}

const okHtml = (title: string, extra = ''): string =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>Content.</p>${extra}</main></body></html>`

describe('wrong-page detection in Chromium', () => {
  let browser: Browser
  let dir: string
  let responder: (url: string) => FixtureResponse = () => ({ status: 200, body: okHtml('Home') })

  beforeAll(async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34'])
    vi.spyOn(dns, 'resolve6').mockRejectedValue(
      Object.assign(new Error('no AAAA'), { code: 'ENODATA' }),
    )
    browser = await chromium.launch({ headless: true })
    installFixtureResponder(browser, (url) => responder(url))
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-wrong-page-'))
  })

  afterAll(async () => {
    await browser?.close()
    vi.restoreAllMocks()
    if (dir && path.basename(dir).startsWith('vw-wrong-page-')) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  const verdictFor = (result: Awaited<ReturnType<typeof runViewportCheck>>) => {
    const viewports = { phonePortrait: result, phoneLandscape: result, desktop: result }
    const status = computeReportStatus(viewports)
    return { status, charge: chargeClassOf({ ...makeReport({ status }), viewports }) }
  }

  it('marks 403 and 404 main-document responses as INCONCLUSIVE and free, with assertions unmeasured', async () => {
    for (const statusCode of [403, 404]) {
      responder = () => ({ status: statusCode, body: okHtml(`Error ${statusCode}`) })
      const result = await runViewportCheck(
        browser,
        'desktop',
        'https://example.com/target',
        dir,
        randomUUID(),
        undefined,
        [{ type: 'titleIncludes', value: 'Expected Page' }],
      )
      expect(result.httpStatus).toBe(statusCode)
      expect(result.targetMismatch).toMatchObject({ reason: 'http_error', httpStatus: statusCode })
      expect(result.assertions?.[0]?.measured).toBe(false)
      expect(verdictFor(result)).toEqual({ status: 'INCONCLUSIVE', charge: 'waive' })
    }
  })

  it('flags cross-site redirects and same-site login redirects as INCONCLUSIVE and free', async () => {
    responder = (url) =>
      url.startsWith('https://other-provider.example.org/')
        ? { status: 200, body: okHtml('External Sign In') }
        : {
            status: 200,
            body: '<!doctype html><html lang="en"><head><title>Redirecting</title><script>window.location.replace("https://other-provider.example.org/signin")</script></head><body></body></html>',
          }
    const cross = await runViewportCheck(browser, 'desktop', 'https://example.com/', dir, randomUUID())
    expect(cross.targetMismatch).toMatchObject({ reason: 'cross_site_redirect' })
    expect(verdictFor(cross)).toEqual({ status: 'INCONCLUSIVE', charge: 'waive' })

    responder = (url) =>
      url.endsWith('/login')
        ? { status: 200, body: okHtml('Sign In') }
        : {
            status: 200,
            body: '<!doctype html><html lang="en"><head><title>Redirecting</title><script>window.location.replace("https://example.com/login")</script></head><body></body></html>',
          }
    const login = await runViewportCheck(browser, 'desktop', 'https://example.com/dashboard', dir, randomUUID())
    expect(login.targetMismatch).toMatchObject({ reason: 'unexpected_redirect' })
    expect(verdictFor(login)).toEqual({ status: 'INCONCLUSIVE', charge: 'waive' })
  })

  it('allows canonical www-to-apex redirects on the same site and passes cleanly', async () => {
    responder = (url) =>
      url.startsWith('https://www.example.com/')
        ? {
            status: 200,
            body: '<!doctype html><html lang="en"><head><title>Redirecting</title><script>window.location.replace("https://example.com/")</script></head><body></body></html>',
          }
        : { status: 200, body: okHtml('Canonical Home') }
    const result = await runViewportCheck(browser, 'desktop', 'https://www.example.com/', dir, randomUUID())
    expect(result.httpStatus).toBe(200)
    expect(result.targetMismatch).toBeUndefined()
    expect(result.accessibility.completed).toBe(true)
    expect(verdictFor(result)).toEqual({ status: 'PASS', charge: 'charge' })
  })

  it('flags bot challenge interstitial pages as INCONCLUSIVE and free', async () => {
    responder = () => ({
      status: 200,
      body: '<!doctype html><html lang="en"><head><title>Just a moment...</title></head><body><div id="challenge-running">Checking</div></body></html>',
    })
    const result = await runViewportCheck(browser, 'desktop', 'https://example.com/', dir, randomUUID())
    expect(result.targetMismatch).toMatchObject({ reason: 'challenge_page' })
    expect(verdictFor(result)).toEqual({ status: 'INCONCLUSIVE', charge: 'waive' })
  })

  it('captures a loaded page cleanly even when background requests stay busy past networkidle', async () => {
    responder = (url) =>
      url.includes('/slow-beacon')
        ? { status: 200, body: 'ok', delayMs: 8_000 }
        : {
            status: 200,
            body: okHtml(
              'Busy Page',
              '<script>setTimeout(() => { fetch("/slow-beacon").catch(() => {}) }, 10)</script>',
            ),
          }
    const result = await runViewportCheck(browser, 'desktop', 'https://example.com/', dir, randomUUID())
    expect(result.loadStatus).toBe('success')
    expect(result.httpStatus).toBe(200)
    expect(result.targetMismatch).toBeUndefined()
    expect(result.accessibility.completed).toBe(true)
  }, 20_000)
})
