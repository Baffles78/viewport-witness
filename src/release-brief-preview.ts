import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildReleaseCheck } from './release-brief.js'
import type { QAReport } from './types.js'
function readReport(file: string): QAReport {
  if (statSync(file).size > 2 * 1024 * 1024)
    throw new Error('Report exceeds the 2MB pilot input limit.')
  const data = readFileSync(file)
  if (data.length > 2 * 1024 * 1024) throw new Error('Report exceeds the 2MB pilot input limit.')
  const report = JSON.parse(data.toString('utf8')) as QAReport
  if (!report || !['check', 'verify', 'compare'].includes(report.kind))
    throw new Error('Use a browser QA, verification or comparison report.')
  return report
}
export function releaseCheckPreview(file: string, baseline?: string): unknown {
  return buildReleaseCheck(
    readReport(file),
    new Date().toISOString(),
    baseline ? readReport(baseline) : undefined,
  )
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (![3, 4].includes(process.argv.length))
    throw new Error(
      'Usage: node dist/release-brief-preview.js /path/to/current-report.json [/path/to/baseline-report.json]',
    )
  process.stdout.write(
    JSON.stringify(releaseCheckPreview(process.argv[2]!, process.argv[3]), null, 2) + '\n',
  )
}
