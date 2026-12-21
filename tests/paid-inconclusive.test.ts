/**
 * "Middle" (owner decision, December 21, 2026): a completed check with a PASS
 * or FAIL verdict is charged, one with an INCONCLUSIVE verdict is not, and its
 * report is delivered free. Fault injection against the real store, the one
 * settlement guard and the real worker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { runViewportCheck } from '../src/worker/browser.js'
import { createJobSettlement, finishCheck, type Settler } from '../src/payment/settlement.js'
import { INCONCLUSIVE_FREE_DETAIL, paymentFields, paymentHoldBody, reportDeliverable } from '../src/payment/delivery.js'
import { readStoredReport } from '../src/report-reader.js'
import { reportResponse } from '../src/api/browser-report-response.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { makeReport, makeViewport } from './helpers/qa-report-fixtures.js'

vi.mock('../src/worker/browser.js', () => ({ runViewportCheck: vi.fn() }))

const NET = 'eip155:8453'
const TX = '0x' + 'cd'.repeat(32)
let dir: string
let store: JobStore
let next = 0

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-inconclusive-'))
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
})
afterEach(() => {
  vi.resetAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

// One transaction pays for one job, so every settle gets its own.
let txCount = 0
const settleOk = () => vi.fn(async () => ({ success: true, transaction: TX.slice(0, 40) + String(++txCount).padStart(26, '0'), network: NET }))

function admit(deadlineIn = 285_000, start = true): string {
  const id = `dddddddd-0000-4000-8000-${String(++next).padStart(12, '0')}`
  expect(admitTestPayment(store, {
    id, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${id}`, customerId: 'payer',
    idempotencyKey: `key_${id}`, network: NET, expiresAt: Date.now() + 7 * 86_400_000, unresolvedLimit: 100,
    settleDeadline: Date.now() + deadlineIn,
  })).toEqual({ admitted: true })
  if (start) store.updateJobStatus(id, 'running', { startedAt: Date.now() })
  return id
}

/** Write a finished check's report and hand it to the worker hook. */
async function finish(id: string, settlement: ReturnType<typeof createJobSettlement> | null, report: object, damage?: (file: string) => void) {
  const file = path.join(dir, id, 'report.json')
  mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify(report)
  writeFileSync(file, text)
  damage?.(file)
  return finishCheck(store, settlement, store.getJob(id)!, file, text)
}
const inconclusive = (id: string) => makeReport({ id, status: 'INCONCLUSIVE' })

