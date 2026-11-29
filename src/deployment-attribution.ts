export const ACQUISITION_SOURCES = [
  'unknown',
  'glama',
  'x402-list',
  'agent402',
  'bazaar',
  'github',
  'mcp-registry',
  'gold-402',
] as const
export type AcquisitionSource = (typeof ACQUISITION_SOURCES)[number]
export type AcquisitionEvidence = 'observed_referrer' | 'declared' | 'unknown'

/** Classifications only. Never return or retain a raw referrer, path or query. */
export function acquisitionSource(
  referrer: unknown,
  declared: unknown,
): { source: AcquisitionSource; evidence: AcquisitionEvidence } {
  const hosts: Record<string, AcquisitionSource> = {
    'glama.ai': 'glama',
    'x402-list.com': 'x402-list',
    'agent402.tools': 'agent402',
    'github.com': 'github',
    'registry.modelcontextprotocol.io': 'mcp-registry',
    '24klabs.ai': 'gold-402',
  }
  if (typeof referrer === 'string' && referrer.length <= 4096) {
    try {
      const url = new URL(referrer)
      const source =
        url.protocol === 'https:' && !url.port && !url.username && !url.password
          ? hosts[url.hostname.replace(/^www\./, '')]
          : undefined
      if (source) return { source, evidence: 'observed_referrer' }
    } catch {
      /* Untrusted or absent referrer. */
    }
  }
  if (
    typeof declared === 'string' &&
    declared !== 'unknown' &&
    ACQUISITION_SOURCES.includes(declared as AcquisitionSource)
  )
    return { source: declared as AcquisitionSource, evidence: 'declared' }
  return { source: 'unknown', evidence: 'unknown' }
}
