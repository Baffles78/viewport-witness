import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import type { StoredReport } from '../types.js'

export async function persistReport(
  root: string,
  jobId: string,
  report: StoredReport,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const dir = path.join(root, jobId)
  const finalPath = path.join(dir, 'report.json')
  const temporary = path.join(dir, `report-${randomUUID()}.tmp`)
  await fs.mkdir(dir, { recursive: true })
  signal.throwIfAborted()
  try {
    await fs.writeFile(temporary, JSON.stringify(report, null, 2), { encoding: 'utf8', signal })
    signal.throwIfAborted()
    await fs.rename(temporary, finalPath)
    signal.throwIfAborted()
    return finalPath
  } catch (error) {
    // Only an unpublished temporary file belongs to this attempt.
    await fs.unlink(temporary).catch(() => undefined)
    throw error
  }
}
