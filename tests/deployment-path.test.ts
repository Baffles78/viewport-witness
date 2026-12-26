import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { initializeDeploymentPath } from '../src/db/deployment-path.js'
import { JobStore } from '../src/db.js'
import { createDeploymentGuideRouter } from '../src/api/routes/deployment-guide.js'
import { growthContext, growthMiddleware, type GrowthSource } from '../src/growth.js'
import { demandMiddleware } from '../src/demand.js'
import { ga4Tag } from '../src/ga4.js'
import { quickstartRunHash } from '../src/quickstart-attribution.js'
import { acquisitionSource } from '../src/deployment-attribution.js'
import { demandLimits } from '../src/config.js'
import { makeConfig } from './helpers/info-server.js'

const stores: JobStore[] = [],
  servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  stores.splice(0).forEach((s) => s.close())
  vi.restoreAllMocks()
})
function store() {
  const s = new JobStore(':memory:')
  s.init()
  stores.push(s)
  return s
}
function db(s: JobStore) {
  return (s as unknown as { db: DatabaseSync }).db
}
function summary(s: JobStore, excluded: string[] = []) {
  return s.demand.summary(Date.now() + 1, excluded).deploymentPath
}
function settle(
  s: JobStore,
  session: string | undefined,
  baselineJobId?: string,
  payer: string | undefined = 'cust_fixture',
  source: GrowthSource = 'agent-client',
) {
  const id = randomUUID()
  growthContext.run(
    { mode: 'production', source, demandSession: session, quickstartRunHash: session },
    () =>
      s.createJob({
        id,
        kind: baselineJobId ? 'compare' : 'check',
        baselineJobId,
        customerId: payer,
        url: 'https://a-public-deployment.dev/',
        paymentId: 'synthetic-' + id,
        idempotencyKey: null,
        initialStatus: 'payment_pending',
        expiresAt: Date.now() + 86400000,
      }),
  )
  db(s).prepare("UPDATE jobs SET settlement_state='unknown' WHERE id=?").run(id)
  s.recordSettlement(id, { network: 'mock-only', transaction: 'no-chain-transaction-' + id })
  return id
}
async function server(s: JobStore) {
  const app = express()
  app.use(growthMiddleware(s, 'production'))
  app.use(demandMiddleware(s, 'production'))
  app.use(createDeploymentGuideRouter(s, { ...makeConfig(), PAYMENT_MODE: 'production' }))
  app.post('/v1/checks', (_req, res) => res.status(402).json({ quote: true }))
  const listener = app.listen(0, '127.0.0.1')
  servers.push(listener)
  await new Promise<void>((r) => listener.once('listening', r))
  return `http://127.0.0.1:${(listener.address() as { port: number }).port}`
}

