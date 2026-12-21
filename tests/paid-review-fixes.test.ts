/**
 * Charge-on-success edge cases found in independent review of PR #148:
 * empty browser runs, capacity reservations, stored error text, settlement
 * evidence, storage cleanup and Permit2 deadlines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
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
import { paymentHoldBody, EXPIRED_BEFORE_START_DETAIL, NOT_SETTLED_DETAIL, RESTART_DETAIL } from '../src/payment/delivery.js'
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
const completed = (jobId: string) => {
  store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
  store.settlement.holdCompletedCheck(jobId, path.join(dir, jobId, 'report.json'))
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
    writeFileSync(reportPath, JSON.stringify(makeReport({ id: jobId, expiresAt: original })))
    store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
    store.settlement.holdCompletedCheck(jobId, reportPath)
    store.settlement.beginSettlement(jobId)
    store.markSettlementUnknown(jobId, 'settle_timeout')
    expect(store.recordSettlement(jobId, { network: NET, transaction: TX })).toBe(true)
    const job = store.getJob(jobId)!
    expect((await readStoredReport(job, shots)).expiresAt).toBe(new Date(job.expiresAt).toISOString())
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
