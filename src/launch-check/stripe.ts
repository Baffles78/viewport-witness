import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { LaunchOrder, LaunchOrders, Plan } from './orders.js'
import { plans } from './orders.js'
import type { LaunchRefund } from './refunds.js'

export interface LaunchStripeConfig {
  secret: string
  signingSecret: string
  prices: Record<Plan, string>
  origin: string
  livemode: boolean
}

const launchMetadata = z.object({
  product: z.literal('viewport-witness-launch-check'),
  launch_price: z.string().optional(),
})
const session = z.object({
  id: z.string().regex(/^cs_(test|live)_[A-Za-z0-9]+$/),
  livemode: z.boolean(),
  url: z.string().url().nullable(),
})
const event = z.object({
  id: z.string().startsWith('evt_'),
  livemode: z.boolean(),
  type: z.string(),
  data: z.object({ object: z.unknown() }),
})
const paymentIntent = z.string().regex(/^pi_[A-Za-z0-9]+$/)
const orderSession = session.omit({ url: true }).extend({
  mode: z.literal('payment'),
  client_reference_id: z.string().uuid(),
  metadata: launchMetadata,
})
const completedSession = orderSession.extend({
  status: z.literal('complete'),
  payment_status: z.literal('paid'),
  currency: z.literal('usd'),
  amount_total: z.number().int(),
  amount_subtotal: z.number().int(),
  payment_intent: paymentIntent,
})

const refundEvidence = z.object({
  id: z.string().regex(/^re_[A-Za-z0-9]+$/), amount: z.number().int().positive(),
  payment_intent: paymentIntent, currency: z.literal('usd'),
  metadata: z.object({ vw_launch_order: z.string().uuid() }),
  status: z.enum(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']),
})
const expiredSession = orderSession.extend({ status: z.literal('expired'), payment_status: z.literal('unpaid') })
const sessionInMode = (id: string, livemode: boolean): boolean => id.startsWith(livemode ? 'cs_live_' : 'cs_test_')
type RefundEvidence = z.infer<typeof refundEvidence>
type RefundResult = { id: string; status: LaunchRefund['status']; failed: boolean }

function matchedRefund(refund: LaunchRefund, receipt: RefundEvidence): boolean {
  return receipt.amount === refund.amount && receipt.payment_intent === refund.intent
    && receipt.metadata.vw_launch_order === refund.order_id
}

function refundResult(receipt: RefundEvidence): RefundResult {
  return { id: receipt.id, status: receipt.status === 'succeeded' ? 'succeeded'
    : receipt.status === 'pending' ? 'pending' : 'needs_review',
    failed: receipt.status === 'failed' || receipt.status === 'canceled' }
}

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
  orders: LaunchOrders, raw: Buffer, signature: string | undefined,
  config: Pick<LaunchStripeConfig, 'signingSecret' | 'livemode'>,
): 'invalid' | 'ignored' | 'paid' | 'hold' {
  if (!verifyLaunchWebhook(raw, signature, config.signingSecret)) return 'invalid'
  let body: unknown
  try { body = JSON.parse(raw.toString('utf8')) } catch { return 'invalid' }
  const parsed = event.safeParse(body)
  if (!parsed.success || parsed.data.livemode !== config.livemode
    || Boolean(orders.pilot) !== config.livemode) return 'invalid'
  const { type, data } = parsed.data
  if (['refund.created', 'refund.updated', 'refund.failed'].includes(type)) {
    const receipt = refundEvidence.safeParse(data.object)
    if (!receipt.success) return 'ignored'
    const order = orders.refunds.get(receipt.data.metadata.vw_launch_order)
    if (order && matchedRefund(order, receipt.data)) {
      const result = refundResult(receipt.data)
      orders.finishRefund(order, result.id, result.status, result.failed)
      if (result.failed) console.error('[launch-check] error: refund needs reconciliation', order.order_id)
    }
    return 'ignored'
  }
  if (type === 'charge.refunded' || type === 'charge.dispute.created') {
    const reversal = z.object({ payment_intent: paymentIntent }).safeParse(data.object)
    if (reversal.success) orders.revoke(reversal.data.payment_intent)
    return 'ignored'
  }
  const validOrderSession = (session: z.infer<typeof orderSession>): boolean => {
    if (session.livemode !== config.livemode || !sessionInMode(session.id, config.livemode)) return false
    return !config.livemode || orders.pilot?.matchesPrice(
      session.client_reference_id, session.metadata.launch_price,
    ) === true
  }
  if (type === 'checkout.session.expired') {
    const expired = expiredSession.safeParse(data.object)
    if (expired.success && validOrderSession(expired.data))
      orders.expireCheckout(expired.data.client_reference_id, expired.data.id)
    return 'ignored'
  }
  if (type !== 'checkout.session.completed') return 'ignored'

  const tagged = z.object({
    metadata: launchMetadata,
    payment_status: z.literal('paid'),
  }).safeParse(data.object)
  if (!tagged.success) return 'ignored'

  const intent = z.object({ payment_intent: paymentIntent }).safeParse(data.object)
  const hold = (reason: string): 'hold' | 'ignored' => {
    const state = orders.holdPayment(parsed.data.id, reason, intent.success ? intent.data.payment_intent : null)
    if (state === 'new')
      console.error('[launch-check] error: payment requires reconciliation', parsed.data.id, reason)
    return state === 'reversed' ? 'ignored' : 'hold'
  }
  const validated = completedSession.safeParse(data.object)
  if (!validated.success || !validOrderSession(validated.data)) return hold('invalid_checkout_evidence')
  const s = validated.data
  if (s.amount_total !== s.amount_subtotal) return hold('checkout_amount_mismatch')
  const granted = orders.grant(s.client_reference_id, s.id, s.payment_intent, s.amount_total)
  const recorded = orders.get(s.client_reference_id)
  if (recorded?.intent !== s.payment_intent || recorded.checkout !== s.id
    || plans[recorded.plan].cents !== s.amount_total) return hold('unmatched_checkout')
  orders.resolvePaymentHold(parsed.data.id)
  return granted ? 'paid' : 'ignored'
}

