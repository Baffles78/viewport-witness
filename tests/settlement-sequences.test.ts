/**
 * Charge on success: seeded randomized event sequences against the real
 * SQLite store and the one settlement guard the worker uses.
 *
 * Contract checked after every event (docs/PAID-ADMISSION-RECOVERY.md):
 *  C1 A settle is dispatched at most once per paid job (no double charge).
 *  C2 A settle is dispatched only for a completed check whose report is held,
 *     readable, and byte-for-byte the report the check wrote.
 *  C3 A failed check, or an expired authorization, is never settled.
 *  C4 A report is deliverable only once its payment is settled, or waived.
 *  C5 settled, waived, released and rejected are terminal; a settled or waived
 *     job stays complete.
 *  C6 A payment that may have been collected is never released as unpaid.
 *  C7 Unresolved payments (authorized, settling, unknown) never expire, and
 *     storage cleanup never deletes them or their evidence.
 *  C8 A settle is never dispatched once the authorization's deadline passed.
 *  C9 A payment is admitted once, ever: not again after its job was released
 *     or deleted, with or without its original idempotency key.
 *  C10 "Middle": a report that reached no conclusion (INCONCLUSIVE with no
 *     confirmed finding) is never charged (never dispatched, never settling,
 *     unknown or settled) and a waived job is exactly such a report the check
 *     wrote, delivered free. A report is never both waived and charged.
 *  C11 A definite answer is never waived: PASS, FAIL, and a security scan with
 *     any finding, including the scan whose label is INCONCLUSIVE because it
 *     found only medium or low issues. The kind of job varies per sequence.
 * Settle dispatches are recorded by the fake facilitator and asserted after
 * each event, so a production catch block cannot swallow a failed check.
 * A failing run prints its seed so it can be replayed with SEQUENCE_SEED.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { JobStore } from '../src/db.js'
import { RetentionManager } from '../src/retention.js'
import { createJobSettlement, finishCheck, refuseExpiredStart, type JobSettlement, type Settler } from '../src/payment/settlement.js'
import { reportDeliverable } from '../src/payment/delivery.js'
import type { JobRecord } from '../src/types.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { makeReport } from './helpers/qa-report-fixtures.js'
import { makeSecurityReport } from './helpers/security-report-fixtures.js'
import type { StoredReport } from '../src/types.js'
import { reportResponse } from '../src/api/browser-report-response.js'

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type SettleMode = 'success' | 'not_success' | 'throw' | 'timeout'
const EVENTS = [
  'start', 'complete', 'fail', 'retryable', 'sweep', 'duplicate', 'concurrent', 'crash',
  'crash_mid_settle', 'advance_time', 'operator', 'mode', 'cleanup', 'readmit', 'corrupt',
] as const
const HELD = ['authorized', 'settling', 'unknown']

afterEach(() => vi.useRealTimers())

/** How often the rarer branches ran, so the suite can prove it exercised them. */
const coverage = {
  crashMidSettle: 0, findingsChargedAsInconclusive: 0, securityWaived: 0, waived: 0, waivedKeptThroughCleanup: 0, inconclusiveNotWaived: 0, outcomeKeptThroughCleanup: 0, expiredRelease: 0, heldThroughCleanup: 0, readmitAfterDelete: 0, corruptedHeld: 0,
}

/**
 * A finished report for a check or security job and whether the buyer must get it free. The oracle is this table,
 * not the guard under test: only an INCONCLUSIVE report that confirmed nothing is free.
 */
function reportFor(id: string, kind: 'check' | 'security', pick: <T>(items: readonly T[]) => T): { report: StoredReport; free: boolean } {
  if (kind === 'check') {
    const status = pick(['PASS', 'FAIL', 'PASS', 'INCONCLUSIVE'] as const)
    return { report: makeReport({ id, status }), free: status === 'INCONCLUSIVE' }
  }
  const outcome = pick(['clean', 'high', 'medium_low', 'nothing_confirmed'] as const)
  if (outcome === 'nothing_confirmed') return { report: { ...makeSecurityReport(id, 'medium_low'), findings: [] }, free: true }
  return { report: makeSecurityReport(id, outcome), free: false }
}

