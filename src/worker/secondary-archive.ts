import type { ArchiveManager } from '../archive.js'
import type { JobRecord, QAReport } from '../types.js'

const ARCHIVE_WAIT_MS = 5_000

export class SecondaryArchive {
  private pending: Promise<void> | null = null

  constructor(private readonly archive: ArchiveManager | null) {}

  async capture(job: JobRecord, report: QAReport): Promise<void> {
    const archive = this.archive
    if (!archive) return
    if (this.pending) {
      console.warn('[archive] capture skipped: previous copy still running')
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const copy = Promise.resolve().then(() => archive.capture(job, report)).then(
      () => undefined,
      () => { console.warn('[archive] capture failed') },
    ).finally(() => { this.pending = null })
    this.pending = copy
    try {
      await Promise.race([
        copy,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn('[archive] capture exceeded wait budget; report already saved')
            resolve()
          }, ARCHIVE_WAIT_MS)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}
