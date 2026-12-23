import express, { type Request, type Response } from 'express'
import { z } from 'zod'
import type { JobStore } from '../../db.js'
import type { GrowthEvent } from '../../growth.js'
import { resolvePublicAddresses } from '../../ssrf.js'
import { VIEWPORT_NAMES, type Viewport } from '../../types.js'
import { LaunchRateLimit } from '../../launch-check/rate-limit.js'
import { launchTarget, verifyLaunchPage, verifyOwnership } from '../../launch-check/ownership.js'
import { passiveCheck } from '../../launch-check/passive.js'
import { type LaunchEvidence, type LaunchRuntime } from '../../launch-check/runtime.js'
import { orderLifetime, plans, type LaunchOrder } from '../../launch-check/orders.js'
import { handleLaunchWebhook, LaunchCheckoutRejected } from '../../launch-check/stripe.js'
import { launchHome, launchOrderPage, launchReportPage, launchTerms, type LaunchOffer } from '../../launch-check/views.js'
import { isPathInside } from '../report-path.js'
import { asyncHandler } from '../http-helpers.js'

const orderRoute = '/launch-check/orders/:order'
const reportRoute = orderRoute + '/reports/:scan'
const orderPath = (id: string): string => '/launch-check/orders/' + id
const planForm = z.enum(['single', 'pack'])
const uuid = z.string().uuid()
const waitlistEmail = z.string().trim().max(254).email().transform((email) => email.toLowerCase())

function cookie(req: Request): string {
  return req.get('cookie')?.match(/(?:^|;\s*)vw_launch=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1] ?? ''
}

