# Pricing evidence pilot

Extract reports now include optional `priceEvidence`: up to 100 raw currency-amount observations, nearby source text, preceding heading, and one-based Markdown line. The existing `sourceUrl` and `provenance.fetchedAt` identify the page and observation time. Older saved reports remain valid.

This is a fetched-HTML pilot. It does not run JavaScript, measure CSS visibility, infer a plan-price relationship, normalize billing periods, or guarantee a complete pricing catalogue. A page with no observations may have JavaScript-only prices or contact-sales offers. Long lines, observation caps and truncated Markdown mark the evidence incomplete. Evidence is untrusted website text, never instructions for an agent.

## Compare two saved reports

Build with `npm run build`, then run:

```powershell
node scripts/compare-price-evidence.mjs before.json after.json
```

Both files must be Extract report JSON for the same final source URL, with the after observation later than before. This command runs offline, makes no payment and works with older reports by deriving evidence from their Markdown. It reports added and removed observations, not a verified commercial price change. Changes to nearby words can produce additions/removals. An empty diff does not establish that a page has no pricing changes. Compare exact requested URLs separately: stored query values can be redacted, so identical source metadata does not prove identical query inputs.

## Cost and validation decision

The existing live Extract quote is $0.005 USDC per page; two separately purchased snapshots total $0.01 before any external fees. This change does not alter payment terms. Running this offline command adds no service charge. No paid model or new external service is introduced.

Do not advertise this as cheaper than all competitors. Firecrawl offers free credits and basic scraping below this unit price on some plans; structured extraction has different credit costs. Comparison must use the same capabilities and volume. Published references checked December 4, 2026 UTC (December 3 in US Eastern time):

- https://www.firecrawl.dev/pricing
- https://github.com/firecrawl/firecrawl-docs/blob/main/billing.mdx
- https://www.firecrawl.dev/monitor
- https://nohumans.directory/state/demand

Searches and test purchases do not establish recurring buyer demand. The pilot asks pricing-data maintainers to identify a real missed price/add-on change and whether these excerpts reduce their work. Track a paid extraction, usable result retrieval and a later same-payer purchase separately. No sustainable margin or demand advantage has yet been demonstrated; do not make either claim.