describe('an INCONCLUSIVE result is not charged and is delivered free', () => {
  it('waives it: settle never called, report delivered, buyer told', async () => {
    const settle = settleOk()
    const id = admit()
    expect(await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), inconclusive(id))).toBe(true)
    expect(settle).not.toHaveBeenCalled()
    const job = store.getJob(id)!
    expect(job).toMatchObject({ status: 'complete', settlementState: 'waived', settlementNote: 'check_inconclusive' })
    expect(job.settlementTx ?? null).toBeNull()
    expect(reportDeliverable(job)).toBe(true)
    expect(paymentHoldBody(job, 'production')).toBeNull()
    expect(paymentFields(job)).toEqual({ paymentOutcome: 'not_charged', paymentDetail: INCONCLUSIVE_FREE_DETAIL })
    expect(INCONCLUSIVE_FREE_DETAIL).toContain('not charged')
    const report = await readStoredReport(job, dir)
    expect(reportResponse(report, '0.12')).toMatchObject({ status: 'INCONCLUSIVE', id })
    // The signed payment is dropped, so nothing can collect it later.
    expect(store.settlement.getAuthorization(id)).toBeNull()
    expect(store.settlement.isHeld(id)).toBe(false)
  })

  it('charges PASS and FAIL as before', async () => {
    for (const status of ['PASS', 'FAIL'] as const) {
      const settle = settleOk()
      const id = admit()
      expect(await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), makeReport({ id, status }))).toBe(true)
      expect(settle, status).toHaveBeenCalledTimes(1)
      expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'settled' })
      expect(paymentFields(store.getJob(id)!)).toEqual({})
    }
  })

  it('never charges an INCONCLUSIVE result even if the facilitator would fail or hang', async () => {
    for (const settle of [vi.fn(async () => { throw new Error('socket hang up') }), vi.fn(() => new Promise<never>(() => undefined))]) {
      const id = admit()
      await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir, timeoutMs: 5 }), inconclusive(id))
      expect(settle).not.toHaveBeenCalled()
      expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    }
  })

  it('delivers it free when no facilitator is configured, or the authorization already lapsed', async () => {
    const noSettler = admit()
    await finish(noSettler, createJobSettlement(store, null, { screenshotsDir: dir }), inconclusive(noSettler))
    expect(store.getJob(noSettler)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    // A slow check is the usual cause of an inconclusive result: nothing is collected, so the lapse does not matter.
    const lapsed = admit(1_000)
    const settle = settleOk()
    await finish(lapsed, createJobSettlement(store, { settle }, { screenshotsDir: dir, now: () => Date.now() + 60_000 }), inconclusive(lapsed))
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(lapsed)).toMatchObject({ status: 'complete', settlementState: 'waived' })
  })

  it('does one thing under duplicate and concurrent calls, and a sweep after it changes nothing', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    const id = admit()
    await finish(id, null, inconclusive(id)) // held, no settlement run yet (process stopped here)
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
    expect(paymentHoldBody(store.getJob(id)!, 'production')).toMatchObject({ paymentOutcome: 'settling' })
    const outcomes = await Promise.all([settlement.settleFinishedJob(id), settlement.settleFinishedJob(id), settlement.sweep()])
    expect(outcomes.slice(0, 2).filter((o) => o === 'waived')).toHaveLength(1)
    expect(await settlement.settleFinishedJob(id)).toBe('none')
    expect(await settlement.sweep()).toBe(0)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'waived' })
  })

  it('cannot be both waived and charged: a claimed settle blocks the waiver, a waiver blocks the claim', async () => {
    const claimed = admit()
    await finish(claimed, null, inconclusive(claimed))
    expect(store.settlement.beginSettlement(claimed)).toBe(true)
    expect(store.settlement.waiveInconclusive(claimed)).toBe(false)
    expect(store.getJob(claimed)?.settlementState).toBe('settling')
    const waived = admit()
    await finish(waived, null, inconclusive(waived))
    expect(store.settlement.waiveInconclusive(waived)).toBe(true)
    expect(store.settlement.beginSettlement(waived)).toBe(false)
    expect(store.settlement.release(waived, 'late')).toBe(false)
    expect(store.getJob(waived)?.settlementState).toBe('waived')
  })

  it('keeps a retry on the same job: the key stays bound and the same payment cannot start another', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), inconclusive(id))
    const retry = (paymentId: string) => admitTestPayment(store, {
      id: 'dddddddd-0000-4000-8000-999999999999', url: 'https://example.com', kind: 'check', request: {},
      paymentId, idempotencyKey: `key_${id}`, customerId: 'payer', network: NET, expiresAt: Date.now() + 1e6, unresolvedLimit: 100,
    })
    expect(retry('another_payment')).toMatchObject({ admitted: false, reason: 'key_bound', existing: { id, settlementState: 'waived' } })
    expect(admitTestPayment(store, {
      id: 'dddddddd-0000-4000-8000-999999999998', url: 'https://example.com', kind: 'check', request: {},
      paymentId: `pid_${id}`, customerId: 'payer', network: NET, expiresAt: Date.now() + 1e6, unresolvedLimit: 100,
    })).toMatchObject({ admitted: false, reason: 'payment_exists' })
  })

  it('never waives, and never delivers, a report that is not the one the check wrote', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    // Damaged between writing and holding: the digest no longer matches.
    const id = admit()
    expect(await finish(id, settlement, inconclusive(id), (file) => writeFileSync(file, JSON.stringify(inconclusive(id)).replace('"viewports"', '"Viewports"')))).toBe(false)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', settlementNote: 'report_unreadable' })
    // A PASS report swapped in for the INCONCLUSIVE one is not waived either.
    const swapped = admit()
    expect(await finish(swapped, settlement, inconclusive(swapped), (file) => writeFileSync(file, JSON.stringify(makeReport({ id: swapped }))))).toBe(false)
    expect(store.getJob(swapped)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(settle).not.toHaveBeenCalled()
  })

  it('after a restart the held payment is gone: released and withheld, never charged', async () => {
    const id = admit()
    await finish(id, null, inconclusive(id))
    expect(store.settlement.getAuthorization(id)).not.toBeNull()
    const settle = settleOk()
    const restarted = new JobStore(path.join(dir, 'vw.db'))
    restarted.init()
    expect(restarted.settlement.releaseUnheldAtStartup('payment_authorization_lost_on_restart')).toBe(1)
    expect(await createJobSettlement(restarted, { settle }).sweep()).toBe(0)
    expect(restarted.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(settle).not.toHaveBeenCalled()
    restarted.close()
  })

  it('does not waive a report that is not explicitly INCONCLUSIVE: it is charged', async () => {
    const settle = settleOk()
    const id = admit()
    const noStatus: Record<string, unknown> = { ...makeReport({ id, status: 'INCONCLUSIVE' }) }
    delete noStatus['status']
    await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), noStatus)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(store.getJob(id)?.settlementState).toBe('settled')
  })

  it('a failed check is still released and withheld, not waived', async () => {
    const settle = settleOk()
    const id = admit()
    store.updateJobStatus(id, 'failed', { completedAt: Date.now(), error: 'browser_crashed', onlyFrom: ['running'] })
    expect(await createJobSettlement(store, { settle }).settleFinishedJob(id)).toBe('released')
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(reportDeliverable(store.getJob(id)!)).toBe(false)
  })
})

