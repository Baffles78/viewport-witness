// Observations from extracted HTML text, not normalized offers or rendered prices.
export interface PriceObservation {
  amountText: string
  heading: string | null
  evidence: string
  line: number
}

export interface PriceEvidence {
  version: 1
  observations: PriceObservation[]
  truncated: boolean
  limitations: string[]
}

export function collectPriceEvidence(markdown: string): PriceEvidence {
  const observations: PriceObservation[] = []
  const lines = markdown.split('\n')
  let heading: string | null = null
  let previous = ''
  let truncated = markdown.includes('[Output truncated by maxOutputTokens]')
  for (const [index, line] of lines.entries()) {
    const text = line.trim()
    if (/^#{1,6}\s/.test(text)) heading = text.slice(text.indexOf(' ') + 1).slice(0, 200)
    if (text.length > 500) {
      truncated = true
      previous = ''
      continue
    }
    // Exclude Markdown link destinations: a URL containing "$19" is not price evidence.
    const readable = text.replace(/\]\([^)]*\)/g, ']')
    const prices = readable.matchAll(
      /(?:[$€£]\s?\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbB]\b)?|\b(?:USD|EUR|GBP|USDC)\s+\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbB]\b)?|\b\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbB]\b)?\s+(?:USD|EUR|GBP|USDC)\b)/g,
    )
    for (const match of prices) {
      if (observations.length >= 100) {
        truncated = true
        break
      }
      observations.push({
        amountText: match[0],
        heading,
        evidence: [previous, text].filter(Boolean).join('\n').slice(0, 1000),
        line: index + 1,
      })
    }
    if (text) previous = text.slice(0, 500)
  }
  return {
    version: 1,
    observations,
    truncated,
    limitations: [
      'Fetched HTML only; JavaScript-only content and CSS visibility are not measured.',
      'Amounts are text observations, not verified plan associations, currencies, billing periods or purchasable offers.',
      'No observations does not establish that the page has no prices. Free and contact-sales offers may be omitted.',
      'At most 100 observations; evidence and headings are bounded excerpts from the extracted Markdown.',
      'Recognizes $, euro and pound symbols and USD, EUR, GBP, USDC codes only; symbols are not currency identification.',
    ],
  }
}

export function comparePriceEvidence(before: PriceEvidence, after: PriceEvidence) {
  const key = (item: PriceObservation): string =>
    JSON.stringify([item.amountText, item.heading, item.evidence])
  const difference = (left: PriceObservation[], right: PriceObservation[]) => {
    const counts = new Map<string, number>()
    for (const item of right) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
    return left.filter((item) => {
      const count = counts.get(key(item)) ?? 0
      if (!count) return true
      counts.set(key(item), count - 1)
      return false
    })
  }
  return {
    status: before.truncated || after.truncated ? 'INCOMPLETE' : 'OBSERVED_TEXT_ONLY',
    added: difference(after.observations, before.observations),
    removed: difference(before.observations, after.observations),
    limitations: [
      'Added and removed text evidence does not prove a commercial price change.',
      'Changed labels or surrounding text can appear as removal and addition; missing content is not a confirmed removal.',
    ],
  }
}
