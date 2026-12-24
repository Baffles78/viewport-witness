import { describe, expect, it } from 'vitest'
import { markServed, retriesTimeout, takeFairly } from '../src/worker/fair-queue.js'
import { WorkerRunner } from '../src/worker/runner.js'
import type { JobStore } from '../src/db.js'

const payers: Record<string, string | null> = { a1: 'A', a2: 'A', a3: 'A', b1: 'B', free: null }
const payerOf = (id: string) => payers[id] ?? null
const queueOf = (...ids: string[]) => ids.map((jobId) => ({ jobId }))

describe('fair worker queue', () => {
  const served = (entries: Array<[string, number]>) => new Map(entries)

  it('serves another payer before a payer runs a second job', () => {
    const queue = queueOf('a2', 'a3', 'b1')
    expect(takeFairly(queue, served([['A', 0]]), payerOf)?.jobId).toBe('b1')
    expect(queue.map((item) => item.jobId)).toEqual(['a2', 'a3'])
  })

  it('keeps first-in-first-out order when no one else is waiting', () => {
    expect(takeFairly(queueOf('a2', 'a3'), served([['A', 0]]), payerOf)?.jobId).toBe('a2')
    expect(takeFairly(queueOf('a1', 'b1'), served([]), payerOf)?.jobId).toBe('a1')
    expect(takeFairly([], served([]), payerOf)).toBeUndefined()
  })

  it('does not let two identities take every turn from a third payer', () => {
    payers['c1'] = 'C'
    const lastServed = served([])
    const queue = queueOf('a1', 'b1', 'a2', 'a3', 'c1')
    const order: string[] = []
    for (let turn = 0; queue.length; turn++) {
      const item = takeFairly(queue, lastServed, payerOf)!
      markServed(lastServed, payerOf(item.jobId), turn)
      order.push(item.jobId)
    }
    expect(order.indexOf('c1')).toBe(2)
  })

  it('gives unlabelled jobs one shared turn instead of resetting fairness', () => {
    const lastServed = served([['', 1], ['A', 0]])
    expect(takeFairly(queueOf('free', 'a2'), lastServed, payerOf)?.jobId).toBe('a2')
  })

  it('keeps the served map bounded', () => {
    const lastServed = served([])
    for (let i = 0; i < 1500; i++) markServed(lastServed, `p${i}`, i)
    expect(lastServed.size).toBe(1000)
  })

  it('alternates payers end to end in the worker', async () => {
    const jobs = new Map(Object.keys(payers).filter((id) => id !== 'free').map((id) => [id, {
      id, status: 'queued', retryCount: 0, customerId: payers[id],
    }]))
    const store = {
      getJob: (id: string) => jobs.get(id),
      updateJobStatus: (id: string, status: string) => { jobs.get(id)!.status = status },
    } as unknown as JobStore
    const runner = new WorkerRunner(store, '/tmp', 1000, 'test')
    const order: string[] = []
    const internal = runner as unknown as {
      runJobWithTimeout: (item: { jobId: string }) => Promise<void>
      queue: Array<{ jobId: string; paymentMode: string }>
      browser: unknown
    }
    internal.browser = { isConnected: () => true }
    internal.runJobWithTimeout = async (item) => { order.push(item.jobId) }
    internal.queue.push(...['a1', 'a2', 'a3', 'b1'].map((jobId) => ({ jobId, paymentMode: 'test' })))
    await (runner as unknown as { processNext: () => Promise<void> }).processNext()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['a1', 'b1', 'a2', 'a3'])
  })
})

describe('timeout retry', () => {
  it('does not give a timed-out paid check a second free run', () => {
    expect(retriesTimeout({ settlementState: 'authorized' }, 1)).toBe(false)
  })

  it('still retries an unpaid check once', () => {
    expect(retriesTimeout({}, 1)).toBe(true)
    expect(retriesTimeout({}, 2)).toBe(false)
  })

  it('fails a timed-out paid job instead of requeueing it', async () => {
    const job = { id: 'paid', status: 'queued', retryCount: 0, settlementState: 'authorized', error: '' }
    const store = {
      getJob: () => job,
      updateJobStatus: (_id: string, status: string, fields?: { error?: string }) => {
        job.status = status
        job.error = fields?.error ?? job.error
      },
      markJobRetryable: () => { job.status = 'retryable'; job.retryCount++ },
    } as unknown as JobStore
    const runner = new WorkerRunner(store, '/tmp', 1, 'production')
    const internal = runner as unknown as {
      runJob: (_item: unknown, signal: AbortSignal) => Promise<never>
      runJobWithTimeout: (item: { jobId: string; paymentMode: string }) => Promise<void>
      queue: unknown[]
    }
    internal.runJob = (_item, signal) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('job_aborted')), { once: true })
    })
    await internal.runJobWithTimeout({ jobId: job.id, paymentMode: 'production' })
    expect(job.status).toBe('failed')
    expect(job.error).toBe('job_timeout')
    expect(internal.queue).toHaveLength(0)
  })
})
