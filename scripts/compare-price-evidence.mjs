// Offline only: consumes saved Extract reports and never invokes a wallet or network.
import fs from 'node:fs'
import { collectPriceEvidence, comparePriceEvidence } from '../dist/price-evidence.js'

function readReport(path) {
  if (fs.statSync(path).size > 2 * 1024 * 1024) throw new Error('Report exceeds 2 MiB limit')
  const report = JSON.parse(fs.readFileSync(path, 'utf8'))
  if (
    report.kind !== 'extract' ||
    typeof report.markdown !== 'string' ||
    report.markdown.length > 50000
  ) {
    throw new Error('Expected a saved Extract report with bounded Markdown')
  }
  if (typeof report.sourceUrl !== 'string' || typeof report.provenance?.fetchedAt !== 'string') {
    throw new Error('Report is missing source URL or observation time')
  }
  const url = new URL(report.sourceUrl)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Expected public HTTPS source metadata')
  if (!Number.isFinite(Date.parse(report.provenance.fetchedAt)))
    throw new Error('Invalid observation time')
  return report
}

try {
  if (process.argv.length !== 4)
    throw new Error('Usage: node scripts/compare-price-evidence.mjs BEFORE.json AFTER.json')
  const before = readReport(process.argv[2])
  const after = readReport(process.argv[3])
  if (before.sourceUrl !== after.sourceUrl)
    throw new Error('Source URLs differ; compare the same page')
  if (Date.parse(before.provenance.fetchedAt) >= Date.parse(after.provenance.fetchedAt)) {
    throw new Error('The after report must have a later observation time')
  }
  console.log(
    JSON.stringify(
      {
        sourceUrl: before.sourceUrl,
        beforeObservedAt: before.provenance.fetchedAt,
        afterObservedAt: after.provenance.fetchedAt,
        ...comparePriceEvidence(
          collectPriceEvidence(before.markdown),
          collectPriceEvidence(after.markdown),
        ),
        sourceWarnings: [
          ...(Array.isArray(before.warnings) ? before.warnings : []),
          ...(Array.isArray(after.warnings) ? after.warnings : []),
        ],
      },
      null,
      2,
    ),
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not compare reports')
  process.exitCode = 1
}
