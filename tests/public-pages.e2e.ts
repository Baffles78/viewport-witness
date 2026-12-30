// The public pages held to the checks this product sells: axe, overflow and console errors at the
// three product viewports in both schemes, under the real page policy from the nginx vhost.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { AxeBuilder } from '@axe-core/playwright'
import express from 'express'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { JobStore } from '../src/db.js'
import { createDeploymentGuideRouter } from '../src/api/routes/deployment-guide.js'
import { createInfoRouter } from '../src/api/routes/info.js'
import { createSiteAssetsRouter } from '../src/api/routes/site-assets.js'
import { makeConfig, makeRunner, makeStore } from './helpers/info-server.js'

const PAGES = [
  '/agents',
  '/quickstart',
  '/research/starter-templates',
  '/samples/release-demo/',
  '/samples/example/',
]
const VIEWPORTS = [
  { width: 375, height: 812 },
  { width: 812, height: 375 },
  { width: 1440, height: 900 },
]
const CSP = readFileSync('deploy/nginx/qa.honeygate.app.conf', 'utf8').match(
  /quickstart\|agents[^\n]*"([^"]+)";/,
)![1]!

type Sent = [string, string, { content_type: string; content_id: string }]

describe('public pages in Chromium', () => {
  let browser: Browser
  let server: http.Server
  let base: string

  beforeAll(async () => {
    const app = express()
    app.use((_req, res, next) => {
      res.setHeader('Content-Security-Policy', CSP)
      next()
    })
    const store = { ...makeStore(), demand: { startGuide: () => {} } } as unknown as JobStore
    app.use(createDeploymentGuideRouter(store, makeConfig()))
    app.use(createInfoRouter(store, makeRunner(), makeConfig()))
    app.use(createSiteAssetsRouter())
    server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ headless: true })
  })

  afterAll(async () => {
    await browser?.close()
    await new Promise((resolve) => server.close(resolve))
  })

  // Stands in for the Google tag, which only runs on the live host.
  async function open(path: string, options = {}): Promise<{ page: Page; context: BrowserContext }> {
    const context = await browser.newContext(options)
    await context.addInitScript(() => {
      const w = window as unknown as { sent: unknown[]; gtag: (...args: unknown[]) => void }
      w.sent = []
      w.gtag = (...args) => w.sent.push(args)
    })
    const page = await context.newPage()
    await page.goto(base + path, { waitUntil: 'load' })
    return { page, context }
  }
  const sent = (page: Page) =>
    page.evaluate(() => (window as unknown as { sent: Sent[] }).sent)

  for (const path of PAGES)
    for (const colorScheme of ['light', 'dark'] as const)
      it(`${path} passes its own checks in the ${colorScheme} scheme`, async () => {
        for (const viewport of VIEWPORTS) {
          const context = await browser.newContext({ viewport, colorScheme, reducedMotion: 'reduce' })
          const page = await context.newPage()
          const problems: string[] = []
          page.on('console', (m) => m.type() === 'error' && problems.push(m.text()))
          page.on('pageerror', (e) => problems.push(e.message))
          await page.goto(base + path, { waitUntil: 'load' })
          const at = `${path} ${viewport.width}x${viewport.height}`
          expect(problems, at).toEqual([])
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            at,
          ).toBeLessThanOrEqual(0)
          expect(await page.evaluate(() => document.fonts.check('800 20px Archivo')), at).toBe(true)
          const axe = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
            .analyze()
          expect(axe.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`), at).toEqual([])
          await context.close()
        }
      })

  it('decodes the small tab icon at both the declared and fallback URLs', async () => {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      await page.goto(base + '/agents')
      const icon = page.locator('link[rel="icon"]')
      expect(await icon.getAttribute('href')).toBe('/assets/icon-64.png')
      for (const src of ['/assets/icon-64.png', '/favicon.ico']) {
        const size = await page.evaluate(async url => {
          const image = new Image()
          image.src = url
          await image.decode()
          return [image.naturalWidth, image.naturalHeight]
        }, src)
        expect(size).toEqual([64, 64])
      }
    } finally {
      await context.close()
    }
  })

  it('shows generic setup and the free visual sample on narrow phones without scripts', async () => {
    for (const width of [320, 390]) {
      const context = await browser.newContext({
        javaScriptEnabled: false,
        isMobile: true,
        viewport: { width, height: 812 },
      })
      try {
        await context.route('**/*', route =>
          new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
        )
        const page = await context.newPage()
        for (const path of ['/agents', '/quickstart', '/samples/release-demo/', '/samples/example/']) {
          await page.goto(base + path, { waitUntil: 'load' })
          expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(width)
          if (path === '/agents' || path === '/quickstart') {
            const pricing = page.locator(path === '/agents' ? '#tools' : 'section.mcp')
            const text = await pricing.innerText()
            expect(text.match(/\$0\.\d+/g)?.sort()).toEqual(['$0.005', '$0.05', '$0.08', '$0.10', '$0.12'])
            expect(text).toContain('pay nothing if the service fails to complete a check')
            expect(text).toContain('overall browser verdict is undetermined')
            expect(text).toContain('PASS or FAIL is charged when payment settles')
            expect(text).toContain('confirmed findings')
            expect(text).toContain('INCONCLUSIVE')
            expect(await pricing.locator('a[href="/terms"]').isVisible()).toBe(true)
            const setup = page.locator('p').filter({ hasText: 'Streamable HTTP' })
            expect(await setup.innerText()).toContain('https://qa.honeygate.app/mcp')
            expect(await setup.innerText()).toContain('tools/list')
            expect(await setup.isVisible()).toBe(true)
            expect(await page.locator('a.btn[href="/samples/release-demo/"]').first().isVisible()).toBe(true)
          }
          if (path === '/agents' || path === '/samples/release-demo/') {
            const shots = page.locator('img[src$=".png"][alt]')
            expect(await shots.count()).toBeGreaterThanOrEqual(6)
            expect(await shots.evaluateAll(images => images.every(img => (img as HTMLImageElement).naturalWidth > 0))).toBe(true)
          }
        }
      } finally {
        await context.close()
      }
    }
  })

  it('counts clicks, copies and the pricing view with fixed labels only', async () => {
    const { page, context } = await open('/agents', {
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    await page.locator('#tools').scrollIntoViewIfNeeded()
    await page.waitForFunction(() => (window as unknown as { sent: unknown[] }).sent.length > 0)
    await page.getByRole('button', { name: 'Copy' }).first().click()
    await page.getByRole('button', { name: 'Copied' }).waitFor()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'claude mcp add --transport http --scope user viewport-witness https://qa.honeygate.app/mcp',
    )
    // Keep the page so the click can be read back.
    await page.evaluate(() => addEventListener('click', (e) => e.preventDefault()))
    await page.getByRole('link', { name: 'Run your first check' }).first().click()
    expect(await sent(page)).toEqual([
      ['event', 'pricing_view', { content_type: '/agents', content_id: 'tools' }],
      ['event', 'install_copy', { content_type: '/agents', content_id: 'claude_code' }],
      ['event', 'cta_click', { content_type: '/agents', content_id: 'hero_quickstart' }],
    ])
    await context.close()
  })

  it('selects the command when the clipboard is blocked, and does not count it as a copy', async () => {
    const { page, context } = await open('/quickstart')
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('blocked'))
    })
    await page.getByRole('button', { name: 'Copy' }).first().click()
    await page.getByRole('button', { name: 'Press Ctrl+C or Cmd+C' }).waitFor()
    expect(await page.evaluate(() => String(getSelection()))).toContain('viewport-witness doctor')
    expect((await sent(page)).map((s) => s[1])).not.toContain('command_copy')
    await context.close()
  })

  it('counts the payment step and a copied command on the quickstart, and a click on a sample', async () => {
    const { page, context } = await open('/quickstart', {
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    await page.locator('[data-view="pay_step_view"]').scrollIntoViewIfNeeded()
    await page.waitForFunction(() => (window as unknown as { sent: unknown[] }).sent.length > 0)
    await page.getByRole('button', { name: 'Copy' }).first().click()
    await page.getByRole('button', { name: 'Copied' }).waitFor()
    expect((await sent(page)).map(([, name, item]) => [name, item.content_id])).toEqual([
      ['pay_step_view', await page.locator('[data-view="pay_step_view"]').getAttribute('id')],
      ['command_copy', 'doctor'],
    ])
    await page.goto(`${base}/samples/release-demo/`)
    await page.evaluate(() => addEventListener('click', (e) => e.preventDefault()))
    await page.getByRole('link', { name: 'Run your first check' }).click()
    expect(await sent(page)).toEqual([
      ['event', 'cta_click', { content_type: '/samples/release-demo/', content_id: 'demo_quickstart' }],
    ])
    await context.close()
  })

  it('moves between install tabs with the keyboard and shows one panel', async () => {
    const { page, context } = await open('/agents')
    await page.getByRole('tab', { name: 'Claude Code' }).focus()
    await page.keyboard.press('ArrowRight')
    expect(await page.getByRole('tab', { selected: true }).innerText()).toBe('Codex')
    await page.keyboard.press('End')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Cursor')
    await page.keyboard.press('ArrowRight')
    expect(await page.getByRole('tab', { selected: true }).innerText()).toBe('Claude Code')
    expect(await page.getByRole('tabpanel').count()).toBe(1)
    await context.close()
  })

  it('works without JavaScript: every command is visible and headed', async () => {
    const { page, context } = await open('/agents', { javaScriptEnabled: false })
    for (const name of ['Claude Code', 'Codex', 'Cursor'])
      expect(await page.getByRole('heading', { name, exact: true }).isVisible(), name).toBe(true)
    expect(await page.getByText('codex mcp add viewport-witness').isVisible()).toBe(true)
    expect(await page.getByRole('tab').count()).toBe(0)
    await context.close()
  })
})
