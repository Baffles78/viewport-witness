import { readFileSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
import { legalHtml } from '../src/legal-page.js'
import { servers, makeConfig, startInfoServer } from './helpers/mcp-server.js'

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

for (const path of ['privacy', 'terms']) {
  it('keeps the exact Markdown contract and negotiates HTML for /' + path, async () => {
    const { port } = await startInfoServer(makeConfig())
    const url = 'http://127.0.0.1:' + port + '/' + path
    const source = readFileSync('docs/' + path.toUpperCase() + '.md', 'utf8')
    for (const accept of [
      '*/*',
      'text/markdown',
      'text/markdown, text/html',
      'text/markdown, text/html;q=0.5',
      'text/html;q=0, */*',
    ]) {
      const res = await fetch(url, { headers: { accept } })
      expect(res.headers.get('vary')).toContain('Accept')
      expect(res.headers.get('content-type')).toContain('text/markdown')
      expect(await res.text()).toBe(source)
    }
    for (const accept of ['text/html, */*;q=0.8', 'text/html, text/markdown']) {
      const res = await fetch(url, { headers: { accept } })
      expect(res.headers.get('content-type')).toContain('text/html')
      expect(res.headers.get('vary')).toContain('Accept')
      const html = await res.text()
      expect(html).toBe(legalHtml(source))
      expect(html).not.toMatch(/<script|<style|<img|<form/i)
    }
  })
}
it('escapes source markup', () => {
  expect(legalHtml('# Example\n\n<a> & more')).toContain('&lt;a&gt; &amp; more')
})
