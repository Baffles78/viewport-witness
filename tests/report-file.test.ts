import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { expect, it, vi } from 'vitest'
import { persistReport } from '../src/worker/report-file.js'
import { readBrowserReport } from '../src/report-reader.js'
import type { JobRecord, StoredReport } from '../src/types.js'

it('publishes one complete report and does not replace it after cancellation', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-report-'))
  const publishedPaths: string[] = []
  try {
    const jobId = 'synthetic-job'
    const report = { id: jobId, kind: 'check' } as StoredReport
    const controller = new AbortController()
    const published = await persistReport(root, jobId, report, controller.signal)
    publishedPaths.push(published)
    expect(path.dirname(published)).toBe(path.join(root, jobId))
    expect(path.basename(published)).toMatch(/^report-[a-f0-9-]+\.json$/)
    expect(JSON.parse(await fs.readFile(published, 'utf8'))).toEqual(report)
    controller.abort(new Error('test stop'))
    await expect(persistReport(root, jobId, { kind: 'verify' } as StoredReport, controller.signal))
      .rejects.toThrow('test stop')
    expect(JSON.parse(await fs.readFile(published, 'utf8'))).toEqual(report)
    const next = { ...report, contentHash: 'new-revision' } as StoredReport
    const nextPath = await persistReport(root, jobId, next, new AbortController().signal)
    publishedPaths.push(nextPath)
    expect(nextPath).not.toBe(published)
    const read = (reportPath: string) =>
      readBrowserReport({ id: jobId, kind: 'check', reportPath } as JobRecord, root)
    expect(await read(published)).toEqual(report)
    expect(await read(nextPath)).toEqual(next)
    expect((await fs.readdir(path.join(root, jobId))).sort())
      .toEqual(publishedPaths.map((entry) => path.basename(entry)).sort())
  } finally {
    for (const file of publishedPaths) await fs.unlink(file).catch(() => undefined)
    await fs.rmdir(path.join(root, 'synthetic-job')).catch(() => undefined)
    await fs.rmdir(root)
  }
})


it('a delayed old rename cannot replace the report of a succeeding attempt', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'vw-report-race-'))
  const jobId = 'synthetic-job'
  const jobDir = path.join(root, jobId)
  const oldController = new AbortController()
  const rename = fs.rename.bind(fs)
  let continueRename!: () => void
  let entered!: () => void
  const enteredRename = new Promise<void>((resolve) => { entered = resolve })
  const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
    await new Promise<void>((resolve) => {
      continueRename = resolve
      entered()
    })
    await rename(from, to)
  })
  let chosen: string | undefined
  const old = persistReport(root, jobId, { kind: 'check' } as StoredReport, oldController.signal)
  const oldOutcome = old.catch((error: unknown) => error)
  try {
    await enteredRename
    oldController.abort(new Error('old attempt stopped'))
    const newest = { id: jobId, kind: 'check' } as StoredReport
    chosen = await persistReport(root, jobId, newest, new AbortController().signal)
    continueRename()
    expect(await oldOutcome).toEqual(new Error('old attempt stopped'))
    expect(JSON.parse(await fs.readFile(chosen, 'utf8'))).toEqual(newest)
    expect(await fs.readdir(jobDir)).toEqual([path.basename(chosen)])
  } finally {
    renameSpy.mockRestore()
    continueRename?.()
    await oldOutcome
    if (chosen) await fs.unlink(chosen).catch(() => undefined)
    await fs.rmdir(jobDir).catch(() => undefined)
    await fs.rmdir(root)
  }
})
