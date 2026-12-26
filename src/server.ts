import { promises as fs } from 'fs'
import http from 'http'
import { config, DEFAULT_PAYMENT_UNRESOLVED_LIMIT, validateConfig } from './config.js'
import { JobStore } from './db.js'
import { RetentionManager } from './retention.js'
import { WorkerRunner } from './worker/runner.js'
import { createApp } from './api/index.js'
import { ArchiveManager } from './archive.js'
import { createDeliveredArchiver } from './payment/archive-delivered.js'
import { LaunchRuntime } from './launch-check/runtime.js'
import { drainHttp } from './http-drain.js'
import { createPaymentHoldMonitor } from './payment/hold-monitor.js'
import { createConfiguredSettlement } from './payment/settler.js'

async function main(): Promise<void> {
  // Validate config (throws on invalid payment mode configuration)
  validateConfig(config)

  // Create data directories
  await fs.mkdir(config.DATA_DIR, { recursive: true })
  await fs.mkdir(config.SCREENSHOTS_DIR, { recursive: true })

  // Initialize database
  const store = new JobStore(config.DB_PATH)
  store.init()
  // Release provably undispatched claims. Keep potentially sent requests for reconciliation.
  const interrupted = store.recoverInterruptedSettlements()
  if (interrupted > 0) {
    console.error(`[payment] ${interrupted} interrupted settlement(s) need reconciliation`)
  }
  // Signed payments are held in memory only, so paid jobs admitted before this
  // start can no longer be collected: release them unpaid (never charged).
  const lost = store.settlement.releaseUnheldAtStartup('payment_authorization_lost_on_restart')
  if (lost > 0) console.warn(`[payment] ${lost} paid job(s) from before restart released unpaid`)
  const monitorHolds = createPaymentHoldMonitor(config.PAYMENT_UNRESOLVED_LIMIT ?? DEFAULT_PAYMENT_UNRESOLVED_LIMIT, (count) => {
    console.error(`[payment] error: ${count} unresolved payments need reconciliation; see docs/RUNBOOK.md#unresolved-payments`)
  })
  const checkHolds = (): void => {
    try { monitorHolds(store.countUnresolvedPayments()) } catch { /* Monitoring never controls payment. */ }
  }
  checkHolds()

  // Initialize retention manager (run cleanup every hour)
  const retention = new RetentionManager(
    store,
    config.SCREENSHOTS_DIR,
    config.MAX_STORAGE_GB * 1024 * 1024 * 1024,
  )
  await retention.runCleanup()
  retention.startAutoCleanup(60 * 60 * 1000)

  // Page history archive: a separate, longer-lived copy of completed browser reports.
  let archive: ArchiveManager | null = null
  if (config.ARCHIVE_ENABLED) {
    await fs.mkdir(config.ARCHIVE_DIR, { recursive: true })
    archive = new ArchiveManager(store, {
      archiveDir: config.ARCHIVE_DIR,
      screenshotsDir: config.SCREENSHOTS_DIR,
      retentionDays: config.ARCHIVE_RETENTION_DAYS,
      maxStorageBytes: config.ARCHIVE_MAX_STORAGE_GB * 1024 * 1024 * 1024,
      maxSnapshotsPerUrl: config.ARCHIVE_MAX_SNAPSHOTS_PER_URL,
    })
    await archive.runCleanup()
    archive.startAutoCleanup(60 * 60 * 1000)
  }

  // Charge on success: paid jobs settle only after their check completes.
  const settlement = createConfiguredSettlement(store, config)
  // Initialize worker
  const runner = new WorkerRunner(
    store,
    config.SCREENSHOTS_DIR,
    config.WORKER_TIMEOUT_MS,
    config.PAYMENT_MODE,
    archive,
    settlement,
    null,
    config.BROWSER_SANDBOX,
  )
  await runner.start()
  // Reconciled payments become durable queued rows; pick them up without a
  // restart. Finished or expired paid jobs are settled or released.
  // A report released later (by reconciliation) still gets its archive copy.
  const archiveDelivered = createDeliveredArchiver(store, archive, config.SCREENSHOTS_DIR)
  void settlement.sweep()
  const queueSweep = setInterval(() => {
    try { runner.recoverQueuedJobs() } catch { /* next sweep retries */ }
    checkHolds()
    void settlement.sweep().then(archiveDelivered).catch(() => { /* next sweep retries */ })
  }, 60_000)
  queueSweep.unref()

  // Create Express app
  const launch = await LaunchRuntime.start(config)
  const app = createApp(store, runner, config, archive, launch)
  const server = http.createServer(app)

  // Graceful shutdown handler
  let shuttingDown = false

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true

    console.info(`[server] ${signal} received, starting graceful shutdown`)

    clearInterval(queueSweep)
    try {
      const drained = await drainHttp(server, async () => {
        try {
          try { await launch?.stop() } finally { await runner.stop() }
        } finally {
          try {
            retention.stop()
          } finally {
            try {
              archive?.stop()
            } finally {
              store.close()
            }
          }
        }
      })
      if (!drained) {
        console.error('[server] timed out waiting for accepted requests to finish')
        process.exit(1)
      }
      console.info('[server] shutdown complete')
      process.exit(0)
    } catch {
      console.error('[server] shutdown could not complete cleanly')
      process.exit(1)
    }
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  // Start server
  await new Promise<void>((resolve) => {
    server.listen(config.PORT, () => {
      resolve()
    })
  })

  console.info(`[server] ViewportWitness started on port ${config.PORT}`)
  console.info(`[server] payment mode: ${config.PAYMENT_MODE}`)
  console.info(`[server] data dir: ${config.DATA_DIR}`)

  if (config.PAYMENT_MODE === 'test') {
    console.info('[server] TEST MODE: no payment required, results labeled paymentMode:test')
  }
}

main().catch((err: unknown) => {
  console.error('[server] fatal startup error:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
