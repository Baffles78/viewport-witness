import { describe, expect, it } from 'vitest'
import { htmlToMarkdown } from '../src/web-extract.js'

describe('pricing labels inside buttons', () => {
  it('preserves linked add-on labels next to their own prices in source order', () => {
    const html = `<main><h1>Add-ons</h1>
      <div><div>Tagging &amp; <button data-state="closed"><a href="/segments">segmentation</a></button></div><div>+$9/month</div></div>
      <div><div>Paid <button><a href="/subscriptions">subscriptions</a></button></div><div>+$19/month</div></div>
      <div><div><button><span><a href="https://example.com/teams"><strong>Teams</strong></a></span></button></div><div>+$79/month</div></div>
    </main>`
    const { markdown } = htmlToMarkdown(html, 500)

    expect(markdown).toContain('Tagging & [segmentation](/segments)\n\n+$9/month')
    expect(markdown).toContain('Paid [subscriptions](/subscriptions)\n\n+$19/month')
    expect(markdown).toContain('[**Teams**](https://example.com/teams)\n\n+$79/month')
    expect(markdown.indexOf('segmentation')).toBeLessThan(markdown.indexOf('subscriptions'))
    expect(markdown.indexOf('subscriptions')).toBeLessThan(markdown.indexOf('Teams'))
  })

  it('keeps readable button text without serializing handlers, attributes or form values', () => {
    const { markdown } = htmlToMarkdown(
      `<main>Email <button name="secret-name" value="secret-value" onclick="purchase()"><a href="/attachments"><em>attachments</em><input value="nested-secret"></a></button>
      <p>+$9/month</p><input value="input-secret"><select><option>selection-secret</option></select>
      <textarea>textarea-secret</textarea><script>script-secret()</script></main>`,
      500,
    )

    expect(markdown).toBe('Email [*attachments*](/attachments)\n\n+$9/month')
    expect(markdown).not.toContain('secret')
    expect(markdown).not.toContain('purchase')
    expect(markdown).not.toContain('<button')
  })

  it('still excludes navigation controls and script-only content around the selected main', () => {
    const { markdown } = htmlToMarkdown(
      `<nav><button>Navigation action</button></nav><main><button><a href="/automation">Automations<svg><title>Icon noise</title></svg></a></button>
      <p>+$29/month</p><button><script>runAction()</script><input value="hidden-value"></button></main>
      <footer><button>Footer action</button></footer>`,
      500,
    )

    expect(markdown).toBe('[Automations](/automation)\n\n+$29/month')
  })

  it('excludes ordinary controls, form actions and explicitly hidden linked labels inside main', () => {
    const { markdown } = htmlToMarkdown(
      `<main><button>Add to cart</button><p>100<button><span>00123456789</span></button>subscribers</p>
      <button hidden><a href="/hidden">Hidden control</a></button>
      <div aria-hidden="true"><button><a href="/dialog">Hidden dialog</a></button></div>
      <button inert><a href="/inactive">Inactive control</a></button>
      <button type="submit"><a href="/form">Submit order</a></button>
      <button><a href="/hidden-link" aria-hidden="true">Hidden link</a></button>
      <button><a href="/left">Left action</a><a href="/right">Right action</a></button>
      <div><button><a href="/analytics">Analytics<span hidden>Hidden description</span></a></button></div><p>+$9/month</p></main>`,
      500,
    )

    expect(markdown).toBe('100subscribers\n\n[Analytics](/analytics)\n\n+$9/month')
  })

  it('keeps label formatting when a button link has a non-web destination', () => {
    const { markdown } = htmlToMarkdown(
      '<main><button><a href="mailto:team@example.test"><strong>Teams</strong></a></button><p>+$79/month</p></main>',
      500,
    )

    expect(markdown).toBe('**Teams**\n\n+$79/month')
  })
})
