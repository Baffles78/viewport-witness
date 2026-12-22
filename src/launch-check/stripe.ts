import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { LaunchOrder, LaunchOrders, Plan } from './orders.js'
import { plans } from './orders.js'

export interface LaunchStripeConfig {
  secret: string
  signingSecret: string
  prices: Record<Plan, string>
  origin: string
}

const session = z.object({
  id: z.string().startsWith('cs_test_'),
  livemode: z.literal(false),
  url: z.string().url().nullable(),
})
const event = z.object({
  id: z.string().startsWith('evt_'),
  livemode: z.literal(false),
  type: z.string(),
  data: z.object({ object: z.unknown() }),
})
const paymentIntent = z.string().regex(/^pi_[A-Za-z0-9]+$/)
const completedSession = z.object({
  id: z.string().startsWith('cs_test_'),
  mode: z.literal('payment'),
  livemode: z.literal(false),
  status: z.literal('complete'),
  payment_status: z.literal('paid'),
  currency: z.literal('usd'),
  amount_total: z.number().int(),
  amount_subtotal: z.number().int(),
  client_reference_id: z.string().uuid(),
  metadata: z.object({ product: z.literal('viewport-witness-launch-check') }),
  payment_intent: paymentIntent,
})

export function verifyLaunchWebhook(
  raw: Buffer, signature: string | undefined, secret: string, now = Date.now(),
): boolean {
  if (!signature || signature.length > 2048) return false
  const parts = signature.split(',')
  const timestamps = parts.filter((part) => part.startsWith('t='))
  const stamp = timestamps[0]?.slice(2)
  if (timestamps.length !== 1 || !stamp || !/^\d{10}$/.test(stamp)) return false
  if (Math.abs(Math.floor(now / 1000) - Number(stamp)) > 300) return false
  const expected = createHmac('sha256', secret).update(stamp + '.').update(raw).digest()
  return parts.some((part) => /^v1=[0-9a-f]{64}$/.test(part)
    && timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')))
}

export function handleLaunchWebhook(
  orders: LaunchOrders, raw: Buffer, signature: string | undefined, secret: string,
): 'invalid' | 'ignored' | 'paid' {
  if (!verifyLaunchWebhook(raw, signature, secret)) return 'invalid'
  let body: unknown
  try { body = JSON.parse(raw.toString('utf8')) } catch { return 'invalid' }
  const parsed = event.safeParse(body)
  if (!parsed.success) return 'invalid'
  const { type, data } = parsed.data
  if (type === 'charge.refunded' || type === 'charge.dispute.created') {
    const reversal = z.object({ payment_intent: paymentIntent }).safeParse(data.object)
    if (reversal.success) orders.revoke(reversal.data.payment_intent)
    return 'ignored'
  }
  if (type !== 'checkout.session.completed') return 'ignored'

  const validated = completedSession.safeParse(data.object)
  if (!validated.success) return 'ignored'
  const s = validated.data
  if (s.amount_total !== s.amount_subtotal) return 'ignored'
  return orders.grant(s.client_reference_id, s.id, s.payment_intent, s.amount_total) ? 'paid' : 'ignored'
}

export class LaunchStripe {
  constructor(private readonly config: LaunchStripeConfig) {
    if (!/^(sk|rk)_test_/.test(config.secret)) throw new Error('launch_check_requires_stripe_test_key')
  }

  async checkout(order: LaunchOrder): Promise<{ id: string; url: string }> {
    const price = this.config.prices[order.plan]
    const priceResponse = await fetch('https://api.stripe.com/v1/prices/' + encodeURIComponent(price), {
      headers: { Authorization: 'Bearer ' + this.config.secret },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
    if (!priceResponse.ok) throw new Error('stripe_price_unavailable')
    z.object({
      id: z.literal(price), livemode: z.literal(false), active: z.literal(true),
      currency: z.literal('usd'), type: z.literal('one_time'),
      unit_amount: z.literal(plans[order.plan].cents),
    }).parse(await priceResponse.json())

    const path = '/launch-check/orders/' + order.id
    const url = this.config.origin + path
    const fields = new URLSearchParams({
      mode: 'payment',
      'allowed_payment_method_types[0]': 'card',
      'wallet_options[link][display]': 'never',
      'line_items[0][price]': price,
      'line_items[0][quantity]': '1',
      'adaptive_pricing[enabled]': 'false',
      client_reference_id: order.id,
      'metadata[product]': 'viewport-witness-launch-check',
      success_url: url,
      cancel_url: url,
      expires_at: String(Math.floor(order.created / 1000) + 3 * 3600),
    })
    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + this.config.secret,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': 'vw-launch-' + order.id,
        'Stripe-Version': '2026-12-16.endive',
      },
      body: fields,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) throw new Error('stripe_checkout_unavailable')
    const parsed = session.parse(await response.json())
    if (!parsed.url || new URL(parsed.url).origin !== 'https://checkout.stripe.com')
      throw new Error('stripe_checkout_unavailable')
    return { id: parsed.id, url: parsed.url }
  }

}
