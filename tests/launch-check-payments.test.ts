import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LaunchOrders, plans } from '../src/launch-check/orders.js'
import { handleLaunchWebhook, LaunchStripe, verifyLaunchWebhook } from '../src/launch-check/stripe.js'

const testSigningSecret = 'fixture-webhook-secret'
const billing = {
  signingSecret: testSigningSecret, livemode: false, prices: { single: 'price_single', pack: 'price_pack' },
}
const sessionId = 'cs_test_fixture'
const intentId = 'pi_fixture'
const dirs: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function signed(type: string, object: unknown, livemode = false) {
  const raw = Buffer.from(JSON.stringify({ id: 'evt_fixture', type, livemode, data: { object } }))
  const ts = Math.floor(Date.now() / 1000)
  const sig = createHmac('sha256', testSigningSecret).update(ts + '.').update(raw).digest('hex')
  return { raw, header: `t=${ts},v1=${sig}` }
}

function completion(id: string, overrides: Record<string, unknown> = {}) {
  return signed('checkout.session.completed', {
    id: sessionId, mode: 'payment', livemode: false, status: 'complete', payment_status: 'paid',
    currency: 'usd', amount_total: 3900, amount_subtotal: 3900, client_reference_id: id,
    metadata: { product: 'viewport-witness-launch-check' }, payment_intent: intentId,
    ...overrides,
  })
}

function setup() {
  const temp = mkdtempSync(path.join(tmpdir(), 'vw-launch-money-'))
  dirs.push(temp)
  const filename = path.join(temp, 'orders.db')
  const store = new LaunchOrders(filename)
  const item = store.create('https://example.com/', 'pack')!
  store.bindCheckout(item.id, sessionId)
  return { filename, store, item }
}

const deliver = (orders: LaunchOrders, e: ReturnType<typeof signed>) =>
  handleLaunchWebhook(orders, e.raw, e.header, billing)

