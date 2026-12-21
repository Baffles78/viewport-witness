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
import { admitTestPayment, makeUnknown } from './helpers/paid-rows.js'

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
    expect(settlementEvidenceProblem('solana:mainnet', 'solana:mainnet', '1'.repeat(88))).toBeNull()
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
