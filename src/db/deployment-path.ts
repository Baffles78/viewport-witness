import type { DatabaseSync } from 'node:sqlite'
import type { demandLimits } from '../config.js'
import { ACQUISITION_SOURCES, type AcquisitionSource } from '../deployment-attribution.js'
const DAY = 86400000
type Limits = ReturnType<typeof demandLimits>

export function initializeDeploymentPath(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS deployment_guides (
    session TEXT PRIMARY KEY, acquisition TEXT NOT NULL, evidence TEXT NOT NULL,
    source TEXT NOT NULL, mode TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS deployment_guides_at ON deployment_guides(at);`)
  const columns = db
    .prepare('PRAGMA table_info(demand_jobs)')
    .all()
    .map((r) => r.name)
  for (const name of ['baseline_job_id', 'settled_at'])
    if (!columns.includes(name))
      db.exec(
        `ALTER TABLE demand_jobs ADD COLUMN ${name} ${name === 'settled_at' ? 'INTEGER' : 'TEXT'}`,
      )
  db.prepare("INSERT OR IGNORE INTO demand_meta(key,value) VALUES('deployment_started_at',?)").run(
    Date.now(),
  )
}

/** Exact private-owner aggregates; no labels, job IDs, URLs or tokens are returned. */
export function summarizeDeploymentPath(
  db: DatabaseSync,
  now: number,
  excludedIds: string[],
  limits: Limits,
) {
  try {
    const meta = Object.fromEntries(
      db
        .prepare('SELECT key,value FROM demand_meta')
        .all()
        .map((r) => [String(r.key), Number(r.value)]),
    )
    const days = (value: number | undefined, fallback: number, maximum: number) =>
      Number.isInteger(value) && value! >= 14 && value! <= maximum ? value! : fallback
    limits = {
      ...limits,
      eventDays: days(meta.deployment_event_days, limits.eventDays, 30),
      purchaseDays: days(meta.deployment_purchase_days, limits.purchaseDays, 90),
    }
    // Never extend a configured retention period to make a cohort look complete.
    limits.eventDays = Math.min(limits.eventDays, limits.purchaseDays)
    const excluded = new Set(excludedIds),
      cutoff = now - limits.eventDays * DAY
    const all = db
      .prepare('SELECT * FROM demand_jobs WHERE at>=? AND at<=?')
      .all(now - limits.purchaseDays * DAY, now)
    const controlled = new Set(
      all
        .filter(
          (j) =>
            excluded.has(String(j.job_id)) || ['monitor', 'test-client'].includes(String(j.source)),
        )
        .map((j) => j.session)
        .filter(Boolean),
    )
    const clean = all.filter(
      (j) =>
        !excluded.has(String(j.job_id)) &&
        !controlled.has(j.session) &&
        !['monitor', 'test-client'].includes(String(j.source)),
    )
    const paid = clean.filter(
      (j) => typeof j.settled_at === 'number' && Number(j.settled_at) <= now,
    )
    const guides = db
      .prepare('SELECT * FROM deployment_guides WHERE at>=? AND at<=?')
      .all(cutoff, now)
      .filter(
        (g) =>
          g.mode === 'production' &&
          !controlled.has(g.session) &&
          !['monitor', 'test-client'].includes(String(g.source)),
      )
      .map((g) => ({
        ...g,
        session: g.session,
        at: g.at,
        acquisition: ACQUISITION_SOURCES.includes(g.acquisition as AcquisitionSource)
          ? String(g.acquisition)
          : 'unknown',
        evidence: ['observed_referrer', 'declared', 'unknown'].includes(String(g.evidence))
          ? String(g.evidence)
          : 'unknown',
      }))
    const issuedAt = new Map(guides.map((g) => [g.session, Number(g.at)]))
    const events = db
      .prepare('SELECT * FROM demand_events WHERE at>=? AND at<=?')
      .all(cutoff, now)
      .filter(
        (e) =>
          e.mode === 'production' &&
          !excluded.has(String(e.job_id)) &&
          !controlled.has(e.identity) &&
          !['monitor', 'test-client'].includes(String(e.source)),
      )
    const completed = new Map(
      db
        .prepare(
          'SELECT job_id,completed_at FROM quickstart_jobs WHERE completed_at>=? AND completed_at<=?',
        )
        .all(now - limits.purchaseDays * DAY, now)
        .map((j) => [j.job_id, Number(j.completed_at)]),
    )
    const previews = new Map<string, number>()
    const retrieved = new Map<string, number>()
    for (const e of events) {
      if (
        e.product === 'check' &&
        e.event === 'preview' &&
        Number(e.at) >= (issuedAt.get(e.identity) ?? Infinity)
      )
        previews.set(
          String(e.identity),
          Math.min(previews.get(String(e.identity)) ?? Infinity, Number(e.at)),
        )
      if (e.event === 'report_retrieved')
        retrieved.set(
          String(e.job_id),
          Math.max(retrieved.get(String(e.job_id)) ?? -1, Number(e.at)),
        )
    }
    const bySession = new Map<string, typeof paid>()
    for (const j of paid) {
      if (j.product !== 'check' || !j.session) continue
      const key = String(j.session),
        rows = bySession.get(key) ?? []
      rows.push(j)
      bySession.set(key, rows)
    }
    const stages = guides.map((g) => {
      const observed = previews.get(String(g.session)) ?? Infinity
      const preview = observed >= Number(g.at) ? observed : Infinity
      const jobs = (bySession.get(String(g.session)) ?? []).filter(
        (j) => Number(j.settled_at) >= preview,
      )
      return {
        g,
        preview: Number.isFinite(preview),
        purchased: jobs.length > 0,
        completed: jobs.some((j) => (completed.get(j.job_id) ?? -1) >= Number(j.settled_at)),
        retrieved: jobs.some(
          (j) => (retrieved.get(String(j.job_id)) ?? -1) >= Number(j.settled_at),
        ),
      }
    })
    const current = paid.filter((j) => Number(j.settled_at) >= cutoff)
    const baselines = current.filter((j) => j.product === 'check' && j.evaluation === 0)
    const comparisons = current.filter((j) => j.product === 'compare' && j.evaluation === 0)
    const byId = new Map(paid.map((j) => [j.job_id, j]))
    const linked = comparisons.flatMap((j) => {
      const b = byId.get(j.baseline_job_id)
      return b &&
        b.product === 'check' &&
        b.evaluation === 0 &&
        Number(b.settled_at) < Number(j.settled_at) &&
        (completed.get(b.job_id) ?? Infinity) <= Number(j.settled_at)
        ? [{ j, b }]
        : []
    })
    const same = linked.filter(
      ({ j, b }) => j.customer_id && b.customer_id && j.customer_id === b.customer_id,
    )
    const counts = (rows: typeof stages) => ({
      issuedGuideSessions: rows.length,
      previewedBaselineSessions: rows.filter((r) => r.preview).length,
      purchasedBaselineSessions: rows.filter((r) => r.purchased).length,
      completedBaselineSessions: rows.filter((r) => r.completed).length,
      retrievedBaselineSessions: rows.filter((r) => r.retrieved).length,
    })
    const result = counts(stages)
    const baselineIds = new Set(baselines.map((b) => b.job_id))
    return {
      available: true,
      complete: (meta.write_failures ?? 0) === 0 && (meta.capacity_drops ?? 0) === 0,
      windowFullyObserved:
        Number.isFinite(meta.deployment_started_at) && meta.deployment_started_at! <= cutoff,
      trackingStartedAt: meta.deployment_started_at
        ? new Date(meta.deployment_started_at).toISOString()
        : null,
      observedWriteFailures: meta.write_failures ?? 0,
      capacityDrops: meta.capacity_drops ?? 0,
      purchaseHistoryDays: limits.purchaseDays,
      windowDays: limits.eventDays,
      ...result,
      issuedGuideToPurchaseRate: stages.length
        ? result.purchasedBaselineSessions / stages.length
        : null,
      acquisition: [...new Set(guides.map((g) => `${g.acquisition}:${g.evidence}`))].map((key) => ({
        source: key.split(':')[0],
        evidence: key.split(':')[1],
        ...counts(stages.filter((r) => `${r.g.acquisition}:${r.g.evidence}` === key)),
      })),
      settledBaselineReports: baselines.length,
      settledComparisonReports: comparisons.length,
      linkedBaselineComparisons: linked.length,
      samePayerComparisons: same.length,
      returningPayerLabels: new Set(same.map(({ j }) => j.customer_id)).size,
      returningPayerLabelsOnLaterUtcDate: new Set(
        same
          .filter(
            ({ j, b }) =>
              new Date(Number(j.settled_at)).toISOString().slice(0, 10) >
              new Date(Number(b.settled_at)).toISOString().slice(0, 10),
          )
          .map(({ j }) => j.customer_id),
      ).size,
      comparisonsWithMissingPayer: linked.filter(({ j, b }) => !j.customer_id || !b.customer_id)
        .length,
      comparisonsWithDifferentPayer: linked.filter(
        ({ j, b }) => j.customer_id && b.customer_id && j.customer_id !== b.customer_id,
      ).length,
      comparisonsWithoutRetainedBaseline: comparisons.length - linked.length,
      comparisonsFromUnknownLegacySettlement: clean.filter(
        (j) => j.product === 'compare' && j.settled_at === null && Number(j.at) >= cutoff,
      ).length,
      eligibleBaselineOffersReturned: new Set(
        events
          .filter((e) => e.event === 'comparison_offer_retrieved' && baselineIds.has(e.job_id))
          .map((e) => e.job_id),
      ).size,
      limitations: [
        'Guide purchase stages include evaluation purchases; settledBaselineReports and repeat-payer signals exclude known evaluation targets. Shared payer labels are not globally excluded when a controlled job is excluded; controlled sessions/jobs are excluded.',
        'Issued guide sessions are requests, not unique visitors. Tokens/source labels and Referer are optional and spoofable; no causal attribution is established.',
        'Same-payer paid baseline-to-comparison links are observed reuse, not proof of a new deployment, a person, usefulness or profitability. Missing/different payer labels are reported separately.',
        'Thirty-day-or-configured session/event cohort and up-to-ninety-day purchase history are prospective and bounded. Legacy settlement times remain unknown. Baseline follow-up windows may be incomplete; no retention rate is inferred.',
        'Offer/report served is not evidence it was read. Optouts, old clients, blocked referrers and capped/failed writes undercount. Known controlled jobs and labelled monitors/tests are excluded; unknown operator activity can remain.',
      ],
    }
  } catch {
    return {
      available: false,
      reason: 'Deployment path measurement unavailable; never interpret as zero.',
    }
  }
}
