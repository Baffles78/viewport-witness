import { parse } from 'parse5'
import { attr, elements, textContent } from '../static-html.js'
import { resolvePublicAddresses, validateUrl } from '../ssrf.js'
import { fetchBoundedHtml, requestPinned } from '../web-products.js'

const signatures = {
  'Stripe secret': /\bsk_(?:live|test)_[A-Za-z0-9]{20,}\b/,
  'OpenAI secret': /\bsk-(?:proj-|svcacct-)[A-Za-z0-9_-]{30,}\b/,
  'GitHub access token': /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  'Supabase server secret': /\bsb_secret_[A-Za-z0-9_-]{20,}\b/,
  'Private key': /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
}

export function bundleSignals(source: string): string[] {
  return Object.entries(signatures)
    .filter(([, pattern]) => pattern.test(source))
    .map(([label]) => label)
}

export async function checkOwnedBundles(
  url: URL,
  signal: AbortSignal,
): Promise<{
  scanned: number
  skipped: number
  signals: string[]
}> {
  signal.throwIfAborted()
  const ownedResolver: typeof resolvePublicAddresses = (host) =>
    host === url.hostname
      ? resolvePublicAddresses(host)
      : Promise.resolve({ safe: false, reason: 'owner_origin_required', addresses: [] })
  const html = await fetchBoundedHtml(url.href, signal, { resolver: ownedResolver })
  const scripts = elements(parse(html.html), 'script')
  const signals = new Set<string>()
  let scanned = 0
  let skipped = Math.max(0, scripts.length - 12)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  const resolved = await ownedResolver(url.hostname)
  const address = resolved.safe && resolved.addresses[0]
  if (!address) throw new Error('owner_origin_unavailable')

  for (const script of scripts.slice(0, 12)) {
    try {
      const src = attr(script, 'src')
      let body = textContent(script)
      if (src) {
        const asset = new URL(src, html.finalUrl)
        if (asset.origin !== url.origin || !validateUrl(asset.href).valid || deadline.aborted)
          throw new Error('bundle_not_available')
        const result = await requestPinned(asset, address, deadline, '*/*')
        if (result.status !== 200) throw new Error('bundle_not_available')
        body = result.body.toString('utf8')
      }
      scanned++
      for (const label of bundleSignals(body)) signals.add(label)
    } catch {
      signal.throwIfAborted()
      skipped++
    }
  }
  deadline.throwIfAborted()
  return { scanned, skipped, signals: [...signals] }
}
