import { expect, it } from 'vitest'
import { chromium } from 'playwright'
import { observeCaptureReadiness } from '../src/worker/capture-readiness.js'
import { VIEWPORTS } from '../src/types.js'

const home = 'http://127.0.0.1:40861/tasks'
const pages = new Map([
  ['/tasks', '<main hidden><a href="/guide">Guide</a><a href="/wrong">Wrong link</a><a href="/blocked">Blocked link</a><form method="get" action="/results"><select name="state"><option>OPEN</option></select><button>Apply</button></form><form action="/tasks"><button>No-op filter</button></form></main><script>setTimeout(() => document.querySelector("main").hidden = false, 200)</script>'],
  ['/guide', '<main>Expected guide instructions</main>'],
  ['/wrong', '<main>Unrelated content</main>'],
  ['/results?state=OPEN', '<main><h1>Open tasks</h1><p>No matches</p></main>'],
])

it('checks readiness and follows public links and GET filters only inside an isolated fixture', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const viewport of Object.values(VIEWPORTS)) {
      const page = await browser.newPage({ viewport })
      try {
        await page.route('**/*', (route) => {
          const url = new URL(route.request().url())
          const body = url.origin === new URL(home).origin && route.request().method() === 'GET'
            ? pages.get(url.pathname + url.search)
            : undefined
          return body ? route.fulfill({ body, contentType: 'text/html' }) : route.abort()
        })
        const load = async () => {
          await page.goto(home)
          expect(await observeCaptureReadiness(page, 'main', true)).toBe('ready')
        }
        await load()
        await page.getByRole('link', { name: 'Guide', exact: true }).click()
        expect(new URL(page.url()).pathname).toBe('/guide')
        expect(await page.locator('main').textContent()).toBe('Expected guide instructions')
        await load()
        await page.getByRole('button', { name: 'Apply', exact: true }).click()
        expect(new URL(page.url()).searchParams.get('state')).toBe('OPEN')
        expect(await page.locator('h1').textContent()).toBe('Open tasks')
        expect(await page.locator('.card').count()).toBe(0)
        await load()
        await page.getByRole('button', { name: 'No-op filter' }).click()
        expect(new URL(page.url()).pathname).toBe('/tasks')
        await load()
        await page.getByRole('link', { name: 'Wrong link' }).click()
        expect(new URL(page.url()).pathname).not.toBe('/guide')
        expect(await page.locator('main').textContent()).not.toBe('Expected guide instructions')
        await load()
        const blocked = page.waitForEvent('requestfailed')
        await page.getByRole('link', { name: 'Blocked link' }).click().catch(() => undefined)
        expect(new URL((await blocked).url()).pathname).toBe('/blocked')
        expect(await observeCaptureReadiness(page, 'main', false)).toBe('page_unavailable')
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
}, 30_000)
