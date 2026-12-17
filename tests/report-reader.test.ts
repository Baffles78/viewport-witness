import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { expect, it } from 'vitest'
import { readBrowserReport, readStoredReport } from '../src/report-reader.js'
import type { JobRecord } from '../src/types.js'

it('reads both the current report and a future attempt-specific report', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-reader-'))
  const job = { id: 'synthetic-job', kind: 'check' } as JobRecord
  const dir = path.join(root, job.id)
  const filenames = ['report.json', 'report-e70e2507-00b3-4ef5-9803-65185c2618f3.json']
  try {
    await fs.mkdir(dir)
    const legacy = { ...job, reportPath: path.join(dir, 'report.json') }
    await fs.writeFile(legacy.reportPath, JSON.stringify({ id: job.id }))
    for (const read of [readStoredReport, readBrowserReport]) {
      await expect(read(legacy, root)).resolves.toMatchObject({ kind: 'check' })
      await expect(read({ ...legacy, kind: 'verify' }, root)).rejects.toThrow()
    }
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

it.each(['check', 'verify', 'compare', 'extract', 'security'] as const)(
  'bounds and identifies %s reports before delivery', async (kind) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-bounded-'))
    const dir = path.join(root, 'job')
    const reportPath = path.join(dir, 'report.json')
    const job = { id: 'job', kind, reportPath } as JobRecord
    try {
      await fs.mkdir(dir)
      await fs.writeFile(reportPath, JSON.stringify({ id: job.id, kind }))
      await expect(readStoredReport(job, root)).resolves.toMatchObject({ kind })
      await expect(readStoredReport({ ...job, id: 'other' }, root)).rejects.toThrow()
      await fs.writeFile(reportPath, JSON.stringify({ id: 'other', kind }))
      await expect(readStoredReport(job, root)).rejects.toThrow()
      await fs.writeFile(reportPath, Buffer.alloc(2 * 1024 * 1024 + 1))
      await expect(readStoredReport(job, root)).rejects.toThrow('report_unavailable')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)
