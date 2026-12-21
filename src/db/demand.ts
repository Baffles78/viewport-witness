import { summarizeDemand } from './demand-summary.js'
import { initializeDeploymentPath, summarizeDeploymentPath } from './deployment-path.js'
import type { AcquisitionSource, AcquisitionEvidence } from '../deployment-attribution.js'
import { demandLimits } from '../config.js'
import type { DatabaseSync } from 'node:sqlite'

const DAY = 86400000
export const DEMAND_EVENTS = [
  'discovery',
  'documentation',
  'preview',
  'payment_attempt',
  'payment_rejected',
  'service_unavailable',
  'report_retrieved',
  'release_brief_retrieved',
  'artifact_retrieved',
  'comparison_offer_retrieved',
] as const
export type DemandEvent = (typeof DEMAND_EVENTS)[number]
export function initializeDemand(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS demand_events (
    identity TEXT NOT NULL, product TEXT NOT NULL, event TEXT NOT NULL,
    source TEXT NOT NULL, mode TEXT NOT NULL, job_id TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(identity,product,event,job_id,source,mode));
    CREATE TABLE IF NOT EXISTS demand_jobs (job_id TEXT PRIMARY KEY, product TEXT NOT NULL, customer_id TEXT, session TEXT, source TEXT NOT NULL, at INTEGER NOT NULL, evaluation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS demand_feedback (
    job_id TEXT PRIMARY KEY, useful INTEGER NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS demand_meta (key TEXT PRIMARY KEY,value INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS demand_events_at ON demand_events(at);`)
  db.prepare("INSERT OR IGNORE INTO demand_meta VALUES('started_at',?)").run(Date.now())
  initializeDeploymentPath(db)
}
const configured = new WeakMap<DatabaseSync, ReturnType<typeof demandLimits>>()
export class DemandStore {
  configure(limits: ReturnType<typeof demandLimits>): void {
    configured.set(this.db, limits)
    try {
      const save = this.db.prepare(
        'INSERT INTO demand_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      save.run('deployment_event_days', limits.eventDays)
      save.run('deployment_purchase_days', limits.purchaseDays)
    } catch {
      this.loss('write_failures')
    }
  }
  private get limits() {
    return configured.get(this.db) ?? demandLimits()
  }
  constructor(private readonly db: DatabaseSync) {}
  private loss(key: string): void {
    try {
      this.db
        .prepare(
          'INSERT INTO demand_meta VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=MIN(value+1,2147483647)',
        )
        .run(key)
    } catch {
      /* diagnostic unavailable */
    }
  }
  prune(now = Date.now()): void {
    try {
      this.db.prepare('DELETE FROM demand_events WHERE at<?').run(now - this.limits.eventDays * DAY)
      this.db
        .prepare('DELETE FROM deployment_guides WHERE at<?')
        .run(now - this.limits.eventDays * DAY)
      this.db
        .prepare('DELETE FROM demand_feedback WHERE at<?')
        .run(now - this.limits.eventDays * DAY)
      this.db
        .prepare('DELETE FROM demand_jobs WHERE at<?')
        .run(now - this.limits.purchaseDays * DAY)
    } catch {
      this.loss('write_failures')
    }
  }
  startGuide(
    session: string | undefined,
    acquisition: { source: AcquisitionSource; evidence: AcquisitionEvidence },
    source: string,
    mode: string,
    now = Date.now(),
  ): void {
    if (!session || !/^[a-f0-9]{64}$/.test(session)) return
    try {
      this.prune(now)
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO deployment_guides SELECT ?,?,?,?,?,?
        WHERE (SELECT COUNT(*) FROM deployment_guides)<?`,
        )
        .run(
          session,
          acquisition.source,
          acquisition.evidence,
          source,
          mode,
          now,
          this.limits.maxEvents,
        )
      if (
        !Number(inserted.changes) &&
        !this.db.prepare('SELECT 1 FROM deployment_guides WHERE session=?').get(session)
      )
        this.loss('capacity_drops')
      this.record(session, 'discovery', 'discovery', source, mode, '', now)
      this.record(session, 'discovery', 'documentation', source, mode, '', now)
    } catch {
      this.loss('write_failures')
    }
  }
  record(
    identity: string | undefined,
    product: string,
    event: DemandEvent,
    source: string,
    mode: string,
    jobId = '',
    now = Date.now(),
  ): void {
    if (!identity) return
    try {
      this.prune(now)
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO demand_events SELECT ?,?,?,?,?,?,?
        WHERE (SELECT COUNT(*) FROM demand_events)<?`,
        )
        .run(identity, product, event, source, mode, jobId, now, this.limits.maxEvents)
      if (
        !Number(inserted.changes) &&
        !this.db
          .prepare(
            'SELECT 1 FROM demand_events WHERE identity=? AND product=? AND event=? AND job_id=? AND source=? AND mode=?',
          )
          .get(identity, product, event, jobId, source, mode)
      )
        this.loss('capacity_drops')
    } catch {
      this.loss('write_failures')
    }
  }
  accepted(jobId: string, session?: string): void {
    try {
      const row = this.db
        .prepare(
          `SELECT j.*,g.source,g.mode FROM jobs j JOIN growth_jobs g ON g.job_id=j.id
        WHERE j.id=? AND g.mode='production' AND j.payment_id IS NOT NULL AND j.settlement_state='settled'`,
        )
        .get(jobId)
      if (!row) return
      const saved = this.db
        .prepare('SELECT run_hash FROM quickstart_jobs WHERE job_id=?')
        .get(jobId)
      // The job's own saved session is authoritative: a deferred settlement runs in the worker's ambient context, which may belong to another buyer.
      session = saved?.run_hash ? String(saved.run_hash) : session
      const host = new URL(String(row.url)).hostname
      const evaluation = [
        'example.com',
        'www.example.com',
        'example.org',
        'example.net',
        'usetested.com',
        'www.usetested.com',
      ].includes(host)
      this.db
        .prepare('DELETE FROM demand_jobs WHERE at<?')
        .run(Date.now() - this.limits.purchaseDays * DAY)
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO demand_jobs (job_id,product,customer_id,session,source,at,evaluation,baseline_job_id,settled_at) SELECT ?,?,?,?,?,?,?,?,?
        WHERE (SELECT COUNT(*) FROM demand_jobs)<?`,
        )
        .run(
          jobId,
          String(row.kind),
          row.customer_id as string | null,
          session ?? null,
          String(row.source),
          Number(row.created_at),
          evaluation ? 1 : 0,
          row.baseline_job_id ?? null,
          row.settlement_updated_at ?? null,
          this.limits.maxJobs,
        )
      if (
        !Number(inserted.changes) &&
        !this.db.prepare('SELECT 1 FROM demand_jobs WHERE job_id=?').get(jobId)
      )
        this.loss('capacity_drops')
    } catch {
      this.loss('write_failures')
    }
  }
  retrieved(
    jobId: string,
    artifact: boolean | 'release-brief' | 'comparison-offer' = false,
    observerSource?: string,
  ): void {
    try {
      const row = this.db
        .prepare(
          `SELECT j.kind,g.source,g.mode FROM jobs j JOIN growth_jobs g ON g.job_id=j.id
        WHERE j.id=? AND j.status='complete'`,
        )
        .get(jobId)
      if (row)
        this.record(
          'job:' + jobId,
          String(row.kind),
          artifact === 'comparison-offer'
            ? 'comparison_offer_retrieved'
            : artifact === 'release-brief'
              ? 'release_brief_retrieved'
              : artifact
                ? 'artifact_retrieved'
                : 'report_retrieved',
          observerSource === 'monitor' || observerSource === 'test-client'
            ? observerSource
            : String(row.source),
          String(row.mode),
          jobId,
        )
    } catch {
      this.loss('write_failures')
    }
  }
  feedback(
    jobId: string,
    useful: boolean,
    reason: string,
    now = Date.now(),
  ): 'accepted' | 'duplicate' | 'unavailable' {
    const job = this.db
      .prepare("SELECT 1 FROM jobs WHERE id=? AND status='complete' AND expires_at>?")
      .get(jobId, now)
    if (!job) return 'unavailable'
    this.db.prepare('DELETE FROM demand_feedback WHERE at<?').run(now - this.limits.eventDays * DAY)
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO demand_feedback SELECT ?,?,?,?
      WHERE (SELECT COUNT(*) FROM demand_feedback)<?`,
      )
      .run(jobId, useful ? 1 : 0, reason, now, this.limits.maxFeedback)
    if (Number(result.changes)) return 'accepted'
    return this.db.prepare('SELECT 1 FROM demand_feedback WHERE job_id=?').get(jobId)
      ? 'duplicate'
      : 'unavailable'
  }
  summary(now = Date.now(), excludedJobIds: string[] = []) {
    return {
      ...summarizeDemand(this.db, now, excludedJobIds, this.limits),
      deploymentPath: summarizeDeploymentPath(this.db, now, excludedJobIds, this.limits),
    }
  }
}
