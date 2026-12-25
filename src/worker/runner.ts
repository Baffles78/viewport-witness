import crypto from 'crypto'
import type { Browser } from 'playwright'
import { isSandboxed, launchWorkerBrowser, type BrowserSandboxMode, type LaunchBrowserOptions } from './launch-browser-options.js'
import { markServed, retriesTimeout, takeFairly } from './fair-queue.js'
import type { JobStore } from '../db.js'
import type { QAReport, Viewport, ViewportResult, StoredReport } from '../types.js'
import { captureReadinessFor, unreadyViewports } from './capture-readiness.js'
import { runViewportBatch, type InternalViewportResult } from './viewport-batch.js'
import { buildVerdict, computeReportStatus } from './verdict.js'
import { summarizeAccessibility } from './accessibility-summary.js'
import { buildComparison } from './comparison.js'
import { summarizeAssertions } from './assertions.js'
import { summarizeVisibleSelectorCount } from './visible-selector-count.js'
import type { ArchiveManager } from '../archive.js'
import { buildDiagnosis } from '../report-guidance.js'
import { fetchBoundedHtml, WEB_JOB_BUDGET_MS } from '../web-products.js'
import { runBoundedWebAnalysis } from '../web-analysis-runner.js'
import { persistReport, serializeReport } from './report-file.js'
import { SecondaryArchive } from './secondary-archive.js'
import { finishCheck, refuseExpiredStart, type JobSettlement } from '../payment/settlement.js'
interface QueueItem {
  jobId: string
  paymentMode: string
}
export class WorkerRunner {
  private queue: QueueItem[] = []
  private processing = false
  private browser: Browser | null = null
  private browserLaunch: Promise<Browser> | null = null
  private readonly secondaryArchive: SecondaryArchive
  private shuttingDown = false
  private currentJobId: string | null = null
  private currentAbortController: AbortController | null = null
  private readonly lastServed = new Map<string, number>()
  private turn = 0

  constructor(
    private readonly store: JobStore,
    private readonly screenshotsDir: string,
    private readonly timeoutMs: number,
    private readonly paymentMode: string,
    archive: ArchiveManager | null = null,
    private readonly settlement: JobSettlement | null = null,
    private readonly ownerBrowser: LaunchBrowserOptions | null = null,
    private readonly sandbox: BrowserSandboxMode = 'auto',
  ) {
    this.secondaryArchive = new SecondaryArchive(archive)
  }

  async start(): Promise<void> {
    await this.ensureBrowser()

    const recoverable = this.store.listJobsByStatuses(['queued', 'running', 'retryable'])
    for (const job of recoverable) {
      if (job.status === 'running') this.store.markJobRetryable(job.id)
      if (!this.ownerBrowser) this.queue.push({ jobId: job.id, paymentMode: this.paymentMode })
    }
    if (this.queue.length > 0) void this.processNext()
  }

  private async ensureBrowser(): Promise<void> {
    if (this.browser?.isConnected() || this.shuttingDown) return
    this.browserLaunch ??= launchWorkerBrowser(this.ownerBrowser, this.sandbox)
    const launch = this.browserLaunch
    try {
      const browser = await launch
      if (this.shuttingDown) {
        await browser.close()
        return
      }
      this.browser = browser
    } finally {
      if (this.browserLaunch === launch) this.browserLaunch = null
    }
  }

  // Keep durable jobs queued until a replacement browser connects.
  private async recoverBrowser(): Promise<void> {
    if (this.browserLaunch || this.shuttingDown) return
    try {
      await this.ensureBrowser()
      if (!this.isHealthy()) return
      this.recoverQueuedJobs()
      void this.processNext()
    } catch {
      console.warn('[worker] browser reconnect failed; will retry on queue sweep')
    }
  }

  async stop(): Promise<void> {
    this.shuttingDown = true

    this.currentAbortController?.abort(new Error('job_aborted'))
    if (this.currentJobId) {
      const current = this.store.getJob(this.currentJobId)
      if (current?.status === 'running') {
        this.store.markJobRetryable(this.currentJobId)
      }
    }

    // Mark any running jobs as retryable
    // (jobs in queue that haven't started yet remain 'queued' in DB - they can restart)
    // Find any 'running' jobs in the queue and mark them retryable
    for (const item of this.queue) {
      const job = this.store.getJob(item.jobId)
      if (job && job.status === 'running') {
        this.store.markJobRetryable(item.jobId)
      }
    }
    this.queue = []

    if (this.browser) {
      try {
        await this.browser.close()
      } catch {
        // ignore
      }
      this.browser = null
    }
  }

  /** Whether the running browser has the Chromium sandbox; shown on /ready. */
  browserSandbox(): 'on' | 'off' | 'unknown' {
    return this.browser ? (isSandboxed(this.browser) ? 'on' : 'off') : 'unknown'
  }

