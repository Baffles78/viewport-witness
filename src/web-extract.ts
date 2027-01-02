import { createHash } from 'node:crypto'
import { parse, serialize } from 'parse5'
import { attr, elements, hidden, hiddenAncestor, replace } from './static-html.js'
import TurndownService from 'turndown'
import type { ExtractReport, PaymentMode } from './types.js'
import type { BoundedHtml } from './web-products.js'
import { collectPriceEvidence } from './price-evidence.js'

// extract_page product: fetched HTML to deterministic Markdown.
export function htmlToMarkdown(
  html: string,
  maxOutputTokens: number,
): { markdown: string; warnings: string[] } {
  const warnings: string[] = []
  const document = parse(html)
  const chrome = new Set([
    'script',
    'style',
    'noscript',
    'svg',
    'canvas',
    'template',
    'nav',
    'footer',
    'aside',
  ])
  for (const element of elements(document)) {
    if (chrome.has(element.tagName.toLowerCase())) replace(element, [])
  }
  const main = elements(document, 'main')[0]
  const article = elements(document, 'article')[0]
  const selected = main ?? article ?? elements(document, 'body')[0]
  if (!main && !article) {
    warnings.push('No main or article element was found; the document body was used.')
  }

  // Some pages wrap a linked content label in a button. Keep the label and
  // leave ordinary controls for Turndown to remove.
  for (const button of selected ? elements(selected, 'button') : []) {
    const type = attr(button, 'type')?.toLowerCase()
    if (type === 'submit' || type === 'reset' || hiddenAncestor(button)) continue
    for (const element of elements(button)) {
      if (hidden(element)) replace(element, [])
    }
    const links = elements(button, 'a').filter((link) => attr(link, 'href') !== undefined)
    if (links.length !== 1) continue
    const link = links[0]!
    const href = attr(link, 'href')?.trim() ?? ''
    const destination = href ? URL.parse(href, 'https://example.invalid') : null
    if (destination?.protocol === 'https:' || destination?.protocol === 'http:') {
      link.attrs.find((item) => item.name === 'href' && !item.prefix)!.value = href
      replace(button, [link])
    } else {
      replace(button, [...link.childNodes])
    }
  }

  const turndown = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
  })
  turndown.remove(['button', 'input', 'select', 'textarea'])
  let markdown = turndown
    .turndown(selected ? serialize(selected) : '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const maxChars = maxOutputTokens * 4
  if (markdown.length > maxChars) {
    markdown = `${markdown.slice(0, maxChars).trimEnd()}\n\n[Output truncated by maxOutputTokens]`
    warnings.push('Output was truncated to the requested token budget.')
  }
  return { markdown, warnings }
}

export function buildExtractReport(
  id: string,
  createdAt: number,
  expiresAt: number,
  paymentMode: PaymentMode,
  fetched: BoundedHtml,
  maxOutputTokens: number,
): ExtractReport {
  const parsed = htmlToMarkdown(fetched.html, maxOutputTokens)
  return {
    id,
    kind: 'extract',
    status: 'PASS',
    paymentMode,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    sourceUrl: fetched.finalUrl,
    markdown: parsed.markdown,
    priceEvidence: collectPriceEvidence(parsed.markdown),
    contentHash: createHash('sha256').update(parsed.markdown).digest('hex'),
    inputBytes: fetched.inputBytes,
    outputBytes: Buffer.byteLength(parsed.markdown),
    estimatedInputTokens: Math.ceil(fetched.html.length / 4),
    estimatedOutputTokens: Math.ceil(parsed.markdown.length / 4),
    warnings: parsed.warnings,
    provenance: {
      fetchedAt: fetched.fetchedAt,
      redirects: fetched.redirects,
      contentType: fetched.contentType,
      parser: 'viewport-witness-deterministic-v1',
    },
  }
}
