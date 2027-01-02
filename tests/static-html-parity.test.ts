import { describe, expect, it } from 'vitest'
import { parse } from 'parse5'
import { attr, elements, textContent } from '../src/static-html.js'
import { htmlToMarkdown } from '../src/web-extract.js'
import { buildSecurityReport } from '../src/web-security-gate.js'
import type { BoundedHtml } from '../src/web-products.js'

describe('static HTML parser compatibility', () => {
  it('preserves exact Markdown and fallback warnings for ordinary documents', () => {
    const cases = [
      [
        '<html><head><title>Ignore</title></head><body><template><main>Draft</main></template><article><h1>Article &amp; notes</h1><button><a href=" /guide "><em>Guide</em></a></button><p>Next</p></article></body></html>',
        '# Article & notes\n\n[*Guide*](/guide)\n\nNext',
        [],
      ],
      [
        '<main><button><a href="mailto:info@example.test"><strong>Contact</strong></a></button><button aria-hidden="TRUE"><a href="/hide">Hidden</a></button><noscript>Notice</noscript><p>Visible &lt; 5</p></main>',
        '**Contact**\n\nVisible < 5',
        [],
      ],
      [
        '<p>Hello <a href="/guide">Guide</a></p>',
        'Hello [Guide](/guide)',
        ['No main or article element was found; the document body was used.'],
      ],
    ] as const
    for (const [html, markdown, warnings] of cases) {
      expect(htmlToMarkdown(html, 500)).toEqual({ markdown, warnings })
    }
  })

  it('retains static script ordering, raw text, template traversal and attributes', () => {
    const scripts = elements(
      parse(
        '<script src="/one.js"></script><template><script>const x = "A & B";</script></template><script src="/two.js"></script>',
      ),
      'script',
    )
    expect(scripts.map((node) => [attr(node, 'src'), textContent(node)])).toEqual([
      ['/one.js', ''],
      [undefined, 'const x = "A & B";'],
      ['/two.js', ''],
    ])
  })

  it('retains prior ordered passive findings for static reference metadata', () => {
    const html =
      '<script src="https://cdn.example.test/a.js"></script><template><script src="http://assets.example.test/template.js"></script></template><img src="http://assets.example.test/photo.png"><input TYPE="IMAGE" src="http://assets.example.test/button.png"><form action="/login"><input TYPE="PASSWORD"></form>'
    const fetched: BoundedHtml = {
      finalUrl: 'https://example.test/',
      headers: new Headers({
        'content-security-policy': "default-src 'none'",
        'strict-transport-security': 'max-age=100',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }),
      html,
      fetchedAt: '2026-01-01',
      redirects: 0,
      contentType: 'text/html',
      inputBytes: Buffer.byteLength(html),
    }
    expect(
      buildSecurityReport('id', 0, 1, 'test', fetched).findings.map((item) => [
        item.code,
        item.evidence,
      ]),
    ).toEqual([
      [
        'mixed_content',
        'HTTPS page references insecure URL: http://assets.example.test/template.js',
      ],
      ['mixed_content', 'HTTPS page references insecure URL: http://assets.example.test/photo.png'],
      [
        'mixed_content',
        'HTTPS page references insecure URL: http://assets.example.test/button.png',
      ],
      [
        'password_form_uses_get',
        'A password field is submitted with GET, which can expose it in URLs and logs.',
      ],
      [
        'cross_origin_script_without_sri',
        'Cross-origin script lacks integrity metadata: https://cdn.example.test',
      ],
      [
        'cross_origin_script_without_sri',
        'Cross-origin script lacks integrity metadata: http://assets.example.test',
      ],
    ])
  })
})
