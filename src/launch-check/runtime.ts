import path from 'node:path'
import { mkdir, stat } from 'node:fs/promises'
import type { Config } from '../config.js'
import { JobStore } from '../db.js'
import { WorkerRunner } from '../worker/runner.js'
import { RetentionManager } from '../retention.js'
import { readBrowserReport } from '../report-reader.js'
import { resolvePublicAddresses } from '../ssrf.js'
import type { PassiveOmissions } from '../report-coverage.js'
import { VIEWPORT_NAMES } from '../types.js'
import { LaunchOrders, type LaunchOrder } from './orders.js'
import { LaunchStripe, type LaunchStripeConfig } from './stripe.js'
import { verifyOwnership } from './ownership.js'
import { passiveCheck } from './passive.js'
import { checkOwnedBundles } from './bundles.js'
import { liveControlDir, liveSalesOpen, readLiveStripeConfig } from './live-config.js'

const scanReservationBytes = 24 * 1024 ** 2
const scanDeadlineMs = 10 * 60_000
const ownerBrowserStartupGraceMs = 20_000

export interface LaunchEvidence {
  viewports: Array<{ name: string; width: number; height: number; overflow: boolean; omissions?: PassiveOmissions; axe: Array<{ id: string; description: string }> }>
  security: Awaited<ReturnType<typeof passiveCheck>>
  bundle: Awaited<ReturnType<typeof checkOwnedBundles>>
}

export function launchStripeConfig(cfg: Config): LaunchStripeConfig | null {
  const { LAUNCH_CHECK_ORIGIN: origin, LAUNCH_CHECK_STRIPE_KEY: secret,
    LAUNCH_CHECK_STRIPE_SIGNING_SECRET: signingSecret, LAUNCH_CHECK_STRIPE_SINGLE_PRICE: single,
    LAUNCH_CHECK_STRIPE_PACK_PRICE: pack } = cfg
  if (cfg.NODE_ENV === 'production' || !origin || !secret || !signingSecret || !single || !pack)
    return null
  const parsed = new URL(origin)
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
  if (origin !== parsed.origin || (parsed.protocol !== 'https:' && !loopback)
    || !/^(sk|rk)_test_/.test(secret) || !signingSecret.startsWith('whsec_')
    || ![single, pack].every((price) => /^price_[A-Za-z0-9]+$/.test(price)) || single === pack)
    throw new Error('invalid_launch_check_stripe_configuration')
  return { origin, secret, signingSecret, prices: { single, pack }, livemode: false }
}

export class LaunchRuntime {
  readonly stripe: LaunchStripe | null
  readonly orders: LaunchOrders
  readonly jobStore: JobStore
  readonly screenshots: string
  private readonly runner: WorkerRunner
  private readonly retention: RetentionManager
  private readonly lifetime: number
  private readonly reportCapacity: number
  private workerIncident = false
  private ownerBrowserAlertAfter: number | null = null
  private nextFailedCleanup = 0
  private timer?: NodeJS.Timeout
  private task?: Promise<void> | undefined
  private readonly shutdown = new AbortController()

  private constructor(cfg: Config, readonly billing: LaunchStripeConfig | null, dir: string,
    private readonly controlDir: string | null) {
    this.stripe = billing ? new LaunchStripe(billing) : null
    this.orders = new LaunchOrders(path.join(dir, 'orders.db'), billing?.livemode)
    this.jobStore = new JobStore(path.join(dir, 'jobs.db'))
    try {
      this.jobStore.init()
    } catch (error) {
      this.orders.close()
      this.jobStore.close()
      throw error
    }
    this.screenshots = path.join(dir, 'reports')
    this.lifetime = cfg.RETENTION_DAYS * 24 * 3600_000
    this.runner = new WorkerRunner(this.jobStore, this.screenshots,
      cfg.WORKER_TIMEOUT_MS, 'test', null, null, { wrapper: cfg.LAUNCH_CHECK_BROWSER_WRAPPER }, cfg.BROWSER_SANDBOX)
    this.reportCapacity = Math.min(cfg.MAX_STORAGE_GB, 0.2) * 1024 ** 3
    this.retention = new RetentionManager(this.jobStore, this.screenshots, this.reportCapacity, false)
  }