  isHealthy(): boolean {
    return !this.shuttingDown && this.browser?.isConnected() === true
  }

  async enqueue(jobId: string): Promise<void> {
    if (this.shuttingDown) {
      throw new Error('Worker is shutting down')
    }
    // One job id is never queued twice or queued beside itself while running.
    if (this.currentJobId === jobId || this.queue.some((item) => item.jobId === jobId)) return
    this.queue.push({ jobId, paymentMode: this.paymentMode })
    if (!this.processing) {
      void this.processNext()
    }
  }

  private async processNext(): Promise<void> {
    if (this.processing || this.queue.length === 0 || !this.isHealthy()) {
      return
    }

    this.processing = true
    const item = takeFairly(this.queue, this.lastServed, (id) => this.store.getJob(id)?.customerId ?? null)
    if (!item) {
      this.processing = false
      return
    }

    try {
      this.currentJobId = item.jobId
      markServed(this.lastServed, this.store.getJob(item.jobId)?.customerId ?? null, this.turn++)
      await this.runJobWithTimeout(item)
    } catch (err: unknown) {
      const msg = (err as Error).message ?? 'unknown error'
      try {
        this.store.updateJobStatus(item.jobId, 'failed', {
          completedAt: Date.now(),
          error: msg.slice(0, 1000), onlyFrom: ['queued', 'running', 'retryable'],
        })
      } catch {
        // ignore db errors during error handling
      }
    } finally {
      void this.settlement?.settleFinishedJob(item.jobId) // releases a failed paid job unpaid
      this.currentJobId = null
      this.currentAbortController = null
      this.processing = false
      if (this.queue.length > 0 && !this.shuttingDown) {
        void this.processNext()
      }
    }
  }

  // Pick up durable agent API jobs that are outside the in-memory queue.
  recoverQueuedJobs(): number {
    if (!this.isHealthy()) {
      void this.recoverBrowser()
      return 0
    }
    if (this.ownerBrowser) return 0
    let added = 0
    for (const job of this.store.listJobsByStatuses(['queued'])) {
      if (this.currentJobId === job.id || this.queue.some((item) => item.jobId === job.id)) continue
      this.queue.push({ jobId: job.id, paymentMode: this.paymentMode })
      added++
    }
    if (added > 0 && !this.processing) void this.processNext()
    return added
  }

