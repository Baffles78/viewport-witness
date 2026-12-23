/**
 * "Middle" (owner decision, December 21, 2026): a completed check with a PASS
 * or FAIL verdict is charged, one with an INCONCLUSIVE verdict is not, and its
 * report is delivered free. Fault injection against the real store, the one
 * settlement guard and the real worker. A security-gate scan that confirmed
 * findings is a definite answer even when labelled INCONCLUSIVE: it is charged
 * (tests/paid-definite-answer.test.ts, rule in src/payment/charge-class.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { runViewportCheck } from '../src/worker/browser.js'
import { createJobSettlement, finishCheck, type Settler } from '../src/payment/settlement.js'
import { INCONCLUSIVE_FREE_DETAIL, paymentFields, paymentHoldBody, reportDeliverable, reportReadFailure } from '../src/payment/delivery.js'
import { openReportHandles, readReportFile, readStoredReport } from '../src/report-reader.js'
import { reportResponse } from '../src/api/browser-report-response.js'
import { buildComparison } from '../src/worker/comparison.js'
import { keyReplayBody } from '../src/payment/existing-job.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { makeReport, makeViewport } from './helpers/qa-report-fixtures.js'

vi.mock('../src/worker/browser.js', () => ({ runViewportCheck: vi.fn() }))
// Passes through to the real reader; a test can make one read fail (a transient I/O error).
vi.mock('../src/report-reader.js', async (original) => {
  const real = await original<typeof import('../src/report-reader.js')>()
  return { ...real, readReportFile: vi.fn(real.readReportFile), openReportHandles: vi.fn(real.openReportHandles) }
})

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
/** A read error that may pass on a retry. */
const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' })
const inconclusive = (id: string) => makeReport({ id, status: 'INCONCLUSIVE' })

