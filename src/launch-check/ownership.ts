import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import { fetchBoundedHtml } from '../web-products.js'
import { validateUrl, resolvePublicAddresses } from '../ssrf.js'

export function launchTarget(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048 || !validateUrl(raw).valid) return null
  const url = new URL(raw)
  url.hostname = url.hostname.replace(/\.$/, '')
  url.hash = ''
  if (!validateUrl(url.href).valid || isIP(url.hostname.replace(/^\[|\]$/g, ''))) return null
  return url
}

export const orderSecret = (): string => randomBytes(32).toString('base64url')
export const ownershipToken = (): string => 'vw-launch=' + randomBytes(24).toString('base64url')
export const ownershipName = (url: string): string => '_viewport-witness.' + new URL(url).hostname

export async function verifyOwnership(url: string, challenge: string): Promise<boolean> {
  const resolver = new Resolver({ timeout: 1500, tries: 1 })
  const timeout = setTimeout(() => resolver.cancel(), 2500)
  try {
    const records = await resolver.resolveTxt(ownershipName(url))
    if (!records.some((chunks) => chunks.join('') === challenge)) return false
    return (await resolvePublicAddresses(new URL(url).hostname)).safe
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
}

export async function verifyLaunchPage(url: string): Promise<boolean> {
  const owner = new URL(url).hostname
  try {
    const page = await fetchBoundedHtml(url, AbortSignal.timeout(6_000), {
      resolver: (host) => host === owner ? resolvePublicAddresses(host)
        : Promise.resolve({ safe: false, reason: 'owner_origin_required', addresses: [] }),
    })
    return page.redirects === 0
  } catch {
    return false
  }
}
