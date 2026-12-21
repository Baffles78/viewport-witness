import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import type { StoredReport } from '../types.js'

/** The exact text a report is stored as. Settlement digests these bytes. */
export function serializeReport(report: StoredReport): string {
  return JSON.stringify(report, null, 2)
}

export async function persistReport(
  root: string,
  jobId: string,
  report: StoredReport,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const dir = path.join(root, jobId)
  // The DB pointer, not a shared filename, selects the published attempt.
  const name = `report-${randomUUID()}`
  const finalPath = path.join(dir, `${name}.json`)
  const temporary = path.join(dir, `${name}.tmp`)
  await fs.mkdir(dir, { recursive: true })
  signal.throwIfAborted()
  let renamed = false
  try {
    await fs.writeFile(temporary, serializeReport(report), { encoding: 'utf8', signal })
    signal.throwIfAborted()
    await fs.rename(temporary, finalPath)
    renamed = true
    signal.throwIfAborted()
    return finalPath
  } catch (error) {
    // Both names belong only to this attempt; no DB pointer was returned.
    await fs.unlink(renamed ? finalPath : temporary).catch(() => undefined)
    throw error
  }
}