  private async runJobWithTimeout(item: QueueItem): Promise<void> {
    const job = this.store.getJob(item.jobId)
    if (!job) return
    // Only queued or retryable work may start. This prevents a duplicate queue
    // entry from rerunning finished work or starting an unpaid attempt.
    if (job.status !== 'queued' && job.status !== 'retryable') return
    if (refuseExpiredStart(this.store, job)) return

    this.store.updateJobStatus(item.jobId, 'running', { startedAt: Date.now() })

    const controller = new AbortController()
    this.currentAbortController = controller
    let timeoutHandle: NodeJS.Timeout | undefined
    let timedOut = false
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('job_timeout'))
        reject(new Error('job_timeout'))
      }, this.timeoutMs)
    })
    const workPromise = this.runJob(item, controller.signal).then(async (report) => {
      const reportPath = await persistReport(this.screenshotsDir, item.jobId, report, controller.signal)
      return { report, reportPath }
    })

    try {
      const { report, reportPath } = await Promise.race([workPromise, timeoutPromise])
      controller.signal.throwIfAborted()
      clearTimeout(timeoutHandle)
      // A paid report is held until its payment settles (charge on success).
      const delivered = await finishCheck(this.store, this.settlement, job, reportPath, serializeReport(report))
      if (delivered && report.kind !== 'extract' && report.kind !== 'security') {
        await this.secondaryArchive.capture(job, report as QAReport)
      }
    } catch (err: unknown) {
      const msg = timedOut ? 'job_timeout' : ((err as Error).message ?? 'unknown')
      if (msg === 'job_timeout' || msg === 'job_aborted') {
        // A browser or third-party call may ignore AbortSignal. Bound cleanup so this
        // worker does not remain stuck forever, and avoid overlapping a retry with
        // work that might still be active.
        const settled = await Promise.race([
          workPromise.then(
            () => true,
            () => true,
          ),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
        ])
        if (!settled && !this.shuttingDown) {
          // Returning from the timeout does not terminate non-cooperative work.
          // Quarantine this worker so no other job starts beside the orphaned work;
          // queued rows remain in the database for recovery after process restart.
          this.shuttingDown = true
          this.queue = []
          console.error('[worker] abort did not settle; restart required for safe recovery')
          this.store.updateJobStatus(item.jobId, 'failed', {
            completedAt: Date.now(),
            error: 'job_abort_unresponsive', onlyFrom: ['running'],
          })
          return
        }
        if (this.store.getJob(item.jobId)?.status === 'running') {
          this.store.markJobRetryable(item.jobId)
        }
        const retryable = this.store.getJob(item.jobId)
        if (msg === 'job_timeout' && !this.shuttingDown && retryable?.status === 'retryable') {
          if (retriesTimeout(job, retryable.retryCount)) {
            this.queue.push(item)
          } else {
            this.store.updateJobStatus(item.jobId, 'failed', {
              completedAt: Date.now(),
              error: 'job_timeout', onlyFrom: ['retryable'],
            })
          }
        }
      } else {
        this.store.updateJobStatus(item.jobId, 'failed', {
          completedAt: Date.now(),
          error: msg.slice(0, 1000), onlyFrom: ['running'], // never overwrite a held or charged job
        })
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  private async runJob(item: QueueItem, signal: AbortSignal): Promise<StoredReport> {
    const job = this.store.getJob(item.jobId)
    if (!job) throw new Error(`Job ${item.jobId} not found`)

    if (job.kind === 'extract' || job.kind === 'security') {
      const startedAt = Date.now()
      const fetched = await fetchBoundedHtml(job.url, signal)
      const paymentMode = item.paymentMode as QAReport['paymentMode']
      return await runBoundedWebAnalysis(
        {
          kind: job.kind,
          id: job.id,
          createdAt: job.createdAt,
          expiresAt: job.expiresAt,
          paymentMode,
          fetched,
          maxOutputTokens: job.request.maxOutputTokens ?? 4000,
        },
        WEB_JOB_BUDGET_MS - (Date.now() - startedAt),
        signal,
      )
    }

    if (!this.browser) throw new Error('Browser not initialized')

    const readiness = captureReadinessFor(this.store, job)
    const checks = readiness && job.kind === 'compare' ? [readiness] : job.request.assertions ?? []
    const { viewportResults, limitations: viewportLimitations } = await runViewportBatch(
      this.browser,
      this.store,
      this.screenshotsDir,
      item.jobId,
      job.url,
      signal,
      checks,
      2,
      this.ownerBrowser ? new URL(job.url).origin : undefined,
    )
    // A paid check where no viewport ran at all did none of the work: fail it so it is not charged.
    if (job.settlementState === 'authorized' && Object.keys(viewportResults).length === 0) throw new Error('no_viewport_completed')
    const limitations: string[] = [
      'Keyboard observations measure potential focusability only; Tab traversal and keyboard activation were not tested.',
      ...viewportLimitations,
    ]

    const notReady = readiness ? unreadyViewports(viewportResults, limitations) : false
    const status = notReady ? 'INCONCLUSIVE' : computeReportStatus(viewportResults)

    const totalViolations = Object.values(viewportResults).reduce(
      (sum, vr) => sum + (vr?.accessibility.violations.length ?? 0),
      0,
    )
    const criticalViolations = Object.values(viewportResults).reduce(
      (sum, vr) =>
        sum +
        (vr?.accessibility.violations.filter(
          (v) => v.impact === 'critical' || v.impact === 'serious',
        ).length ?? 0),
      0,
    )
    const totalErrors = Object.values(viewportResults).reduce(
      (sum, vr) =>
        sum +
        (vr?.consoleErrors.length ?? 0) +
        (vr?.failedRequests.length ?? 0) +
        (vr?.javascriptErrorCount ?? 0),
      0,
    )

    const loadStatuses = Object.values(viewportResults)
      .map((vr) => vr?.loadStatus)
      .filter(Boolean)
    const overallLoadStatus =
      loadStatuses.length === 0
        ? 'no_data'
        : loadStatuses.every((s) => s === 'success')
          ? 'success'
          : loadStatuses.some((s) => s === 'success')
            ? 'partial'
            : 'failed'

    const publicViewportResults: Partial<Record<Viewport, ViewportResult>> = {}
    for (const [viewport, result] of Object.entries(viewportResults) as Array<
      [Viewport, InternalViewportResult]
    >) {
      const publicResult: Partial<InternalViewportResult> = { ...result }
      delete publicResult.screenshotPath
      delete publicResult.visibleSelectorCount
      delete publicResult.networkSettled
      publicViewportResults[viewport] = publicResult as ViewportResult
    }

    const reportObj: Omit<QAReport, 'contentHash' | 'diagnosis'> = {
      id: job.id,
      url: job.url,
      kind: job.kind,
      status,
      paymentMode: item.paymentMode as QAReport['paymentMode'],
      createdAt: new Date(job.createdAt).toISOString(),
      expiresAt: new Date(job.expiresAt).toISOString(),
      checksPerformed: [
        'screenshot',
        'accessibility:axe-core',
        'layout:overflow',
        'layout:offscreen',
        'network:failed-requests',
        'performance:navigation-and-paint',
        'performance:largest-observable-resources',
        'interaction:visibility',
        'interaction:focusability',
      ],
      limitations,
      viewports: publicViewportResults,
      summary: {
        accessibilityCoverage: summarizeAccessibility(publicViewportResults),
        totalViolations,
        criticalViolations,
        totalErrors,
        overallLoadStatus,
      },
      verdict: buildVerdict(status, publicViewportResults),
    }

    if (job.kind === 'verify') {
      const visibleSelectorCount = summarizeVisibleSelectorCount(job.request.assertions, viewportResults)
      if (visibleSelectorCount) reportObj.visibleSelectorCount = visibleSelectorCount
      const summary = summarizeAssertions(publicViewportResults)
      reportObj.assertions = summary
      const { failed } = summary
      if (failed > 0 && reportObj.status !== 'INCONCLUSIVE') {
        reportObj.status = 'FAIL'
        reportObj.verdict = buildVerdict('FAIL', publicViewportResults)
        reportObj.verdict.blockingIssues += failed
        reportObj.verdict.reasons.push(`${failed} explicit assertion(s) failed.`)
        reportObj.verdict.recommendedActions.unshift({
          code: 'assertions_failed',
          priority: 'high',
          detail: 'Review the failed assertions before shipping.',
        })
      }
    }

    if (job.kind === 'compare' && job.baselineJobId) {
      reportObj.comparison = await buildComparison(
        this.store,
        this.screenshotsDir,
        job.id,
        job.baselineJobId,
        publicViewportResults,
        job.request.visualExclusions,
        Boolean(readiness),
      )
      if (
        Object.values(reportObj.comparison.visual).some((entry) => (entry?.excludedPixels ?? 0) > 0)
      ) {
        reportObj.limitations.push(
          'Explicit visual exclusions were applied. Raw changes remain reported; zero filtered differences do not prove a repair or certify release safety. Nonvisual findings are unaffected.',
        )
        reportObj.checksPerformed.push('visual:explicit-exclusions')
      }
      if (!reportObj.comparison.evidenceComplete) {
        reportObj.status = 'INCONCLUSIVE'
        reportObj.verdict = buildVerdict('INCONCLUSIVE', publicViewportResults)
        reportObj.verdict.reasons.unshift('The baseline comparison evidence is incomplete.')
        reportObj.verdict.recommendedActions.unshift({
          code: 'incomplete_comparison',
          priority: 'high',
          detail:
            'Inspect the existing baseline, current evidence and limitations. Incomplete comparison evidence cannot verify a repair; do not automatically repay, retry or relax protections.',
        })
      }
      const changed = Object.values(reportObj.comparison.visual).some(
        (entry) => entry && entry.changedPixels > 0,
      )
      const excludedChanges = Object.values(reportObj.comparison.visual).some(
        (entry) => (entry?.rawChangedPixels ?? 0) > (entry?.changedPixels ?? 0),
      )
      if (excludedChanges) {
        reportObj.verdict.warnings += 1
        reportObj.verdict.reasons.push(
          'Visual changes exist inside excluded regions; inspect the raw screenshots before accepting a repair.',
        )
        reportObj.verdict.recommendedActions.push({
          code: 'excluded_visual_change',
          priority: 'medium',
          detail:
            'Review the declared exclusions and original screenshots; filtered zero is not evidence of a repair.',
        })
        if (reportObj.verdict.decision === 'safe_to_ship') reportObj.verdict.decision = 'review'
      }
      if (changed) {
        reportObj.verdict.warnings += 1
        reportObj.verdict.reasons.push('Visual changes were detected against the baseline.')
        reportObj.verdict.recommendedActions.push({
          code: 'visual_change',
          priority: 'medium',
          detail: 'Inspect the three visual diff images before shipping.',
        })
        if (reportObj.verdict.decision === 'safe_to_ship') reportObj.verdict.decision = 'review'
      }
    }

    const reportWithDiagnosis: Omit<QAReport, 'contentHash'> = {
      ...reportObj,
      diagnosis: buildDiagnosis(reportObj.status, publicViewportResults, {
        ...(reportObj.assertions ? { assertions: reportObj.assertions } : {}),
        ...(reportObj.comparison ? { comparison: reportObj.comparison } : {}),
      }),
    }

    // Compute content hash (evidence of integrity, not a cryptographic signature)
    const reportJson = JSON.stringify(reportWithDiagnosis)
    const contentHash = crypto.createHash('sha256').update(reportJson).digest('hex')

    return { ...reportWithDiagnosis, contentHash }
  }
}
