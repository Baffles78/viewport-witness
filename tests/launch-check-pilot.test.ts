import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { LaunchOrders, plans, type Plan } from '../src/launch-check/orders.js'
import { pilotLimit } from '../src/launch-check/pilot.js'
import { handleLaunchWebhook, LaunchCheckoutRejected, LaunchStripe } from '../src/launch-check/stripe.js'
import { launchHome } from '../src/launch-check/views.js'

const live = {
  signingSecret: 'fixture-live-webhook-secret',
  prices: { single: 'price_live_single', pack: 'price_live_pack' },
  livemode: true,
}
const now = Date.now()

function withLedger(check: (orders: LaunchOrders, file: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vw-launch-pilot-'))
  const file = path.join(dir, 'orders.db')
  const orders = new LaunchOrders(file, true)
  try { check(orders, file) } finally {
    orders.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function admit(orders: LaunchOrders, id: string, slots: number) {
  const order = orders.get(id)!
  return orders.admitCheckout(order, slots, live.prices[order.plan])
}

function deliver(orders: LaunchOrders, id: string, plan: Plan, number: number, action: 'paid' | 'expired',
  overrides: Record<string, unknown> = {}, liveEvent = true) {
  const paid = action === 'paid'
  const { cents } = plans[plan]
  const raw = Buffer.from(JSON.stringify({
    id: 'evt_pilot' + number + action, livemode: liveEvent,
    type: 'checkout.session.' + (paid ? 'completed' : 'expired'),
    data: { object: {
      id: 'cs_live_pilot' + number, livemode: true, payment_intent: 'pi_pilot' + number,
      mode: 'payment', currency: 'usd', payment_status: paid ? 'paid' : 'unpaid',
      status: paid ? 'complete' : 'expired', amount_total: cents, amount_subtotal: cents,
      client_reference_id: id, metadata: { product: 'viewport-witness-launch-check', launch_price: live.prices[plan] },
      ...overrides,
    } },
  }))
  const t = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha256', live.signingSecret).update(String(t) + '.').update(raw).digest('hex')
  return handleLaunchWebhook(orders, raw, 't=' + t + ',v1=' + signature, live)
}

it('atomically caps paid credits across connections, reservations, expiry, reversals and restart', () => {
  withLedger((orders, file) => {
    const peer = new LaunchOrders(file, true)
    try {
      for (let num = 0; num < 6; num++) {
        const id = orders.create('https://example.com/', 'pack', now)!.id
        expect(admit(peer, id, pilotLimit)).toBe(true)
        expect(deliver(orders, id, 'pack', num, 'paid')).toBe('paid')
        expect(deliver(peer, id, 'pack', num, 'paid')).toBe('ignored')
        peer.revoke('pi_pilot' + num, now)
      }
      expect(orders.pilot?.available()).toBe(2)
      const pack = orders.create('https://example.com/', 'pack')!.id
      expect(admit(peer, pack, pilotLimit)).toBe(false)
      const first = orders.create('https://example.com/', 'single', now)!.id
      const expiring = orders.create('https://example.com/', 'single', now)!.id
      const waiting = orders.create('https://example.com/', 'single', now)!.id
      expect(admit(orders, first, 1)).toBe(true)
      expect(admit(peer, expiring, 2)).toBe(true)
      expect(admit(orders, waiting, pilotLimit)).toBe(false)
      expect(deliver(orders, first, 'single', 6, 'paid', {}, false)).toBe('invalid')
      expect(deliver(orders, first, 'single', 6, 'paid', { id: 'cs_test_pilot6' })).toBe('hold')
      expect(deliver(orders, first, 'single', 6, 'paid', {
        metadata: { product: 'viewport-witness-launch-check', launch_price: live.prices.pack },
      })).toBe('hold')
      expect(deliver(orders, first, 'single', 6, 'paid')).toBe('paid')
      expect(orders.bindCheckout(expiring, 'cs_live_pilot7')).toBe(true)
      expect(peer.admitCheckout(peer.get(expiring)!, pilotLimit, 'price_changed')).toBe(false)
      expect(deliver(peer, expiring, 'single', 7, 'expired', { id: 'cs_live_mismatch' })).toBe('ignored')
      expect(orders.pilot?.available()).toBe(0)
      expect(deliver(peer, expiring, 'single', 7, 'expired')).toBe('ignored')
      expect(deliver(orders, expiring, 'single', 7, 'expired')).toBe('ignored')
      expect(orders.pilot?.available()).toBe(1)
      expect(orders.get(expiring)?.state).toBe('expired')
      expect(admit(peer, waiting, 2)).toBe(true)
      expect(deliver(peer, waiting, 'single', 8, 'paid')).toBe('paid')
      expect(orders.pilot?.soldOut()).toBe(true)
      expect(orders.pilot?.available()).toBe(0)
      expect(admit(orders, pack, pilotLimit)).toBe(false)
      expect(launchHome(undefined, undefined, undefined, { available: 0, soldOut: true })).toContain('Join the list')
      expect(launchHome(undefined, undefined, undefined, 'closed')).not.toContain('action="/launch-check/orders"')
      orders.prune(now + 91 * 24 * 3600_000)
      const restarted = new LaunchOrders(file, true)
      try {
        expect(restarted.pilot?.soldOut()).toBe(true)
        expect(restarted.pilot?.available()).toBe(0)
        expect(restarted.get(expiring)).toBeNull()
      } finally { restarted.close() }
    } finally { peer.close() }
  })
})

it('keeps unresolved reservations and checks the cap through seeded interleavings', () => {
  withLedger((orders, file) => {
    const peer = new LaunchOrders(file, true)
    const seed = 0x31834ea1
    let random = seed
    const next = () => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      return random
    }
    let expectedReservations = 0
    let expectedSold = 0
    const pending = new Map<number, { id: string; plan: Plan }>()
    try {
      for (let i = 0; i < 300; i++) {
        const ledger = i % 2 === 0 ? orders : peer
        const choice = next() % 11
        if (choice < 4 && pending.size > 0) {
          const entry = [...pending][next() % pending.size]!
          const [index, { id, plan }] = entry
          const count = plans[plan].scans
          const action = choice < 2 ? 'expired' : 'paid'
          deliver(ledger, id, plan, index, action)
          deliver(ledger, id, plan, index, action)
          if (action === 'paid') {
            expectedSold += count
            if (next() % 2) ledger.revoke('pi_pilot' + index)
          }
          expectedReservations -= count
          pending.delete(index)
        } else {
          const plan = next() % 3 === 0 ? 'pack' : 'single'
          const id = ledger.create('https://example.com/', plan)!.id
          if (admit(ledger, id, 100)) {
            expectedReservations += plans[plan].scans
            pending.set(i, { id, plan })
          }
        }
        const remaining = pilotLimit - expectedSold - expectedReservations
        expect(remaining, 'seed ' + seed + ' step ' + i).toBeGreaterThanOrEqual(0)
        expect(ledger.pilot?.available(), 'seed ' + seed + ' step ' + i).toBe(remaining)
      }
      const missing = orders.create('https://example.com/', 'single', now)!.id
      expect(peer.get(missing)?.state).toBe('pending')
      for (const { id } of pending.values()) {
        orders.prune(now + 4 * 24 * 3600_000)
        expect(peer.get(id)?.state).toBe('pending')
      }
    } finally { peer.close() }
  })
})

it('does not let a test process use a live key or a live process use a test key', () => {
  const billing = { ...live, origin: 'https://qa.honeygate.app' }
  const secret = ['rk', 'live', 'synthetic'].join('_')
  expect(() => new LaunchStripe({ ...billing, livemode: false, secret })).toThrow()
  expect(() => new LaunchStripe({ ...billing, secret: 'rk_test_fixture' })).toThrow()
})

it('releases a definite first rejection and keeps any order with a possibly accepted request', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vw-launch-attempts-'))
  const file = path.join(dir, 'orders.db')
  const orders = new LaunchOrders(file, true)
  const peer = new LaunchOrders(file, true)
  const stripe = new LaunchStripe({
    ...live, secret: ['rk', 'live', 'fixture'].join('_'), origin: 'https://qa.honeygate.app',
  })
  const price = Response.json({ id: live.prices.single, livemode: true, active: true,
    currency: 'usd', type: 'one_time', unit_amount: 1900 })
  const denied = new Response(null, { status: 403, headers: { 'request-id': 'req_fixture' } })
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  try {
    const first = orders.create('https://example.com/', 'single')!.id
    request.mockResolvedValueOnce(price.clone()).mockResolvedValueOnce(denied)
    await expect(stripe.checkout(orders.get(first)!, async (priceId) =>
      orders.admitCheckout(orders.get(first)!, pilotLimit, priceId),
    )).rejects.toBeInstanceOf(LaunchCheckoutRejected)
    expect(peer.rejectFirstCheckout(first)).toBe(true)
    expect(peer.rejectFirstCheckout(first)).toBe(false)
    expect(admit(orders, first, pilotLimit)).toBe(false)
    expect(peer.pilot?.available()).toBe(pilotLimit)

    const uncertain = peer.create('https://example.com/', 'single')!.id
    request.mockResolvedValueOnce(price.clone()).mockRejectedValueOnce(new Error('timeout'))
    await expect(stripe.checkout(peer.get(uncertain)!, async (priceId) =>
      peer.admitCheckout(peer.get(uncertain)!, pilotLimit, priceId),
    )).rejects.toThrow('timeout')
    request.mockResolvedValueOnce(price.clone()).mockResolvedValueOnce(denied)
    await expect(stripe.checkout(orders.get(uncertain)!, async (priceId) =>
      orders.admitCheckout(orders.get(uncertain)!, pilotLimit, priceId),
    )).rejects.toBeInstanceOf(LaunchCheckoutRejected)
    expect(orders.rejectFirstCheckout(uncertain)).toBe(false)
    orders.prune(now + 200 * 24 * 3600_000)
    expect(orders.pilot?.available()).toBe(pilotLimit - 1)

    const unauthenticated = peer.create('https://example.com/', 'single')!.id
    request.mockResolvedValueOnce(price.clone()).mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(stripe.checkout(orders.get(unauthenticated)!, async (priceId) =>
      orders.admitCheckout(orders.get(unauthenticated)!, pilotLimit, priceId),
    )).rejects.not.toBeInstanceOf(LaunchCheckoutRejected)
    expect(orders.pilot?.available()).toBe(pilotLimit - 2)
  } finally {
    vi.unstubAllGlobals()
    peer.close()
    orders.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
