/**
 * A late retry of a payment must recover the job that payment created, even
 * after a failed (free) check released its idempotency key and a newer job took
 * the key. Real routes and store; only the facilitator is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { JobStore } from '../src/db.js'
import { fac, resetFacilitator } from './helpers/paid-facilitator.js'

vi.mock('../src/ssrf.js', () => ({
  validatePublicHttpsUrl: vi.fn(async () => ({ valid: true })),
}))
vi.mock('../src/cdp/facilitator.js', async () => (await import('./helpers/paid-facilitator.js')).facilitatorModule)

const h = await import('./helpers/paid-harness.js')
const { challenge, evmPayment, paid, makeRunner } = h

let dir: string
let store: JobStore
let shots: string
const servers: http.Server[] = []

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-keyreplay-'))
  shots = path.join(dir, 'shots')
  store = new JobStore(path.join(dir, 'vw.db'))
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

describe('payment replay after a released idempotency key', () => {
  it('returns the original job for its own payment, and keeps the conflict for anything else', async () => {
    const { runner } = makeRunner()
    const { base, settlement } = await h.serve(store, h.makeCfg(shots, 20), runner, servers)
    const required = await challenge(base)
    const header = evmPayment(required)
    const first = await paid(base, header, { key: 'retry-key' })
    const id = first.body['id'] as string
    expect(await h.runCheck(store, settlement, shots, id, 'failed')).toBe(false)
    expect(store.getJob(id)).toMatchObject({ status: 'failed', settlementState: 'released', idempotencyKey: null })

    // A new payment for the same key starts a new job, which now holds the key.
    const retry = await paid(base, evmPayment(required), { key: 'retry-key' })
    expect(retry.status).toBe(202)
    expect(retry.body['id']).not.toBe(id)

    // A late retry of the ORIGINAL payment still recovers the original job.
    const late = await paid(base, header, { key: 'retry-key' })
    expect(late.status).toBe(202)
    expect(late.body).toMatchObject({ id, paymentOutcome: 'not_charged' })

    // Different work under that key, with an unrelated payment, stays a conflict.
    const other = await paid(base, evmPayment(required), { key: 'retry-key', body: { url: 'https://example.org/other' } })
    expect(other.status).toBe(409)
    expect(other.body).toMatchObject({ code: 'idempotency_key_conflict' })

    // The ORIGINAL payment with different work under the occupied key keeps the key conflict.
    const mismatch = await paid(base, header, { key: 'retry-key', body: { url: 'https://example.org/other' } })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body).toMatchObject({ code: 'idempotency_key_conflict' })
    expect(fac.settleCalls).toBe(0)
  })
})
