import { describe, expect, it } from 'vitest'
import { collectPriceEvidence, comparePriceEvidence } from '../src/price-evidence.js'
import { htmlToMarkdown, buildExtractReport } from '../src/web-extract.js'

describe('price evidence pilot', () => {
  it('keeps magnitude suffixes and excludes sentence punctuation from amounts', () => {
    const result = collectPriceEvidence('$9, $90. $1.5M and $10k; USD 1,200.50')
    expect(result.observations.map((p) => p.amountText)).toEqual([
      '$9',
      '$90',
      '$1.5M',
      '$10k',
      'USD 1,200.50',
    ])
  })

  it('does not attribute prices after an oversized heading to the preceding section', () => {
    const result = collectPriceEvidence(`## Old plan\n\n$9\n\n## ${'New'.repeat(180)}\n\n$19`)
    expect(result.observations[1]?.heading).toMatch(/^New/)
    expect(result.truncated).toBe(true)
  })
  it('retains add-on labels, raw prices and monthly versus annual evidence', () => {
    const { markdown } = htmlToMarkdown(
      '<main><h2>Add-ons</h2><p>Teams</p><p>+$9/month or $90/year</p><p>Storage</p><p>€5/month</p></main>',
      500,
    )
    const result = collectPriceEvidence(markdown)
    expect(result.observations.map((p) => p.amountText)).toEqual(['$9', '$90', '€5'])
    expect(result.observations[0]).toMatchObject({
      heading: 'Add-ons',
      evidence: 'Teams\n+$9/month or $90/year',
    })
    expect(result.observations[2]?.evidence).toBe('Storage\n€5/month')
  })

  it('does not interpret URL amounts or missing prices as measured zero', () => {
    const result = collectPriceEvidence('[Docs](https://example.com/$19)\n\nContact sales')
    expect(result.observations).toEqual([])
    expect(result.limitations.join(' ')).toContain('does not establish')
  })

  it('keeps repeated observations and cancels only matching occurrences', () => {
    const before = collectPriceEvidence('## Plans\n\n$9/month\n\n$9/month')
    const after = collectPriceEvidence('## Plans\n\n$9/month\n\n$19/month')
    const diff = comparePriceEvidence(before, after)
    expect(diff.added).toHaveLength(1)
    expect(diff.removed).toHaveLength(1)
    expect(diff.added[0]?.amountText).toBe('$19')
  })

  it('compares observations independently of their line numbers', () => {
    const before = collectPriceEvidence('## Pro\n\n$19/month')
    const after = collectPriceEvidence('\n\n## Pro\n\n$19/month')
    expect(comparePriceEvidence(before, after).added).toEqual([])
    expect(comparePriceEvidence(before, after).removed).toEqual([])
  })

  it('bounds output and marks capped or truncated input incomplete', () => {
    const capped = collectPriceEvidence(Array(105).fill('$1/month').join('\n'))
    expect(capped.observations).toHaveLength(100)
    expect(capped.truncated).toBe(true)
    const truncated = collectPriceEvidence('$9\n[Output truncated by maxOutputTokens]')
    expect(comparePriceEvidence(truncated, collectPriceEvidence('$9')).status).toBe('INCOMPLETE')
  })

  it('adds evidence to the actual Extract report with existing provenance', () => {
    const report = buildExtractReport(
      'test',
      1,
      2,
      'test',
      {
        html: '<main><h2>Pro</h2><p>$19/month</p></main>',
        finalUrl: 'https://example.com/pricing',
        inputBytes: 50,
        contentType: 'text/html',
        redirects: 0,
        headers: new Headers(),
        fetchedAt: new Date(1).toISOString(),
      },
      500,
    )
    expect(report.priceEvidence?.observations[0]?.amountText).toBe('$19')
    expect(report.provenance.fetchedAt).toBe(new Date(1).toISOString())
  })

  it('marks oversized evidence lines as omitted instead of presenting incomplete quotes', () => {
    const evidence = collectPriceEvidence(`${'x'.repeat(600)} $19`)
    expect(evidence.observations).toEqual([])
    expect(evidence.truncated).toBe(true)
  })
})