describe('an INCONCLUSIVE result is not charged and is delivered free', () => {
  it('waives it: settle never called, report delivered, buyer told', async () => {
    const settle = settleOk()
    const id = admit()
    expect(await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), inconclusive(id))).toBe(true)
    expect(settle).not.toHaveBeenCalled()
    const job = store.getJob(id)!
    expect(job).toMatchObject({ status: 'complete', settlementState: 'waived' })
    expect(job.settlementNote).toBe('check_inconclusive')
    expect(job.reportDigest).toMatch(/^[0-9a-f]{64}$/)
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
      expect(paymentFields(store.getJob(id)!)).toEqual({ paymentOutcome: 'settled' })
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
    // Exactly one of the three callers made the change, whichever read finished first.
    expect(outcomes.slice(0, 2).filter((o) => o === 'waived').length + Number(outcomes[2])).toBe(1)
    expect(await settlement.settleFinishedJob(id)).toBe('none')
    expect(await settlement.sweep()).toBe(0)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'waived' })
  })

  it('cannot be both waived and charged: a claimed settle blocks the waiver, a waiver blocks the claim', async () => {
    const claimed = admit()
    await finish(claimed, null, inconclusive(claimed))
    expect(store.settlement.beginSettlement(claimed)).toBe(true)
    expect(store.settlement.waiveInconclusive(claimed, store.getJob(claimed)!.reportDigest!)).toBe(false)
    expect(store.getJob(claimed)?.settlementState).toBe('settling')
    const waived = admit()
    await finish(waived, null, inconclusive(waived))
    expect(store.settlement.waiveInconclusive(waived, 'f'.repeat(64))).toBe(false) // not the digest stored with the held report
    expect(store.settlement.waiveInconclusive(waived, store.getJob(waived)!.reportDigest!)).toBe(true)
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

  it('after a restart a held INCONCLUSIVE report is still delivered free (no signed payment needed); a held PASS one is released', async () => {
    const inconc = admit()
    await finish(inconc, null, inconclusive(inconc))
    const pass = admit()
    await finish(pass, null, makeReport({ id: pass, status: 'PASS' }))
    const settle = settleOk()
    const restarted = new JobStore(path.join(dir, 'vw.db')) // the signed payments are gone
    restarted.init()
    expect(restarted.settlement.releaseUnheldAtStartup('payment_authorization_lost_on_restart')).toBe(0) // both held reports go to the sweep
    expect(await createJobSettlement(restarted, { settle }, { screenshotsDir: dir }).sweep()).toBe(2)
    expect(restarted.getJob(inconc)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    expect(restarted.getJob(inconc)?.idempotencyKey).not.toBeNull()
    expect(await readStoredReport(restarted.getJob(inconc)!, dir)).toMatchObject({ status: 'INCONCLUSIVE' })
    expect(restarted.getJob(pass)).toMatchObject({ status: 'failed', settlementState: 'released', settlementNote: 'payment_authorization_unavailable' })
    expect(settle).not.toHaveBeenCalled()
    restarted.close()
  })

  it('a read error that may pass never discards a held report, before or after the deadline; it is delivered once the read recovers', async () => {
    for (const lapsed of [false, true]) {
      const settle = settleOk()
      const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir, ...(lapsed ? { now: () => Date.now() + 60_000 } : {}) })
      const id = admit(lapsed ? 1_000 : 285_000)
      await finish(id, null, inconclusive(id))
      vi.mocked(readReportFile).mockClear()
      vi.mocked(readReportFile).mockRejectedValue(eio())
      expect(await settlement.settleFinishedJob(id)).toBe('pending')
      expect(vi.mocked(readReportFile)).toHaveBeenCalledTimes(1) // one read per attempt: the worker is never held up
      expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
      expect(store.getJob(id)?.idempotencyKey).not.toBeNull()
      vi.mocked(readReportFile).mockReset() // the outage ends
      expect(await settlement.settleFinishedJob(id)).toBe('waived') // the next sweep
      expect(settle).not.toHaveBeenCalled()
    }
  })

  it('overlapping calls share one attempt, and an unreadable report is final only ten minutes after its deadline', async () => {
    let clock = Date.now()
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir, now: () => clock })
    const id = admit(1_000)
    await finish(id, null, inconclusive(id))
    vi.mocked(readReportFile).mockClear()
    vi.mocked(readReportFile).mockRejectedValue(eio())
    const burst = await Promise.all([1, 2, 3, 4, 5].map(() => settlement.settleFinishedJob(id)))
    expect(burst.filter((o) => o === 'busy')).toHaveLength(4)
    expect(vi.mocked(readReportFile)).toHaveBeenCalledTimes(1) // one attempt, not five
    clock += 5 * 60_000 // past the deadline, within the grace
    expect(await settlement.settleFinishedJob(id)).toBe('pending')
    clock += 11 * 60_000 // the outage never ended: no longer kept
    expect(await settlement.settleFinishedJob(id)).toBe('released')
    expect(settle).not.toHaveBeenCalled()
  })

  it('a stalled read is cut off, never repeated while outstanding, and a late result decides nothing', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir, readTimeoutMs: 10 })
    const id = admit()
    await finish(id, null, inconclusive(id))
    vi.mocked(readReportFile).mockClear()
    let late: (report: unknown) => void = () => undefined
    vi.mocked(readReportFile).mockImplementation(() => new Promise((resolve) => { late = resolve as typeof late }))
    expect(await settlement.settleFinishedJob(id)).toBe('pending') // returns instead of hanging
    expect(await settlement.settleFinishedJob(id)).toBe('pending') // the stalled read is still outstanding: no second one
    expect(vi.mocked(readReportFile)).toHaveBeenCalledTimes(1)
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
    late(makeReport({ id, status: 'PASS' })) // a late result is ignored
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(store.getJob(id)?.settlementState).toBe('authorized')
    vi.mocked(readReportFile).mockReset()
    expect(await createJobSettlement(store, { settle }, { screenshotsDir: dir }).settleFinishedJob(id)).toBe('waived')
    expect(settle).not.toHaveBeenCalled()
  })

  it('a deadline sweep leaves a still-running check alone: a late INCONCLUSIVE report is free, a late PASS stays withheld', async () => {
    const settle = settleOk()
    const lateNow = () => Date.now() + 60_000 // past the deadline, within the worker\'s time
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir, now: lateNow })
    const slow = admit(1_000)
    expect(await settlement.sweep()).toBe(0) // still running: not released
    expect(store.getJob(slow)).toMatchObject({ status: 'running', settlementState: 'authorized' })
    expect(await finish(slow, settlement, inconclusive(slow))).toBe(true) // the worker finishes late
    expect(store.getJob(slow)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    const slowPass = admit(1_000)
    expect(await finish(slowPass, settlement, makeReport({ id: slowPass, status: 'PASS' }))).toBe(false)
    expect(store.getJob(slowPass)).toMatchObject({ status: 'failed', settlementState: 'released', error: 'payment_authorization_expired' })
    // A check that is still running long after its worker would have timed out is released.
    const lost = admit(1_000)
    const much = createJobSettlement(store, { settle }, { screenshotsDir: dir, now: () => Date.now() + 60 * 60_000 })
    expect(await much.sweep()).toBeGreaterThanOrEqual(1)
    expect(store.getJob(lost)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(settle).not.toHaveBeenCalled()
  })

  it('after a restart with no settler a held PASS report is released at once, not left pending to its deadline', async () => {
    const id = admit()
    await finish(id, null, makeReport({ id, status: 'PASS' }))
    const restarted = new JobStore(path.join(dir, 'vw.db'))
    restarted.init()
    expect(await createJobSettlement(restarted, null, { screenshotsDir: dir }).sweep()).toBe(1)
    expect(restarted.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', settlementNote: 'payment_authorization_unavailable' })
    restarted.close()
  })

  it('a PASS report is charged on the one verified read; a failed read holds it instead of releasing it', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    const id = admit()
    await finish(id, null, makeReport({ id, status: 'PASS' }))
    vi.mocked(readReportFile).mockClear()
    vi.mocked(readReportFile).mockRejectedValueOnce(eio())
    expect(await settlement.settleFinishedJob(id)).toBe('pending')
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
    expect(settle).not.toHaveBeenCalled()
    expect(await settlement.settleFinishedJob(id)).toBe('settled')
    expect(settle).toHaveBeenCalledTimes(1)
    expect(vi.mocked(readReportFile)).toHaveBeenCalledTimes(2) // one verified read per attempt, none repeated before the claim
  })

  it('the read cap counts handles whose close is still pending as well as reads in flight', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    const id = admit()
    await finish(id, null, inconclusive(id))
    vi.mocked(readReportFile).mockClear()
    vi.mocked(openReportHandles).mockReturnValue(8) // eight handles still closing
    expect(await settlement.settleFinishedJob(id)).toBe('pending')
    expect(vi.mocked(readReportFile)).not.toHaveBeenCalled()
    vi.mocked(openReportHandles).mockReturnValue(0)
    expect(await settlement.settleFinishedJob(id)).toBe('waived')
  })

  it('one budget: a stalled read plus seven closing handles blocks a new read although each count is below eight', async () => {
    const settlement = createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir, readTimeoutMs: 10 })
    const stalled = admit()
    await finish(stalled, null, inconclusive(stalled))
    const other = admit()
    await finish(other, null, inconclusive(other))
    vi.mocked(readReportFile).mockClear()
    vi.mocked(readReportFile).mockImplementation(() => new Promise(() => undefined)) // one read stays outstanding
    expect(await settlement.settleFinishedJob(stalled)).toBe('pending')
    vi.mocked(readReportFile).mockClear()
    vi.mocked(openReportHandles).mockReturnValue(7)
    expect(await settlement.settleFinishedJob(other)).toBe('pending')
    expect(vi.mocked(readReportFile)).not.toHaveBeenCalled()
  })

  it('a charged report is bound to the bytes it was charged for', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), makeReport({ id, status: 'PASS' }))
    const job = store.getJob(id)!
    expect(job.settlementState).toBe('settled')
    expect((await readStoredReport(job, dir)).status).toBe('PASS')
    writeFileSync(job.reportPath!, JSON.stringify(inconclusive(id))) // replaced after the charge
    await expect(readStoredReport(job, dir)).rejects.toThrow('report_unavailable')
  })

  it('refuses a comparison baseline that is not the report its payment decision was made on', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), inconclusive(id))
    const job = store.getJob(id)!
    writeFileSync(job.reportPath!, JSON.stringify(makeReport({ id })))
    await expect(buildComparison(store, dir, 'cccccccc-0000-4000-8000-00000000ffff', id, {})).rejects.toThrow('baseline_unavailable')
  })

  it('a read error while delivering a free report keeps the not-charged outcome and says to poll again; a damaged report stays final', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), inconclusive(id))
    const job = store.getJob(id)!
    expect(reportReadFailure(job, eio())).toMatchObject({
      status: 503, body: { error: 'report_temporarily_unavailable', nextAction: 'poll_same_job', paymentOutcome: 'not_charged' },
    })
    expect(reportReadFailure(job, eio()).body).toMatchObject({ id })
    expect(reportReadFailure(job, new Error('report_unavailable'))).toMatchObject({
      status: 500, body: { error: 'report_unavailable', nextAction: 'stop', paymentOutcome: 'not_charged' },
    })
    // The same job answers normally on the next poll.
    expect((await readStoredReport(job, dir)).status).toBe('INCONCLUSIVE')
  })

  it('answers an idempotency-key replay of a waived job with the not-charged outcome', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), inconclusive(id))
    expect(keyReplayBody(store.getJob(id)!, 'production')).toMatchObject({ id, idempotent: true, paymentOutcome: 'not_charged' })
  })

  it('never charges a report without an explicit PASS or FAIL status: released and withheld', async () => {
    const settle = settleOk()
    const id = admit()
    const noStatus: Record<string, unknown> = { ...makeReport({ id, status: 'INCONCLUSIVE' }) }
    delete noStatus['status']
    expect(await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), noStatus)).toBe(false)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', settlementNote: 'report_unreadable' })
  })

  it('while the report waits for its verdict, polling says it is being verified, then collected only once the settle is claimed', async () => {
    const id = admit()
    await finish(id, null, makeReport({ id, status: 'PASS' }))
    const held = paymentHoldBody(store.getJob(id)!, 'production')
    expect(held).toMatchObject({ paymentOutcome: 'settling' })
    expect(String(held?.['detail'])).toContain('being verified')
    expect(store.settlement.beginSettlement(id)).toBe(true)
    expect(String(paymentHoldBody(store.getJob(id)!, 'production')?.['detail'])).toContain('being collected')
  })

  it('an expiry sweep that saw the job running cannot discard the report the worker held meanwhile', async () => {
    const settle = settleOk()
    const id = admit(1_000)
    const file = path.join(dir, id, 'report.json')
    mkdirSync(path.dirname(file), { recursive: true })
    const text = JSON.stringify(inconclusive(id))
    writeFileSync(file, text)
    let held = false
    const now = () => {
      if (!held) {
        held = true // the worker finishes right after the sweep read the job as running
        expect(store.settlement.holdCompletedCheck(id, file, createHash('sha256').update(text).digest('hex'))).toBe(true)
      }
      return Date.now() + 60_000 // past the deadline
    }
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir, now })
    expect(await settlement.settleFinishedJob(id)).toBe('pending')
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
    expect(store.getJob(id)?.idempotencyKey).not.toBeNull()
    expect(await settlement.sweep()).toBe(1) // the next pass classifies the held report: free
    expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    expect(settle).not.toHaveBeenCalled()
  })

  it('serves only the report the waiver was decided on', async () => {
    const id = admit()
    await finish(id, createJobSettlement(store, { settle: settleOk() }, { screenshotsDir: dir }), inconclusive(id))
    const job = store.getJob(id)!
    expect((await readStoredReport(job, dir)).status).toBe('INCONCLUSIVE')
    // The file is replaced afterwards with a PASS report: not delivered, with or without the HTTP layer.
    writeFileSync(job.reportPath!, JSON.stringify(makeReport({ id })))
    await expect(readStoredReport(job, dir)).rejects.toThrow('report_unavailable')
    // A waived row without its stored digest fails closed too.
    await expect(readStoredReport({ ...job, reportDigest: null }, dir)).rejects.toThrow('report_unavailable')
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
