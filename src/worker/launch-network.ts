import type { BrowserContext, Page } from 'playwright'
import { resolvePublicAddresses, validateUrl } from '../ssrf.js'
import { requestPinned } from '../web-products.js'
import { MAX_BROWSER_REQUESTS, MAX_BROWSER_RESPONSE_BYTES, type PassiveOmission, type ScanRestriction } from '../report-coverage.js'
import type { BrowserObservation } from './browser-observation.js'

/** Serve bounded, pinned public GET responses to the owner-report browser. */
export async function installLaunchNetwork(
  context: BrowserContext, page: Page, origin: string, observations: BrowserObservation,
  signal?: AbortSignal,
): Promise<void> {
  let count = 0
  let bytes = 0
  let pending = 0
  const waiters: Array<() => void> = []
  await context.routeWebSocket('**/*', async (socket) => {
    observations.omit('websocket')
    await socket.close()
  })
  await context.route('**/*', async (route) => {
    const request = route.request()
    const target = new URL(request.url())
    const block = async (reason: ScanRestriction): Promise<void> => {
      observations.blocked(reason, target.origin)
      await route.abort('blockedbyclient').catch(() => undefined)
    }
    if (++count > MAX_BROWSER_REQUESTS || bytes >= MAX_BROWSER_RESPONSE_BYTES)
      return block('request_limit')
    if (!validateUrl(target.href).valid) return block('url_policy')
    const omit = async (reason: PassiveOmission): Promise<void> => {
      observations.omit(reason)
      await route.abort('blockedbyclient').catch(() => undefined)
    }
    if (request.method() !== 'GET') return omit('non_get_request')
    // The test browser reads only resources loaded in the owner page's frame tree.
    try {
      const frame = request.frame()
      if (frame.page() !== page) return await block('url_policy')
      if (request.isNavigationRequest() && target.origin !== origin)
        return await (frame === page.mainFrame() ? block('url_policy') : omit('third_party_frame'))
    } catch {
      return block('url_policy')
    }

    if (pending < 8) pending++
    else await new Promise<void>((resolve) => waiters.push(resolve))
    try {
      if (signal?.aborted || bytes >= MAX_BROWSER_RESPONSE_BYTES)
        return await block('response_limit')
      const timeout = AbortSignal.timeout(5_000)
      const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout
      const addresses = await resolvePublicAddresses(target.hostname)
      const pinned = addresses.safe && addresses.addresses[0]
      if (!pinned || deadline.aborted) return await block('url_policy')
      const result = await requestPinned(target, pinned, deadline, '*/*')
      if (result.status >= 300 && result.status < 400) return await block('redirect_limit')
      bytes += result.body.length
      if (bytes > MAX_BROWSER_RESPONSE_BYTES) return await block('response_limit')
      const headers: Record<string, string> = {}
      result.headers.forEach((value, name) => { headers[name] = value })
      for (const name of ['content-encoding','content-length','set-cookie','transfer-encoding','connection'])
        delete headers[name]
      await route.fulfill({ status: result.status, headers, body: result.body })
    } catch {
      await block('validation_error')
    } finally {
      const next = waiters.shift()
      if (next) next()
      else pending--
    }
  })
}
