import type { BrowserContext, Page } from 'playwright'
import { validatePublicHttpsUrl } from '../ssrf.js'
import { MAX_BROWSER_REQUESTS, MAX_BROWSER_RESPONSE_BYTES } from '../report-coverage.js'
import type { BrowserObservation } from './browser-observation.js'

/** Context options that keep traffic where the request policy can see it. */
export const PAID_CONTEXT_OPTIONS = { serviceWorkers: 'block', acceptDownloads: false } as const

// These open connections that request routing never sees: WebRTC and
// WebTransport directly, and Workers through their own unrouted WebSocket.
function disableUnroutedTransports(): void {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
    'WebTransport', 'Worker', 'SharedWorker'])
    try { delete (globalThis as Record<string, unknown>)[name] } catch { /* non-configurable */ }
}

/**
 * Apply the URL policy and the request and byte caps to every request in the
 * context, not just the first page: subframes, popups and WebSockets included.
 * Returns the live request count for performance evidence.
 */
export async function installPaidNetwork(
  context: BrowserContext, page: Page, observation: BrowserObservation,
): Promise<() => number> {
  let requestCount = 0
  await context.addInitScript(disableUnroutedTransports)
  // The target may open popups; close them without closing Playwright-created
  // internal pages (such as @axe-core/playwright's finishRun blank page).
  const closePopups = (target: Page): void => {
    target.on('popup', (popup) => {
      closePopups(popup)
      void popup.close({ runBeforeUnload: false }).catch(() => undefined)
    })
  }
  closePopups(page)

  // Shared admission for HTTP(S) and WebSocket traffic.
  const admit = async (url: string, policyUrl = url): Promise<boolean> => {
    requestCount++
    if (requestCount > MAX_BROWSER_REQUESTS) {
      observation.blocked('request_limit', url)
      return false
    }
    if (observation.responseBytes > MAX_BROWSER_RESPONSE_BYTES) {
      observation.blocked('response_limit', url)
      return false
    }
    // The complete URL policy: schemes, ports, URL credentials, local names,
    // inline IPs, and DNS-resolved IPs.
    try {
      const urlCheck = await validatePublicHttpsUrl(policyUrl)
      if (!urlCheck.valid) {
        observation.blocked('url_policy', url, urlCheck.reason ?? 'blocked_url')
        return false
      }
    } catch {
      observation.blocked('validation_error', url)
      return false
    }
    return true
  }

  await context.routeWebSocket('**/*', async (socket) => {
    const url = socket.url()
    const parsed = new URL(url)
    // Only secure sockets, checked under the same policy as their https form.
    const policyUrl = parsed.protocol === 'wss:' ? 'https:' + url.slice('wss:'.length) : 'http://invalid.'
    if (!(await admit(url, policyUrl))) {
      await socket.close({ code: 1008, reason: 'blocked' }).catch(() => undefined)
      return
    }
    // Forward frames by hand so they count toward the byte cap.
    const server = socket.connectToServer()
    socket.onMessage((message) => server.send(message))
    server.onMessage((message) => {
      observation.transferred(typeof message === 'string' ? Buffer.byteLength(message) : message.length, page)
      if (observation.responseBytes > MAX_BROWSER_RESPONSE_BYTES) {
        observation.blocked('response_limit', url)
        void socket.close({ code: 1009, reason: 'limit' }).catch(() => undefined)
        return
      }
      socket.send(message)
    })
  })

  await context.route('**/*', async (route) => {
    const request = route.request()
    const reqUrl = request.url()
    if (!(await admit(reqUrl))) {
      await route.abort('blockedbyclient').catch(() => undefined)
      return
    }
    let mainNavigation = false
    try {
      mainNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame()
    } catch {
      // A request without a frame (none expected with service workers blocked).
    }
    if (mainNavigation) {
      let redirect = request.redirectedFrom()
      let depth = 0
      while (redirect) {
        depth++
        redirect = redirect.redirectedFrom()
      }
      if (depth > 5) {
        observation.blocked('redirect_limit', reqUrl)
        await route.abort('blockedbyclient').catch(() => undefined)
        return
      }
    }
    await route.continue()
  })
  return () => requestCount
}
