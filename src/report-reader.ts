import { open, realpath, lstat } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { JobRecord, QAReport, StoredReport } from './types.js'
import { reportDeliverable } from './payment/delivery.js'
const REPORT_BASENAME = /^report(?:-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\.json$/

/** Read only an existing bounded browser report in its canonical job directory. */
export async function readBrowserReport(job: JobRecord, screenshotsDir: string): Promise<QAReport> {
  const report = await readStoredReport(job, screenshotsDir)
  if (report.kind === 'extract' || report.kind === 'security') throw Error('report_unavailable')
  return report
}

/**
 * A paid report is served only if it is the exact one the payment decision was
 * made on: the digest stored when the check was held. A waived row without one
 * fails closed (the empty string matches nothing). Free and legacy rows: none.
 */
export function expectedReportDigest(job: Pick<JobRecord, 'settlementState' | 'reportDigest'>): string | undefined {
  if (job.settlementState === 'waived') return job.reportDigest ?? ''
  return job.settlementState === 'settled' ? job.reportDigest ?? undefined : undefined
}

export async function readStoredReport(job: JobRecord, screenshotsDir: string): Promise<StoredReport> {
  // Defense in depth: a paid report is never read for delivery before settlement.
  if (!reportDeliverable(job)) throw Error('report_unavailable')
  return deliveredExpiry(job, await readReportFile(job, screenshotsDir, expectedReportDigest(job)))
}

/**
 * A late-settled (or late-waived) paid report is kept as long as its job, so it states that
 * expiry. A browser report's content hash covers expiresAt, so it is
 * recomputed, but only when the stored hash was intact.
 */
function deliveredExpiry(job: JobRecord, report: StoredReport): StoredReport {
  if ((job.settlementState !== 'settled' && job.settlementState !== 'waived') || typeof report.expiresAt !== 'string') return report
  if (!(job.expiresAt > Date.parse(report.expiresAt))) return report
  const expiresAt = new Date(job.expiresAt).toISOString()
  if (report.kind === 'extract' || report.kind === 'security') return { ...report, expiresAt }
  const { contentHash, ...body } = report
  if (sha256(JSON.stringify(body)) !== contentHash) return report
  const updated = { ...body, expiresAt }
  return { ...updated, contentHash: sha256(JSON.stringify(updated)) } as StoredReport
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** Report files currently open (a close that stalls keeps counting), so callers can bound them. */
let openHandles = 0
export const openReportHandles = (): number => openHandles

/** The bounded, validated report file, with no delivery check (also used before settling). */
/**
 * `expectedDigest` (settlement): the SHA-256 of the bytes the check wrote. It
 * is checked on the same buffer that is parsed, so the validated report is
 * exactly the one that was written.
 */
export async function readReportFile(job: JobRecord, screenshotsDir: string, expectedDigest?: string): Promise<StoredReport> {
  const root = path.resolve(screenshotsDir),
    jobRoot = path.resolve(root, job.id)
  if (
    path.basename(jobRoot) !== job.id ||
    path.dirname(jobRoot) !== root ||
    !job.reportPath ||
    path.dirname(path.resolve(job.reportPath)) !== jobRoot ||
    !REPORT_BASENAME.test(path.basename(job.reportPath))
  )
    throw Error('report_unavailable')
  const canonicalRoot = await realpath(root)
  if (
    (await lstat(jobRoot)).isSymbolicLink() ||
    !(await lstat(job.reportPath)).isFile() ||
    (await realpath(job.reportPath)) !== path.join(canonicalRoot, job.id, path.basename(job.reportPath))
  ) throw Error('report_unavailable')
  const file = await open(job.reportPath, 'r')
  openHandles++
  // The handle is closed without being awaited: verification, and the settle
  // claim that follows it, must come right after the read, not after cleanup
  // that can stall. (A failed close only leaks a descriptor; the bytes are in memory.)
  const closeLater = (): void => void file.close().catch(() => undefined).finally(() => { openHandles-- })
  let bytes: Buffer
  let bytesRead = 0
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('report_unavailable')
    bytes = Buffer.alloc(Math.min(stat.size + 1, 2 * 1024 * 1024 + 1))
    while (bytesRead < bytes.length) {
      const chunk = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)
      if (!chunk.bytesRead) break
      bytesRead += chunk.bytesRead
    }
  } catch (error) {
    closeLater()
    throw error
  }
  closeLater()
  if (bytesRead > 2 * 1024 * 1024) throw Error('report_unavailable')
  if (expectedDigest !== undefined && sha256(bytes.subarray(0, bytesRead)) !== expectedDigest) throw Error('report_unavailable')
  const report = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')) as Partial<StoredReport>
  // Legacy browser checks predate the kind field.
  if (report.kind === undefined) report.kind = 'check'
  if (
    report.id !== job.id ||
    report.kind !== (job.kind ?? 'check') ||
    !['check', 'verify', 'compare', 'extract', 'security'].includes(report.kind)
  )
    throw Error('report_unavailable')
  return report as StoredReport
}