describe('Launch Check Checkout contract', () => {
  it('requires verified payment bound to the order, price, session and mode', () => {
    const { store, item } = setup()
    try {
      const event = completion(item.id)
      expect(handleLaunchWebhook(store, event.raw, 't=123,v1=bad', billing)).toBe('invalid')
      expect(verifyLaunchWebhook(event.raw, event.header, testSigningSecret, Date.now() + 301_000)).toBe(false)
      for (const override of [{ amount_total: 1900 }, { currency: 'eur' }, { id: 'cs_test_other' },
        { payment_status: 'unpaid' }, { metadata: {} }, { livemode: true }]) {
        const expected = 'payment_status' in override || 'metadata' in override ? 'ignored' : 'hold'
        expect(deliver(store, completion(item.id, override))).toBe(expected)
        expect(store.reserve(store.get(item.id)!, randomUUID())).toBeNull()
      }
      expect(store.authenticate(item.id, 'wrong')).toBeNull()
      expect(store.authenticate(item.id, item.secret)?.state).toBe('pending')
      expect(deliver(store, event)).toBe('paid')
      expect(deliver(store, event)).toBe('ignored')
      expect(store.authenticate(item.id, item.secret)?.state).toBe('paid')
    } finally { store.close() }
  })

  it('reopens a failed credit and binds retries to the same reservation', () => {
    const { store, item } = setup()
    try {
      deliver(store, completion(item.id))
      const order = store.get(item.id)!
      const key = randomUUID()
      const scan = store.reserve(order, key)!
      expect(store.reserve(order, key)?.id).toBe(scan.id)
      expect(store.reserve(order, randomUUID())).toBeNull()
      store.finish(scan.id, null)
      for (let count = 0; count < plans.pack.scans; count++) {
        const next = store.reserve(order, randomUUID())!
        expect(next.state).toBe('queued')
        store.finish(next.id, '{}')
        store.finish(next.id, null)
      }
      expect(store.reserve(order, randomUUID())).toBeNull()
    } finally { store.close() }
  })

  it('refunds only unused credits, once, and locks out later scan reservations', () => {
    const { store, item } = setup()
    try {
      deliver(store, completion(item.id))
      const order = store.get(item.id)!
      const scan = store.reserve(order, randomUUID())!
      expect(store.requestRefund(order)).toBeNull()
      store.finish(scan.id, '{}')
      const refund = store.requestRefund(order)!
      expect(refund.amount).toBe(2600)
      expect(store.requestRefund(order)).toEqual(refund)
      expect(store.reserve(order, randomUUID())).toBeNull()
      expect(store.refunds.claim()?.order_id).toBe(order.id)
      expect(store.refunds.claim()).toBeNull()
      store.finishRefund(refund, 're_test_fixture', 'succeeded')
      expect(store.refunds.get(order.id)?.status).toBe('succeeded')
      expect(store.get(order.id)?.state).toBe('revoked')
    } finally { store.close() }
  })

  it('reserves all checkout credits against capacity and does not count unverified drafts', () => {
    const { store, item } = setup()
    try {
      const next = store.create('https://example.com/', 'single')!
      const later = store.create('https://example.com/', 'single')!
      expect(store.admitCheckout(store.get(next.id)!, 3)).toBe(false)
      expect(store.admitCheckout(store.get(next.id)!, 4)).toBe(true)
      expect(store.admitCheckout(store.get(next.id)!, 4)).toBe(true)
      expect(store.admitCheckout(store.get(later.id)!, 4)).toBe(false)
      deliver(store, completion(item.id))
      const scan = store.reserve(store.get(item.id)!, randomUUID())!
      store.finish(scan.id, '{}')
      expect(store.admitCheckout(store.get(later.id)!, 4)).toBe(true)
    } finally { store.close() }
  })

  it('reconciles a lost refund response and keeps a late failure sticky for the same receipt', () => {
    const { store, item } = setup()
    try {
      deliver(store, completion(item.id))
      const refund = store.requestRefund(store.get(item.id)!)!
      deliver(store, signed('charge.refunded', { payment_intent: intentId }))
      store.refunds.observe(item.id, null, 'needs_review')
      const evidence = {
        id: 're_refund1', payment_intent: intentId, amount: refund.amount,
        currency: 'usd', metadata: { vw_launch_order: item.id },
      }
      deliver(store, signed('refund.created', { ...evidence, status: 'succeeded' }))
      expect(store.refunds.get(item.id)?.status).toBe('succeeded')
      deliver(store, signed('refund.failed', { ...evidence, status: 'failed' }))
      deliver(store, signed('refund.created', { ...evidence, status: 'succeeded' }))
      expect(store.refunds.get(item.id)?.status).toBe('needs_review')
      deliver(store, signed('refund.updated', { ...evidence, id: 're_refund2', status: 'succeeded' }))
      expect(store.refunds.get(item.id)?.status).toBe('succeeded')
      expect(store.get(item.id)?.state).toBe('revoked')
    } finally { store.close() }
  })

  it('reclaims terminal orders without removing unused credits', () => {
    const { store, item } = setup()
    try {
      deliver(store, completion(item.id))
      const expiring = store.create('https://example.com/', 'single', 1000)!
      store.bindCheckout(expiring.id, 'cs_test_expiring')
      store.grant(expiring.id, 'cs_test_expiring', 'pi_expiring', 1900)
      const scan = store.reserve(store.get(expiring.id)!, randomUUID(), 1001)!
      store.finish(scan.id, '{}')
      store.prune(Date.now() + 100 * 24 * 3600_000)
      expect(store.get(expiring.id)).toBeNull()
      expect(store.get(item.id)?.state).toBe('paid')
    } finally { store.close() }
  })

  it('preserves credit and reversal invariants through random event order and restarts', () => {
    const { filename, store: initial, item } = setup()
    let store = initial
    const valid = completion(item.id)
    const invalid = completion(item.id, { amount_total: 10 })
    const revoke = signed('charge.refunded', { payment_intent: intentId })
    let seed = 0xf09b
    const sample = (max: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % max
    }
    try {
      for (let run = 0; run < 24; run++) {
        const id = store.create('https://example.com/', 'pack')!.id
        const session = 'cs_test_seed' + run
        const intent = 'pi_seed' + run
        store.bindCheckout(id, session)
        let paid = false, revoked = false, creditsUsed = 0
        let reserved: string | null = null
        for (let step = 0; step < 36; step++) {
          switch (sample(11)) {
            case 0:
              deliver(store, invalid)
              break
            case 1:
            case 2:
              deliver(store, completion(id, { id: session, payment_intent: intent }))
              paid = true
              break
            case 3:
              deliver(store, signed('charge.dispute.created', { payment_intent: intent }))
              revoked = true
              break
            case 4:
            case 5: {
              const actual = store.reserve(store.get(id)!, randomUUID())
              const allowed = paid && !revoked && !reserved && creditsUsed < 3
              expect(!!actual, `run ${run}, step ${step}, seed ${seed}`).toBe(allowed)
              if (actual) reserved = actual.id
              break
            }
            case 6:
              if (reserved) { store.finish(reserved, '{}'); creditsUsed++; reserved = null }
              break
            case 7:
              if (reserved) { store.finish(reserved, null); reserved = null }
              break
            case 8:
              store.close()
              store = new LaunchOrders(filename)
              break
            default:
              break
          }
          expect(store.get(id)?.state, `run ${run}, step ${step}, seed ${seed}`)
            .toBe(paid ? (revoked ? 'revoked' : 'paid') : 'pending')
          expect(store.list(id).filter(({ state }) => state === 'complete')).toHaveLength(creditsUsed)
        }
        if (reserved) store.finish(reserved, null)
      }
      expect(deliver(store, revoke)).toBe('ignored')
      expect(deliver(store, valid)).toBe('ignored')
      expect(store.get(item.id)?.state).toBe('revoked')
    } finally { store.close() }
  })

  it('checks the configured Price before issuing a card-only test session', async () => {
    const { store, item } = setup()
    try {
      const stripe = new LaunchStripe({
        livemode: false,
        secret: 'sk_test_fixture', signingSecret: testSigningSecret, origin: 'http://127.0.0.1:3000',
        prices: { single: 'price_single', pack: 'price_pack' },
      })
      const api = vi.fn().mockResolvedValueOnce(Response.json(
        { id: 'price_pack', livemode: false, active: true, currency: 'usd', type: 'one_time', unit_amount: 1900 },
      ))
      vi.stubGlobal('fetch', api)
      await expect(stripe.checkout(store.get(item.id)!, async () => true)).rejects.toThrow()
      expect(api).toHaveBeenCalledTimes(1)
      api.mockResolvedValueOnce(Response.json(
        { id: 'price_pack', livemode: false, active: true, currency: 'usd', type: 'one_time', unit_amount: 3900 },
      )).mockResolvedValueOnce(Response.json(
        { id: sessionId, livemode: false, url: 'https://checkout.stripe.com/c/pay/example' },
      ))
      expect(await stripe.checkout(store.get(item.id)!, async () => true)).toMatchObject({ id: sessionId })
      const request = api.mock.calls[2]![1]
      expect(request.body.get('allowed_payment_method_types[0]')).toBe('card')
      expect(request.body.get('wallet_options[link][display]')).toBe('never')
      expect(request.headers['Idempotency-Key']).toBe('vw-launch-' + item.id)
    } finally { store.close() }
  })
})
