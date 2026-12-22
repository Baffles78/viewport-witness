import type { DatabaseSync } from 'node:sqlite'
import type { demandLimits } from '../config.js'
import { summarizeAgentFunnel } from './agent-funnel.js'
const DAY = 86400000
export function summarizeDemand(
  db: DatabaseSync,
  now: number,
  excludedJobIds: string[],
  limits: ReturnType<typeof demandLimits>,
) {
  try {
    const excluded = new Set(excludedJobIds)
    const controlledSessions = new Set(
      db
        .prepare("SELECT session FROM demand_jobs WHERE source IN ('monitor','test-client')")
        .all()
        .map((r) => String(r.session)),
    )
    for (const id of excluded) {
      const r = db.prepare('SELECT session FROM demand_jobs WHERE job_id=?').get(id)
      if (r?.session) controlledSessions.add(String(r.session))
    }
    const events = db
      .prepare('SELECT * FROM demand_events WHERE at>=? AND at<=?')
      .all(now - 14 * DAY, now)
      .filter(
        (r) =>
          !excluded.has(String(r.job_id)) &&
          !controlledSessions.has(String(r.identity)) &&
          !['monitor', 'test-client'].includes(String(r.source)) &&
          r.mode === 'production',
      )
    const stages = new Map<string, Set<string>>()
    for (const r of events) {
      const key = String(r.product) + ':' + String(r.event)
      const set = stages.get(key) ?? new Set<string>()
      set.add(String(r.identity))
      stages.set(key, set)
    }
    const jobs = db
      .prepare(
        `SELECT job_id AS id,product AS kind,customer_id,at AS created_at,evaluation,session
        FROM demand_jobs WHERE at>=? AND at<=? AND source NOT IN ('monitor','test-client')`,
      )
      .all(now - 14 * DAY, now)
      .filter((r) => !excluded.has(String(r.id)))
    const products = ['check', 'verify', 'compare', 'extract', 'security'].map((product) => {
      const paid = jobs.filter((j) => j.kind === product)
      const candidate = paid.filter((j) => j.evaluation === 0)
      const wallets = new Map<string, Set<string>>()
      for (const j of candidate)
        if (j.customer_id) {
          const days = wallets.get(String(j.customer_id)) ?? new Set<string>()
          days.add(new Date(Number(j.created_at)).toISOString().slice(0, 10))
          wallets.set(String(j.customer_id), days)
        }
      const ids = new Set(paid.map((j) => String(j.id)))
      const feedback = db
        .prepare('SELECT job_id,useful,reason FROM demand_feedback WHERE at>=? AND at<=?')
        .all(now - 14 * DAY, now)
        .filter((r) => ids.has(String(r.job_id)))
      return {
        product,
        settledReports: paid.length,
        purchasedSessions: new Set(paid.filter((j) => j.session).map((j) => String(j.session)))
          .size,
        likelyEvaluationReports: paid.length - candidate.length,
        otherTargetReports: candidate.length,
        returningWalletsOnOtherTargetDays: [...wallets.values()].filter((d) => d.size > 1).length,
        releaseBriefReports: events.filter(
          (e) => e.event === 'release_brief_retrieved' && ids.has(String(e.job_id)),
        ).length,
        retrievedReports: events.filter(
          (e) => e.event === 'report_retrieved' && ids.has(String(e.job_id)),
        ).length,
        artifactRetrievedReports: events.filter(
          (e) => e.event === 'artifact_retrieved' && ids.has(String(e.job_id)),
        ).length,
        useful: feedback.filter((f) => f.useful === 1).length,
        notUseful: feedback.filter((f) => f.useful === 0).length,
        reasons: feedback.reduce<Record<string, number>>((a, f) => {
          const k = String(f.reason)
          a[k] = (a[k] ?? 0) + 1
          return a
        }, {}),
      }
    })
    const diagnostics = Object.fromEntries(
      db
        .prepare('SELECT key,value FROM demand_meta')
        .all()
        .map((r) => [String(r.key), Number(r.value)]),
    )
    const timelines = new Map<string, Map<string, number>>()
    for (const e of events) {
      const timeline = timelines.get(String(e.identity)) ?? new Map<string, number>()
      const key = String(e.product) + ':' + String(e.event)
      timeline.set(key, Math.min(timeline.get(key) ?? Infinity, Number(e.at)))
      timelines.set(String(e.identity), timeline)
    }
    const purchases = new Map<string, number>()
    for (const j of jobs)
      if (j.session) {
        const key = String(j.session) + ':' + String(j.kind)
        purchases.set(key, Math.max(purchases.get(key) ?? 0, Number(j.created_at)))
      }
    const discovery = [...timelines].filter(([, t]) => t.has('discovery:discovery'))
    const documented = discovery.filter(
      ([, t]) => (t.get('discovery:documentation') ?? -1) >= t.get('discovery:discovery')!,
    )
    const funnel = ['check', 'verify', 'compare', 'extract', 'security'].map((product) => {
      const previews = [...timelines].filter(([, t]) => t.has(product + ':preview'))
      const converted = previews.filter(
        ([id, t]) => (purchases.get(id + ':' + product) ?? -1) >= t.get(product + ':preview')!,
      )
      const documentedPreviews = documented.filter(
        ([, t]) => (t.get(product + ':preview') ?? -1) >= t.get('discovery:documentation')!,
      )
      const fullConverted = documentedPreviews.filter(
        ([id, t]) => (purchases.get(id + ':' + product) ?? -1) >= t.get(product + ':preview')!,
      )
      return {
        product,
        previewSessions: previews.length,
        purchasedAfterPreviewSessions: converted.length,
        previewPurchaseRate: previews.length ? converted.length / previews.length : null,
        discoveryToDocumentationToPreviewSessions: documentedPreviews.length,
        fullFunnelPurchasedSessions: fullConverted.length,
      }
    })
    return {
      available: true,
      complete: !diagnostics.write_failures && !diagnostics.capacity_drops,
      funnel: {
        discoverySessions: discovery.length,
        documentedAfterDiscoverySessions: documented.length,
        products: funnel,
      },
      agentFunnel: summarizeAgentFunnel(db, now, excludedJobIds),
      windowDays: 14,
      observation: diagnostics,
      limits: limits,
      stages: [...stages].map(([stage, ids]) => ({ stage, distinctObserved: ids.size })),
      products,
      limitations: [
        'Optional caller-declared session UUIDs are hashed; no cookies, IPs, referrers, raw wallet addresses or target URLs are retained in event records.',
        'Discovery and documentation are service requests, not verified qualified visitors. Direct external documentation visits and clients without session headers cannot be linked.',
        'Retrieval means delivered output, not reading or usefulness. Job IDs are bearer capabilities; feedback is unverified, one immutable response per job.',
        'Likely evaluation is a hostname heuristic, not purchaser identity. Other targets are not confirmed real-world use. Wallets are not people.',
        'Purchase metadata starts at installation and lasts 90 days; no expired history is reconstructed. This report uses fourteen days; other-day repeats are within that window, not lifetime retention.',
        'Source labels are caller-declared; known controlled IDs and monitor/test-client are excluded. Unlabelled operator traffic may remain. Event storage is capped at 50000; saturation or disabled telemetry causes undercounting.',
      ],
    }
  } catch {
    return {
      available: false,
      reason: 'Demand measurement unavailable; do not interpret as zero.',
    }
  }
}
