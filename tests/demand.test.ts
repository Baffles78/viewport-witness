import { describe, it, expect, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import type { Server } from 'node:http'
import { JobStore } from '../src/db.js'
import { growthContext } from '../src/growth.js'
import { quickstartRunHash } from '../src/quickstart-attribution.js'
import { demandMiddleware } from '../src/demand.js'
import { createReportFeedbackRouter } from '../src/api/routes/report-feedback.js'
import { demandLimits } from '../src/config.js'
const stores: JobStore[] = []
const servers: Server[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  stores.splice(0).forEach((s) => s.close())
})
function store() {
  const s = new JobStore(':memory:')
  s.init()
  stores.push(s)
  return s
}
function connection(s: JobStore) {
  return (s as unknown as { db: DatabaseSync }).db
}
function paid(
  s: JobStore,
  session = quickstartRunHash(randomUUID())!,
  source: 'unknown' | 'test-client' = 'unknown',
  url = 'https://public.example.dev',
) {
  const id = randomUUID()
  growthContext.run(
    { source, mode: 'production', quickstartRunHash: session, demandSession: session },
    () =>
      s.createJob({
        id,
        url,
        idempotencyKey: null,
        customerId: 'cust_fixture',
        paymentId: 'payment-' + id,
        expiresAt: Date.now() + 86400000,
        initialStatus: 'payment_pending',
      }),
  )
  connection(s).prepare("UPDATE jobs SET settlement_state='unknown' WHERE id=?").run(id)
  s.recordSettlement(id, { network: 'test-fixture', transaction: 'no-transaction-' + id })
  return id
}
function summary(s: JobStore, excluded: string[] = []) {
  const r = s.demand.summary(Date.now() + 100, excluded)
  if (!r.available) throw Error('unavailable')
  return r
}
async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1')
  servers.push(server)
  await new Promise<void>((r) => server.once('listening', r))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}