  static async start(cfg: Config): Promise<LaunchRuntime | null> {
    try {
      return await this.open(cfg)
    } catch (error) {
      if (cfg.NODE_ENV !== 'production') throw error
      console.error('[launch-check] error: startup failed; the card lane is paused')
      return null
    }
  }

  private static async open(cfg: Config): Promise<LaunchRuntime | null> {
    const controlDir = cfg.NODE_ENV === 'production' ? liveControlDir(cfg.DATA_DIR) : null
    if (!controlDir && !cfg.LAUNCH_CHECK_ENABLED) return null
    const billing = controlDir ? readLiveStripeConfig(controlDir) : launchStripeConfig(cfg)
    if (controlDir && !billing) return null
    const dir = path.resolve(cfg.DATA_DIR, controlDir ? 'launch-check-live' : 'launch-check')
    if (controlDir && liveSalesOpen(controlDir)) {
      const ledger = await stat(path.join(dir, 'orders.db')).catch(() => null)
      if (!ledger?.isFile() || ledger.size === 0) {
        console.error('[launch-check] error: live ledger is unavailable; checkout is paused')
        return null
      }
    }
    await mkdir(path.join(dir, 'reports'), { recursive: true, mode: 0o700 })
    const runtime = new LaunchRuntime(cfg, billing, dir, controlDir)
    try {
      await runtime.retention.runCleanup()
      if (runtime.stripe) {
        for (const job of runtime.jobStore.listJobsByStatuses(['running']))
          runtime.jobStore.markJobRetryable(job.id)
        // Production starts the owner browser on the background sweep so it
        // cannot delay core application readiness. Admission waits for health.
        if (!controlDir) {
          try {
            await runtime.runner.start()
          } catch {
            console.error('[launch-check] error: owner browser failed to start; checkout is paused')
          }
        }
      }
      runtime.retention.startAutoCleanup(60_000)
      runtime.timer = setInterval(() => runtime.sweep(), 2000)
      runtime.timer.unref()
      return runtime
    } catch (error) {
      await runtime.stop()
      throw error
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.shutdown.abort()
    this.retention.stop()
    await this.task
    await this.runner.stop()
    this.orders.close()
    this.jobStore.close()
  }

  private async reportSlots(): Promise<number> {
    const written = await this.retention.getTotalStorageBytes()
    return Math.floor((this.reportCapacity - written) / scanReservationBytes)
  }

  salesOpen(): boolean {
    return !this.controlDir || liveSalesOpen(this.controlDir)
  }

  async admitCheckout(order: LaunchOrder, price: string): Promise<boolean> {
    if (!this.runner.isHealthy()) return false
    const slots = await this.reportSlots()
    return this.salesOpen() && this.orders.admitCheckout(order, slots, price)
  }

  async reserveScan(order: LaunchOrder, key: string) {
    const slots = this.runner.isHealthy() ? await this.reportSlots() : 0
    return this.orders.reserve(order, key, Date.now(), slots)
  }

  sweep(): void {
    if (!this.stripe || this.task || this.shutdown.signal.aborted) return
    this.task = this.advance().catch(() => {
      console.error('[launch-check] error: report processing will retry')
    }).finally(() => { this.task = undefined })
  }

  private async advance(): Promise<void> {
    await this.advanceRefund()
    await this.cleanupFailedScans()
    this.orders.prune(Date.now(), this.lifetime)
    const observedAt = performance.now()
    this.ownerBrowserAlertAfter ??= observedAt + ownerBrowserStartupGraceMs
    this.runner.recoverQueuedJobs()
    const attempt = this.orders.next()
    const healthy = this.runner.isHealthy()
    if (healthy) {
      this.workerIncident = false
      this.ownerBrowserAlertAfter = 0
    } else if (!this.workerIncident && observedAt >= this.ownerBrowserAlertAfter) {
      this.workerIncident = true
      console.error('[launch-check] error: owner browser unavailable; queued scans expire and restore credits')
    }
    if (!attempt) return
    const order = this.orders.get(attempt.order_id)
    if (order?.state !== 'paid' || Date.now() >= attempt.created + scanDeadlineMs) {
      await this.failScan(attempt.id, 'The report did not start within the allowed window or payment was reversed.')
      return
    }

    const job = this.jobStore.getJob(attempt.id)
    if (!job || job.status === 'queued' || job.status === 'retryable') {
      if (!healthy) return
      if (!(await verifyOwnership(order.url, order.challenge))) {
        await this.failScan(attempt.id, 'The site ownership record is unavailable.')
        return
      }
      if (this.orders.get(order.id)?.state !== 'paid') return
      if (!job) this.jobStore.createJob({
        id: attempt.id, url: order.url, idempotencyKey: null,
        expiresAt: attempt.created + this.lifetime,
      })
      await this.runner.enqueue(attempt.id)
      return
    }
    if (job.status === 'failed') {
      await this.failScan(attempt.id, 'The browser could not finish the page checks.')
      return
    }
    if (job.status !== 'complete') return
    try {
      const report = await readBrowserReport(job, this.screenshots)
      const url = new URL(order.url)
      const viewports = VIEWPORT_NAMES.map((name) => {
        const entry = report.viewports[name]
        if (!entry || entry.loadStatus !== 'success' || entry.screenshotBytes <= 0
          || !entry.accessibility.completed || entry.layoutObservation !== 'measured'
          || entry.scanCoverage?.complete !== true
          || Boolean(entry.targetMismatch)
          || new URL(entry.finalUrl).origin !== url.origin)
          throw new Error('incomplete_viewport')
        return { name, ...entry.dimensions, overflow: entry.overflowDetected,
          ...(entry.passiveOmissions ? { omissions: entry.passiveOmissions } : {}),
          axe: entry.accessibility.violations.map(({ id, description }) => ({ id, description })) }
      })
      const resolver: typeof resolvePublicAddresses = (host) => host === url.hostname
        ? resolvePublicAddresses(host)
        : Promise.resolve({ safe: false, reason: 'owner_origin_required', addresses: [] })
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)])
      const security = await passiveCheck(url, signal, resolver, true)
      const bundle = await checkOwnedBundles(url, signal)
      const evidence: LaunchEvidence = { viewports, security, bundle }
      this.shutdown.signal.throwIfAborted()
      this.orders.finish(attempt.id, JSON.stringify(evidence))
    } catch (error) {
      if (!this.shutdown.signal.aborted) await this.failScan(attempt.id,
        error instanceof Error && error.message === 'incomplete_viewport'
          ? 'One or more browser views could not be measured within the safe page limits.'
          : 'The passive release or script checks could not finish.')
    }
  }
  private async cleanupFailedScans(): Promise<void> {
    if (Date.now() < this.nextFailedCleanup) return
    this.nextFailedCleanup = Date.now() + 60_000
    for (const id of this.orders.failedScanIds()) {
      const job = this.jobStore.getJob(id)
      if (job && job.status !== 'running') await this.retention.discardJob(id)
    }
  }

  private async failScan(id: string, reason: string): Promise<void> {
    this.orders.finish(id, null, reason)
    if (this.jobStore.getJob(id)?.status !== 'running') await this.retention.discardJob(id)
  }

  private async advanceRefund(): Promise<void> {
    if (!this.stripe || this.shutdown.signal.aborted) return
    const refund = this.orders.refunds.claim()
    if (!refund) return
    const refundable = this.orders.get(refund.order_id)?.state === 'paid'
    try {
      const shouldFind = !refund.stripe_id && (!refundable || Date.now() - refund.created >= 22 * 3600_000)
      const result = shouldFind ? await this.stripe.findRefund(refund) : await this.stripe.refund(refund)
      if (!result) {
        this.orders.refunds.observe(refund.order_id, null, 'needs_review')
        console.error('[launch-check] error: refund needs reconciliation', refund.order_id)
        return
      }
      this.orders.finishRefund(refund, result.id, result.status, result.failed)
      if (result.status === 'needs_review')
        console.error('[launch-check] error: refund needs reconciliation', refund.order_id)
    } catch {
      console.warn('[launch-check] refund outcome unconfirmed', refund.order_id)
    }
  }

}