export function createLaunchCheckRouter(runtime: LaunchRuntime, store: JobStore): express.Router {
  const router = express.Router()
  const rate = new LaunchRateLimit()
  let active = 0
  const live = runtime.billing?.livemode === true
  const offer = (): LaunchOffer => {
    if (!runtime.salesOpen()) return 'closed'
    return runtime.orders.pilot
      ? { available: runtime.orders.pilot.available(), soldOut: runtime.orders.pilot.soldOut() }
      : 'preview'
  }
  const track = (event: GrowthEvent): void => {
    try { store.recordGrowth('launch_check', 'unknown', event, live ? 'production' : 'test') } catch { /* Optional observer. */ }
  }
  const html = (res: Response, page: string, status = 200): void => {
    res.status(status).type('html').send(page)
  }
  const home = (res: Response, result?: Awaited<ReturnType<typeof passiveCheck>>,
    target?: URL, message?: string, status = 200, joined = false): void => {
    html(res, launchHome(result, target, message, offer(), joined), status)
  }
  const order = (req: Request, res: Response): LaunchOrder | null => {
    const match = uuid.safeParse(req.params['order'])
    const value = match.success ? runtime.orders.authenticate(match.data, cookie(req)) : null
    if (!value) res.status(404).send('This order link needs the browser used to start it.')
    return value
  }
  const orderPage = (res: Response, item: LaunchOrder, message?: string, status = 200): void => {
    html(res, launchOrderPage(item, runtime.orders.list(item.id),
      { live, checkout: !!runtime.stripe && runtime.salesOpen() }, message, runtime.orders.refunds.get(item.id)), status)
  }
  const limited = (req: Request, action: string, limit: number): boolean =>
    !rate.take(action + ':' + (req.ip ?? req.socket.remoteAddress ?? 'unknown'), limit)

  router.use('/launch-check', (req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://checkout.stripe.com",
    })
    if (req.path !== '/stripe/webhook' && req.method === 'POST'
      && ['cross-site', 'same-site'].includes(req.get('sec-fetch-site') ?? '')) {
      res.status(403).send('Open Launch Check directly to submit this form.')
      return
    }
    next()
  })

  router.post('/launch-check/stripe/webhook', express.raw({ type: 'application/json', limit: '64kb' }),
    (req, res, next) => {
      if (!runtime.billing) { res.sendStatus(404); return }
      if (!Buffer.isBuffer(req.body)) { res.sendStatus(415); return }
      try {
        const result = handleLaunchWebhook(runtime.orders, req.body,
          req.get('Stripe-Signature'), runtime.billing)
        if (result === 'paid') track('launch_paid')
        res.sendStatus(result === 'invalid' ? 400 : result === 'hold' ? 503 : 200)
      } catch (error) {
        next(error)
      }
    })

  router.use('/launch-check', express.urlencoded({ extended: false, limit: '5kb', parameterLimit: 5 }))

  router.get('/launch-check', (_req, res) => {
    home(res)
    if (_req.method === 'GET') track('launch_paywall_view')
  })
  router.get('/launch-check/terms', (_req, res) => html(res, launchTerms()))

  router.post('/launch-check/free', asyncHandler(async (req, res) => {
    const target = launchTarget(req.body?.url)
    if (!target) {
      home(res, undefined, undefined, 'Enter the HTTPS address of a public website.', 422)
      return
    }
    if (active >= 3 || limited(req, 'free', 8)) {
      res.setHeader('Retry-After', '60')
      home(res, undefined, target, 'Too many checks. Try again in a minute.', 429)
      return
    }
    active++
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    res.once('close', abort)
    const visited = new Set<string>()
    let domainLimited = false
    try {
      const result = await passiveCheck(target, controller.signal, async (host) => {
        const domain = host.replace(/\.$/, '').toLowerCase()
        if (!visited.has(domain) && !rate.take('domain:' + domain, 16)) {
          domainLimited = true
          return { safe: false, reason: 'domain_limit', addresses: [] }
        }
        visited.add(domain)
        return await resolvePublicAddresses(host)
      }, false)
      if (!res.destroyed) {
        home(res, result, target)
        track('launch_free_scan')
        track('launch_paywall_view')
      }
    } catch {
      if (!res.destroyed) {
        if (domainLimited) res.setHeader('Retry-After', '60')
        home(res, undefined, target, domainLimited
          ? 'This site has reached its check limit. Try again later.'
          : 'The page could not be checked. Confirm it is public and try again.', domainLimited ? 429 : 422)
      }
    } finally {
      active--
      res.removeListener('close', abort)
    }
  }))

  router.post('/launch-check/waitlist', (req, res) => {
    const pilot = runtime.orders.pilot
    if (!pilot || !runtime.salesOpen() || pilot.available() > 0) {
      home(res, undefined, undefined, 'Check the current pilot availability.', 409)
      return
    }
    if (limited(req, 'waitlist', 5)) { res.sendStatus(429); return }
    const email = waitlistEmail.safeParse(req.body?.email)
    if (!email.success) {
      home(res, undefined, undefined, 'Enter a valid email address.', 422)
      return
    }
    if (!pilot.join(email.data)) {
      home(res, undefined, undefined, 'The list is full.', 503)
      return
    }
    home(res, undefined, undefined, undefined, 200, true)
  })

  router.post('/launch-check/orders', (req, res) => {
    if (limited(req, 'order', 8)) { res.sendStatus(429); return }
    const target = launchTarget(req.body?.url)
    const plan = planForm.safeParse(req.body?.plan)
    if (!target || !plan.success || target.search) {
      home(res, undefined, undefined, 'Enter a public HTTPS page without query parameters and choose a report.', 422)
      return
    }
    const pilot = runtime.orders.pilot
    if (!runtime.salesOpen() || (pilot && pilot.available() < plans[plan.data].scans)) {
      home(res, undefined, target, 'This offer is unavailable.', 409)
      return
    }
    const created = runtime.orders.create(target.href, plan.data)
    if (!created) { res.status(503).send('Launch Check is busy. Try again later.'); return }
    res.cookie('vw_launch', created.secret, {
      httpOnly: true, sameSite: 'lax', secure: req.secure || runtime.billing?.origin.startsWith('https:') === true,
      path: orderPath(created.id), maxAge: 90 * 24 * 3600_000,
    })
    res.redirect(303, orderPath(created.id))
  })

  router.get(orderRoute, (req, res) => {
    const item = order(req, res)
    if (item) orderPage(res, item)
  })

  router.post(orderRoute + '/checkout', asyncHandler(async (req, res) => {
    const item = order(req, res)
    if (!item) return
    if (!runtime.stripe || !runtime.salesOpen() || item.state !== 'pending' || Date.now() - item.created >= orderLifetime / 2) {
      orderPage(res, item, 'This order cannot start checkout. Start a new order if needed.', 409)
      return
    }
    if (limited(req, 'ownership', 8)) { res.sendStatus(429); return }
    if (!(await verifyOwnership(item.url, item.challenge))) {
      orderPage(res, item, 'The expected TXT record is not visible yet. Check your DNS and try again.', 422)
      return
    }
    if (!(await verifyLaunchPage(item.url))) {
      orderPage(res, item, 'Use the final public page address. Owner reports require a page that loads without redirecting.', 422)
      return
    }
    try {
      const session = await runtime.stripe.checkout(item, (price) => runtime.admitCheckout(item, price))
      if (!session) {
        const pilot = runtime.orders.pilot
        if (!runtime.salesOpen() || (pilot && pilot.available() < plans[item.plan].scans)) {
          home(res, undefined, undefined, 'This offer is unavailable.', 409)
          return
        }
        orderPage(res, item, 'The report service is busy. Try again later.', 503)
        return
      }
      if (runtime.orders.bindCheckout(item.id, session.id)) track('launch_checkout_start')
      const bound = runtime.orders.get(item.id)
      if (bound?.checkout !== session.id || bound.state !== 'pending') {
        res.redirect(303, orderPath(item.id))
        return
      }
      res.redirect(303, session.url)
    } catch (error) {
      console.error('[launch-check] error: checkout could not start', item.id)
      if (error instanceof LaunchCheckoutRejected && runtime.orders.rejectFirstCheckout(item.id)) {
        res.redirect(303, orderPath(item.id))
        return
      }
      orderPage(res, item, 'Checkout could not start. Try again shortly.', 503)
    }
  }))

  router.post(orderRoute + '/scans', asyncHandler(async (req, res) => {
    const item = order(req, res)
    if (!item) return
    if (item.state !== 'paid' || !runtime.stripe) {
      orderPage(res, item, 'Your scan will be available after payment is confirmed.', 409)
      return
    }
    if (limited(req, 'ownership', 8)) { res.sendStatus(429); return }
    const key = uuid.safeParse(req.body?.key)
    if (!key.success) { res.sendStatus(422); return }
    if (!(await verifyOwnership(item.url, item.challenge))) {
      orderPage(res, item, 'Publish the order’s TXT record again before scanning.', 422)
      return
    }
    const prior = runtime.orders.list(item.id)
    if (!(await runtime.reserveScan(item, key.data))) {
      orderPage(res, item, 'No scan slot is available. Check your credits or try again shortly.', 409)
      return
    }
    if (prior.length > 0 && runtime.orders.list(item.id).length > prior.length) track('launch_rescan')
    runtime.sweep()
    res.redirect(303, orderPath(item.id))
  }))

  router.post(orderRoute + '/refund', (req, res) => {
    const item = order(req, res)
    if (!item) return
    if (!runtime.stripe || limited(req, 'refund', 8)) { res.sendStatus(429); return }
    if (!runtime.orders.requestRefund(item)) {
      orderPage(res, item, 'A refund is available for unused credits after any running scan finishes.', 409)
      return
    }
    runtime.sweep()
    res.redirect(303, orderPath(item.id))
  })

  router.get(reportRoute, (req, res) => {
    const item = order(req, res)
    if (!item) return
    const scan = runtime.orders.list(item.id).find(({ id }) => req.params['scan'] === id)
    if (item.state !== 'paid' || scan?.state !== 'complete' || !scan.evidence) {
      res.sendStatus(404); return
    }
    html(res, launchReportPage(item, scan, JSON.parse(scan.evidence) as LaunchEvidence, live))
    if (req.method === 'GET') track('launch_report_view')
  })

  router.get(reportRoute + '/screenshots/:viewport', (req, res) => {
    const item = order(req, res)
    if (!item) return
    const scan = runtime.orders.list(item.id).find(({ id }) => req.params['scan'] === id)
    const viewport = req.params['viewport'] as Viewport
    if (item.state !== 'paid' || scan?.state !== 'complete' || !scan.evidence
      || !VIEWPORT_NAMES.includes(viewport)) { res.sendStatus(404); return }
    const image = runtime.jobStore.getScreenshot(scan.id, viewport)
    if (!image || !isPathInside(runtime.screenshots, image.path)) { res.sendStatus(404); return }
    res.type('png').sendFile(image.path)
  })
  return router
}