describe('private demand evidence', () => {
  it('links chronological stages to settled purchase and excludes controlled sessions', () => {
    const s = store(),
      session = quickstartRunHash(randomUUID())!,
      t = Date.now() - 1000
    s.demand.record(session, 'discovery', 'discovery', 'unknown', 'production', '', t)
    s.demand.record(session, 'discovery', 'documentation', 'unknown', 'production', '', t + 1)
    s.demand.record(session, 'check', 'preview', 'unknown', 'production', '', t + 2)
    const id = paid(s, session)
    expect(summary(s).funnel?.products[0]).toMatchObject({
      previewSessions: 1,
      purchasedAfterPreviewSessions: 1,
      fullFunnelPurchasedSessions: 1,
      previewPurchaseRate: 1,
    })
    expect(summary(s, [id]).funnel?.discoverySessions).toBe(0)
    expect(summary(s, [id]).products?.[0]?.settledReports).toBe(0)
  })
  it('isolates test/monitor observations and does not turn reversed chronology into conversion', () => {
    const s = store(),
      session = quickstartRunHash(randomUUID())!,
      t = Date.now() - 1000
    s.demand.record(session, 'check', 'preview', 'unknown', 'test', '', t)
    s.demand.record(session, 'check', 'preview', 'unknown', 'production', '', t + 1)
    s.demand.record(session, 'discovery', 'documentation', 'unknown', 'production', '', t)
    s.demand.record(session, 'discovery', 'discovery', 'unknown', 'production', '', t + 2)
    expect(summary(s).funnel).toMatchObject({
      discoverySessions: 1,
      documentedAfterDiscoverySessions: 0,
    })
    expect(summary(s).funnel?.products[0]?.previewSessions).toBe(1)
  })
  it('attributes a deferred settlement to the job\'s own session, not the worker\'s ambient one', () => {
    const s = store(),
      mine = quickstartRunHash(randomUUID())!,
      other = quickstartRunHash(randomUUID())!,
      id = randomUUID()
    growthContext.run({ source: 'unknown', mode: 'production', quickstartRunHash: mine, demandSession: mine }, () =>
      s.createJob({
        id, url: 'https://public.example.dev', idempotencyKey: null, customerId: 'cust_fixture', paymentId: 'payment-' + id,
        expiresAt: Date.now() + 86400000, initialStatus: 'payment_pending',
      }),
    )
    connection(s).prepare("UPDATE jobs SET settlement_state='unknown' WHERE id=?").run(id)
    // The settlement is recorded while the worker runs another buyer's job.
    growthContext.run({ source: 'unknown', mode: 'production', quickstartRunHash: other, demandSession: other }, () =>
      s.recordSettlement(id, { network: 'test-fixture', transaction: 'no-transaction-' + id }),
    )
    expect(connection(s).prepare('SELECT session FROM demand_jobs WHERE job_id=?').get(id)).toEqual({ session: mine })
  })
  it('never credits a deferred settlement to the worker\'s ambient session when the job has none saved', () => {
    const s = store(),
      other = quickstartRunHash(randomUUID())!,
      id = randomUUID()
    // A production job whose buyer sent no session: nothing is saved for it.
    growthContext.run({ source: 'unknown', mode: 'production' }, () =>
      s.createJob({
        id, url: 'https://public.example.dev', idempotencyKey: null, customerId: 'cust_fixture', paymentId: 'payment-' + id,
        expiresAt: Date.now() + 86400000, initialStatus: 'payment_pending',
      }),
    )
    connection(s).prepare("UPDATE jobs SET settlement_state='unknown' WHERE id=?").run(id)
    growthContext.run({ source: 'unknown', mode: 'production', quickstartRunHash: other, demandSession: other }, () =>
      s.recordSettlement(id, { network: 'test-fixture', transaction: 'no-transaction-' + id }),
    )
    const row = connection(s).prepare('SELECT session FROM demand_jobs WHERE job_id=?').get(id) as { session: string | null } | undefined
    expect(row, 'the purchase is still counted').toBeDefined()
    expect(row?.session ?? null).toBeNull()
  })
  it('preserves settlement session outside original request and deduplicates retrieval and feedback', () => {
    const s = store(),
      session = quickstartRunHash(randomUUID())!,
      id = paid(s, session)
    expect(summary(s).products?.[0]?.purchasedSessions).toBe(1)
    s.updateJobStatus(id, 'complete', { completedAt: Date.now() })
    s.demand.retrieved(id)
    s.demand.retrieved(id)
    s.demand.retrieved(id, true)
    expect(s.demand.feedback(id, true, 'saved_time')).toBe('accepted')
    expect(s.demand.feedback(id, false, 'unclear')).toBe('duplicate')
    expect(summary(s).products?.[0]).toMatchObject({
      retrievedReports: 1,
      artifactRetrievedReports: 1,
      useful: 1,
      notUseful: 0,
    })
    const output = JSON.stringify(summary(s))
    expect(output).not.toContain(session)
    expect(output).not.toContain('cust_fixture')
    expect(output).not.toContain('public.example.dev')
  })
  it('separates evaluation targets, repeat days, and controlled/test purchases', () => {
    const s = store(),
      a = paid(s),
      b = paid(s),
      c = paid(s, undefined, 'unknown', 'https://example.com'),
      controlled = paid(s, undefined, 'test-client')
    const db = connection(s)
    db.prepare('UPDATE demand_jobs SET at=? WHERE job_id=?').run(Date.now() - 86400000, a)
    const r = summary(s)
    expect(r.products?.[0]).toMatchObject({
      settledReports: 3,
      likelyEvaluationReports: 1,
      otherTargetReports: 2,
      returningWalletsOnOtherTargetDays: 1,
    })
    expect(summary(s, [b, c, controlled]).products?.[0]?.settledReports).toBe(1)
  })
  it('reports loss and missing storage and prunes without new user traffic', () => {
    const s = store()
    s.demand.configure({ ...demandLimits(), maxEvents: 1 })
    const t = Date.now()
    s.demand.record('fixture1', 'check', 'preview', 'unknown', 'production', '', t)
    s.demand.record('fixture2', 'check', 'preview', 'unknown', 'production', '', t)
    expect(summary(s)).toMatchObject({ complete: false, observation: { capacity_drops: 1 } })
    s.pruneGrowthDaily(t + 31 * 86400000)
    expect(connection(s).prepare('SELECT COUNT(*) AS n FROM demand_events').get()?.n).toBe(0)
    connection(s).exec('DROP TABLE demand_events')
    expect(s.demand.summary().available).toBe(false)
  })
  it('rejects arbitrary feedback and parser errors safely without logging submitted text', async () => {
    const s = store(),
      app = express(),
      log = vi.spyOn(console, 'error')
    app.use(createReportFeedbackRouter(s))
    const base = await listen(app)
    const malformed = await fetch(base + '/v1/report-feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"secret":"DO_NOT_LOG",',
    })
    expect(malformed.status).toBe(400)
    const large = await fetch(base + '/v1/report-feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'x'.repeat(2000) }),
    })
    expect(large.status).toBe(413)
    expect(log).not.toHaveBeenCalled()
    const invalid = await fetch(base + '/v1/report-feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: randomUUID(), useful: true, reason: 'private free text' }),
    })
    expect(invalid.status).toBe(400)
  })
  it('counts only successful completed HTTP delivery; polling, errors and missing headers do not invent visitors', async () => {
    const s = store(),
      id = paid(s),
      app = express()
    s.updateJobStatus(id, 'complete', { completedAt: Date.now() })
    app.use(demandMiddleware(s, 'production'))
    app.get('/v1/checks/:id', (_req, res) => {
      res.locals['demandReportDelivered'] = true
      res.json({ status: 'complete' })
    })
    app.get('/v1/checks/:id/screenshots/:viewport', (_req, res) => {
      res.status(404).end()
    })
    app.get('/', (_req, res) => {
      res.end()
    })
    const base = await listen(app)
    await fetch(base + '/')
    await fetch(base + '/v1/checks/' + id, { headers: { 'x-viewportwitness-source': 'monitor' } })
    expect(summary(s).products?.[0]?.retrievedReports).toBe(0)
    await fetch(base + '/v1/checks/' + id)
    await fetch(base + '/v1/checks/' + id + '/screenshots/desktop')
    expect(summary(s).products?.[0]).toMatchObject({
      retrievedReports: 1,
      artifactRetrievedReports: 0,
    })
    expect(summary(s).funnel?.discoverySessions).toBe(0)
  })
})
