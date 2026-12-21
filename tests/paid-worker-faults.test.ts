/**
 * Charge on success, worker side: a failure after a paid report was held or
 * charged (bookkeeping, a transient store error) never turns the job into a
 * failed check. Only a check that is still running can fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { runViewportCheck } from '../src/worker/browser.js'
import { createJobSettlement, type JobSettlement, type Settler } from '../src/payment/settlement.js'
import { paymentHoldBody } from '../src/payment/delivery.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { makeViewport } from './helpers/qa-report-fixtures.js'

vi.mock('../src/worker/browser.js', () => ({ runViewportCheck: vi.fn() }))

const NET = 'eip155:8453'
const TX = '0x' + 'ab'.repeat(32)
let dir: string
let store: JobStore

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-worker-faults-'))
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
  vi.mocked(runViewportCheck).mockImplementation(async (_browser, viewport, _url, _dir, jobId) => {
    const shot = path.join(dir, jobId, `${viewport}.png`)
    mkdirSync(path.dirname(shot), { recursive: true })
    writeFileSync(shot, Buffer.alloc(8))
    return { ...makeViewport(viewport), screenshotPath: shot }
  })
})
afterEach(() => {
  vi.resetAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Run one paid check through the real worker, with a settlement that throws after it settles. */
async function runPaidCheck(settle: Settler['settle']) {
  const id = 'cccccccc-0000-4000-8000-000000000001'
  expect(admitTestPayment(store, {
    id, url: 'https://example.com', kind: 'check', request: {}, paymentId: 'pid_fault', customerId: 'payer',
    network: NET, expiresAt: Date.now() + 86_400_000, unresolvedLimit: 100,
  })).toEqual({ admitted: true })
  const real = createJobSettlement(store, { settle }, { screenshotsDir: dir })
  const settlement: JobSettlement = {
    sweep: () => real.sweep(),
    async settleFinishedJob(jobId) {
      await real.settleFinishedJob(jobId)
      throw new Error('database is locked') // bookkeeping failure after the settle
    },
  }
  const worker = new WorkerRunner(store, dir, 30_000, 'production', null, settlement)
  const internal = worker as unknown as { browser: object; runJobWithTimeout(item: object): Promise<void> }
  internal.browser = {}
  await internal.runJobWithTimeout({ jobId: id, paymentMode: 'production' })
  return store.getJob(id)!
}

describe('worker faults after a paid report is held', () => {
  it('keeps a charged report complete and deliverable', async () => {
    const job = await runPaidCheck(async () => ({ success: true, transaction: TX, network: NET }))
    expect(job).toMatchObject({ status: 'complete', settlementState: 'settled', error: null })
    expect(paymentHoldBody(job, 'production')).toBeNull()
  })

  it('keeps an uncertain settle held for reconciliation, not failed', async () => {
    const job = await runPaidCheck(async () => { throw new Error('socket hang up') })
    expect(job).toMatchObject({ status: 'payment_pending', settlementState: 'unknown' })
  })

  it('still fails a check that is running', () => {
    const id = 'cccccccc-0000-4000-8000-000000000002'
    store.createJob({ id, url: 'https://example.com', idempotencyKey: null, expiresAt: Date.now() + 1e6 })
    store.updateJobStatus(id, 'running', { startedAt: Date.now() })
    expect(store.updateJobStatus(id, 'failed', { error: 'browser_crashed', onlyFrom: ['running'] })).toBe(true)
    store.updateJobStatus(id, 'complete', {})
    expect(store.updateJobStatus(id, 'failed', { error: 'late', onlyFrom: ['running'] })).toBe(false)
  })
})

describe('contradictory facilitator responses', () => {
  it('holds success-with-error as unknown instead of delivering', async () => {
    const job = await runPaidCheck(async () => ({ success: true, transaction: TX, network: NET, errorReason: 'insufficient_funds' }))
    expect(job).toMatchObject({ status: 'payment_pending', settlementState: 'unknown', settlementNote: 'settle_contradictory_response' })
  })
})
