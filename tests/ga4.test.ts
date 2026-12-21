import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GA4_INLINE_SCRIPT,
  GA4_INLINE_SCRIPT_HASH,
  ga4CspSources,
  ga4Tag,
  withGa4,
} from '../src/ga4.js'
import { GA4_MEASUREMENT_ID } from '../src/public.js'
import { deploymentGuide, deploymentGuideHtml } from '../src/deployment-guide.js'
import { servers, makeConfig, startServer } from './helpers/info-server.js'

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

describe('Google Analytics 4 tag', () => {
  it('is inert while the measurement ID is empty', async () => {
    expect(GA4_MEASUREMENT_ID).toBe('')
    expect(ga4Tag()).toBe('')
    expect(ga4CspSources()).toBe('')
    expect(deploymentGuideHtml(deploymentGuide())).not.toContain('<script')
    const { port } = await startServer(makeConfig())
    for (const path of ['/agents', '/samples/example/', '/samples/release-demo/']) {
      const text = await (await fetch(`http://127.0.0.1:${port}${path}`)).text()
      expect(text).not.toContain('googletagmanager')
      expect(text).not.toContain('gtag(')
    }
  })

  it('renders nothing for an invalid ID', () => {
    for (const id of [
      '',
      'UA-12345-1',
      'G-abc1234',
      'G-1',
      'G-TEST"><script>',
      `G-${'A'.repeat(17)}`,
    ])
      expect(ga4Tag(id)).toBe('')
  })

  it('renders async with Consent Mode v2 defaults, no ads and stripped URLs', () => {
    const tag = ga4Tag('G-TEST1234')
    expect(tag).toContain('<script data-ga4-id="G-TEST1234">')
    expect(tag).toContain(
      '<script async src="https://www.googletagmanager.com/gtag/js?id=G-TEST1234"></script>',
    )
    expect(tag).toContain(
      "gtag('consent','default',{analytics_storage:'granted',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'})",
    )
    expect(tag).toMatch(
      /analytics_storage:'denied'[^)]*region:\[[^\]]*'DE'[^\]]*'GB','CH','RE','GP','MQ','GF','YT','MF','AX','GI','JE','GG','IM'\]/,
    )
    expect(tag).toContain('navigator.globalPrivacyControl')
    expect(tag).toContain("has('tracking')")
    expect(tag).toContain("gtag('set','ads_data_redaction',true)")
    expect(tag).toContain('allow_google_signals:false,allow_ad_personalization_signals:false')
    expect(tag).toContain('page_location:location.origin+location.pathname')
    expect(tag).toContain('page_referrer:_r')
    expect(tag).toContain('document.referrer.split(/[?#]/)[0]')
  })

  it('places the tag just before </body>', () => {
    const html = withGa4('<html><body><p>x</p></body></html>', 'G-TEST1234')
    expect(html).toMatch(/<p>x<\/p><script data-ga4-id[\s\S]*<\/script>\n<\/body><\/html>$/)
    expect(withGa4('<html><body></body></html>', '')).toBe('<html><body></body></html>')
  })

  it('keeps the nginx CSP hash in step with the inline bootstrap', () => {
    const digest = createHash('sha256').update(GA4_INLINE_SCRIPT).digest('base64')
    expect(GA4_INLINE_SCRIPT_HASH).toBe(`'sha256-${digest}'`)
    const conf = readFileSync('deploy/nginx/qa.honeygate.app.conf', 'utf8')
    const pageCsp = conf.match(/~\^\/\(\?:quickstart\|agents[^\n]*"([^"]+)";/)?.[1] ?? ''
    expect(pageCsp).toContain(
      `script-src ${GA4_INLINE_SCRIPT_HASH} https://www.googletagmanager.com;`,
    )
    expect(pageCsp).toContain(
      'connect-src https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com;',
    )
    expect(pageCsp).toContain(
      "img-src 'self' https://*.google-analytics.com https://*.googletagmanager.com;",
    )
    expect(pageCsp).not.toContain('unsafe-eval')
    expect(pageCsp).not.toMatch(/script-src[^;]*unsafe-inline/)
    // Machine routes keep the strict policy with no Google sources.
    expect(conf).toContain(`default "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";`)
  })
})
