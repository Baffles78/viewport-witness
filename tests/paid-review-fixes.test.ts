/**
 * Charge-on-success edge cases found in independent review of PR #148:
 * empty browser runs, capacity reservations, stored error text, settlement
 * evidence, storage cleanup and Permit2 deadlines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { JobStore } from '../src/db.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { runViewportCheck } from '../src/worker/browser.js'
import { RetentionManager } from '../src/retention.js'
import { settleDeadlineFor } from '../src/payment/admission.js'
import { createJobSettlement, settlementEvidenceProblem, type Settler } from '../src/payment/settlement.js'
import { runReconcile } from '../src/payment-reconcile-cli.js'
import { admissionPausedBody } from '../src/payment/admission.js'
import { paymentHoldBody, EXPIRED_BEFORE_FINISH_DETAIL, EXPIRED_BEFORE_START_DETAIL, NOT_SETTLED_DETAIL, RESTART_DETAIL } from '../src/payment/delivery.js'
import { readStoredReport } from '../src/report-reader.js'
import { createDeliveredArchiver } from '../src/payment/archive-delivered.js'
import type { ArchiveManager } from '../src/archive.js'
import { getBase58Decoder } from '@solana/kit'
import { admitTestPayment, makeUnknown } from './helpers/paid-rows.js'
import { makeReport } from './helpers/qa-report-fixtures.js'

vi.mock('../src/worker/browser.js', () => ({ runViewportCheck: vi.fn() }))

const NET = 'eip155:8453'
const TX = '0x' + 'ab'.repeat(32)
let dir: string
let store: JobStore
let n = 0
const id = () => `aaaaaaaa-0000-4000-8000-${(++n).toString().padStart(12, '0')}`
const admit = (over: Partial<Parameters<typeof admitTestPayment>[1]> = {}) => {
  const jobId = id()
  const result = admitTestPayment(store, {
    id: jobId, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${jobId}`,
    customerId: 'payer-a', network: NET, expiresAt: Date.now() + 86_400_000, unresolvedLimit: 100, ...over,
  })
  return { jobId, result }
}
const digestOf = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const completed = (jobId: string) => {
  // A real, readable report: settlement re-reads it before charging.
  mkdirSync(path.join(dir, jobId), { recursive: true })
  if (!existsSync(path.join(dir, jobId, 'report.json'))) {
    writeFileSync(path.join(dir, jobId, 'report.json'), JSON.stringify(makeReport({ id: jobId })))
  }
  store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
  const report = path.join(dir, jobId, 'report.json')
  store.settlement.holdCompletedCheck(jobId, report, digestOf(report))
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-review-'))
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
})
afterEach(() => {
  vi.resetAllMocks()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a paid check where no viewport ran', () => {
  const runJob = (jobId: string) => {
    const worker = new WorkerRunner(store, dir, 10_000, 'production')
    const internal = worker as unknown as { browser: object; runJob(item: object, s: AbortSignal): Promise<unknown> }
    internal.browser = {}
    return internal.runJob({ jobId, paymentMode: 'production' }, new AbortController().signal)
  }

  it('fails instead of producing a chargeable empty report', async () => {
    vi.mocked(runViewportCheck).mockRejectedValue(new Error('context_open_failed'))
    const { jobId } = admit()
    await expect(runJob(jobId)).rejects.toThrow('no_viewport_completed')
  })

  it('still reports an empty run for a free check', async () => {
    vi.mocked(runViewportCheck).mockRejectedValue(new Error('context_open_failed'))
    const jobId = id()
    store.createJob({ id: jobId, url: 'https://example.com', idempotencyKey: null, expiresAt: Date.now() + 1e6 })
    await expect(runJob(jobId)).resolves.toMatchObject({ status: 'INCONCLUSIVE' })
  })
})

describe('admission capacity', () => {
  it('reserves capacity for authorized payments, per payer and overall', () => {
    expect(admit({ payerUnresolvedLimit: 1 }).result).toEqual({ admitted: true })
    expect(admit({ payerUnresolvedLimit: 1 }).result).toMatchObject({ admitted: false, reason: 'payer_busy' })
    expect(admit({ customerId: 'payer-b', unresolvedLimit: 1 }).result).toMatchObject({ admitted: false, reason: 'capacity' })
  })
})

describe('settlement outcomes', () => {
  const settle = async (response: Awaited<ReturnType<Settler['settle']>> | Error) => {
    const { jobId } = admit()
    completed(jobId)
    const settler: Settler = {
      settle: async () => {
        if (response instanceof Error) throw response
        return response
      },
    }
    const outcome = await createJobSettlement(store, settler).settleFinishedJob(jobId)
    return { outcome, job: store.getJob(jobId)! }
  }

  it('never stores facilitator error text, which can echo the signed payment', async () => {
    const echoed = 'facilitator 400: {"signature":"0xSECRETSIGNATURE"}'
    for (const response of [new Error(echoed), { success: false, errorReason: echoed }]) {
      const { outcome, job } = await settle(response)
      expect(outcome).toBe('unknown')
      expect(job.settlementNote).not.toContain('SECRET')
    }
    expect((await settle({ success: false, errorReason: 'insufficient_funds' })).job.settlementNote)
      .toBe('settle_not_success:insufficient_funds')
  })

  it('holds contradictory evidence instead of delivering the report', async () => {
    const wrongNetwork = await settle({ success: true, transaction: TX, network: 'eip155:1' })
    expect(wrongNetwork).toMatchObject({ outcome: 'unknown', job: { settlementNote: 'settle_network_mismatch', status: 'payment_pending' } })
    const malformed = await settle({ success: true, transaction: '0xshort', network: NET })
    expect(malformed.job.settlementNote).toBe('settle_transaction_malformed')
    expect((await settle({ success: true, transaction: TX, network: NET })).job.status).toBe('complete')
  })

  it('validates operator evidence too', () => {
    expect(settlementEvidenceProblem(NET, 'eip155:1', TX)).toBe('settle_network_mismatch')
    const solanaSig = getBase58Decoder().decode(new Uint8Array(64).fill(9))
    expect(settlementEvidenceProblem('solana:mainnet', 'solana:mainnet', solanaSig)).toBeNull()
    expect(settlementEvidenceProblem('solana:mainnet', 'solana:mainnet', '1'.repeat(88))).toBe('settle_transaction_malformed')
    const { jobId } = admit()
    makeUnknown(store, jobId)
    const out: string[] = []
    expect(runReconcile(['settled', jobId, '--tx', TX, '--network', 'eip155:1'], store, (l) => out.push(l))).toBe(2)
    expect(store.getJob(jobId)?.settlementState).toBe('unknown')
    expect(runReconcile(['settled', jobId, '--tx', TX], store, (l) => out.push(l))).toBe(0)
    expect(store.getJob(jobId)?.settlementState).toBe('settled')
  })
})

describe('storage cleanup', () => {
  it('keeps every payment that may still be collected, with its evidence', async () => {
    const shots = path.join(dir, 'shots')
    const held = [admit().jobId, admit().jobId, admit().jobId]
    makeUnknown(store, held[1]!)
    completed(held[2]!)
    const free = id()
    store.createJob({ id: free, url: 'https://example.com', idempotencyKey: 'free-key', expiresAt: Date.now() + 1e6 })
    for (const jobId of [...held, free]) {
      mkdirSync(path.join(shots, jobId), { recursive: true })
      writeFileSync(path.join(shots, jobId, 'shot.png'), Buffer.alloc(128))
    }
    await new RetentionManager(store, shots, 0).runCleanup()
    for (const jobId of held) {
      expect(store.getJob(jobId)).not.toBeNull()
      expect(existsSync(path.join(shots, jobId))).toBe(true)
    }
    expect(store.getJob(free)).toBeNull()
    expect(store.deleteJob(held[0]!)).toBe(false)
  })
})

describe('Permit2 deadline', () => {
  it('uses the earliest expiry when an envelope carries both authorization kinds', () => {
    const T = Date.UTC(2026, 11, 21, 12)
    const payload = {
      payload: { permit2Authorization: { deadline: String(T / 1000 + 60) }, authorization: { validBefore: String(T / 1000 + 3600) } },
    } as unknown as PaymentPayload
    const requirements = { network: NET, maxTimeoutSeconds: 3600 } as unknown as PaymentRequirements
    expect(settleDeadlineFor(payload, requirements, T, 45_000)).toBe(T + 60_000 - 15_000)
  })
})

describe('one transaction pays for one job', () => {
  const settled = async (response: Awaited<ReturnType<Settler['settle']>>) => {
    const { jobId } = admit()
    completed(jobId)
    await createJobSettlement(store, { settle: async () => response }).settleFinishedJob(jobId)
    return store.getJob(jobId)!
  }

  it('holds a reused transaction or a contradictory payer or amount', async () => {
    expect((await settled({ success: true, transaction: TX, network: NET })).status).toBe('complete')
    expect(await settled({ success: true, transaction: TX, network: NET })).toMatchObject({
      status: 'payment_pending', settlementState: 'unknown', settlementNote: 'settle_transaction_reused',
    })
    const tx2 = '0x' + 'cd'.repeat(32)
    expect((await settled({ success: true, transaction: tx2, network: NET, amount: '1' })).settlementNote).toBe('settle_amount_mismatch')
    expect((await settled({ success: true, transaction: tx2, network: NET, payer: '0x' + '1'.repeat(40) })).settlementNote)
      .toBe('settle_payer_mismatch')
  })

  it('refuses an operator reusing a transaction for a second job', () => {
    const [a, b] = [admit().jobId, admit().jobId]
    makeUnknown(store, a)
    makeUnknown(store, b)
    const out: string[] = []
    expect(runReconcile(['settled', a, '--tx', TX], store, (l) => out.push(l))).toBe(0)
    expect(runReconcile(['settled', b, '--tx', TX], store, (l) => out.push(l))).toBe(2)
    expect(store.getJob(b)?.settlementState).toBe('unknown')
    expect(store.recordSettlement(b, { network: NET, transaction: TX })).toBe(false)
  })
})

describe('deadline inside the settlement claim', () => {
  it('releases instead of dispatching when the deadline passes after the first check', async () => {
    const { jobId } = admit()
    completed(jobId)
    const deadline = store.getJob(jobId)!.settleDeadline!
    const times = [deadline - 1]
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    const outcome = await createJobSettlement(store, { settle }, { now: () => times.shift() ?? deadline }).settleFinishedJob(jobId)
    expect(outcome).toBe('released')
    expect(settle).not.toHaveBeenCalled()
  })
})

describe('storage pressure', () => {
  it('keeps settled paid jobs and their keys, and pauses new paid work while storage is full', async () => {
    const shots = path.join(dir, 'shots')
    const { jobId } = admit({ idempotencyKey: 'paid-key' })
    completed(jobId)
    await createJobSettlement(store, { settle: async () => ({ success: true, transaction: TX, network: NET }) }).settleFinishedJob(jobId)
    mkdirSync(path.join(shots, jobId), { recursive: true })
    writeFileSync(path.join(shots, jobId, 'shot.png'), Buffer.alloc(128))
    await new RetentionManager(store, shots, 0).runCleanup()
    expect(store.getJobByIdempotencyKey('paid-key')?.id).toBe(jobId)
    expect(admissionPausedBody(store, 100)).toMatchObject({ code: 'payment_admission_paused' })
    await new RetentionManager(store, shots, 1e9).runCleanup()
    expect(admissionPausedBody(store, 100)).toBeNull()
  })
})

describe('late reconciliation', () => {
  it('reports the extended expiry and archives the released report', async () => {
    const shots = path.join(dir, 'shots')
    const { jobId } = admit()
    mkdirSync(path.join(shots, jobId), { recursive: true })
    const reportPath = path.join(shots, jobId, 'report.json')
    const original = new Date(Date.now() - 86_400_000).toISOString()
    const body: Partial<ReturnType<typeof makeReport>> = makeReport({ id: jobId, expiresAt: original })
    delete body.contentHash
    const hash = (value: object) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    writeFileSync(reportPath, JSON.stringify({ ...body, contentHash: hash(body) }))
    store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
    store.settlement.holdCompletedCheck(jobId, reportPath)
    store.settlement.beginSettlement(jobId)
    store.markSettlementUnknown(jobId, 'settle_timeout')
    expect(store.recordSettlement(jobId, { network: NET, transaction: TX })).toBe(true)
    const job = store.getJob(jobId)!
    const { contentHash, ...served } = await readStoredReport(job, shots)
    expect(served.expiresAt).toBe(new Date(job.expiresAt).toISOString())
    expect(contentHash).toBe(hash(served)) // integrity hash still matches what is served
    const capture = vi.fn(async () => null)
    await createDeliveredArchiver(store, { capture } as unknown as ArchiveManager, shots)()
    expect(capture).toHaveBeenCalledTimes(1)
  })
})

describe('released payment explanations', () => {
  const view = (over: object) =>
    paymentHoldBody({ id: 'j', createdAt: Date.now(), status: 'failed', reportPath: null, ...over } as never, 'production')
  it('says what actually happened', () => {
    expect(view({ settlementState: 'released', error: 'payment_authorization_expired' })?.['detail']).toBe(EXPIRED_BEFORE_START_DETAIL)
    expect(view({ settlementState: 'released', error: 'payment_authorization_lost_on_restart' })?.['detail']).toBe(RESTART_DETAIL)
    expect(view({ settlementState: 'rejected', error: 'payment_not_settled', reportPath: '/r.json' })?.['detail']).toBe(NOT_SETTLED_DETAIL)
  })
})

describe('settlement receipts (third review)', () => {
  const pay = async (transaction: string) => {
    const { jobId } = admit()
    completed(jobId)
    await createJobSettlement(store, { settle: async () => ({ success: true, transaction, network: NET }) }).settleFinishedJob(jobId)
    return store.getJob(jobId)!
  }

  it('treats EVM hashes case-insensitively, and the receipt outlives the job', async () => {
    const first = await pay(TX)
    expect(first.status).toBe('complete')
    expect((await pay(TX.toUpperCase().replace('0X', '0x'))).settlementNote).toBe('settle_transaction_reused')
    // Delete the first job the way expiry cleanup does, then try its transaction again.
    store.updateJobStatus(first.id, 'complete', {})
    ;(store as unknown as { conn: { prepare(s: string): { run(...a: unknown[]): void } } }).conn
      .prepare('UPDATE jobs SET expires_at = 0 WHERE id = ?').run(first.id)
    expect(store.deleteJob(first.id)).toBe(true)
    const { jobId } = admit()
    makeUnknown(store, jobId)
    const out: string[] = []
    expect(runReconcile(['settled', jobId, '--tx', TX], store, (l) => out.push(l))).toBe(2)
    expect(store.recordSettlement(jobId, { network: NET, transaction: TX })).toBe(false)
  })

  it('refuses undecodable Solana evidence without throwing', () => {
    expect(settlementEvidenceProblem('solana:x', 'solana:x', '0OIl'.repeat(22))).toBe('settle_transaction_malformed')
    const { jobId } = admit({ network: 'solana:x' })
    makeUnknown(store, jobId)
    expect(runReconcile(['settled', jobId, '--tx', '0OIl'.repeat(22)], store, () => {})).toBe(2)
  })
})

describe('legacy paid rows and storage', () => {
  it('keeps an unexpired legacy paid job and its key through storage cleanup', async () => {
    const shots = path.join(dir, 'shots')
    const jobId = id()
    store.createJob({ id: jobId, url: 'https://example.com', idempotencyKey: 'legacy-key', paymentId: 'pid_legacy', expiresAt: Date.now() + 1e6 })
    store.updateJobStatus(jobId, 'complete', {})
    mkdirSync(path.join(shots, jobId), { recursive: true })
    writeFileSync(path.join(shots, jobId, 'shot.png'), Buffer.alloc(64))
    await new RetentionManager(store, shots, 0).runCleanup()
    expect(store.getJobByIdempotencyKey('legacy-key')?.id).toBe(jobId)
    expect(store.deleteJob(jobId)).toBe(false)
  })
})

describe('settle guard edges', () => {
  it('releases a claim the clock passed before it was sent', async () => {
    const { jobId } = admit()
    completed(jobId)
    const deadline = store.getJob(jobId)!.settleDeadline!
    const times = [deadline - 2, deadline - 1] // first check, claim; then the clock has moved on
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    expect(await createJobSettlement(store, { settle }, { now: () => times.shift() ?? deadline }).settleFinishedJob(jobId)).toBe('released')
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(jobId)).toMatchObject({ settlementState: 'released', status: 'failed' })
  })

  it('never charges for a report that cannot be read back', async () => {
    const { finishCheck } = await import('../src/payment/settlement.js')
    const shots = path.join(dir, 'shots')
    const { jobId } = admit()
    store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
    mkdirSync(path.join(shots, jobId), { recursive: true })
    const reportPath = path.join(shots, jobId, 'report.json')
    writeFileSync(reportPath, Buffer.alloc(2 * 1024 * 1024 + 10, 32))
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    const settlement = createJobSettlement(store, { settle })
    expect(await finishCheck(store, settlement, store.getJob(jobId)!, reportPath)).toBe(false)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(jobId)).toMatchObject({ settlementState: 'released', error: 'report_unreadable' })
  })

  it('explains an expiry during a retried attempt', () => {
    expect(paymentHoldBody({ id: 'j', createdAt: Date.now(), status: 'failed', reportPath: null, startedAt: Date.now(), retryCount: 1,
      settlementState: 'released', error: 'payment_authorization_expired' } as never, 'production')?.['detail']).toBe(EXPIRED_BEFORE_FINISH_DETAIL)
  })
})

describe('archive backlog', () => {
  it('skips jobs it already tried, so older reconciled reports still get captured', async () => {
    const ids = Array.from({ length: 52 }, () => admit().jobId)
    ids.forEach((jobId, i) => {
      mkdirSync(path.join(dir, jobId), { recursive: true })
      writeFileSync(path.join(dir, jobId, 'report.json'), JSON.stringify(makeReport({ id: jobId })))
      completed(jobId)
      store.settlement.beginSettlement(jobId)
      store.recordSettlement(jobId, { network: NET, transaction: '0x' + i.toString(16).padStart(64, '0') })
    })
    const captured: string[] = []
    const archive = { capture: async (job: { id: string }) => { captured.push(job.id); return null } } as unknown as ArchiveManager
    const sweep = createDeliveredArchiver(store, archive, dir)
    await sweep()
    await sweep()
    expect(new Set(captured).size).toBe(52)
  })
})

describe('fourth review', () => {
  const settleOnce = (jobId: string, settler: Settler, now?: () => number) =>
    createJobSettlement(store, settler, now ? { now } : {}).settleFinishedJob(jobId)
  const writeReport = (jobId: string, body = JSON.stringify(makeReport({ id: jobId }))) => {
    mkdirSync(path.join(dir, jobId), { recursive: true })
    writeFileSync(path.join(dir, jobId, 'report.json'), body)
  }

  it('never admits a payment again once its job was released and deleted', () => {
    const { jobId } = admit({ idempotencyKey: 'k-a', paymentId: 'pid_A' })
    store.updateJobStatus(jobId, 'failed', { error: 'browser_crashed' })
    expect(store.settlement.release(jobId, 'check_failed:browser_crashed')).toBe(true)
    ;(store as unknown as { conn: { prepare(s: string): { run(...a: unknown[]): void } } }).conn
      .prepare('UPDATE jobs SET expires_at = 0 WHERE id = ?').run(jobId)
    expect(store.deleteJob(jobId)).toBe(true)
    expect(admit({ paymentId: 'pid_A' }).result).toMatchObject({ admitted: false, reason: 'payment_used' })
    expect(admit({ paymentId: 'pid_A', idempotencyKey: 'k-a' }).result).toMatchObject({ admitted: false, reason: 'payment_used' })
    expect(admit({ paymentId: 'pid_B', idempotencyKey: 'k-a' }).result).toEqual({ admitted: true })
  })

  it('re-reads the report in the sweep and releases one that became unreadable', async () => {
    const { jobId } = admit()
    writeReport(jobId)
    completed(jobId)
    writeReport(jobId, '{not json')
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    expect(await createJobSettlement(store, { settle }).sweep()).toBe(1)
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(jobId)).toMatchObject({ settlementState: 'released', error: 'report_unreadable' })
  })

  it('releases a settle whose deadline passes while the request is being prepared', async () => {
    const { jobId } = admit()
    writeReport(jobId)
    completed(jobId)
    let clock = Date.now()
    const deadline = store.getJob(jobId)!.settleDeadline!
    const settler: Settler = {
      settle: async (_p, _r, guard) => {
        clock = deadline + 50 // slow authentication
        guard?.beforeSend()
        return { success: true, transaction: TX, network: NET }
      },
    }
    expect(await settleOnce(jobId, settler, () => clock)).toBe('released')
    expect(store.getJob(jobId)).toMatchObject({ settlementState: 'released', error: 'payment_authorization_expired' })
  })

  it('stores only known facilitator reasons', async () => {
    const { jobId } = admit()
    writeReport(jobId)
    completed(jobId)
    await settleOnce(jobId, { settle: async () => ({ success: false, errorReason: 'ECHO_foobar_12' }) })
    expect(store.getJob(jobId)?.settlementNote).toBe('settle_not_success:unspecified')
  })

  it('reports legacy rows sharing one transaction without changing them, and keeps it to one owner', () => {
    const conn = (store as unknown as { conn: { prepare(s: string): { run(...a: unknown[]): void } } }).conn
    const legacy = [id(), id(), id()]
    const variants = [TX, `\t${TX.toUpperCase().replace('0X', '0x')}\n`, ` ${TX} `]
    legacy.forEach((jobId, i) => {
      store.createJob({ id: jobId, url: 'https://example.com', idempotencyKey: null, paymentId: `pid_l${i}`, expiresAt: Date.now() + 1e6 })
      store.updateJobStatus(jobId, 'complete', { reportPath: path.join(dir, jobId, 'report.json') })
      conn.prepare("UPDATE jobs SET settlement_state = 'settled', settlement_network = ?, settlement_tx = ? WHERE id = ?")
        .run(NET, variants[i], jobId)
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    store.close()
    store = new JobStore(path.join(dir, 'vw.db'))
    store.init()
    expect(logged.mock.calls.flat().join(' ')).toContain('2 legacy job(s) share a settlement transaction')
    for (const jobId of legacy) expect(store.getJob(jobId)).toMatchObject({ settlementState: 'settled', status: 'complete' })
    expect(store.settlement.transactionUsedBy(NET, `  ${TX.toUpperCase().replace('0X', '0x')}\t`, 'new-job')).toBe(legacy[0])
    const { jobId } = admit()
    makeUnknown(store, jobId)
    expect(store.recordSettlement(jobId, { network: NET, transaction: TX })).toBe(false)
  })

  it('never charges for a report that reads but cannot build the buyer response', async () => {
    const { jobId } = admit()
    const base = makeReport({ id: jobId })
    const damaged = {
      ...base,
      viewports: Object.fromEntries(Object.entries(base.viewports).map(([v, r]) =>
        [v, { ...r, scanCoverage: { complete: false, blockedRequests: 1, reasons: ['url_policy'] } }])),
      diagnosis: { ...base.diagnosis, findings: [null] },
    }
    writeReport(jobId, JSON.stringify(damaged))
    completed(jobId)
    const settle = vi.fn(async () => ({ success: true, transaction: TX, network: NET }))
    expect(await settleOnce(jobId, { settle })).toBe('released')
    expect(settle).not.toHaveBeenCalled()
    expect(store.getJob(jobId)).toMatchObject({ settlementState: 'released', error: 'report_unreadable' })
  })
})