describe('issued guide to settled baseline to paid comparison', () => {
  it('uses the first preview after issuance and bounds corrupted metadata and source labels', () => {
    const s = store(),
      session = quickstartRunHash(randomUUID())!,
      now = Date.now()
    s.demand.startGuide(
      session,
      acquisitionSource(undefined, 'github'),
      'agent-client',
      'production',
      now - 20,
    )
    s.demand.record(session, 'check', 'preview', 'unknown', 'production', '', now - 30)
    s.demand.record(session, 'check', 'preview', 'agent-client', 'production', '', now - 10)
    settle(s, session)
    expect(summary(s)).toMatchObject({
      previewedBaselineSessions: 1,
      purchasedBaselineSessions: 1,
      windowFullyObserved: false,
    })
    db(s).exec(
      "UPDATE deployment_guides SET acquisition='https://private:token',evidence='secret:fragment'; INSERT OR REPLACE INTO demand_meta VALUES('deployment_event_days','bad'); INSERT OR REPLACE INTO demand_meta VALUES('deployment_purchase_days',1000000)",
    )
    const result = summary(s)
    expect(result).toMatchObject({
      available: true,
      windowDays: 30,
      purchaseHistoryDays: 90,
      acquisition: [{ source: 'unknown', evidence: 'unknown' }],
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain('fragment')
  })
  it('idempotently migrates a real legacy ledger without inventing settlement history', () => {
    const legacy = new DatabaseSync(':memory:')
    try {
      legacy.exec(
        "CREATE TABLE demand_meta(key TEXT PRIMARY KEY,value INTEGER); CREATE TABLE demand_jobs(job_id TEXT PRIMARY KEY,product TEXT,customer_id TEXT,session TEXT,source TEXT,at INTEGER,evaluation INTEGER); INSERT INTO demand_jobs VALUES('old','check','payer',NULL,'unknown',1,0)",
      )
      initializeDeploymentPath(legacy)
      initializeDeploymentPath(legacy)
      expect(
        legacy.prepare('SELECT baseline_job_id,settled_at FROM demand_jobs').get(),
      ).toMatchObject({ baseline_job_id: null, settled_at: null })
      expect(
        legacy.prepare("SELECT COUNT(*) n FROM demand_meta WHERE key='deployment_started_at'").get()
          ?.n,
      ).toBe(1)
    } finally {
      legacy.close()
    }
  })
  it('matches the actual routed guide/quote to authoritative settlement, completion and same-payer reuse without counting replay twice', async () => {
    const s = store(),
      base = await server(s)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const guideResponse = await fetch(base + '/quickstart?source=github', {
      headers: {
        Accept: 'application/json',
        Referer: 'https://glama.ai/mcp/private?token=not-retained',
      },
    })
    expect(guideResponse.status).toBe(200)
    expect(guideResponse.headers.get('cache-control')).toContain('no-store')
    expect(guideResponse.headers.get('vary')).toContain('Accept')
    expect(guideResponse.headers.has('set-cookie')).toBe(false)
    const guide = await guideResponse.json(),
      session = quickstartRunHash(guide.journeyId)!
    expect(guide.previewCommand).not.toContain('--execute')
    expect(guide.previewCommand).toContain('npx --yes --package=https://github.com/Baffles78/viewport-witness/releases/download/client-v0.4.0/viewport-witness-client-0.4.0.tgz -- viewport-witness')
    now += 2
    for (let n = 0; n < 2; n++)
      await fetch(base + '/v1/checks', {
        method: 'POST',
        headers: {
          'x-viewportwitness-quickstart-run': guide.journeyId,
          'x-viewportwitness-source': 'agent-client',
        },
      })
    now += 2
    const baseline = settle(s, session)
    now += 2
    s.updateJobStatus(baseline, 'complete', { completedAt: now })
    s.demand.retrieved(baseline)
    s.demand.retrieved(baseline, 'comparison-offer')
    now += 86400000
    const comparison = settle(s, undefined, baseline)
    s.recordSettlement(comparison, { network: 'mock-only', transaction: 'same-acceptance' })
    s.demand.accepted(comparison)
    expect(summary(s)).toMatchObject({
      available: true,
      issuedGuideSessions: 1,
      previewedBaselineSessions: 1,
      purchasedBaselineSessions: 1,
      completedBaselineSessions: 1,
      retrievedBaselineSessions: 1,
      settledBaselineReports: 1,
      settledComparisonReports: 1,
      linkedBaselineComparisons: 1,
      samePayerComparisons: 1,
      returningPayerLabels: 1,
      returningPayerLabelsOnLaterUtcDate: 1,
      eligibleBaselineOffersReturned: 1,
      acquisition: [
        { source: 'glama', evidence: 'observed_referrer', purchasedBaselineSessions: 1 },
      ],
    })
    const output = JSON.stringify(summary(s))
    for (const secret of [
      'cust_fixture',
      guide.journeyId,
      session,
      baseline,
      'not-retained',
      'glama.ai/mcp',
      'a-public-deployment.dev',
    ])
      expect(output).not.toContain(secret)
    expect(summary(s, [baseline])).toMatchObject({
      issuedGuideSessions: 0,
      samePayerComparisons: 0,
    })
  })
  it('separates missing/different payers, unissued IDs, reversed order and controlled/test traffic', () => {
    const s = store()
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const raw = randomUUID(),
      session = quickstartRunHash(raw)!
    const baseline = settle(s, session)
    s.updateJobStatus(baseline, 'complete', { completedAt: now })
    now += 2
    settle(s, session, baseline, 'other-payer')
    now += 2
    settle(s, session, baseline, undefined)
    // Explicitly remove the payer: undefined uses the helper's default argument.
    db(s)
      .prepare("UPDATE demand_jobs SET customer_id=NULL WHERE product='compare' AND settled_at=?")
      .run(now)
    s.demand.startGuide(
      session,
      acquisitionSource(undefined, 'github'),
      'agent-client',
      'production',
      now + 1,
    )
    s.demand.record(session, 'check', 'preview', 'agent-client', 'production', '', now - 1)
    const controlled = settle(
      s,
      quickstartRunHash(randomUUID()),
      undefined,
      'operator',
      'test-client',
    )
    now += 3
    settle(s, undefined, controlled, 'operator')
    expect(summary(s)).toMatchObject({
      purchasedBaselineSessions: 0,
      samePayerComparisons: 0,
      comparisonsWithMissingPayer: 1,
      comparisonsWithDifferentPayer: 1,
    })
    const unknown = store()
    settle(unknown, quickstartRunHash(randomUUID()))
    expect(summary(unknown)).toMatchObject({
      issuedGuideSessions: 0,
      issuedGuideToPurchaseRate: null,
      settledBaselineReports: 1,
    })
  })
  it('does not issue guide sessions for HEAD/optout; HTML and JSON are private and do not reflect inputs', async () => {
    const s = store(),
      base = await server(s)
    await fetch(base + '/quickstart', { method: 'HEAD' })
    const off = await (
      await fetch(base + '/quickstart?tracking=off', { headers: { Accept: 'application/json' } })
    ).json()
    expect(off.journeyId).toBeNull()
    expect(off.previewCommand).not.toContain('--journey')
    expect(summary(s)).toMatchObject({ issuedGuideSessions: 0 })
    const html = await fetch(base + '/quickstart?source=%3Cscript%3E')
    // nginx is the only source of these headers in production.
    expect(html.headers.get('content-security-policy')).toBeNull()
    expect(html.headers.get('referrer-policy')).toBeNull()
    const text = await html.text()
    expect(text).toContain('<html lang="en">')
    // The only scripts are the fixed GA4 tag and the page script; the query input is never reflected.
    expect(
      text.replace(ga4Tag(), '').replace('<script src="/assets/site.js" defer></script>', ''),
    ).not.toContain('<script')
    expect(text).not.toContain('%3Cscript')
    expect(text).not.toContain('<iframe')
    expect(text).toContain('full setup and payment guide on GitHub')
    expect(text).toContain('href="/samples/release-demo/"')
    // The path to paying: free doctor, free preview, then the approved purchase.
    expect(text).toContain('viewport-witness doctor --url https://example.com')
    expect(text).toContain('--execute --network base --recipient APPROVED_RECIPIENT --wallet cdp')
    expect(text).toContain('href="/samples/release-brief/"')
    expect(text).toContain('$0.08 USDC')
    expect(text).toContain('$0.12 USDC, separate purchase')
    expect(text).toContain('$0.005')
    expect(text).toContain('$0.05')
    expect(text).toContain('claude mcp add --transport http --scope user viewport-witness https://qa.honeygate.app/mcp')
    expect(text).toContain('codex mcp add viewport-witness --url https://qa.honeygate.app/mcp')
    expect(text).toContain('&quot;mcpServers&quot;')
    expect(text).not.toMatch(/charge-on-success/i)
    expect(acquisitionSource('https://glama.ai.evil.invalid/path', '<script>')).toEqual({
      source: 'unknown',
      evidence: 'unknown',
    })
  })
  it('prunes only measurement state, surfaces cap loss and fails unavailable instead of zero', () => {
    const s = store(),
      session = quickstartRunHash(randomUUID())!,
      now = Date.now()
    s.demand.configure({ ...demandLimits(), maxEvents: 1 })
    s.demand.startGuide(
      session,
      acquisitionSource(undefined, 'github'),
      'agent-client',
      'production',
    )
    s.demand.startGuide(
      quickstartRunHash(randomUUID()),
      acquisitionSource(undefined, 'github'),
      'agent-client',
      'production',
    )
    expect(summary(s)).toMatchObject({ complete: false, issuedGuideSessions: 1 })
    const id = settle(s, session)
    db(s).prepare('UPDATE demand_jobs SET settled_at=NULL WHERE job_id=?').run(id)
    expect(summary(s)).toMatchObject({ purchasedBaselineSessions: 0 })
    s.demand.prune(now + 31 * 86400000)
    expect(db(s).prepare('SELECT COUNT(*) AS n FROM deployment_guides').get()?.n).toBe(0)
    expect(s.getJob(id)).not.toBeNull()
    db(s).exec('DROP TABLE deployment_guides')
    expect(summary(s)).toMatchObject({ available: false })
  })
})
