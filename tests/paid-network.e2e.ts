import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as dns } from 'node:dns'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from 'playwright'
import { runViewportCheck } from '../src/worker/browser.js'
import { browserLaunchOptions } from '../src/worker/launch-browser-options.js'
import { installDemoFixtureTransport } from '../scripts/lib/demo-fixture-transport.mjs'

// The paid request policy must cover the whole browser context, not just the
// first page. Every target here is private or insecure, so the policy refuses
// it before any connection; nothing leaves the machine.
describe('paid browser network policy', () => {
  let browser: Browser
  let dir: string
  let html = ''
  beforeAll(async () => {
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34'])
    vi.spyOn(dns, 'resolve6').mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }))
    // The worker's own launch options, without the sandbox so CI hosts that
    // forbid user namespaces can run it.
    browser = await chromium.launch(browserLaunchOptions(null, false))
    installDemoFixtureTransport(browser, async () => html)
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-paid-network-'))
  })
  afterAll(async () => {
    await browser?.close()
    vi.restoreAllMocks()
    if (dir && path.basename(dir).startsWith('vw-paid-network-'))
      await fs.rm(dir, { recursive: true, force: true })
  })

  const check = async (script: string) => {
    html = `<!doctype html><html lang="en"><head><title>Policy</title></head><body><main><h1>Policy</h1>
      <script>${script}</script></main></body></html>`
    return runViewportCheck(browser, 'desktop', 'https://example.com', dir, randomUUID())
  }
  const blockedOrigins = (result: Awaited<ReturnType<typeof check>>) =>
    result.failedRequests.filter((r) => r.reason.startsWith('scanner_url_policy')).map((r) => r.url)

  it('applies the URL policy to popups the page opens and completes accessibility analysis', async () => {
    const result = await check(
      `window.open('https://10.1.2.3/popup'); window.open('https://10.1.2.4/popup', '_blank', 'noopener')`,
    )
    expect(blockedOrigins(result)).toEqual(expect.arrayContaining(['https://10.1.2.3', 'https://10.1.2.4']))
    expect(result.accessibility.completed).toBe(true)
  })

  it('applies the URL policy to WebSockets', async () => {
    const result = await check(`new WebSocket('wss://127.0.0.1/socket'); new WebSocket('ws://example.com/plain')`)
    expect(blockedOrigins(result)).toEqual(expect.arrayContaining(['wss://127.0.0.1', 'ws://example.com']))
  })

  it('removes WebRTC and blocks service workers', async () => {
    const result = await check(`console.error('rtc:' + typeof RTCPeerConnection + ':' + typeof webkitRTCPeerConnection);
      navigator.serviceWorker?.register('/sw.js').then((reg) => console.error('sw:' + (reg ? 'registered' : 'blocked')), () => console.error('sw:refused'))`)
    expect(result.consoleErrors).toContain('rtc:undefined:undefined')
    expect(result.consoleErrors).toContain('sw:blocked')
  })

  it('leaves no unrouted path through workers or WebTransport', async () => {
    const result = await check(`console.error('unrouted:' + [typeof Worker, typeof SharedWorker, typeof WebTransport].join(','))`)
    expect(result.consoleErrors).toContain('unrouted:undefined,undefined,undefined')
  })

  it('still applies the policy and caps to the first page', async () => {
    const result = await check(`fetch('https://192.168.0.1/x').catch(() => {})`)
    expect(blockedOrigins(result)).toContain('https://192.168.0.1')
  })
})
