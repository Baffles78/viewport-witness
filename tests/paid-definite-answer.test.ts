/**
 * "Middle" (owner decision, December 21, 2026): you pay when you get an
 * answer. A security-gate scan that found only medium or low issues is labelled
 * INCONCLUSIVE but is a definite answer, so it is charged like a PASS or FAIL.
 * Only a check that reached no conclusion is free. Fault injection against the
 * real store, the one settlement guard and the real worker path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { createJobSettlement, finishCheck } from '../src/payment/settlement.js'
import { paymentFields, paymentHoldBody, reportDeliverable } from '../src/payment/delivery.js'
import { readStoredReport } from '../src/report-reader.js'
import { reportResponse } from '../src/api/browser-report-response.js'
import { fetchBoundedHtml } from '../src/web-products.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { fetchedPage, makeSecurityReport, type SecurityScan } from './helpers/security-report-fixtures.js'

vi.mock('../src/web-products.js', async (original) => ({ ...(await original<typeof import('../src/web-products.js')>()), fetchBoundedHtml: vi.fn() }))

const NET = 'eip155:8453'
let dir: string
let store: JobStore
let next = 0
let txCount = 0
const settleOk = () => vi.fn(async () => ({ success: true, transaction: '0x' + String(++txCount).padStart(64, 'e'), network: NET }))

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-definite-'))
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
})
afterEach(() => {
  vi.resetAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function admit(deadlineIn = 285_000): string {
  const id = `eeeeeeee-0000-4000-8000-${String(++next).padStart(12, '0')}`
  expect(admitTestPayment(store, {
    id, url: 'https://example.com', kind: 'security', request: {}, paymentId: `pid_${id}`, customerId: 'payer',
    idempotencyKey: `key_${id}`, network: NET, expiresAt: Date.now() + 7 * 86_400_000, unresolvedLimit: 100,
    settleDeadline: Date.now() + deadlineIn,
  })).toEqual({ admitted: true })
  store.updateJobStatus(id, 'running', { startedAt: Date.now() })
  return id
}

async function finish(id: string, settlement: ReturnType<typeof createJobSettlement> | null, report: object, damage?: (file: string) => void) {
  const file = path.join(dir, id, 'report.json')
  mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify(report)
  writeFileSync(file, text)
  damage?.(file)
  return finishCheck(store, settlement, store.getJob(id)!, file, text)
}
const undetermined = (id: string) => ({ ...makeSecurityReport(id, 'medium_low'), findings: [] })

describe('a security scan with medium or low findings is a definite answer: charged', () => {
  it('settles it once, withholds the report until then, and keeps the INCONCLUSIVE label', async () => {
    const settle = settleOk()
    const id = admit()
    const report = makeSecurityReport(id, 'medium_low')
    expect(report.status).toBe('INCONCLUSIVE')
    expect(await finish(id, null, report)).toBe(false) // held: nothing settles without a settler
    expect(reportDeliverable(store.getJob(id)!)).toBe(false)
    expect(paymentHoldBody(store.getJob(id)!, 'production')).toMatchObject({ paymentOutcome: 'settling' })
    expect(await createJobSettlement(store, { settle }, { screenshotsDir: dir }).settleFinishedJob(id)).toBe('settled')
    expect(settle).toHaveBeenCalledTimes(1)
    const job = store.getJob(id)!
    expect(job).toMatchObject({ status: 'complete', settlementState: 'settled' })
    expect(reportDeliverable(job)).toBe(true)
    expect(paymentFields(job)).toEqual({}) // charged: no not_charged field
    expect(reportResponse(await readStoredReport(job, dir), '0')).toMatchObject({ status: 'INCONCLUSIVE', id })
  })

  it('charges every scan outcome that confirmed something, and waives one that confirmed nothing', async () => {
    const cases: Array<[string, object, 'settled' | 'waived']> = [
      ['clean PASS', makeSecurityReport('x', 'clean'), 'settled'],
      ['high FAIL', makeSecurityReport('x', 'high'), 'settled'],
      ['medium/low INCONCLUSIVE', makeSecurityReport('x', 'medium_low'), 'settled'],
      ['INCONCLUSIVE, nothing confirmed', undetermined('x'), 'waived'],
    ]
    for (const [name, template, expected] of cases) {
      const settle = settleOk()
      const id = admit()
      await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), { ...template, id })
      expect(store.getJob(id)?.settlementState, name).toBe(expected)
      expect(settle, name).toHaveBeenCalledTimes(expected === 'settled' ? 1 : 0)
    }
  })

  it('is never waived, even with the facilitator failing, no settler, an expired authorization or a restart', async () => {
    // A facilitator fault holds the report as unknown (never delivered, never waived).
    const faulty = admit()
    await finish(faulty, createJobSettlement(store, { settle: vi.fn(async () => { throw new Error('socket hang up') }) }, { screenshotsDir: dir, timeoutMs: 5 }), makeSecurityReport(faulty, 'medium_low'))
    expect(store.getJob(faulty)).toMatchObject({ status: 'payment_pending', settlementState: 'unknown' })
    // No facilitator configured: it stays pending, not waived.
    const noSettler = admit()
    await finish(noSettler, createJobSettlement(store, null, { screenshotsDir: dir }), makeSecurityReport(noSettler, 'medium_low'))
    expect(store.getJob(noSettler)).toMatchObject({ status: 'payment_pending', settlementState: 'authorized' })
    // The authorization lapsed before the settle: released unpaid, report withheld, not waived.
    const lapsed = admit(1_000)
    const settle = settleOk()
    await finish(lapsed, createJobSettlement(store, { settle }, { screenshotsDir: dir, now: () => Date.now() + 60_000 }), makeSecurityReport(lapsed, 'medium_low'))
    expect(store.getJob(lapsed)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(reportDeliverable(store.getJob(lapsed)!)).toBe(false)
    expect(settle).not.toHaveBeenCalled()
    // A restart drops the signed payment: a charged report is released unpaid, never waived.
    const restarted = new JobStore(path.join(dir, 'vw.db'))
    restarted.init()
    await createJobSettlement(restarted, { settle }, { screenshotsDir: dir }).sweep()
    expect(restarted.getJob(noSettler)).toMatchObject({ status: 'failed', settlementState: 'released', settlementNote: 'payment_authorization_unavailable' })
    expect(restarted.getJob(faulty)?.settlementState).toBe('unknown')
    expect(settle).not.toHaveBeenCalled()
    restarted.close()
  })

  it('after a restart a held report that reached no conclusion is waived while a held scan with findings is released unpaid', async () => {
    const none = admit()
    await finish(none, null, { ...undetermined(none), id: none })
    const findings = admit()
    await finish(findings, null, makeSecurityReport(findings, 'medium_low'))
    const settle = settleOk()
    const restarted = new JobStore(path.join(dir, 'vw.db'))
    restarted.init()
    expect(await createJobSettlement(restarted, { settle }, { screenshotsDir: dir }).sweep()).toBe(2)
    expect(restarted.getJob(none)).toMatchObject({ status: 'complete', settlementState: 'waived' })
    expect(restarted.getJob(findings)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(settle).not.toHaveBeenCalled()
    restarted.close()
  })

  it('cannot become free by swapping the findings out of a held report', async () => {
    const settle = settleOk()
    const id = admit()
    const held = makeSecurityReport(id, 'medium_low')
    // The check wrote findings; the file is replaced by the same scan with its findings removed.
    expect(await finish(id, createJobSettlement(store, { settle }, { screenshotsDir: dir }), held, (file) => writeFileSync(file, JSON.stringify({ ...held, findings: [] })))).toBe(false)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released' })
    expect(store.settlement.waiveInconclusive(id, 'f'.repeat(64))).toBe(false)
    expect(settle).not.toHaveBeenCalled()
  })

  it('a retry with the same key recovers the same job, never charging twice', async () => {
    const settle = settleOk()
    const settlement = createJobSettlement(store, { settle }, { screenshotsDir: dir })
    const id = admit()
    await finish(id, settlement, makeSecurityReport(id, 'medium_low'))
    await Promise.all([settlement.settleFinishedJob(id), settlement.settleFinishedJob(id), settlement.sweep()])
    expect(settle).toHaveBeenCalledTimes(1)
    expect(admitTestPayment(store, {
      id: 'eeeeeeee-0000-4000-8000-999999999999', url: 'https://example.com', kind: 'security', request: {},
      paymentId: 'another_payment', idempotencyKey: `key_${id}`, customerId: 'payer', network: NET, expiresAt: Date.now() + 1e6, unresolvedLimit: 100,
    })).toMatchObject({ admitted: false, reason: 'key_bound', existing: { id, settlementState: 'settled' } })
  })
})

describe('through the real worker', () => {
  async function scan(page: SecurityScan, settle: ReturnType<typeof settleOk>) {
    vi.mocked(fetchBoundedHtml).mockResolvedValue(fetchedPage(page))
    const id = admit(285_000)
    store.updateJobStatus(id, 'queued')
    const worker = new WorkerRunner(store, dir, 30_000, 'production', null, createJobSettlement(store, { settle }, { screenshotsDir: dir }))
    await (worker as unknown as { runJobWithTimeout(item: object): Promise<void> }).runJobWithTimeout({ jobId: id, paymentMode: 'production' })
    return { id, job: store.getJob(id)! }
  }

  it('a page with only medium and low findings is charged; a clean page and a high finding too', async () => {
    for (const page of ['medium_low', 'clean', 'high'] as const) {
      const settle = settleOk()
      const { job } = await scan(page, settle)
      expect(job, page).toMatchObject({ status: 'complete', settlementState: 'settled', error: null })
      expect(settle, page).toHaveBeenCalledTimes(1)
    }
  })

  it('the scan label stays INCONCLUSIVE for medium and low findings', async () => {
    const { job } = await scan('medium_low', settleOk())
    expect(await readStoredReport(job, dir)).toMatchObject({ kind: 'security', status: 'INCONCLUSIVE' })
  })
})