describe('through the real worker', () => {
  async function run(viewport: (v: 'phonePortrait' | 'phoneLandscape' | 'desktop') => object, settle: Settler['settle']) {
    vi.mocked(runViewportCheck).mockImplementation(async (_browser, vp, _url, _dir, jobId) => {
      const shot = path.join(dir, jobId, `${vp}.png`)
      mkdirSync(path.dirname(shot), { recursive: true })
      writeFileSync(shot, Buffer.alloc(8))
      return { ...makeViewport(vp), ...viewport(vp), screenshotPath: shot } as never
    })
    const id = admit(285_000, false)
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    const worker = new WorkerRunner(store, dir, 30_000, 'production', null, settlement)
    const internal = worker as unknown as { browser: object; runJobWithTimeout(item: object): Promise<void> }
    internal.browser = {}
    await internal.runJobWithTimeout({ jobId: id, paymentMode: 'production' })
    return { id, job: store.getJob(id)! }
  }

  it('an incomplete scan finishes INCONCLUSIVE, free and delivered', async () => {
    const settle = settleOk()
    const { id, job } = await run(() => ({ screenshotBytes: 0 }), settle)
    expect((await readStoredReport(job, dir)).kind).toBe('check')
    expect(JSON.parse(readFileSync(job.reportPath!, 'utf8')).status).toBe('INCONCLUSIVE')
    expect(settle).not.toHaveBeenCalled()
    expect(job).toMatchObject({ id, status: 'complete', settlementState: 'waived', error: null })
  })

  it('a clean page (PASS) and a broken page (FAIL) are charged', async () => {
    const pass = settleOk()
    expect((await run(() => ({}), pass)).job).toMatchObject({ status: 'complete', settlementState: 'settled' })
    const fail = settleOk()
    expect((await run(() => ({ overflowDetected: true }), fail)).job).toMatchObject({ status: 'complete', settlementState: 'settled' })
    expect(pass).toHaveBeenCalledTimes(1)
    expect(fail).toHaveBeenCalledTimes(1)
  })
})
