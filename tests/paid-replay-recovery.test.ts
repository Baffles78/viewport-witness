/**
 * A buyer who lost the first response can recover the paid job with the exact
 * same request, even after a check that only admission needs (DNS, a
 * comparison baseline) starts failing. A request that matches no existing job
 * always goes through full validation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { JobStore } from '../src/db.js'
import { fac, resetFacilitator } from './helpers/paid-facilitator.js'

const dns = vi.hoisted(() => ({ ok: true, calls: 0 }))
vi.mock('../src/ssrf.js', () => ({
  validatePublicHttpsUrl: vi.fn(async () => {
    dns.calls++
    return dns.ok ? { valid: true } : { valid: false, reason: 'dns_no_records' }
  }),
}))
vi.mock('../src/cdp/facilitator.js', async () => (await import('./helpers/paid-facilitator.js')).facilitatorModule)

const h = await import('./helpers/paid-harness.js')

let dir: string, shots: string, store: JobStore
const servers: http.Server[] = []
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-replay-'))
  shots = path.join(dir, 'shots')
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
  resetFacilitator()
  dns.ok = true
  dns.calls = 0
})
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => {
    s.closeAllConnections()
    s.close(() => resolve())
  })))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const routes: Array<[string, Record<string, unknown>]> = [
  ['/v1/checks', { url: 'https://example.com' }],
  ['/v1/verify', { url: 'https://example.com', assertions: [{ type: 'noConsoleErrors' }] }],
  ['/v1/extract', { url: 'https://example.com', maxOutputTokens: 500 }],
  ['/v1/security-gate', { url: 'https://example.com' }],
]

async function admitted(route: string, body: Record<string, unknown>, key?: string) {
  const { runner } = h.makeRunner()
  const { base, settlement } = await h.serve(store, h.makeCfg(shots), runner, servers)
  const header = h.evmPayment(await h.challenge(base, route, body))
  const first = await h.paid(base, header, { route, body, ...(key ? { key } : {}) })
  expect(first.status).toBe(202)
  return { base, settlement, header, id: first.body['id'] as string }
}

describe('paid replay recovery', () => {
  it('releases a request declined by verification before settlement can be sent', async () => {
    const { base, settlement, header, id } = await admitted('/v1/checks', { url: 'https://example.com' }, 'retry-key')
    fac.verify = async () => ({ isValid: false, invalidReason: 'fixture_declined' })
    expect(await h.runCheck(store, settlement, shots, id, 'complete')).toBe(false)
    expect(fac.verifyCalls).toBe(2)
    expect(fac.settleCalls).toBe(0)
    expect(store.getJobByIdempotencyKey('retry-key')).toBeNull()
    const reply = await h.poll(base, id)
    expect(reply.body).toMatchObject({ paymentOutcome: 'not_charged' })
    const repeated = await h.paid(base, header, { key: 'retry-key' })
    expect(repeated.body).toMatchObject({ id, paymentOutcome: 'not_charged' })
  })

  for (const [route, body] of routes) {
    for (const key of [undefined, 'replay-key']) {
      it(`${route} (${key ? 'key' : 'no key'}): an exact retry recovers the settled job after DNS fails`, async () => {
        const { base, settlement, header, id } = await admitted(route, body, key)
        await h.runCheck(store, settlement, shots, id)
        dns.ok = false
        const calls = dns.calls
        const again = await h.paid(base, header, { route, body, ...(key ? { key } : {}) })
        expect(again.status).toBe(202)
        expect(again.body['id']).toBe(id)
        expect(dns.calls).toBe(calls)
        // A different request still gets full validation.
        const fresh = await h.paid(base, h.evmPayment(await h.challenge(base, route, body)), { route, body })
        expect(fresh).toMatchObject({ status: 400, body: { code: 'dns_no_records' } })
      })
    }
  }

  it('answers a mismatched retry with a conflict and never admits a new job for it', async () => {
    const { base, header } = await admitted('/v1/checks', { url: 'https://example.com' }, 'k1')
    const other = { url: 'https://other.example.com' }
    expect(await h.paid(base, header, { body: other, key: 'k1' })).toMatchObject({ status: 409, body: { code: 'idempotency_key_conflict' } })
    expect(await h.paid(base, header, { body: other })).toMatchObject({ status: 409, body: { code: 'payment_replay_conflict' } })
    expect(store.listJobsByStatuses(['payment_pending', 'queued', 'running', 'retryable', 'complete', 'failed'])).toHaveLength(1)
  })

  it('validates in full when the matching job is gone by the time of the lookup', async () => {
    const { base } = await admitted('/v1/checks', { url: 'https://example.com' }, 'k2')
    // Operator reconciliation freed the key; the request matches nothing now.
    vi.spyOn(store, 'getJobByIdempotencyKey').mockReturnValue(null)
    dns.ok = false
    const calls = dns.calls
    const retry = await h.paid(base, h.evmPayment(await h.challenge(base)), { body: { url: 'https://other.example.com' }, key: 'k2' })
    expect(retry).toMatchObject({ status: 400, body: { code: 'dns_no_records' } })
    expect(dns.calls).toBe(calls + 1)
  })

  it('does not replay a paid job without its payment when the database is opened in test mode', async () => {
    const { settlement, id } = await admitted('/v1/checks', { url: 'https://example.com' }, 'k3')
    await h.runCheck(store, settlement, shots, id)
    const { runner } = h.makeRunner()
    const { base } = await h.serve(store, { ...h.makeCfg(shots), PAYMENT_MODE: 'test' }, runner, servers)
    for (const header of [undefined, 'not-base64-json']) {
      const res = await fetch(`${base}/v1/checks`, { method: 'POST', body: JSON.stringify({ url: 'https://example.com' }),
        headers: { 'content-type': 'application/json', 'idempotency-key': 'k3', ...(header ? { 'payment-signature': header } : {}) } })
      const body = await res.json() as Record<string, unknown>
      expect(res.status, String(header)).toBe(409)
      expect(body).not.toHaveProperty('id')
    }
  })

  it('refuses an over-long key before any replay, even with the exact payment', async () => {
    const { base, header } = await admitted('/v1/checks', { url: 'https://example.com' })
    expect(await h.paid(base, header, { key: 'k'.repeat(129) })).toMatchObject({ status: 400, body: { code: 'key_too_long' } })
  })
})