/** Valid JSON that cannot build a buyer response (limited coverage plus a null finding). */
function damagedReport(id: string) {
  const base = makeReport({ id })
  return {
    ...base,
    viewports: Object.fromEntries(Object.entries(base.viewports).map(([v, r]) =>
      [v, { ...r, scanCoverage: { complete: false, blockedRequests: 1, reasons: ['url_policy'] } }])),
    diagnosis: { ...base.diagnosis, findings: [null] },
  }
}

function readable(file: string | null | undefined): boolean {
  try {
    // Readable means the buyer's response can actually be built from it.
    return Boolean(file) && Boolean(JSON.stringify(reportResponse(JSON.parse(readFileSync(file!, 'utf8')), '0')))
  } catch {
    return false
  }
}

interface Dispatch { id: string; state?: string | null; status?: string; report: boolean; intact: boolean; expired: boolean }

async function runSequence(seed: number, steps: number): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vw-seq-'))
  try {
    await sequence(seed, steps, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function sequence(seed: number, steps: number, dir: string): Promise<void> {
  const random = rng(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 21, 12) })
  const dbPath = path.join(dir, 'vw.db')
  const shots = path.join(dir, 'shots')
  let store = new JobStore(dbPath)
  store.init()

  let mode: SettleMode = 'success'
  const dispatched = new Map<string, number>()
  const written = new Map<string, string>() // the report each check wrote
  const waivable = new Set<string>() // jobs whose check wrote a report that reached no conclusion
  const labelled = new Map<string, string>() // the label (PASS, FAIL, INCONCLUSIVE) of each readable report written
  const dispatches: Dispatch[] = []
  const maybeCharged = new Set<string>()
  const failedBeforeSettle = new Set<string>()
  const terminal = new Map<string, string>()
  const tx = (id: string) => `0x${Buffer.from(id).toString('hex').padEnd(64, '0').slice(0, 64)}`
  const settler: Settler = {
    async settle(payload) {
      const id = (payload as { jobId: string }).jobId
      const job = store.getJob(id)
      // Observed here, asserted in check(): a throw here would be swallowed as a settle error.
      dispatches.push({
        id, state: job?.settlementState, status: job?.status, report: readable(job?.reportPath),
        intact: Boolean(job?.reportPath) && written.get(id) === (existsSync(job!.reportPath!) ? readFileSync(job!.reportPath!, 'utf8') : null),
        expired: typeof job?.settleDeadline === 'number' && Date.now() >= job.settleDeadline,
      })
      dispatched.set(id, (dispatched.get(id) ?? 0) + 1)
      maybeCharged.add(id)
      if (random() < 0.3) vi.setSystemTime(Date.now() + Math.floor(random() * 60_000)) // slow facilitator
      if (mode === 'throw') throw new Error('socket hang up')
      if (mode === 'timeout') return new Promise((resolve) => setTimeout(() => resolve({ success: true, transaction: tx(id) }), 20))
      if (mode === 'not_success') return { success: false, errorReason: 'unexpected_settle_error' }
      return { success: true, transaction: tx(id), network: 'eip155:8453' }
    },
  }
  let settlement: JobSettlement = createJobSettlement(store, settler, { timeoutMs: 5 })

  const ids: string[] = []
  const kinds = new Map<string, 'check' | 'security'>()
  const jobs = 2 + Math.floor(random() * 4)
  for (let i = 0; i < jobs; i++) {
    const id = `${seed.toString(16).padStart(8, '0').slice(-8)}-0000-4000-8000-${i.toString().padStart(12, '0')}`
    const kind = random() < 0.4 ? 'security' : 'check'
    kinds.set(id, kind)
    const admitted = admitTestPayment(store, {
      id, url: 'https://example.com', kind, request: {}, paymentId: `pid_${seed}_${i}`,
      idempotencyKey: `key-${seed}-${i}`, customerId: `payer-${i % 2}`, network: 'eip155:8453',
      expiresAt: Date.now() + 7 * 86_400_000, unresolvedLimit: 1000,
      payload: { jobId: id }, settleDeadline: Date.now() + Math.floor(random() * 400_000),
    })
    expect(admitted).toEqual({ admitted: true })
    mkdirSync(path.join(shots, id), { recursive: true })
    writeFileSync(path.join(shots, id, 'shot.png'), Buffer.alloc(64))
    ids.push(id)
  }

  const restart = (): void => {
    store.close()
    store = new JobStore(dbPath)
    store.init()
    store.recoverInterruptedSettlements()
    store.settlement.releaseUnheldAtStartup('payment_authorization_lost_on_restart')
    for (const job of store.listJobsByStatuses(['running'])) store.markJobRetryable(job.id)
    settlement = createJobSettlement(store, settler, { timeoutMs: 5 })
  }

  const check = (event: string): void => {
    for (const seen of dispatches.splice(0)) {
      const where = `seed ${seed} after ${event} job ${seen.id}`
      expect(waivable.has(seen.id), `${where}: C10 settled a report that reached no conclusion`).toBe(false)
      expect(seen.state, `${where}: C2`).toBe('settling')
      expect(seen.status, `${where}: C2`).toBe('payment_pending')
      expect(seen.report, `${where}: C2`).toBe(true)
      expect(seen.intact, `${where}: C2 report changed after the check`).toBe(true)
      expect(seen.expired, `${where}: C8`).toBe(false)
    }
    for (const id of ids) {
      const job = store.getJob(id) as JobRecord
      const where = `seed ${seed} after ${event} job ${id}`
      expect(dispatched.get(id) ?? 0, `${where}: C1`).toBeLessThanOrEqual(1)
      if (failedBeforeSettle.has(id)) expect(dispatched.get(id) ?? 0, `${where}: C3`).toBe(0)
      const delivered = job.settlementState === 'settled' || job.settlementState === 'waived'
      if (job.status === 'complete') expect(delivered, `${where}: C4`).toBe(true)
      expect(reportDeliverable(job), `${where}: C4`).toBe(delivered)
      if (job.settlementState === 'waived') {
        expect(dispatched.get(id) ?? 0, `${where}: C10 waived and charged`).toBe(0)
        expect(maybeCharged.has(id), `${where}: C10 waived and charged`).toBe(false)
        expect(waivable.has(id), `${where}: C10 / C11 waived a definite answer`).toBe(true)
        expect(job.status, `${where}: C10`).toBe('complete')
        expect(job.idempotencyKey?.startsWith(`key-${seed}-`), `${where}: C10 retries recover the same job`).toBe(true)
        if (!terminal.has(id)) coverage.waived++
        if (!terminal.has(id) && kinds.get(id) === 'security') coverage.securityWaived++
      }
      // C11: a scan labelled INCONCLUSIVE that confirmed findings is charged like PASS or FAIL.
      if (labelled.get(id) === 'INCONCLUSIVE' && !waivable.has(id) && job.settlementState === 'settled' && !terminal.has(id)) coverage.findingsChargedAsInconclusive++
      if (labelled.get(id) === 'INCONCLUSIVE' && !waivable.has(id)) expect(job.settlementState, `${where}: C11 waived a scan with findings`).not.toBe('waived')
      if (waivable.has(id) && job.settlementState === 'released' && !terminal.has(id)) coverage.inconclusiveNotWaived++
      if (waivable.has(id) && maybeCharged.has(id)) expect.fail(`${where}: C10 report that reached no conclusion was charged`)
      if (waivable.has(id) && job.settlementState === 'settled') expect.fail(`${where}: C10 report that reached no conclusion settled`)
      if (maybeCharged.has(id)) {
        expect(['settling', 'unknown', 'settled', 'rejected'], `${where}: C6`).toContain(job.settlementState)
      }
      const was = terminal.get(id)
      if (was) expect(job.settlementState, `${where}: C5`).toBe(was)
      if (delivered) expect(job.status, `${where}: C5`).toBe('complete')
      if (job.settlementState && ['settled', 'waived', 'released', 'rejected'].includes(job.settlementState)) {
        terminal.set(id, job.settlementState)
      }
    }
    const expired = new Set(store.listExpiredJobs(Date.now() + 365 * 86_400_000).map((j) => j.id))
    for (const id of ids) {
      const state = store.getJob(id)?.settlementState
      if (state === 'authorized' || state === 'settling' || state === 'unknown') {
        expect(expired.has(id), `seed ${seed} after ${event}: C7`).toBe(false)
      }
    }
  }

  for (let step = 0; step < steps; step++) {
    const event = pick(EVENTS)
    const id = pick(ids)
    const job = store.getJob(id) as JobRecord
    switch (event) {
      case 'start':
        if (job.status === 'queued' || job.status === 'retryable') {
          if (refuseExpiredStart(store, job)) {
            failedBeforeSettle.add(id)
            coverage.expiredRelease++
            await settlement.settleFinishedJob(id)
          } else store.updateJobStatus(id, 'running', { startedAt: Date.now() })
        }
        break
      case 'complete':
        // Sometimes the process stops between holding the report and settling it.
        if (job.status === 'running') {
          const reportPath = path.join(shots, id, 'report.json')
          // Occasionally the stored report is unreadable: it must never be charged.
          // "Middle": a quarter of the readable reports reached no conclusion (free, delivered); the rest are
          // a definite answer, including a security scan labelled INCONCLUSIVE that found medium or low issues.
          const { report, free } = reportFor(id, kinds.get(id) ?? 'check', pick)
          const isWaivable = free
          const body = random() < 0.1 ? '{not json' : JSON.stringify(report)
          if (body !== '{not json' && isWaivable) waivable.add(id)
          else waivable.delete(id)
          if (body !== '{not json') labelled.set(id, report.status)
          else labelled.delete(id)
          writeFileSync(reportPath, body)
          written.set(id, body)
          // Sometimes the file is damaged between writing and holding: the
          // digest comes from the text the check produced, not the file.
          if (random() < 0.05) writeFileSync(reportPath, body.replace('"viewports"', '"Viewports"'))
          await finishCheck(store, random() < 0.3 ? null : settlement, job, reportPath, body)
        }
        break
      case 'fail':
        if (job.status === 'running') {
          store.updateJobStatus(id, 'failed', { completedAt: Date.now(), error: 'browser_crashed' })
          if (!maybeCharged.has(id)) failedBeforeSettle.add(id)
          await settlement.settleFinishedJob(id)
        }
        break
      case 'retryable':
        if (job.status === 'running') store.markJobRetryable(id)
        break
      case 'sweep':
        await settlement.sweep()
        break
      case 'duplicate':
        await settlement.settleFinishedJob(id)
        break
      case 'concurrent':
        await Promise.all([settlement.settleFinishedJob(id), settlement.settleFinishedJob(id), settlement.sweep()])
        break
      case 'crash':
        restart()
        break
      case 'crash_mid_settle': {
        // Crash right after a held report's settle is claimed (and maybe sent).
        // Only a report the guard would charge: it never claims an INCONCLUSIVE one.
        const held = ids.filter((jobId) => store.getJob(jobId)?.status === 'payment_pending' && !waivable.has(jobId))
        const target = held.length ? pick(held) : id
        if (waivable.has(target)) break
        if (store.settlement.beginSettlement(target)) {
          maybeCharged.add(target) // the settle request may have left before the crash
          coverage.crashMidSettle++
          restart()
        }
        break
      }
      case 'advance_time':
        vi.setSystemTime(Date.now() + Math.floor(random() * 200_000))
        break
      case 'operator':
        if (job.settlementState === 'unknown') {
          if (random() < 0.5) store.recordSettlement(id, { network: 'eip155:8453', transaction: '0xoperator' })
          else store.markSettlementRejected(id, 'authorizationState unused after validBefore')
        }
        break
      case 'mode':
        mode = pick(['success', 'success', 'not_success', 'throw', 'timeout'] as const)
        break
      case 'readmit': {
        // A delayed duplicate of an earlier payment, maybe after its job is gone.
        const i = Math.floor(random() * jobs)
        const original = `${seed.toString(16).padStart(8, '0').slice(-8)}-0000-4000-8000-${i.toString().padStart(12, '0')}`
        if (!store.getJob(original)) coverage.readmitAfterDelete++
        const again = admitTestPayment(store, {
          id: `${original.slice(0, 24)}9${original.slice(25)}`, url: 'https://example.com', kind: 'check', request: {},
          paymentId: `pid_${seed}_${i}`, ...(random() < 0.5 ? { idempotencyKey: `key-${seed}-${i}` } : {}),
          customerId: `payer-${i % 2}`, network: 'eip155:8453', expiresAt: Date.now() + 86_400_000, unresolvedLimit: 1000,
        })
        expect(again.admitted, `seed ${seed} after readmit of ${original}: C9`).toBe(false)
        break
      }
      case 'corrupt': {
        // A held report is damaged before its settle: it must never be charged.
        const held = ids.map((jobId) => store.getJob(jobId)!).filter((j) =>
          j && j.status === 'payment_pending' && j.settlementState === 'authorized' && j.reportPath)
        if (held.length) {
          const target = pick(held)
          // Invalid JSON, a response builder crash, or a report that still
          // serializes but has lost its results (renamed key).
          const damage = pick(['{not json', JSON.stringify(damagedReport(target.id)),
            JSON.stringify(makeReport({ id: target.id })).replace('"viewports"', '"Viewports"')])
          writeFileSync(target.reportPath!, damage)
          coverage.corruptedHeld++
          await settlement.settleFinishedJob(target.id) // the sweep reaches it next
        }
        break
      }
      case 'cleanup': {
        // Storage ceiling of zero: cleanup deletes every job it is allowed to.
        // Sometimes a finished job has passed its retention date, so cleanup may delete it (C9 then covers its replay).
        const finished = ids.filter((jobId) => ['released', 'rejected', 'settled', 'waived'].includes(store.getJob(jobId)?.settlementState ?? ''))
        if (finished.length > 0 && random() < 0.5) {
          const aged = new DatabaseSync(dbPath)
          aged.prepare('UPDATE jobs SET expires_at = ? WHERE id = ?').run(Date.now() - 1, pick(finished))
          aged.close()
        }
        const before = new Map(ids.map((jobId) => [jobId, store.getJob(jobId)?.settlementState ?? null]))
        const expired = new Set(ids.filter((jobId) => Number(store.getJob(jobId)?.expiresAt ?? Infinity) < Date.now()))
        await new RetentionManager(store, shots, 0).runCleanup()
        for (const [jobId, state] of before) {
          if ((state === 'released' || state === 'rejected') && !expired.has(jobId)) {
            // C7: the buyer's not-charged answer outlives storage pressure.
            expect(store.getJob(jobId)?.settlementState, `seed ${seed} job ${jobId}: C7 outcome kept`).toBe(state)
            coverage.outcomeKeptThroughCleanup++
          } else if (state === 'waived' && !expired.has(jobId)) {
            // C7: a free delivered report keeps its record (and key) until it expires.
            expect(store.getJob(jobId)?.settlementState, `seed ${seed} job ${jobId}: C7 waived kept`).toBe('waived')
            coverage.waivedKeptThroughCleanup++
          } else if (state && HELD.includes(state)) {
            expect(store.getJob(jobId), `seed ${seed} job ${jobId}: C7 row kept`).not.toBeNull()
            expect(existsSync(path.join(shots, jobId)), `seed ${seed} job ${jobId}: C7 evidence kept`).toBe(true)
            coverage.heldThroughCleanup++
          } else if (!store.getJob(jobId)) {
            ids.splice(ids.indexOf(jobId), 1)
          }
        }
        if (ids.length === 0) return store.close()
        break
      }
    }
    check(event)
  }
  store.close()
}

describe('charge on success: randomized event sequences', () => {
  const fixed = Number(process.env['SEQUENCE_SEED'])
  const seeds = Number.isInteger(fixed) && fixed > 0 ? [fixed] : Array.from({ length: 400 }, (_, i) => 1 + i * 7919)
  it(`holds the settlement contract across ${seeds.length} seeded sequences`, async () => {
    for (const seed of seeds) await runSequence(seed, 60)
    if (seeds.length > 1) {
      for (const [branch, count] of Object.entries(coverage)) expect(count, `${branch} never ran`).toBeGreaterThan(0)
    }
  }, 120_000)
})
