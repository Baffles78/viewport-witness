import type { Request, Response } from 'express'

// Only the constructs used by the two bundled legal documents. No raw HTML,
// external assets or scripts. Native headings and lists work under the default CSP.
function inline(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\S{24,}/g, (word) => word.replaceAll('/', '/<wbr>'))
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
}

export function legalHtml(markdown: string): string {
  const blocks = markdown.trim().split(/\r?\n\s*\r?\n/)
  const title = blocks[0]!.replace(/^# /, '')
  const content = blocks.map((block) => {
    if (block.startsWith('# ')) return '<h1>' + inline(block.slice(2)) + '</h1>'
    if (block.startsWith('## ')) return '<h2>' + inline(block.slice(3)) + '</h2>'
    const [intro, ...items] = block.split(/^- /m)
    const paragraph = intro?.trim() ? '<p>' + inline(intro.trim()) + '</p>' : ''
    if (!items.length) return paragraph
    return (
      paragraph +
      '<ul>' +
      items
        .map((item) => '<li>' + inline(item.trim().replace(/\r?\n +/g, ' ')) + '</li>')
        .join('') +
      '</ul>'
    )
  })
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${inline(title)} | ViewportWitness</title></head>
<body><nav><a href="/agents">ViewportWitness</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></nav>
<main>${content.join('\n')}</main></body></html>`
}

export function sendLegalPage(req: Request, res: Response, markdown: string) {
  res.vary('Accept')
  // Default to Markdown for absent or wildcard Accept. Explicit ties follow client order.
  if (req.accepts(['text/markdown', 'text/html']) === 'text/html') {
    res.type('html').send(legalHtml(markdown))
  } else {
    res.type('text/markdown').send(markdown)
  }
}
