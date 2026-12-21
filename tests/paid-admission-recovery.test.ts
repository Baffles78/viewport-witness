/**
 * Integrated paid-admission and recovery tests (charge on success).
 *
 * These use the real pinned x402 packages (@x402/express, @x402/core,
 * @x402/evm, @x402/svm, @x402/mcp), the real Express routes and a real SQLite
 * JobStore. Only the Coinbase facilitator network client is replaced by a
 * scripted facilitator, so verify/settle outcomes can be forced offline.
 * The worker is replaced by `runCheck`, which drives a job to an outcome and
 * then calls the same settlement guard the worker uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { JobStore } from '../src/db.js'
import type { Config } from '../src/config.js'
import { fac, resetFacilitator, SETTLED_TX } from './helpers/paid-facilitator.js'

vi.mock('../src/ssrf.js', () => ({
  validatePublicHttpsUrl: vi.fn(async () => ({ valid: true })),
}))
vi.mock('../src/cdp/facilitator.js', async () => (await import('./helpers/paid-facilitator.js')).facilitatorModule)

const h = await import('./helpers/paid-harness.js')
const { challenge, evmPayment, paid, poll, mcpCall, mcpRequirements, mcpPayment, makeRunner, SOLANA_PAY_TO } = h

let dir: string, dbPath: string, shots: string
let store: JobStore
const servers: http.Server[] = []

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-admission-'))
  dbPath = path.join(dir, 'vw.db')
  shots = path.join(dir, 'shots')
  store = new JobStore(dbPath)
  store.init()
  resetFacilitator()
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => {
    s.closeAllConnections()
    s.close(() => resolve())
  })))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const makeCfg = (limit = 20): Config => h.makeCfg(shots, limit)
const serve = (cfg: Config, runner: Parameters<typeof h.serve>[2]) => h.serve(store, cfg, runner, servers)
const runCheck = (settlement: Parameters<typeof h.runCheck>[1], id: string, outcome?: 'complete' | 'failed') =>
  h.runCheck(store, settlement, shots, id, outcome)

function jobCount(): number {
  return store.listJobsByStatuses(['payment_pending', 'queued', 'running', 'retryable', 'complete', 'failed']).length
}

describe('charge on success: verify up front, settle only after the check succeeds', () => {
  it('admits a verified payment without charging, then settles once and releases the report', async () => {
    const { runner, enqueued } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const ok = await paid(base, evmPayment(required), { key: 'buyer-key' })
    expect(ok.status).toBe(202)
    expect(ok.body).toMatchObject({ status: 'queued', nextAction: 'poll_same_job', paymentOutcome: 'authorized' })
    expect(ok.headers.get('payment-response')).toBeNull()
    expect(fac.verifyCalls).toBe(1)
    expect(fac.settleCalls).toBe(0)
    const id = ok.body['id'] as string
    expect(enqueued).toEqual([id])
    expect(store.getJob(id)).toMatchObject({ status: 'queued', settlementState: 'authorized' })

    expect(await runCheck(settlement, id)).toBe(true)
    expect(fac.settleCalls).toBe(1)
    expect(store.getJob(id)).toMatchObject({ status: 'complete', settlementState: 'settled', settlementTx: `0x${'5e'.repeat(32)}` })
    const report = await poll(base, id)
    expect(report.status).toBe(200)
    expect(JSON.stringify(report.body)).toContain('paid-report-body')
    // Settling again is a no-op.
    expect(await settlement.settleFinishedJob(id)).toBe('none')
    expect(fac.settleCalls).toBe(1)
  })

  it('never settles a failed check: no charge, an honest error, and the key is free for a retry', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const header = evmPayment(required)
    const ok = await paid(base, header, { key: 'retry-key' })
    const id = ok.body['id'] as string
    expect(await runCheck(settlement, id, 'failed')).toBe(false)
    expect(fac.settleCalls).toBe(0)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', idempotencyKey: null })
    const status = await poll(base, id)
    expect(status.body).toMatchObject({ status: 'failed', error: 'check_failed', paymentOutcome: 'not_charged', nextAction: 'stop' })
    expect(String(status.body['detail'])).toMatch(/not charged/)
    // The same payment replays the same released job and is never settled.
    const replay = await paid(base, header, { key: 'retry-key' })
    expect(replay.body).toMatchObject({ id, paymentOutcome: 'not_charged' })
    // A new payment for the same key starts a new job.
    const retry = await paid(base, evmPayment(required), { key: 'retry-key' })
    expect(retry.status).toBe(202)
    expect(retry.body['id']).not.toBe(id)
    expect(await settlement.sweep()).toBe(0)
    expect(fac.settleCalls).toBe(0)
  })

  it('withholds the report and every artifact while the payment is not settled', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    let releaseSettle!: () => void
    const gate = new Promise<void>((resolve) => { releaseSettle = resolve })
    fac.settle = async (_p, r) => { await gate; return { success: true, transaction: SETTLED_TX(r.network), network: r.network } }
    const id = (await paid(base, evmPayment(required))).body['id'] as string
    const done = runCheck(settlement, id)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'settling' })
    const held = await poll(base, id)
    expect(held.body).toMatchObject({ status: 'payment_pending', paymentOutcome: 'settling', nextAction: 'poll_same_job' })
    expect(JSON.stringify(held.body)).not.toContain('paid-report-body')
    expect((await fetch(`${base}/v1/checks/${id}/screenshots/desktop`)).status).toBe(404)
    const mcpHeld = await mcpCall(base, 'get_report', { jobId: id })
    expect(mcpHeld.body).toMatchObject({ status: 'payment_pending', paymentOutcome: 'settling' })
    releaseSettle()
    expect(await done).toBe(true)
    expect((await poll(base, id)).status).toBe(200)
    expect(JSON.stringify((await mcpCall(base, 'get_report', { jobId: id })).body)).toContain('paid-report-body')
  })

  it('rejects invalid signatures before storing anything, then accepts a valid payment for the same key', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(2), runner)
    const required = await challenge(base)
    fac.verify = async () => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature' })
    for (let i = 0; i < 10; i++) {
      const r = await paid(base, evmPayment(required), { key: 'buyer-key' })
      expect(r.status).toBe(402)
      expect(r.body).not.toHaveProperty('id')
    }
    expect(jobCount()).toBe(0)
    expect(store.getJobByIdempotencyKey('buyer-key')).toBeNull()
    fac.verify = async () => ({ isValid: true })
    expect((await paid(base, evmPayment(required), { key: 'buyer-key' })).status).toBe(202)
    expect(fac.settleCalls).toBe(0)
  })

  it('treats a verification outage as a rejection with no stored state and no charge', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    fac.verify = async () => { throw new Error('facilitator timeout') }
    const r = await paid(base, evmPayment(required), { key: 'k1' })
    expect([402, 503]).toContain(r.status)
    expect(fac.settleCalls).toBe(0)
    expect(jobCount()).toBe(0)
  })

  it('refuses to start, and never settles, work whose authorization has expired', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const soon = String(Math.floor(Date.now() / 1000) + 5)
    const r = await paid(base, evmPayment(required, undefined, undefined, soon))
    const id = r.body['id'] as string
    expect(store.getJob(id)!.settleDeadline).toBeLessThan(Date.now())
    expect(await settlement.sweep()).toBe(1)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', error: 'payment_authorization_expired' })
    expect((await poll(base, id)).body).toMatchObject({ paymentOutcome: 'not_charged', error: 'payment_authorization_expired' })
    expect(fac.settleCalls).toBe(0)
  })
})

describe('paid admission: concurrency and binding', () => {
  it('admits one concurrent duplicate payment once and returns the same job to both callers', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    let releaseVerify!: () => void
    const gate = new Promise<void>((resolve) => { releaseVerify = resolve })
    fac.verify = async () => { await gate; return { isValid: true } }
    const header = evmPayment(required)
    const a = paid(base, header)
    const b = paid(base, header)
    await new Promise((resolve) => setTimeout(resolve, 80))
    releaseVerify()
    const [ra, rb] = await Promise.all([a, b])
    expect(fac.verifyCalls).toBe(1)
    expect([ra.status, rb.status]).toEqual([202, 202])
    expect(ra.body['id']).toBe(rb.body['id'])
    expect(jobCount()).toBe(1)
  })

  it('binds a key to one payment; a different payment for it is told nothing was charged', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const header = evmPayment(required)
    const first = await paid(base, header, { key: 'owner-key' })
    expect(first.status).toBe(202)
    const otherPayment = await paid(base, evmPayment(required), { key: 'owner-key' })
    expect(otherPayment.status).toBe(409)
    expect(otherPayment.body).not.toHaveProperty('id')
    const changedWork = await paid(base, header, { body: { url: 'https://changed.example.com' } })
    expect(changedWork.status).toBe(409)
    expect(changedWork.body).not.toHaveProperty('id')
    const sameRetry = await paid(base, header)
    expect(sameRetry.body).toMatchObject({ id: first.body['id'], paymentReplay: true })
    expect(fac.verifyCalls).toBe(1)
    expect(fac.settleCalls).toBe(0)
  })
})

describe('charge on success: uncertain settlement stays unresolved and withheld', () => {
  for (const [label, settle] of [
    ['a thrown timeout', async () => { throw new Error('timeout') }],
    ['a facilitator success:false', async (_p: unknown, r: { network: string }) => ({
      success: false, transaction: '', network: r.network, errorReason: 'unexpected_settle_error',
    })],
  ] as const) {
    it(`keeps the job unresolved after ${label}, never re-settles and never asks for another payment`, async () => {
      const { runner } = makeRunner()
      const { base, settlement } = await serve(makeCfg(), runner)
      const required = await challenge(base)
      fac.settle = settle as typeof fac.settle
      const header = evmPayment(required)
      const id = (await paid(base, header, { key: 'uncertain' })).body['id'] as string
      expect(await runCheck(settlement, id)).toBe(false)
      expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'unknown' })
      expect(store.countUnresolvedPayments()).toBe(1)
      const status = await poll(base, id)
      expect(status.body).toMatchObject({ status: 'payment_pending', paymentOutcome: 'unresolved', nextAction: 'poll_same_job' })
      expect(String(status.body['detail'])).toMatch(/Do not send another payment/)
      const retry = await paid(base, header, { key: 'uncertain' })
      expect(retry.body).toMatchObject({ id, paymentOutcome: 'unresolved' })
      expect(await settlement.sweep()).toBe(0)
      expect(fac.settleCalls).toBe(1)
      const other = await paid(base, evmPayment(required), { key: 'uncertain' })
      expect(other.status).toBe(409)
      expect(store.listExpiredJobs(Date.now() + 365 * 86_400_000).map((j) => j.id)).not.toContain(id)
      // An operator proves the payment settled: the report is then delivered.
      expect(store.recordSettlement(id, { network: 'eip155:8453', transaction: '0xproof' })).toBe(true)
      expect((await poll(base, id)).status).toBe(200)
    })
  }

  it('pauses new paid work when unresolved payments reach the limit, before verifying', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve(makeCfg(2), runner)
    const required = await challenge(base)
    fac.settle = async () => { throw new Error('socket hang up') }
    for (let i = 0; i < 2; i++) await runCheck(settlement, (await paid(base, evmPayment(required))).body['id'] as string)
    expect(store.countUnresolvedPayments()).toBe(2)
    const verifyBefore = fac.verifyCalls
    const blocked = await paid(base, evmPayment(required))
    expect(blocked.status).toBe(503)
    expect(blocked.body).toMatchObject({ code: 'payment_admission_paused' })
    expect(fac.verifyCalls).toBe(verifyBefore)
  })

  it('stops one payer from filling capacity with failing settlements', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve({ ...makeCfg(5), PAYMENT_UNRESOLVED_PER_PAYER: 2 } as Config, runner)
    const required = await challenge(base)
    fac.settle = async (_p, r) => ({ success: false, transaction: '', network: r.network, errorReason: 'insufficient_funds' })
    const attacker = '0x2222222222222222222222222222222222222222'
    for (let i = 0; i < 2; i++) {
      const r = await paid(base, evmPayment(required, undefined, attacker))
      await runCheck(settlement, r.body['id'] as string)
    }
    const busy = await paid(base, evmPayment(required, undefined, attacker))
    expect(busy.status).toBe(429)
    expect(busy.body).toMatchObject({ code: 'payment_payer_busy' })
    expect(busy.body['detail']).toContain('Nothing was charged')
    const other = await paid(base, evmPayment(required, undefined, '0x3333333333333333333333333333333333333333'))
    expect(other.status).toBe(202)
  })
})

describe('charge on success: crash and restart recovery', () => {
  it('keeps an admitted job queued for the worker when the handoff crashes', async () => {
    const { runner, setFailEnqueue } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    setFailEnqueue(true)
    const r = await paid(base, evmPayment(required), { key: 'crash-key' })
    expect(r.status).toBe(202)
    const id = r.body['id'] as string
    // Same process: the durable queued row waits for the queue sweep.
    expect(store.listJobsByStatuses(['queued']).map((j) => j.id)).toEqual([id])
    expect(store.getJob(id)).toMatchObject({ settlementState: 'authorized', idempotencyKey: 'crash-key' })
    expect(fac.settleCalls).toBe(0)
  })

  it('never stores the signed payment: work admitted before a restart is released unpaid', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const queued = (await paid(base, evmPayment(required), { key: 'q' })).body['id'] as string
    const held = (await paid(base, evmPayment(required))).body['id'] as string
    // The worker held one report, then the process died before settling.
    store.updateJobStatus(held, 'running', { startedAt: Date.now() })
    expect(store.settlement.holdCompletedCheck(held, path.join(shots, held, 'report.json'))).toBe(true)
    store.close()
    store = new JobStore(dbPath)
    store.init()
    expect(store.recoverInterruptedSettlements()).toBe(0)
    expect(store.settlement.releaseUnheldAtStartup('payment_authorization_lost_on_restart')).toBe(2)
    const { createConfiguredSettlement } = await import('../src/payment/settler.js')
    expect(await createConfiguredSettlement(store, makeCfg()).sweep()).toBe(0)
    expect(fac.settleCalls).toBe(0)
    for (const id of [queued, held]) {
      expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released' })
    }
    expect(store.getJobByIdempotencyKey('q')).toBeNull()
  })

  it('turns a settle interrupted by a crash into unknown, then resolves it from operator evidence', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const id = (await paid(base, evmPayment(required), { key: 'k' })).body['id'] as string
    store.updateJobStatus(id, 'running', { startedAt: Date.now() })
    store.settlement.holdCompletedCheck(id, path.join(shots, id, 'report.json'))
    expect(store.settlement.beginSettlement(id)).toBe(true)
    store.close()
    store = new JobStore(dbPath)
    store.init()
    expect(store.recoverInterruptedSettlements()).toBe(1)
    expect(store.getJob(id)).toMatchObject({ status: 'payment_pending', settlementState: 'unknown' })
    // A settle is never dispatched again for an unknown payment.
    expect(store.settlement.beginSettlement(id)).toBe(false)
    expect(store.markSettlementRejected(id, 'authorizationState unused after validBefore')).toBe(true)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'rejected' })
    expect(store.getJobByIdempotencyKey('k')).toBeNull()
    expect(store.recordSettlement(id, { network: 'eip155:8453', transaction: '0xlate' })).toBe(false)
  })
})

describe('paid admission: every product route and both rails', () => {
  const routes: Array<[string, unknown]> = [
    ['/v1/checks', { url: 'https://example.com' }],
    ['/v1/verify', { url: 'https://example.com', assertions: [{ type: 'noConsoleErrors' }] }],
    ['/v1/extract', { url: 'https://example.com', maxOutputTokens: 500 }],
    ['/v1/security-gate', { url: 'https://example.com' }],
  ]
  for (const [route, body] of routes) {
    it(`${route}: a verified payment creates exactly one bound job and settles only after it completes`, async () => {
      const { runner, enqueued } = makeRunner()
      const { base, settlement } = await serve(makeCfg(), runner)
      const required = await challenge(base, route, body)
      const header = evmPayment(required)
      const r = await paid(base, header, { route, body, key: `k${route}` })
      expect(r.status).toBe(202)
      expect(r.body).toMatchObject({ paymentOutcome: 'authorized' })
      expect(enqueued).toEqual([r.body['id']])
      const again = await paid(base, header, { route, body, key: `k${route}` })
      expect(again.body['id']).toBe(r.body['id'])
      expect(fac.settleCalls).toBe(0)
      await runCheck(settlement, r.body['id'] as string)
      expect(fac.settleCalls).toBe(1)
    })
  }

  it('preserves the Solana rail and bounds its settle window', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const solana = required.accepts.find((a) => a.network.startsWith('solana:'))!
    expect(solana).toMatchObject({ payTo: SOLANA_PAY_TO, amount: '80000' })
    expect(solana.extra?.['paymentFlow']).toBeUndefined()
    const { generateKeyPairSigner } = await import('@solana/kit')
    const { ExactSvmScheme: ExactSvmClient, toClientSvmSigner } = await import('@x402/svm')
    const client = new ExactSvmClient(toClientSvmSigner(await generateKeyPairSigner()))
    const signed = await client.createPaymentPayload(2, {
      ...solana,
      extra: { ...solana.extra, recentBlockhash: '11111111111111111111111111111111', lastValidBlockHeight: '1' },
    } as never)
    const header = Buffer.from(JSON.stringify({
      x402Version: 2, resource: required.resource, accepted: solana, payload: signed.payload,
    })).toString('base64')
    const r = await paid(base, header)
    expect(r.status).toBe(202)
    const job = store.getJob(r.body['id'] as string)!
    expect(job).toMatchObject({ settlementState: 'authorized', settlementNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' })
    expect(job.settleDeadline! - job.createdAt).toBeLessThanOrEqual(45_000)
    await runCheck(settlement, job.id)
    expect(store.getJob(job.id)).toMatchObject({ settlementState: 'settled' })
  })
})

describe('MCP paid admission (charge on success)', () => {
  it('never verifies while the worker is quarantined', async () => {
    const { runner, setHealthy } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await mcpRequirements(base)
    setHealthy(false)
    const r = await mcpCall(base, 'check_page', { url: 'https://example.com' }, mcpPayment(required))
    expect(r.body).toMatchObject({ error: 'worker_unavailable' })
    expect(fac.verifyCalls + fac.settleCalls).toBe(0)
    expect(jobCount()).toBe(0)
  })

  it('rejects invalid MCP payments without storing anything', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await mcpRequirements(base)
    fac.verify = async () => ({ isValid: false, invalidReason: 'invalid_signature' })
    const r = await mcpCall(base, 'check_page', { url: 'https://example.com' }, mcpPayment(required))
    expect(r.isError).toBe(true)
    expect(r.body).toMatchObject({ code: 'payment_invalid', detail: 'Nothing was charged.' })
    expect(jobCount()).toBe(0)
  })

  it('admits one job for a verified MCP payment, replays it, and settles only after completion', async () => {
    const { runner, enqueued } = makeRunner()
    const { base, settlement } = await serve(makeCfg(), runner)
    const required = await mcpRequirements(base)
    const payment = mcpPayment(required)
    const r = await mcpCall(base, 'check_page', { url: 'https://example.com' }, payment)
    expect(r.body).toMatchObject({ status: 'queued', paymentOutcome: 'authorized' })
    const id = r.body['id'] as string
    expect(enqueued).toEqual([id])
    const replay = await mcpCall(base, 'check_page', { url: 'https://example.com' }, payment)
    expect(replay.body).toMatchObject({ id, paymentReplay: true })
    const changed = await mcpCall(base, 'check_page', { url: 'https://changed.example.com' }, payment)
    expect(changed.isError).toBe(true)
    expect(changed.body).not.toHaveProperty('id')
    expect(fac.settleCalls).toBe(0)
    await runCheck(settlement, id, 'failed')
    expect(fac.settleCalls).toBe(0)
    const after = await mcpCall(base, 'check_page', { url: 'https://example.com' }, payment)
    expect(after.body).toMatchObject({ id, paymentOutcome: 'not_charged' })
  })

  it('recognises a payment already used over HTTP when it arrives over MCP', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const header = evmPayment(required)
    const first = await paid(base, header)
    const payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as unknown
    const r = await mcpCall(base, 'check_page', { url: 'https://example.com' }, payload)
    expect(r.body).toMatchObject({ id: first.body['id'], paymentReplay: true })
    expect(fac.verifyCalls).toBe(1)
    expect(jobCount()).toBe(1)
  })
})

describe('paid admission: payment identity and replay', () => {
  it('treats a re-encoded copy of one payment as the same payment', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const header = evmPayment(required)
    const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Record<string, unknown>
    const reencoded = Buffer.from(JSON.stringify(decoded, null, 1)).toString('base64')
    const [ra, rb] = await Promise.all([paid(base, header), paid(base, reencoded)])
    expect(ra.body['id']).toBe(rb.body['id'])
    expect(jobCount()).toBe(1)
  })

  it('refuses a payment it cannot identify before any facilitator call', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const decoded = JSON.parse(Buffer.from(evmPayment(required), 'base64').toString('utf8')) as {
      payload: { authorization: Record<string, string> }
    }
    decoded.payload.authorization['nonce'] = 'not-a-number'
    const r = await paid(base, Buffer.from(JSON.stringify(decoded)).toString('base64'))
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'payment_unrecognized' })
    expect(fac.verifyCalls + fac.settleCalls).toBe(0)
  })

  it('does not return a job to a forged payment that reuses its public payer and nonce', async () => {
    const { runner } = makeRunner()
    const { base } = await serve(makeCfg(), runner)
    const required = await challenge(base)
    const nonce = `0x${'7'.repeat(64)}`
    const first = await paid(base, evmPayment(required, nonce), { key: 'owner-key' })
    const forged = JSON.parse(Buffer.from(evmPayment(required, nonce), 'base64').toString('utf8')) as {
      payload: { signature: string; authorization: Record<string, string> }
    }
    forged.payload.signature = `0x${'b'.repeat(130)}`
    forged.payload.authorization['value'] = '1'
    const header = Buffer.from(JSON.stringify(forged)).toString('base64')
    for (const opts of [{}, { key: 'owner-key' }]) {
      const r = await paid(base, header, opts)
      expect(r.status).toBe(409)
      expect(JSON.stringify(r.body)).not.toContain(first.body['id'] as string)
    }
    expect((await paid(base, evmPayment(required, nonce), { key: 'owner-key' })).body['id']).toBe(first.body['id'])
  })
})

describe('paid admission: identity encodings and per-payer bounds', () => {
  const accepted = {
    scheme: 'exact', network: 'eip155:8453', amount: '80000',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: h.PAY_TO, maxTimeoutSeconds: 60,
  }
  const auth = {
    from: '0xAbCdEf0000000000000000000000000000000001', to: h.PAY_TO, value: '80000',
    validAfter: '0', validBefore: '9999999999', nonce: `0x${'0'.repeat(62)}2a`,
  }
  const envelope = (authorization: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    x402Version: 2, resource: { url: 'https://x/v1/checks' }, accepted,
    payload: { authorization, signature: `0x${'b'.repeat(130)}`, ...extra },
  })

  it('gives every encoding of one EVM authorization the same id and payer', async () => {
    const { describePayment } = await import('../src/payment/identity.js')
    const base = describePayment(envelope(auth))
    expect(base?.id).toMatch(/^pid_[a-f0-9]{64}$/)
    expect(base?.payer).toBe(auth.from.toLowerCase())
    for (const variant of [
      envelope({ ...auth, value: '0x13880', validBefore: '09999999999' }),
      envelope({ ...auth, from: auth.from.toLowerCase(), nonce: '0x2A' }),
      envelope({ ...auth, nonce: '42' }),
      envelope(auth, { transaction: 'junk-field' }),
    ]) {
      const d = describePayment(variant)
      expect({ id: d?.id, payer: d?.payer }).toEqual({ id: base?.id, payer: base?.payer })
    }
    const forged = describePayment({ ...envelope(auth), payload: { authorization: auth, signature: `0x${'c'.repeat(130)}` } })
    expect(forged?.id).toBe(base?.id)
    expect(forged?.proof).not.toBe(base?.proof)
    expect(describePayment(envelope({ ...auth, nonce: '43' }))?.id).not.toBe(base?.id)
    expect(describePayment(envelope({ ...auth, from: '0x1' }))).toBeUndefined()
  })

  it('applies the per-payer cap even when junk fields are added to the payment', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await serve({ ...makeCfg(10), PAYMENT_UNRESOLVED_PER_PAYER: 1 } as Config, runner)
    const required = await challenge(base)
    fac.settle = async () => { throw new Error('socket hang up') }
    const attacker = '0x4444444444444444444444444444444444444444'
    const withJunk = (header: string) => {
      const d = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload: Record<string, unknown> }
      d.payload['transaction'] = 'x'
      return Buffer.from(JSON.stringify(d)).toString('base64')
    }
    const first = await paid(base, withJunk(evmPayment(required, undefined, attacker)))
    expect(first.status).toBe(202)
    await runCheck(settlement, first.body['id'] as string)
    expect((await paid(base, withJunk(evmPayment(required, undefined, attacker)))).status).toBe(429)
    expect(fac.settleCalls).toBe(1)
  })
})
