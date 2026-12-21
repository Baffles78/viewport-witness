import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { createDeploymentGuideRouter } from '../src/api/routes/deployment-guide.js'
import { createReleaseBriefSampleRouter } from '../src/api/routes/release-brief-sample.js'
import { GA4_INLINE_SCRIPT_HASH, sendPublicHtml } from '../src/ga4.js'
import { JobStore } from '../src/db.js'
import { GA4_MEASUREMENT_ID } from '../src/public.js'
import { servers, makeConfig, startServer } from './helpers/info-server.js'

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

const TAG_SRC = 'https://www.googletagmanager.com/gtag/js?id=G-N6MX6WSGWF'

async function guideServer() {
  const store = new JobStore(':memory:')
  store.init()
  const app = express()
  app.use(createReleaseBriefSampleRouter())
  app.use(createDeploymentGuideRouter(store, makeConfig()))
  const listener = app.listen(0, '127.0.0.1')
  servers.push(listener)
  await new Promise<void>((r) => listener.once('listening', r))
  return `http://127.0.0.1:${(listener.address() as { port: number }).port}`
}

describe('Google Analytics 4 tag with the default measurement ID', () => {
  it('uses the qa.honeygate.app property ID', () => {
    expect(GA4_MEASUREMENT_ID).toBe('G-N6MX6WSGWF')
  })

  it('loads before </body> on the public human HTML pages only', async () => {
    const { port } = await startServer(makeConfig())
    const base = `http://127.0.0.1:${port}`
    for (const path of ['/agents', '/samples/example/', '/samples/release-demo/']) {
      const res = await fetch(base + path)
      expect(res.headers.get('content-type')).toMatch(/text\/html/)
      const text = await res.text()
      expect(text).toContain(`<script async src="${TAG_SRC}"></script>\n</body>`)
      expect(text.match(/googletagmanager\.com\/gtag/g)).toHaveLength(1)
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
      const text = await (await fetch(base + path)).text()
      expect(text, path).not.toContain('gtag')
    }
  })

  it('loads on the quickstart HTML with a matching CSP but not in its JSON or text samples', async () => {
    const base = await guideServer()
    const html = await fetch(base + '/quickstart')
    const csp = html.headers.get('content-security-policy') ?? ''
    expect(csp).toContain(`script-src ${GA4_INLINE_SCRIPT_HASH} https://*.googletagmanager.com`)
    expect(csp).toContain('connect-src https://*.google-analytics.com')
    expect(await html.text()).toContain(`<script async src="${TAG_SRC}"></script>\n</body>`)
    const json = await fetch(base + '/quickstart', { headers: { Accept: 'application/json' } })
    expect(await json.text()).not.toContain('googletagmanager')
    const brief = await fetch(base + '/samples/release-brief/')
    expect(brief.headers.get('content-type')).toMatch(/text\/plain/)
    expect(await brief.text()).not.toContain('gtag')
  })

  it('serves no tag and no Google CSP sources with the ?tracking opt-out', async () => {
    const base = await guideServer()
    for (const query of ['?tracking=off', '?tracking=']) {
      const html = await fetch(base + '/quickstart' + query)
      expect(html.headers.get('content-security-policy')).not.toContain('google')
      const text = await html.text()
      expect(text).not.toContain('<script')
      expect(text).toContain('<html lang="en">')
    }
    const { port } = await startServer(makeConfig())
    for (const path of ['/agents', '/samples/example/', '/samples/release-demo/']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}?tracking=off`)
      expect(res.status).toBe(200)
      expect(await res.text(), path).not.toContain('gtag')
    }
  })

  it('returns 404, not 500, when a public page file is missing', async () => {
    const app = express()
    app.get('/missing', (req, res) => sendPublicHtml(req, res, '/nonexistent/vw-page.html'))
    const listener = app.listen(0, '127.0.0.1')
    servers.push(listener)
    await new Promise<void>((r) => listener.once('listening', r))
    const port = (listener.address() as { port: number }).port
    expect((await fetch(`http://127.0.0.1:${port}/missing`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/missing?tracking=off`)).status).toBe(404)
  })
})
