import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { createDeploymentGuideRouter } from '../src/api/routes/deployment-guide.js'
import { createReleaseBriefSampleRouter } from '../src/api/routes/release-brief-sample.js'
import { GA4_INLINE_SCRIPT_HASH, sendPublicHtml } from '../src/ga4.js'
import { JobStore } from '../src/db.js'
import { GA4_MEASUREMENT_ID } from '../src/public.js'
import { createInfoRouter } from '../src/api/routes/info.js'
import { TRUSTED_PROXIES } from '../src/api/trust-proxy.js'
import { servers, getWithHost, makeConfig, makeRunner, makeStore } from './helpers/info-server.js'

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

const LIVE = 'qa.honeygate.app'
const TAG_SRC = 'https://www.googletagmanager.com/gtag/js?id=G-N6MX6WSGWF'
const HTML_PAGES = ['/agents', '/samples/example/', '/samples/release-demo/']

const get = getWithHost

async function listen(app: express.Express): Promise<number> {
  const listener = app.listen(0, '127.0.0.1')
  servers.push(listener)
  await new Promise<void>((r) => listener.once('listening', r))
  return (listener.address() as { port: number }).port
}

// One app with the production trust proxy setting, so X-Forwarded-Host from this loopback client
// is honoured by req.hostname exactly as it would be behind nginx.
async function liveLikeServer(): Promise<number> {
  const store = new JobStore(':memory:')
  store.init()
  const app = express()
  app.set('trust proxy', TRUSTED_PROXIES)
  app.use(createReleaseBriefSampleRouter())
  app.use(createDeploymentGuideRouter(store, makeConfig()))
  app.use(createInfoRouter(makeStore(), makeRunner(), makeConfig()))
  return listen(app)
}

describe('Google Analytics 4 tag with the default measurement ID', () => {
  it('uses the qa.honeygate.app property ID', () => {
    expect(GA4_MEASUREMENT_ID).toBe('G-N6MX6WSGWF')
  })

  it('loads before </body> on the public human HTML pages of the live host only', async () => {
    const port = await liveLikeServer()
    for (const path of HTML_PAGES) {
      const res = await get(port, path, LIVE)
      expect(res.type).toMatch(/text\/html/)
      expect(res.text).toContain(`<script async src="${TAG_SRC}"></script>\n</body>`)
      expect(res.text.match(/googletagmanager\.com\/gtag/g)).toHaveLength(1)
    }
    for (const path of [
      '/',
      '/llms.txt',
      '/skill.md',
      '/privacy',
      '/terms',
      '/openapi.json',
      '/sitemap.xml',
      '/robots.txt',
      '/health',
      '/.well-known/x402',
      '/.well-known/mcp.json',
      '/samples/example/report.json',
      '/samples/release-demo/proof.json',
      '/samples/release-demo/broken/report.md',
    ]) {
      expect((await get(port, path, LIVE)).text, path).not.toContain('gtag')
    }
  })

  it('loads on the live quickstart HTML with a matching CSP but not in its JSON or text samples', async () => {
    const port = await liveLikeServer()
    const html = await get(port, '/quickstart', LIVE)
    expect(html.csp).toContain(
      `script-src ${GA4_INLINE_SCRIPT_HASH} https://*.googletagmanager.com`,
    )
    expect(html.csp).toContain('connect-src https://*.google-analytics.com')
    expect(html.text).toContain(`<script async src="${TAG_SRC}"></script>\n</body>`)
    const json = await get(port, '/quickstart', LIVE, { accept: 'application/json' })
    expect(json.text).not.toContain('googletagmanager')
    const brief = await get(port, '/samples/release-brief/', LIVE)
    expect(brief.type).toMatch(/text\/plain/)
    expect(brief.text).not.toContain('gtag')
  })

  it('serves no tag and no Google CSP on local, Docker, self-hosted or spoofed hosts', async () => {
    const port = await liveLikeServer()
    const guidePort = port
    const others: [string, Record<string, string>][] = [
      ['localhost', {}],
      ['localhost:3402', {}],
      ['127.0.0.1', {}],
      ['127.0.0.1:3402', {}],
      ['viewport-witness', {}],
      ['qa.example.com', {}],
      ['qa.honeygate.app.evil.example', {}],
      ['www.qa.honeygate.app', {}],
      // Spoof: trusted X-Forwarded-Host claims the live host while Host does not.
      ['localhost', { 'x-forwarded-host': LIVE }],
      ['127.0.0.1:3402', { 'x-forwarded-host': LIVE }],
    ]
    for (const [host, headers] of others) {
      const guide = await get(guidePort, '/quickstart', host, headers)
      expect(guide.status, host).toBe(200)
      expect(guide.csp, host).not.toContain('google')
      expect(guide.text, host).not.toContain('<script')
      for (const path of HTML_PAGES) {
        const page = await get(port, path, host, headers)
        expect(page.status, `${host}${path}`).toBe(200)
        expect(page.text, `${host}${path}`).not.toContain('gtag')
      }
    }
  })

  it('uses the raw Host header, case-insensitively, whatever X-Forwarded-Host says', async () => {
    const port = await liveLikeServer()
    const cases: [string, Record<string, string>][] = [
      ['QA.HONEYGATE.APP', {}],
      ['qa.honeygate.app:443', {}],
      [LIVE, { 'x-forwarded-host': 'evil.example' }],
      [LIVE, { 'x-forwarded-host': 'localhost' }],
    ]
    for (const [host, headers] of cases) {
      const guide = await get(port, '/quickstart', host, headers)
      expect(guide.csp, host).toContain('https://*.googletagmanager.com')
      expect(guide.text, host).toContain(`<script async src="${TAG_SRC}"></script>`)
      for (const path of HTML_PAGES)
        expect((await get(port, path, host, headers)).text, `${host}${path}`).toContain(TAG_SRC)
    }
  })

  it('serves no tag and no Google CSP sources with the ?tracking opt-out', async () => {
    const guidePort = await liveLikeServer()
    for (const query of ['?tracking=off', '?tracking=']) {
      const html = await get(guidePort, '/quickstart' + query, LIVE)
      expect(html.csp).not.toContain('google')
      expect(html.text).not.toContain('<script')
      expect(html.text).toContain('<html lang="en">')
    }
    const port = await liveLikeServer()
    for (const path of HTML_PAGES) {
      const res = await get(port, `${path}?tracking=off`, LIVE)
      expect(res.status).toBe(200)
      expect(res.text, path).not.toContain('gtag')
    }
  })

  it('returns 404, not 500, when a public page file is missing', async () => {
    const app = express()
    app.get('/missing', (req, res) => sendPublicHtml(req, res, '/nonexistent/vw-page.html'))
    const port = await listen(app)
    expect((await get(port, '/missing', LIVE)).status).toBe(404)
    expect((await get(port, '/missing?tracking=off', LIVE)).status).toBe(404)
    expect((await get(port, '/missing', 'localhost')).status).toBe(404)
  })
})
