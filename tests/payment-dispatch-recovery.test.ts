import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { JobStore } from '../src/db.js'
import { notAdmittedReply } from '../src/payment/admission.js'
import { createPaymentHoldMonitor } from '../src/payment/hold-monitor.js'
import { DatabaseSync } from 'node:sqlite'
import { NOT_DISPATCHED, permitDispatch } from '../src/db/settlement-dispatch.js'
import { admitTestPayment } from './helpers/paid-rows.js'

function admit(store: JobStore, id: string, customerId = id) {
  return admitTestPayment(store, {
    id, customerId, url: 'https://example.com/', kind: 'check', request: null,
    idempotencyKey: 'key-' + id, paymentId: 'payment-' + id, network: 'eip155:8453',
    expiresAt: Date.now() + 86400_000, unresolvedLimit: 150,
  })
}

it('keeps every claim that might have left and replays none across restart', () => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'vw-dispatch-'))
  const file = path.join(temporary, 'jobs.db')
  let store = new JobStore(file)
  store.init()
  const kept = new Map<string, boolean>()
  const seed = 0xd6293a11
  let rng = seed
  try {
    for (let index = 0; index < 90; index++) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
      const id = 'job-' + index
      const tracked = rng % 3 !== 0
      const permitted = tracked && rng % 2 === 0
      expect(admit(store, id)).toEqual({ admitted: true })
      store.updateJobStatus(id, 'running')
      expect(store.settlement.holdCompletedCheck(id, '/fixture/report.json')).toBe(true)
      expect(store.settlement.beginSettlement(id, Date.now(), tracked)).toBe(true)
      if (permitted) expect(store.settlement.permitDispatch(id)).toBe(true)
      if (rng % 5 === 0) expect(store.settlement.releaseUnsentClaim(id, 'unsent', true)).toBe(tracked && !permitted)
      kept.set(id, !tracked || permitted)
    }
    store.close()
    store = new JobStore(file)
    store.init()
    expect(store.recoverInterruptedSettlements()).toBe([...kept.values()].filter(Boolean).length)
    for (const [id, mayHaveDispatched] of kept) {
      expect(store.getJob(id)?.settlementState, 'seed ' + seed + ' ' + id).toBe(mayHaveDispatched ? 'unknown' : 'released')
      expect(store.settlement.permitDispatch(id)).toBe(false)
      expect(store.settlement.beginSettlement(id)).toBe(false)
      expect(admit(store, id)).toMatchObject({ admitted: false })
      if (!mayHaveDispatched) expect(store.getJobByIdempotencyKey('key-' + id)).toBeNull()
    }
  } finally {
    store.close()
    rmSync(temporary, { recursive: true, force: true })
  }
})

it('flushes the dispatch fence before a request and restores the connection setting', () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec("CREATE TABLE jobs (id TEXT, settlement_state TEXT, settlement_note TEXT); PRAGMA synchronous = NORMAL")
    database.prepare("INSERT INTO jobs VALUES ('job', 'settling', ?)").run(NOT_DISPATCHED)
    const settings: unknown[] = []
    database.function('observe_synchronization', () => { settings.push(database.prepare('PRAGMA synchronous').get()?.['synchronous']); return null })
    database.exec('CREATE TRIGGER observe BEFORE UPDATE ON jobs BEGIN SELECT observe_synchronization(); END;')
    expect(permitDispatch(database, 'job')).toBe(true)
    expect(settings).toEqual([2])
    expect(database.prepare('PRAGMA synchronous').get()?.['synchronous']).toBe(1)
    expect(permitDispatch(database, 'job')).toBe(false)
  } finally { database.close() }
})

it('backs off only the payer with recent target-related failures and allows them to retry', () => {
  vi.useFakeTimers()
  const store = new JobStore(':memory:')
  store.init()
  const fail = (id: string, error: string) => {
    expect(admit(store, id, 'payer')).toEqual({ admitted: true })
    store.updateJobStatus(id, 'failed', { error })
    expect(store.settlement.release(id, 'check_failed:' + error)).toBe(true)
  }
  try {
    for (let index = 0; index < 4; index++) fail('internal-' + index, 'job_abort_unresponsive')
    for (let index = 0; index < 3; index++) fail('target-' + index, 'upstream_http_404')
    expect(admit(store, 'new', 'payer')).toMatchObject({ admitted: false, reason: 'payer_cooldown' })
    expect(notAdmittedReply('payer_cooldown')).toMatchObject({ status: 429, retryAfter: '60' })
    expect(admit(store, 'other')).toEqual({ admitted: true })
    vi.advanceTimersByTime(60_001)
    expect(admit(store, 'retry', 'payer')).toEqual({ admitted: true })
  } finally {
    store.close()
    vi.useRealTimers()
  }
})

it('alerts as holds accumulate and re-arms after the backlog clears', () => {
  const alert = vi.fn()
  const monitor = createPaymentHoldMonitor(20, alert)
  monitor(4, 100)
  monitor(5, 200)
  monitor(9, 300)
  monitor(10, 400)
  monitor(20, 500)
  monitor(20, 900_500)
  monitor(0, 900_501)
  monitor(10, 900_502)
  expect(alert.mock.calls).toEqual([[5], [10], [20], [20], [10]])
})
