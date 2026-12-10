import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { expect, it } from 'vitest'
import { readBrowserReport } from '../src/report-reader.js'
import type { JobRecord } from '../src/types.js'

it('reads both the current report and a future attempt-specific report', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-reader-'))
  const job = { id: 'synthetic-job', kind: 'check' } as JobRecord
  const dir = path.join(root, job.id)
  const filenames = ['report.json', 'report-e70e2507-00b3-4ef5-9803-65185c2618f3.json']
  try {
    await fs.mkdir(dir)
    for (const [index, name] of filenames.entries()) {
      const input = { id: job.id, kind: job.kind, contentHash: String(index) }
      const reportPath = path.join(dir, name)
      await fs.writeFile(reportPath, JSON.stringify(input))
      await expect(readBrowserReport({ ...job, reportPath }, root)).resolves.toEqual(input)
    }
  } finally {
    for (const name of filenames) await fs.unlink(path.join(dir, name)).catch(() => undefined)
    await fs.rmdir(dir).catch(() => undefined)
    await fs.rmdir(root)
  }
})
