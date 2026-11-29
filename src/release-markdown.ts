import { VIEWPORT_NAMES } from './types.js'
import type { comparisonOffer } from './comparison-offer.js'
type Decision = 'PASS' | 'FAIL' | 'INCONCLUSIVE'
export type SummaryPages = Array<{
  index: number
  url: string
  decision: Decision
  reportUrl?: string
  reasons: string[]
  warnings?: number
  findings?: Array<{ diagnosis: string; fix: string }>
  terminal: boolean
  nextComparison?: ReturnType<typeof comparisonOffer>
}>
export function releaseMarkdown(
  reports: SummaryPages,
  decision: Decision,
  reserved: bigint,
): string {
  return [
    '# ViewportWitness release check',
    `\nResult: **${decision}**`,
    `\nPages: ${reports.length}. Reserved payment ceiling: ${reserved} atomic USDC. This is not a revenue or actual-settlement receipt.`,
    ...reports.flatMap((r) => [
      `\n## Page ${r.index + 1}: ${r.decision}`,
      r.url,
      ...(r.reportUrl
        ? [
            `[Report evidence](${r.reportUrl})`,
            ...VIEWPORT_NAMES.map((v) => `[${v} screenshot](${r.reportUrl}/screenshots/${v})`),
          ]
        : []),
      ...r.reasons.map((x) => '- ' + x),
      ...(r.nextComparison
        ? [
            'Next comparison (unpaid preview, client 0.4.0+):',
            '```sh',
            r.nextComparison.previewCommand,
            '```',
            `Baseline expires: ${r.nextComparison.baselineExpiresAt}. Separate ${r.nextComparison.priceUsdc} USDC purchase; fresh approval required.`,
          ]
        : []),
      ...(r.warnings !== undefined
        ? [`Warnings: ${r.warnings}. PASS can still contain non-blocking findings.`]
        : []),
      ...(r.findings ?? []).flatMap((finding) => [
        `Finding: ${finding.diagnosis}`,
        `Suggested fix: ${finding.fix}`,
      ]),
    ]),
    '\nReview targets and report contents before sharing. Reports expire under the service retention policy.',
  ].join('\n')
}
