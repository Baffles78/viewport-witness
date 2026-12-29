import { readFileSync } from 'node:fs'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { legalHtml } from '../src/legal-page.js'

it('preserves both documents at narrow widths under the default policy', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const csp = readFileSync('deploy/nginx/qa.honeygate.app.conf', 'utf8').match(
      /^ +default "([^"]+)";/m,
    )![1]!
    for (const name of ['PRIVACY', 'TERMS']) {
      const source = readFileSync('docs/' + name + '.md', 'utf8')
      const expected = source
        .replace(/^(?:#{1,2} |- )/gm, '')
        .replace(/\*\*|`/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      for (const width of [320, 375, 390]) {
        const page = await browser.newPage({ isMobile: true, viewport: { width, height: 812 } })
        await page.route('**/*', (route) =>
          route.fulfill({
            contentType: 'text/html',
            headers: { 'Content-Security-Policy': csp },
            body: legalHtml(source),
          }),
        )
        await page.goto('https://fixture.invalid/' + name)
        expect(
          await page
            .locator('main')
            .innerText()
            .then((t) => t.replace(/\s+/g, ' ').trim()),
        ).toBe(expected)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
})
