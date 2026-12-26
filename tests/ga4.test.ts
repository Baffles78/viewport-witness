import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GA4_INLINE_SCRIPT,
  GA4_INLINE_SCRIPT_HASH,
  ga4Tag,
  withGa4,
} from '../src/ga4.js'
import { GA4_MEASUREMENT_ID } from '../src/public.js'
import { deploymentGuide, deploymentGuideHtml } from '../src/deployment-guide.js'
import { servers, getWithHost, makeConfig, startServer } from './helpers/info-server.js'

// These tests cover the inert state, so they pin an empty ID whatever src/public.ts holds.
vi.mock('../src/public.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/public.js')>()),
  GA4_MEASUREMENT_ID: '',
}))

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

describe('Google Analytics 4 tag', () => {
  it('is inert when the measurement ID is empty', async () => {
    expect(GA4_MEASUREMENT_ID).toBe('')
    expect(ga4Tag()).toBe('')
    expect(deploymentGuideHtml(deploymentGuide()).replace('<script src="/assets/site.js" defer></script>', '')).not.toContain('<script')
    const { port } = await startServer(makeConfig())
    for (const path of ['/agents', '/research/starter-templates', '/samples/example/', '/samples/release-demo/']) {
      const { text } = await getWithHost(port, path, 'qa.honeygate.app')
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

  it('strips page URLs and reduces same-site referrers to the origin', () => {
    const run = (href: string, referrer: string, gpc = false) => {
      const url = new URL(href)
      const ctx: { dataLayer: unknown[][] } & Record<string, unknown> = {
        dataLayer: [],
        URLSearchParams,
        Date,
        navigator: { globalPrivacyControl: gpc },
        location: { origin: url.origin, pathname: url.pathname, search: url.search },
        document: { referrer, currentScript: { dataset: { ga4Id: 'G-TEST1234' } } },
      }
      ctx.window = ctx
      runInNewContext(GA4_INLINE_SCRIPT, ctx)
      const calls = ctx.dataLayer.map((args) => Array.from(args as ArrayLike<unknown>))
      const config = calls.find((c) => c[0] === 'config')?.[2] as Record<string, string>
      const optedOut = calls.some((c) => c[0] === 'consent' && c[1] === 'update')
      return { config, optedOut }
    }
    const page = 'https://qa.honeygate.app/agents?tracking=off&email=a@b.c#frag'
    const sameSite = run(page, 'https://qa.honeygate.app/samples/example/?job=secret#x')
    expect(sameSite.config.page_location).toBe('https://qa.honeygate.app/agents')
    expect(sameSite.config.page_referrer).toBe('https://qa.honeygate.app/')
    expect(sameSite.optedOut).toBe(true)
    expect(run(page, 'https://qa.honeygate.app').config.page_referrer).toBe(
      'https://qa.honeygate.app/',
    )
    expect(
      run('https://qa.honeygate.app/agents', 'https://qa.honeygate.app.evil.example/p?q=1').config
        .page_referrer,
    ).toBe('https://qa.honeygate.app.evil.example/p')
    const external = run('https://qa.honeygate.app/agents', 'https://example.com/post?utm=x#y')
    expect(external.config.page_referrer).toBe('https://example.com/post')
    expect(external.optedOut).toBe(false)
    expect(run('https://qa.honeygate.app/agents', '', true).optedOut).toBe(true)
    expect(run('https://qa.honeygate.app/agents', '').config.page_referrer).toBe('')
  })

  it('marks automated browsers and ?apex_internal visitors as internal traffic', () => {
    const run = (search: string, webdriver: boolean, stored: string | null = null) => {
      const store = new Map<string, string>()
      if (stored !== null) store.set('apex_internal', stored)
      const ctx: { dataLayer: unknown[][] } & Record<string, unknown> = {
        dataLayer: [],
        URLSearchParams,
        Date,
        navigator: { webdriver },
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
        location: { origin: 'https://qa.honeygate.app', pathname: '/agents', search },
        document: { referrer: '', currentScript: { dataset: { ga4Id: 'G-TEST1234' } } },
      }
      ctx.window = ctx
      runInNewContext(GA4_INLINE_SCRIPT, ctx)
      const calls = ctx.dataLayer.map((args) => Array.from(args as ArrayLike<unknown>))
      const setAt = calls.findIndex(
        (c) => c[0] === 'set' && (c[1] as { traffic_type?: string })?.traffic_type === 'internal',
      )
      const jsAt = calls.findIndex((c) => c[0] === 'js')
      return {
        internal: setAt >= 0 && setAt < jsAt,
        stored: store.get('apex_internal') ?? null,
      }
    }
    expect(run('', false)).toEqual({ internal: false, stored: null })
    expect(run('', true)).toEqual({ internal: true, stored: null })
    expect(run('?apex_internal=1', false)).toEqual({ internal: true, stored: '1' })
    expect(run('', false, '1')).toEqual({ internal: true, stored: '1' })
    expect(run('?apex_internal=0', false, '1')).toEqual({ internal: false, stored: null })
    expect(run('?apex_internal=yes', false)).toEqual({ internal: false, stored: null })
    // Blocked storage still marks automated browsers and never breaks the tag.
    const blocked = { dataLayer: [] as unknown[][] } as { dataLayer: unknown[][] } & Record<
      string,
      unknown
    >
    Object.assign(blocked, {
      URLSearchParams,
      Date,
      navigator: { webdriver: true },
      location: {
        origin: 'https://qa.honeygate.app',
        pathname: '/agents',
        search: '?apex_internal=1',
      },
      document: { referrer: '', currentScript: { dataset: { ga4Id: 'G-TEST1234' } } },
    })
    Object.defineProperty(blocked, 'localStorage', {
      get() {
        throw new Error('SecurityError')
      },
    })
    blocked.window = blocked
    runInNewContext(GA4_INLINE_SCRIPT, blocked)
    const calls = blocked.dataLayer.map((args) => Array.from(args as ArrayLike<unknown>))
    expect(
      calls.some(
        (c) => c[0] === 'set' && (c[1] as { traffic_type?: string })?.traffic_type === 'internal',
      ),
    ).toBe(true)
    expect(calls.some((c) => c[0] === 'config')).toBe(true)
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
    // At most one extra hash: the previous bootstrap, kept for the rollback build.
    expect(pageCsp).toContain(`script-src 'self' ${GA4_INLINE_SCRIPT_HASH} `)
    expect(pageCsp).toMatch(
      /script-src 'self' '[^']+'(?: 'sha256-[A-Za-z0-9+/]+=*')? https:\/\/\*\.googletagmanager\.com https:\/\/static\.cloudflareinsights\.com;/,
    )
    expect(pageCsp).toContain(
      "connect-src 'self' https://cloudflareinsights.com https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com;",
    )
    expect(pageCsp).toContain(
      "img-src 'self' https://*.google-analytics.com https://*.googletagmanager.com;",
    )
    expect(pageCsp).toContain("font-src 'self';")
    expect(pageCsp).not.toContain('unsafe-eval')
    expect(pageCsp).not.toMatch(/script-src[^;]*unsafe-inline/)
    // Machine routes keep the strict policy with no Google sources.
    expect(conf).toContain(`default "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";`)
  })

  it('gives the GA4 page policy only to the four existing HTML pages', () => {
    const conf = readFileSync('deploy/nginx/qa.honeygate.app.conf', 'utf8').replace(/\r\n/g, '\n')
    const map = conf.match(/map \$uri \$viewport_witness_csp \{\n([\s\S]*?)\n\}/)?.[1] ?? ''
    const rules = map.split('\n').filter(Boolean)
    expect(rules).toHaveLength(3)
    const launch = new RegExp(rules[1]!.match(/^\s*~\*(\S+)\s/)![1]!, 'i')
    for (const path of ['/launch-check', '/launch-check/terms', '/Launch-Check/orders/screenshot'])
      expect(launch.test(path), path).toBe(true)
    expect(launch.test('/launch-check-other')).toBe(false)
    expect(rules[1]).toContain("img-src 'self'")
    expect(rules[1]).toContain("form-action 'self' https://checkout.stripe.com")
    expect(rules[1]).not.toContain('script-src')
    const pages = new RegExp(rules[0]!.match(/^\s*~(\S+)\s/)![1]!)
    const html = ['/agents', '/quickstart', '/research/starter-templates', '/samples/example/', '/samples/release-demo/']
    for (const path of html) expect(pages.test(path), path).toBe(true)
    const strict = [
      '/',
      '/mcp',
      '/llms.txt',
      '/skill.md',
      '/openapi.json',
      '/privacy',
      '/terms',
      '/v1/checks',
      '/.well-known/x402',
      '/assets/site.js',
      '/samples/release-brief/',
      '/samples/example/report.json',
      '/samples/release-demo/proof.json',
      '/agents/x',
    ]
    for (const path of strict) {
      expect(pages.test(path), path).toBe(false)
      expect(launch.test(path), path).toBe(false)
    }
  })
})
