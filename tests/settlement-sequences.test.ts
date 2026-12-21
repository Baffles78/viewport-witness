/**
 * Charge on success: seeded randomized event sequences against the real
 * SQLite store and the one settlement guard the worker uses.
 *
 * Contract checked after every event (docs/PAID-ADMISSION-RECOVERY.md):
 *  C1 A settle is dispatched at most once per paid job (no double charge).
 *  C2 A settle is dispatched only for a completed check whose report is held.
 *  C3 A failed check, or an expired authorization, is never settled.
 *  C4 A report is deliverable only once its payment is settled.
 *  C5 settled, released and rejected are terminal; a settled job stays complete.
 *  C6 A payment that may have been collected is never released as unpaid.
 *  C7 Unresolved payments (authorized, settling, unknown) never expire.
 * A failing run prints its seed so it can be replayed with SEQUENCE_SEED.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { JobStore } from '../src/db.js'
import { createJobSettlement, finishCheck, refuseExpiredStart, type JobSettlement, type Settler } from '../src/payment/settlement.js'
import { reportDeliverable } from '../src/payment/delivery.js'
import type { JobRecord } from '../src/types.js'
import { admitTestPayment } from './helpers/paid-rows.js'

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
  'crash_mid_settle', 'advance_time', 'operator', 'mode',
] as const

let dir = ''
afterEach(() => {
  vi.useRealTimers()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

async function runSequence(seed: number, steps: number): Promise<void> {
  const random = rng(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 21, 12) })
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-seq-'))
  const dbPath = path.join(dir, 'vw.db')
  let store = new JobStore(dbPath)
  store.init()

  let mode: SettleMode = 'success'
  const dispatched = new Map<string, number>()
  const maybeCharged = new Set<string>()
  const failedBeforeSettle = new Set<string>()
  const terminal = new Map<string, string>()
  const settler: Settler = {
    async settle(payload) {
      const id = (payload as { jobId: string }).jobId
      const job = store.getJob(id)
      // C2: dispatched only from a held completed check.
      expect(job?.settlementState, `seed ${seed}: settle from ${job?.settlementState}`).toBe('settling')
      expect(job?.status, `seed ${seed}`).toBe('payment_pending')
      expect(job?.reportPath, `seed ${seed}`).toBeTruthy()
      dispatched.set(id, (dispatched.get(id) ?? 0) + 1)
      maybeCharged.add(id)
      if (mode === 'throw') throw new Error('socket hang up')
      if (mode === 'timeout') return new Promise((resolve) => setTimeout(() => resolve({ success: true, transaction: '0xlate' }), 20))
      if (mode === 'not_success') return { success: false, errorReason: 'unexpected_settle_error' }
      return { success: true, transaction: `0x${id.slice(0, 8)}`, network: 'eip155:8453' }
    },
  }
  let settlement: JobSettlement = createJobSettlement(store, settler, { timeoutMs: 5 })

  const ids: string[] = []
  const jobs = 2 + Math.floor(random() * 4)
  for (let i = 0; i < jobs; i++) {
    const id = `${seed.toString(16).padStart(8, '0').slice(-8)}-0000-4000-8000-${i.toString().padStart(12, '0')}`
    const admitted = admitTestPayment(store, {
      id, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${seed}_${i}`,
      idempotencyKey: `key-${seed}-${i}`, customerId: `payer-${i % 2}`, network: 'eip155:8453',
      expiresAt: Date.now() + 7 * 86_400_000, unresolvedLimit: 1000,
      payload: { jobId: id }, settleDeadline: Date.now() + Math.floor(random() * 400_000),
    })
    expect(admitted).toEqual({ admitted: true })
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
    for (const id of ids) {
      const job = store.getJob(id) as JobRecord
      const where = `seed ${seed} after ${event} job ${id}`
      expect(dispatched.get(id) ?? 0, `${where}: C1`).toBeLessThanOrEqual(1)
      if (failedBeforeSettle.has(id)) expect(dispatched.get(id) ?? 0, `${where}: C3`).toBe(0)
      if (job.status === 'complete') expect(job.settlementState, `${where}: C4`).toBe('settled')
      expect(reportDeliverable(job), `${where}: C4`).toBe(job.settlementState === 'settled')
      if (maybeCharged.has(id)) {
        expect(['settling', 'unknown', 'settled', 'rejected'], `${where}: C6`).toContain(job.settlementState)
      }
      const was = terminal.get(id)
      if (was) expect(job.settlementState, `${where}: C5`).toBe(was)
      if (job.settlementState === 'settled') expect(job.status, `${where}: C5`).toBe('complete')
      if (job.settlementState && ['settled', 'released', 'rejected'].includes(job.settlementState)) {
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
            await settlement.settleFinishedJob(id)
          } else store.updateJobStatus(id, 'running', { startedAt: Date.now() })
        }
        break
      case 'complete':
        if (job.status === 'running') await finishCheck(store, settlement, job, path.join(dir, id, 'report.json'))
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
      case 'crash_mid_settle':
        if (job.status === 'payment_pending' && store.settlement.beginSettlement(id)) {
          maybeCharged.add(id) // the settle request may have left before the crash
          restart()
        }
        break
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
  }, 120_000)
})
