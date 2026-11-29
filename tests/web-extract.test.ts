import { describe, expect, it } from 'vitest'
import { htmlToMarkdown } from '../src/web-extract.js'

describe('pricing labels inside buttons', () => {
  it('preserves linked and plain add-on labels next to their own prices in source order', () => {
    const html = `<main><h1>Add-ons</h1>
      <div><div>Tagging &amp; <button data-state="closed"><a href="/segments">segmentation</a></button></div><div>+$9/month</div></div>
      <div><div>Paid <button><a href="/subscriptions">subscriptions</a></button></div><div>+$19/month</div></div>
      <div><div><button><strong>Teams</strong></button></div><div>+$79/month</div></div>
    </main>`
    const { markdown } = htmlToMarkdown(html, 500)

    expect(markdown).toContain('Tagging & [segmentation](/segments)\n\n+$9/month')
    expect(markdown).toContain('Paid [subscriptions](/subscriptions)\n\n+$19/month')
    expect(markdown).toContain('**Teams**\n\n+$79/month')
    expect(markdown.indexOf('segmentation')).toBeLessThan(markdown.indexOf('subscriptions'))
    expect(markdown.indexOf('subscriptions')).toBeLessThan(markdown.indexOf('Teams'))
  })

  it('keeps readable button text without serializing handlers, attributes or form values', () => {
    const { markdown } = htmlToMarkdown(
      `<main><button name="secret-name" value="secret-value" onclick="purchase()">Email <em>attachments</em><input value="nested-secret"></button>
      <p>+$9/month</p><input value="input-secret"><select><option>selection-secret</option></select>
      <textarea>textarea-secret</textarea><script>script-secret()</script></main>`,
      500,
    )

    expect(markdown).toBe('Email *attachments*\n\n+$9/month')
    expect(markdown).not.toContain('secret')
    expect(markdown).not.toContain('purchase')
    expect(markdown).not.toContain('<button')
  })

  it('still excludes navigation controls and script-only content around the selected main', () => {
    const { markdown } = htmlToMarkdown(
      `<nav><button>Navigation action</button></nav><main><button>Automations<svg><title>Icon noise</title></svg></button>
      <p>+$29/month</p><button><script>runAction()</script><input value="hidden-value"></button></main>
      <footer><button>Footer action</button></footer>`,
      500,
    )

    expect(markdown).toBe('Automations\n\n+$29/month')
  })
})
