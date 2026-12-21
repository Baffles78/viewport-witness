import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type Browser } from 'playwright'
import type { JobStore } from '../src/db.js'
import type { ArchiveManager } from '../src/archive.js'
import type { StoredReport } from '../src/types.js'
import { persistReport } from '../src/worker/report-file.js'
import { WorkerRunner } from '../src/worker/runner.js'

vi.mock('playwright', () => ({ chromium: { launch: vi.fn() } }))
vi.mock('../src/worker/report-file.js', () => ({ persistReport: vi.fn(), serializeReport: (r: unknown) => JSON.stringify(r) }))

function makeRunner(archive: ArchiveManager | null = null) {
  const jobs = new Map(['first', 'second', 'third'].map((id) => [id, {
    id, status: 'queued', retryCount: 0, reportPath: '',
  }]))
  const store = {
    getJob: (id: string) => jobs.get(id),
    updateJobStatus: (id: string, status: string, fields: object) =>
      Object.assign(jobs.get(id)!, fields, { status }),
    listJobsByStatuses: (statuses: string[]) =>
      [...jobs.values()].filter((job) => statuses.includes(job.status)),
    markJobRetryable: (id: string) => {
      const job = jobs.get(id)!
      job.status = 'retryable'
      job.retryCount++
    },
  } as unknown as JobStore
  const worker = new WorkerRunner(store, '/unused', 100, 'test', archive)
  const internal = worker as unknown as {
    runJob: () => Promise<StoredReport>
    processNext: () => Promise<void>
    browser: Browser
  }
  const result = { kind: 'check' } as StoredReport
  internal.runJob = vi.fn(async () => result)
  internal.browser = { isConnected: () => true, close: vi.fn(async () => undefined) } as unknown as Browser
  vi.mocked(persistReport).mockImplementation(async (_root, job) => `${job}/report.json`)
  return { jobs, worker, internal }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(chromium.launch).mockReset()
  vi.mocked(persistReport).mockReset()
})

describe('queue boundaries', () => {
  it('bounds a blocked report write and permits one retry without success or archiving', async () => {
    vi.useFakeTimers()
    const capture = vi.fn()
    const { jobs, worker } = makeRunner({ capture } as unknown as ArchiveManager)
    vi.mocked(persistReport).mockImplementationOnce((_root, _job, _report, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    )
    await worker.enqueue('first')
    await vi.advanceTimersByTimeAsync(99)
    expect(jobs.get('first')?.status).toBe('running')
    expect(jobs.get('first')?.reportPath).toBe('')
    expect(capture).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(jobs.get('first')).toMatchObject({
      status: 'complete', retryCount: 1, reportPath: 'first/report.json',
    })
    expect(capture).toHaveBeenCalledTimes(1)
    await worker.stop()
  })

  it('does not publish a late report or start another job beside a nonresponsive write', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let finish!: (path: string) => void
    const { jobs, worker } = makeRunner()
    vi.mocked(persistReport).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await worker.enqueue('first')
    await worker.enqueue('second')
    await vi.advanceTimersByTimeAsync(1_100)
    expect(jobs.get('first')).toMatchObject({
      status: 'failed', error: 'job_abort_unresponsive', reportPath: '',
    })
    expect(jobs.get('second')?.status).toBe('queued')
    expect(worker.isHealthy()).toBe(false)
    finish('first/late.json')
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.get('first')).toMatchObject({ status: 'failed', reportPath: '' })
    await worker.stop()
  })

  it('keeps the completed report and processes the next jobs while a secondary copy is stuck', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const capture = vi.fn(() => new Promise(() => undefined))
    const { jobs, worker } = makeRunner({ capture } as unknown as ArchiveManager)
    await worker.enqueue('first')
    await worker.enqueue('second')
    await worker.enqueue('third')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(jobs.get('first')).toMatchObject({ status: 'complete', reportPath: 'first/report.json' })
    expect(jobs.get('second')?.status).toBe('queued')
    await vi.advanceTimersByTimeAsync(1)
    expect(jobs.get('second')?.status).toBe('complete')
    expect(jobs.get('third')?.status).toBe('complete')
    expect(capture).toHaveBeenCalledTimes(1)
    await worker.stop()
  })

  it('does not claim readiness or consume queued jobs before a replacement browser connects', async () => {
    const { jobs, worker, internal } = makeRunner()
    let connect!: (browser: Browser) => void
    vi.mocked(chromium.launch).mockReturnValue(new Promise((resolve) => { connect = resolve }))
    const replacement = internal.browser
    internal.browser = { isConnected: () => false } as Browser
    await worker.enqueue('first')
    expect(worker.isHealthy()).toBe(false)
    expect(worker.recoverQueuedJobs()).toBe(0)
    expect(worker.recoverQueuedJobs()).toBe(0)
    expect(chromium.launch).toHaveBeenCalledTimes(1)
    expect(jobs.get('first')?.status).toBe('queued')
    connect(replacement)
    await vi.waitFor(() => expect(jobs.get('first')?.status).toBe('complete'))
    expect(worker.isHealthy()).toBe(true)
    await worker.stop()
    expect(worker.isHealthy()).toBe(false)
  })
})
