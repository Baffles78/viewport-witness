/**
 * Charge on success, worker side: a failure after a paid report was held or
 * charged (bookkeeping, a transient store error) never turns the job into a
 * failed check. Only a check that is still running can fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { runViewportCheck } from '../src/worker/browser.js'
import { createJobSettlement, finishCheck, type JobSettlement, type Settler } from '../src/payment/settlement.js'
import { paymentHoldBody } from '../src/payment/delivery.js'
import { admitTestPayment, makeUnknown } from './helpers/paid-rows.js'
import { makeReport, makeViewport } from './helpers/qa-report-fixtures.js'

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

describe('ninth review', () => {
  const admitHeld = async (id: string) => {
    expect(admitTestPayment(store, {
      id, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${id}`, customerId: 'payer',
      network: NET, expiresAt: Date.now() + 86_400_000, unresolvedLimit: 100,
    })).toEqual({ admitted: true })
  }

  it('holds success with an errorMessage, parsed by the pinned x402 client, as unknown', async () => {
    const { HTTPFacilitatorClient } = await import('@x402/core/server')
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ success: true, transaction: TX, network: NET, errorMessage: 'Transfer reverted. Payment was not collected.' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const id = 'cccccccc-0000-4000-8000-000000000010'
      await admitHeld(id)
      const report = makeReport({ id })
      const text = JSON.stringify(report)
      mkdirSync(path.join(dir, id), { recursive: true })
      writeFileSync(path.join(dir, id, 'report.json'), text)
      store.updateJobStatus(id, 'running', { startedAt: Date.now() })
      const settlement = createJobSettlement(store, new HTTPFacilitatorClient({ url }) as unknown as Settler, { screenshotsDir: dir })
      await finishCheck(store, settlement, store.getJob(id)!, path.join(dir, id, 'report.json'), text)
      expect(store.getJob(id)).toMatchObject({
        status: 'payment_pending', settlementState: 'unknown', settlementNote: 'settle_contradictory_response',
      })
      expect(JSON.stringify(store.getJob(id))).not.toContain('reverted')
    } finally {
      server.close()
    }
  })

  it('releases a running job whose failure write was lost, once its deadline passes', async () => {
    const id = 'cccccccc-0000-4000-8000-000000000011'
    await admitHeld(id)
    store.updateJobStatus(id, 'running', { startedAt: Date.now() }) // the worker's failure write never landed
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    const deadline = store.getJob(id)!.settleDeadline!
    expect(await createJobSettlement(store, { settle }, { now: () => deadline - 1 }).sweep()).toBe(0)
    // The worker may still finish a running check (its late INCONCLUSIVE report is free): wait out its timeout first.
    expect(await createJobSettlement(store, { settle }, { now: () => deadline }).sweep()).toBe(0)
    expect(await createJobSettlement(store, { settle }, { now: () => deadline + 5 * 60_000 }).sweep()).toBe(1)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', error: 'payment_authorization_expired' })
    // A worker finishing it afterwards delivers nothing and charges nothing.
    expect(await finishCheck(store, createJobSettlement(store, { settle }), { ...store.getJob(id)!, settlementState: 'authorized' }, path.join(dir, id, 'report.json'), '{}')).toBe(false)
    expect(settle).not.toHaveBeenCalled()
  })
})

describe('tenth review', () => {
  const admitRunning = (id: string) => {
    expect(admitTestPayment(store, {
      id, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${id}`, customerId: 'payer',
      network: NET, expiresAt: Date.now() + 86_400_000, unresolvedLimit: 100, idempotencyKey: `key_${id}`,
    })).toEqual({ admitted: true })
    store.updateJobStatus(id, 'running', { startedAt: Date.now() })
  }

  it('answers "releasing, keep polling" between the failure write and the release', () => {
    const id = 'cccccccc-0000-4000-8000-000000000020'
    admitRunning(id)
    store.updateJobStatus(id, 'failed', { error: 'browser_crashed', onlyFrom: ['running'] }) // release not yet committed
    expect(paymentHoldBody(store.getJob(id)!, 'production')).toMatchObject({
      status: 'failed', nextAction: 'poll_same_job', paymentOutcome: 'releasing',
    })
    expect(store.settlement.release(id, 'check_failed:browser_crashed')).toBe(true)
    expect(paymentHoldBody(store.getJob(id)!, 'production')).toMatchObject({ nextAction: 'stop', paymentOutcome: 'not_charged' })
  })

  it('keeps a released job\'s answer through storage pressure and removes a late, unpublished report', async () => {
    const { RetentionManager } = await import('../src/retention.js')
    const id = 'cccccccc-0000-4000-8000-000000000021'
    admitRunning(id)
    const deadline = store.getJob(id)!.settleDeadline!
    expect(await createJobSettlement(store, { settle: vi.fn() }, { now: () => deadline + 5 * 60_000 }).sweep()).toBe(1)
    mkdirSync(path.join(dir, id), { recursive: true })
    writeFileSync(path.join(dir, id, 'shot.png'), Buffer.alloc(64))
    await new RetentionManager(store, dir, 0).runCleanup()
    expect(existsSync(path.join(dir, id))).toBe(false)
    expect(paymentHoldBody(store.getJob(id)!, 'production')).toMatchObject({ paymentOutcome: 'not_charged', nextAction: 'stop' })
    // The worker resumes and writes its report after the release.
    const late = path.join(dir, id, 'report-late.json')
    mkdirSync(path.dirname(late), { recursive: true })
    writeFileSync(late, '{}')
    expect(await finishCheck(store, null, { ...store.getJob(id)!, settlementState: 'authorized' }, late, '{}')).toBe(false)
    expect(existsSync(late)).toBe(false)
  })
})

describe('eleventh review', () => {
  it('gives a late not-charged outcome a fresh retention period', async () => {
    const { RetentionManager } = await import('../src/retention.js')
    const created = Date.now()
    const ids = ['cccccccc-0000-4000-8000-000000000030', 'cccccccc-0000-4000-8000-000000000031']
    for (const id of ids) {
      expect(admitTestPayment(store, {
        id, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${id}`, customerId: 'payer',
        network: NET, expiresAt: created + 7 * 86_400_000, unresolvedLimit: 100,
      })).toEqual({ admitted: true })
    }
    makeUnknown(store, ids[1]!)
    vi.useFakeTimers({ toFake: ['Date'], now: created + 8 * 86_400_000 })
    try {
      // One payment released late, one unknown payment rejected late by the operator.
      expect(store.settlement.release(ids[0]!, 'payment_authorization_expired')).toBe(true)
      expect(store.settlement.markRejected(ids[1]!, 'operator: never settled')).toBe(true)
      await new RetentionManager(store, dir, 0).runCleanup()
      for (const id of ids) {
        expect(paymentHoldBody(store.getJob(id)!, 'production'), id).toMatchObject({ paymentOutcome: 'not_charged' })
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
