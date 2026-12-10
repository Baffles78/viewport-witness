import { open } from 'node:fs/promises'
import path from 'node:path'
import type { JobRecord, QAReport } from './types.js'
const REPORT_BASENAME = /^report(?:-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\.json$/

/** Read only an existing bounded browser report in its canonical job directory. */
export async function readBrowserReport(job: JobRecord, screenshotsDir: string): Promise<QAReport> {
  const root = path.resolve(screenshotsDir),
    jobRoot = path.resolve(root, job.id)
  if (
    path.dirname(jobRoot) !== root ||
    !job.reportPath ||
    path.dirname(path.resolve(job.reportPath)) !== jobRoot ||
    !REPORT_BASENAME.test(path.basename(job.reportPath))
  )
    throw Error('report_unavailable')
  const file = await open(job.reportPath, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('report_unavailable')
    const bytes = Buffer.alloc(Math.min(stat.size + 1, 2 * 1024 * 1024 + 1))
    let bytesRead = 0
    while (bytesRead < bytes.length) {
      const chunk = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)
      if (!chunk.bytesRead) break
      bytesRead += chunk.bytesRead
    }
    if (bytesRead > 2 * 1024 * 1024) throw Error('report_unavailable')
    const report = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')) as QAReport
    if (
      report.id !== job.id ||
      report.kind !== job.kind ||
      !['check', 'verify', 'compare'].includes(report.kind)
    )
      throw Error('report_unavailable')
    return report
  } finally {
    await file.close()
  }
}
