import { createHmac } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it, vi } from 'vitest'
import { createApp } from '../src/api/index.js'
import { config } from '../src/config.js'
import { JobStore } from '../src/db.js'
import { LaunchRuntime } from '../src/launch-check/runtime.js'
import { LaunchStripe } from '../src/launch-check/stripe.js'
import { WorkerRunner } from '../src/worker/runner.js'

const liveConfigFixture = vi.hoisted(() => ({ provisioned: false, enabled: false }))
vi.mock('../src/launch-check/live-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/launch-check/live-config.js')>()
  return {
    ...actual,
    liveSalesOpen: () => liveConfigFixture.enabled,
    readLiveStripeConfig: () => liveConfigFixture.provisioned ? {
      livemode: true, origin: 'https://qa.honeygate.app', secret: ['rk', 'live', 'synthetic'].join('_'),
      signingSecret: 'fixture-live-signing', prices: { single: 'price_single', pack: 'price_pack' },
    } : null,
  }
})

const fixtureUrl = 'https://launch-fixture.example.com/'
const fixture = `<!doctype html><html lang="en"><head><title>Launch fixture</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main style="background:#e7eae8;padding:24px"><h1>Field notes</h1><p>A local test fixture for Viewport Witness.</p><button></button></main><iframe title="External fixture" src="https://embed.example.com/"></iframe><script>fetch('/telemetry',{method:'POST',body:'fixture'}).catch(()=>{});</script>` +
  Array.from({ length: 24 }, (_, index) => `<img alt="" src="/tile/${index}">`).join('') + '</body></html>'
const signing = 'whsec_fixture_for_launch_checkout'

vi.mock('../src/launch-check/ownership.js', async (importOriginal) => {
  const source = await importOriginal<typeof import('../src/launch-check/ownership.js')>()
  return {
    ...source,
    verifyOwnership: async (url: string, token: string): Promise<boolean> =>
      url === fixtureUrl && token.startsWith('vw-launch=') && sourceTestControl.allowed,
    verifyLaunchPage: async (url: string) => url === fixtureUrl,
  }
})
const sourceTestControl = { allowed: false, blockRequiredAsset: false }

vi.mock('../src/ssrf.js', async (importOriginal) => {
  const source = await importOriginal<typeof import('../src/ssrf.js')>()
  return {
    ...source,
    resolvePublicAddresses: async (host: string) => host === 'launch-fixture.example.com'
      ? { safe: true, addresses: [{ address: '93.184.215.14', family: 4 }] }
      : { safe: false, addresses: [], reason: 'fixture_only' },
  }
})

vi.mock('../src/web-products.js', async (importOriginal) => {
  const source = await importOriginal<typeof import('../src/web-products.js')>()
  const headers = () => new Headers({ 'content-type': 'text/html', 'x-content-type-options': 'nosniff' })
  return {
    ...source,
    requestPinned: async (url: URL) => {
      if (url.pathname.startsWith('/tile/')) {
        if (url.pathname === '/tile/0' && sourceTestControl.blockRequiredAsset)
          throw new Error('simulated resource failure')
        await new Promise((resolve) => setTimeout(resolve, 40))
        return { status: 200, url: url.href, headers: new Headers({ 'content-type': 'image/gif' }),
          body: Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64') }
      }
      return { status: url.href === fixtureUrl ? 200 : 404, url: url.href,
        headers: headers(), body: Buffer.from(fixture) }
    },
    fetchBoundedHtml: async (url: string) => {
      if (url !== fixtureUrl) throw new Error('non_fixture_only')
      return { finalUrl: url, html: fixture, inputBytes: Buffer.byteLength(fixture),
        contentType: 'text/html', redirects: 0, headers: headers(), fetchedAt: new Date().toISOString() }
    },
  }
})

async function screenshot(page: Page, name: string): Promise<void> {
  const folder = process.env['VW_LAUNCH_SCREENSHOT_DIR']
  if (!folder) return
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: path.resolve(folder, name), fullPage: true })
}

