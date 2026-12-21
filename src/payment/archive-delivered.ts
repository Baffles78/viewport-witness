/**
 * Archive copies for paid reports released after the worker finished: a
 * payment confirmed by the sweep or by operator reconciliation makes its
 * report deliverable without the worker's own archive step. Capture is
 * idempotent (one snapshot per job), so this only fills gaps.
 */

import type { ArchiveManager } from '../archive.js'
import type { JobStore } from '../db.js'
import { readBrowserReport } from '../report-reader.js'

export function createDeliveredArchiver(
  store: JobStore,
  archive: ArchiveManager | null,
  screenshotsDir: string,
): () => Promise<void> {
  // One attempt per job per process; tried jobs are skipped in the query, so a
  // backlog of uncapturable or evicted snapshots cannot starve newer ones.
  const tried = new Set<string>()
  return async () => {
    if (!archive) return
    let ids: string[] = []
    try {
      ids = store.settlement.listDeliveredWithoutArchive(Date.now(), [...tried])
    } catch {
      return
    }
    for (const id of ids) {
      tried.add(id) // one attempt per process; a failure is logged, not retried in a loop
      try {
        const job = store.getJob(id)
        if (!job) continue
        await archive.capture(job, await readBrowserReport(job, screenshotsDir))
      } catch {
        console.warn(`[archive] capture of reconciled report ${id} failed`)
      }
    }
  }
}
