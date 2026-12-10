import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { expect, it } from 'vitest'
import { persistReport } from '../src/worker/report-file.js'
import type { StoredReport } from '../src/types.js'

it('publishes one complete report and does not replace it after cancellation', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-report-'))
  try {
    const jobId = 'synthetic-job'
    const report = { kind: 'check' } as StoredReport
    const controller = new AbortController()
    const published = await persistReport(root, jobId, report, controller.signal)
    expect(published).toBe(path.join(root, jobId, 'report.json'))
    expect(JSON.parse(await fs.readFile(published, 'utf8'))).toEqual(report)
    controller.abort(new Error('test stop'))
    await expect(persistReport(root, jobId, { kind: 'verify' } as StoredReport, controller.signal))
      .rejects.toThrow('test stop')
    expect(JSON.parse(await fs.readFile(published, 'utf8'))).toEqual(report)
    expect(await fs.readdir(path.join(root, jobId))).toEqual(['report.json'])
  } finally {
    await fs.unlink(path.join(root, 'synthetic-job', 'report.json')).catch(() => undefined)
    await fs.rmdir(path.join(root, 'synthetic-job')).catch(() => undefined)
    await fs.rmdir(root)
  }
})