it('runs free and paid Launch Check through HTTP, isolated Chromium and the payment webhook', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'vw-launch-browser-'))
  const store = new JobStore(':memory:')
  store.init()
  const cfg = {
    ...config, NODE_ENV: 'test' as const, DATA_DIR: scratch, LAUNCH_CHECK_ENABLED: true,
    LAUNCH_CHECK_ORIGIN: 'http://127.0.0.1:3000', LAUNCH_CHECK_STRIPE_KEY: 'sk_test_fixture',
    LAUNCH_CHECK_STRIPE_SIGNING_SECRET: signing, LAUNCH_CHECK_STRIPE_SINGLE_PRICE: 'price_single',
    LAUNCH_CHECK_STRIPE_PACK_PRICE: 'price_pack', PAYMENT_MODE: 'test' as const,
  }
  const payment = vi.spyOn(LaunchStripe.prototype, 'checkout')
    .mockImplementation(async (_order, admit) => await admit('price_pack')
      ? { id: 'cs_test_fixture', url: 'https://checkout.stripe.com/c/pay/fixture' } : null)
  const refund = vi.spyOn(LaunchStripe.prototype, 'refund')
    .mockResolvedValue({ id: 're_test_fixture', status: 'succeeded', failed: false })
  const runtime = await LaunchRuntime.start(cfg)
  expect(runtime).toBeTruthy()
  const server = createServer(createApp(store, { isHealthy: () => true } as WorkerRunner, cfg, null, runtime))
  const browser = await chromium.launch()
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('fixture bind failed')
    const base = 'http://127.0.0.1:' + address.port
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(base + '/launch-check')
    await page.locator('#url').fill(fixtureUrl)
    await page.getByRole('button', { name: 'Run free check' }).click()
    expect(await page.getByRole('heading', { name: 'Free quick score' }).count()).toBe(1)
    await screenshot(page, 'launch-check-free.png')

    await page.locator('#order-url').fill(fixtureUrl)
    await page.getByRole('button', { name: 'Verify site for three scans' }).click()
    const order = page.url()
    expect(await page.getByText('_viewport-witness.launch-fixture.example.com').count()).toBe(1)
    expect((await page.request.post(order + '/scans', { form: { key: 'unused' } })).status()).toBe(409)
    expect((await page.request.post(order + '/checkout')).status()).toBe(422)
    expect(payment).not.toHaveBeenCalled()
    sourceTestControl.allowed = true
    const checkout = await page.request.post(order + '/checkout', { maxRedirects: 0 })
    expect(checkout.status()).toBe(303)

    const data = JSON.stringify({
      id: 'evt_fixture', livemode: false, type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_fixture', mode: 'payment', status: 'complete', livemode: false,
        payment_intent: 'pi_fixture', payment_status: 'paid', currency: 'usd', amount_total: 3900,
        amount_subtotal: 3900, client_reference_id: order.split('/').at(-1),
        metadata: { product: 'viewport-witness-launch-check' } } },
    })
    const ts = Math.floor(Date.now() / 1000)
    const sig = createHmac('sha256', signing).update(ts + '.').update(data).digest('hex')
    const hook = base + '/launch-check/stripe/webhook'
    expect((await page.request.post(hook, { data, headers: { 'content-type': 'application/json' } })).status()).toBe(400)
    expect((await page.request.post(hook, {
      data, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${ts},v1=${sig}` },
    })).status()).toBe(200)

    await page.reload()
    sourceTestControl.blockRequiredAsset = true
    await page.getByRole('button', { name: 'Run full scan' }).click()
    const orderId = order.split('/').at(-1)!
    await expect.poll(async () => {
      const failed = runtime?.orders.list(orderId).find(({ state }) => state === 'failed')
      return !!failed && !runtime?.jobStore.getJob(failed.id)
    }, { timeout: 55_000, interval: 900 }).toBe(true)
    await page.reload()
    expect(await page.getByText('3 available out of 3.').count()).toBe(1)
    sourceTestControl.blockRequiredAsset = false
    await page.getByRole('button', { name: 'Run another scan' }).click()
    await expect.poll(async () => {
      await page.reload()
      return page.getByRole('link', { name: 'View report' }).count()
    }, { timeout: 55_000, interval: 900 }).toBe(1)
    await page.getByRole('link', { name: 'View report' }).click()
    expect(await page.getByRole('img').count()).toBe(3)
    expect(await page.locator('img').evaluateAll((images: HTMLImageElement[]) =>
      images.map((image) => image.naturalWidth))).toEqual([375, 812, 1440])
    expect(await page.locator('textarea').inputValue()).toContain('button-name')
    expect(await page.getByText('Third-party embedded pages: 1').count()).toBe(3)
    expect(await page.getByText('Background requests that could change data: 1').count()).toBe(3)
    const unauthorized = await (await browser.newContext()).request.get(page.url())
    expect(unauthorized.status()).toBe(404)
    await screenshot(page, 'launch-check-paid.png')

    await page.getByRole('link', { name: 'Back to your scans' }).click()
    await page.getByRole('button', { name: 'Run another scan' }).click()
    const summary = JSON.stringify(store.growthSummary())
    for (const event of ['launch_free_scan', 'launch_paywall_view', 'launch_checkout_start', 'launch_paid', 'launch_report_view', 'launch_rescan'])
      expect(summary).toContain(event)
    await expect.poll(async () => {
      await page.reload()
      return page.getByRole('link', { name: 'View report' }).count()
    }, { timeout: 55_000, interval: 900 }).toBe(2)
    await page.getByRole('button', { name: 'Refund unused scans' }).click()
    await expect.poll(async () => {
      await page.reload()
      return page.getByText('Your unused credits were refunded.').count()
    }).toBe(1)
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ amount: 1300 }))
  } finally {
    await browser.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await runtime?.stop()
    store.close()
    await rm(scratch, { recursive: true, force: true })
    payment.mockRestore()
    refund.mockRestore()
  }
}, 90_000)

it('leaves production closed by default and routes the pilot waitlist after staged activation', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'vw-launch-pilot-browser-'))
  const store = new JobStore(':memory:')
  store.init()
  const cfg = { ...config, NODE_ENV: 'production' as const, DATA_DIR: scratch, LAUNCH_CHECK_ENABLED: true }
  expect(await LaunchRuntime.start(cfg)).toBeNull()
  liveConfigFixture.provisioned = true
  const ledger = path.join(scratch, 'launch-check-live', 'orders.db')
  await mkdir(path.dirname(ledger))
  await writeFile(ledger, 'corrupt ledger fixture')
  expect(await LaunchRuntime.start(cfg)).toBeNull()
  await rm(ledger)
  const runtime = await LaunchRuntime.start(cfg)
  expect(runtime).toBeTruthy()
  const server = createServer(createApp(store, { isHealthy: () => true } as WorkerRunner, cfg, null, runtime))
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string' || !runtime?.orders.pilot) throw new Error('fixture bind failed')
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
    const recover = vi.spyOn(WorkerRunner.prototype, 'recoverQueuedJobs').mockReturnValue(0)
    const browserHealth = vi.spyOn(WorkerRunner.prototype, 'isHealthy').mockReturnValue(false)
    const alert = vi.spyOn(console, 'error').mockImplementation(() => {})
    const incident = '[launch-check] error: owner browser unavailable; queued scans expire and restore credits'
    const sweep = async () => {
      runtime.sweep()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    try {
      await sweep()
      expect(recover).toHaveBeenCalledTimes(1)
      expect(alert).not.toHaveBeenCalled()
      clock.mockReturnValue(22_000)
      await sweep()
      expect(alert).toHaveBeenCalledExactlyOnceWith(incident)
      browserHealth.mockReturnValue(true)
      await sweep()
      browserHealth.mockReturnValue(false)
      await sweep()
      expect(alert).toHaveBeenCalledTimes(2)
      expect(alert).toHaveBeenLastCalledWith(incident)
    } finally {
      alert.mockRestore()
      browserHealth.mockRestore()
      recover.mockRestore()
      clock.mockRestore()
    }
    const root = 'http://127.0.0.1:' + address.port + '/launch-check'
    const order = () => fetch(root + '/orders', {
      method: 'POST', body: new URLSearchParams({ url: fixtureUrl, plan: 'single' }), redirect: 'manual',
    })
    expect(await (await fetch(root)).text()).toContain('Card checkout is closed.')
    expect((await order()).status).toBe(409)
    expect((await fetch(root + '/stripe/webhook', {
      method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
    })).status).toBe(400)

    liveConfigFixture.enabled = true
    expect(await (await fetch(root)).text()).toContain('Verify site for three scans')
    expect((await order()).status).toBe(303)
    for (let index = 0; index < 20; index++) {
      const id = runtime.orders.create(fixtureUrl, 'single')!.id
      expect(runtime.orders.admitCheckout(runtime.orders.get(id)!, 24, 'price_single')).toBe(true)
      expect(runtime.orders.grant(id, 'cs_live_fixture' + index, 'pi_fixture' + index, 1900)).toBe(true)
    }
    const html = await (await fetch(root)).text()
    expect(html).toContain('Sold out')
    expect(html).not.toContain('Verify site for one scan')
    expect((await order()).status).toBe(409)
    const joined = await fetch(root + '/waitlist', {
      method: 'POST', body: new URLSearchParams({ email: 'pilot@example.com' }),
    })
    expect(joined.status).toBe(200)
    expect(await joined.text()).toContain('You’re on the list.')
    liveConfigFixture.enabled = false
    expect((await order()).status).toBe(409)
  } finally {
    liveConfigFixture.enabled = false
    liveConfigFixture.provisioned = false
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await runtime?.stop()
    store.close()
    await rm(scratch, { force: true, recursive: true })
  }
}, 35_000)