export class LaunchCheckoutRejected extends Error {}

export class LaunchStripe {
  constructor(private readonly config: LaunchStripeConfig) {
    const validKey = config.livemode ? /^rk_live_/ : /^(sk|rk)_test_/
    if (!validKey.test(config.secret)) throw new Error('invalid_launch_check_stripe_key_mode')
  }

  async refund(request: LaunchRefund): Promise<RefundResult> {
    const path = request.stripe_id ? '/refunds/' + encodeURIComponent(request.stripe_id) : '/refunds'
    const headers = {
      Authorization: 'Bearer ' + this.config.secret,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2026-12-16.endive',
    }
    const response = await fetch('https://api.stripe.com/v1' + path, {
      ...(request.stripe_id ? { headers } : {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'vw-launch-refund-' + request.order_id },
        body: new URLSearchParams({
          payment_intent: request.intent, amount: String(request.amount),
          'metadata[vw_launch_order]': request.order_id,
        }),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) throw new Error('stripe_refund_unconfirmed')
    const receipt = refundEvidence.parse(await response.json())
    if (!matchedRefund(request, receipt)) throw new Error('stripe_refund_mismatch')
    return refundResult(receipt)
  }

  async findRefund(request: LaunchRefund): Promise<RefundResult | null> {
    const query = new URLSearchParams({ payment_intent: request.intent, limit: '100' })
    const response = await fetch('https://api.stripe.com/v1/refunds?' + query, {
      headers: { Authorization: 'Bearer ' + this.config.secret },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) throw new Error('stripe_refund_unconfirmed')
    const list = z.object({ data: z.array(z.unknown()).max(100) }).parse(await response.json())
    for (const value of list.data) {
      const receipt = refundEvidence.safeParse(value)
      if (receipt.success && matchedRefund(request, receipt.data)) return refundResult(receipt.data)
    }
    return null
  }

  async checkout(order: LaunchOrder, admit: (price: string) => Promise<boolean>): Promise<{ id: string; url: string } | null> {
    const price = this.config.prices[order.plan]
    const priceResponse = await fetch('https://api.stripe.com/v1/prices/' + encodeURIComponent(price), {
      headers: { Authorization: 'Bearer ' + this.config.secret },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
    if (!priceResponse.ok) throw new Error('stripe_price_unavailable')
    z.object({
      id: z.literal(price), livemode: z.literal(this.config.livemode), active: z.literal(true),
      currency: z.literal('usd'), type: z.literal('one_time'),
      unit_amount: z.literal(plans[order.plan].cents),
    }).parse(await priceResponse.json())
    if (!await admit(price)) return null

    const path = '/launch-check/orders/' + order.id
    const url = this.config.origin + path
    const fields = new URLSearchParams({
      mode: 'payment',
      integration_identifier: 'viewport-witness-launch-check-xmjtkbva',
      'allowed_payment_method_types[0]': 'card',
      'wallet_options[link][display]': 'never',
      'line_items[0][price]': price,
      'line_items[0][quantity]': '1',
      'adaptive_pricing[enabled]': 'false',
      client_reference_id: order.id,
      'metadata[product]': 'viewport-witness-launch-check',
      'metadata[launch_price]': price,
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
    // Stripe denies authorization before creating a session. Require its request ID;
    // all other failures can follow a successful submission with an unknown outcome.
    if ((response.status === 401 || response.status === 403) && /^req_[A-Za-z0-9]+$/.test(
      response.headers.get('request-id') ?? '',
    )) throw new LaunchCheckoutRejected('stripe_checkout_not_authorized')
    if (!response.ok) throw new Error('stripe_checkout_unavailable')
    const parsed = session.parse(await response.json())
    if (parsed.livemode !== this.config.livemode || !sessionInMode(parsed.id, this.config.livemode)
      || !parsed.url || new URL(parsed.url).origin !== 'https://checkout.stripe.com')
      throw new Error('stripe_checkout_unavailable')
    return { id: parsed.id, url: parsed.url }
  }

}
