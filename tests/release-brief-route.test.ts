import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import express from 'express'
import type { Server } from 'node:http'
import { JobStore } from '../src/db.js'
import { growthContext } from '../src/growth.js'
import { createReleaseBriefRouter } from '../src/api/routes/release-brief.js'
import { makeReport, makeViewport } from './helpers/qa-report-fixtures.js'
import { makeConfig, makeRunner } from './helpers/info-server.js'
import { createChecksRouter } from '../src/api/routes/checks.js'
import { createMcpRouter } from '../src/mcp.js'
import type { JobKind } from '../src/types.js'
let dir: string, store: JobStore, server: Server, base: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'vw-release-brief-'))
  store = new JobStore(':memory:')
  store.init()
  const app = express()
  const cfg = { ...makeConfig(), SCREENSHOTS_DIR: dir }
  app.use(express.json())
  app.use(createReleaseBriefRouter(store, cfg))
  app.use(createChecksRouter(store, makeRunner(), cfg, (_req, _res, next) => next()))
  app.use(createMcpRouter(store, makeRunner(), cfg))
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>((r) => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  store.close()
  await rm(dir, { recursive: true, force: true })
})
async function reportJob(kind: JobKind = 'check', baselineJobId?: string) {
  const id = randomUUID()
  growthContext.run({ mode: 'test', source: 'test-client' }, () =>
    store.createJob({
      id,
      url: 'https://example.com',
      kind,
      idempotencyKey: null,
      expiresAt: Date.now() + 86400000,
      ...(baselineJobId ? { baselineJobId } : {}),
    }),
  )
  const root = path.join(dir, id)
  await mkdir(root)
  const report = makeReport({
    id,
    kind,
    createdAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  })
  const file = path.join(root, 'report.json')
  await writeFile(file, JSON.stringify(report))
  store.updateJobStatus(id, 'complete', { reportPath: file, completedAt: Date.now() })
  return { id, report, file }
}
async function get(id: string) {
  return fetch(base + '/v1/checks/' + id + '/release-brief')
}
describe('free derived release brief', () => {
  it('returns the same safe next-comparison plan through HTTP, MCP and the free brief', async () => {
    const { id } = await reportJob()
    const brief = await (await get(id)).json()
    const report = await (await fetch(base + '/v1/checks/' + id)).json()
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_report', arguments: { jobId: id } },
      }),
    })
    const rpc = await response.json(),
      mcp = JSON.parse(rpc.result.content[0].text)
    expect(brief.nextComparison).toBeDefined()
    expect(report.nextComparison).toEqual(brief.nextComparison)
    expect(mcp.nextComparison).toEqual(brief.nextComparison)
    expect(brief.nextComparison).toMatchObject({
      baselineJobId: id,
      spendingApproved: false,
      requiresFreshSpendingApproval: true,
    })
    expect(brief.nextComparison.previewCommand).not.toContain('--execute')
    expect(brief.nextComparison.previewCommand).not.toContain('https://example.com')
    expect(store.listJobsByStatuses(['complete'])).toHaveLength(1)
  })
  it('withholds expired completed evidence through HTTP and MCP even before cleanup', async () => {
    const { id } = await reportJob()
    const original = store.getJob.bind(store)
    store.getJob = (key) => {
      const job = original(key)
      return job ? { ...job, expiresAt: 0 } : null
    }
    expect((await fetch(base + '/v1/checks/' + id)).status).toBe(404)
    expect((await get(id)).status).toBe(404)
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_report', arguments: { jobId: id } },
      }),
    })
    const rpc = await response.json()
    expect(JSON.parse(rpc.result.content[0].text)).toMatchObject({
      error: 'not_found',
      nextAction: 'stop',
    })
  })
  it('stops permanently failed work instead of polling forever', async () => {
    const { id } = await reportJob()
    store.updateJobStatus(id, 'failed', { error: 'fixture' })
    const response = await get(id)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ nextAction: 'stop', jobStatus: 'failed' })
  })
  it('delivers a brief from an existing report without creating a job or payment', async () => {
    const { id } = await reportJob()
    const before = store.listJobsByStatuses(['complete']).length
    const response = await get(id)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const result = await response.json()
    expect(result).toMatchObject({
      reportId: id,
      paymentRequired: false,
      additionalScan: false,
      pilot: true,
      decision: 'no_blockers_observed',
    })
    expect(result.usefulnessFeedback.jobId).toBe(id)
    expect(store.listJobsByStatuses(['complete'])).toHaveLength(before)
  })
  it('withholds expired, nonbrowser and missing reports', async () => {
    const { id } = await reportJob('extract')
    expect((await get(id)).status).toBe(404)
    expect((await get(randomUUID())).status).toBe(404)
    const valid = await reportJob()
    const record = store.getJob.bind(store)
    store.getJob = (key) => {
      const job = record(key)
      return job ? { ...job, expiresAt: 0 } : null
    }
    expect((await get(valid.id)).status).toBe(404)
  })
  it('does not present queued work as a completed brief or recommend another payment', async () => {
    const { id } = await reportJob()
    store.updateJobStatus(id, 'queued')
    const response = await get(id)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      nextAction: 'poll_same_job',
      pollUrl: '/v1/checks/' + id,
    })
  })
  it('uses retained baseline evidence for before/after and exposes missing baseline', async () => {
    const before = await reportJob()
    before.report.viewports.desktop = { ...makeViewport('desktop'), overflowDetected: true }
    await writeFile(before.file, JSON.stringify(before.report))
    const after = await reportJob('compare', before.id)
    const response = await get(after.id)
    const brief = await response.json()
    expect(brief.comparisonAvailability).toBe('available')
    expect(
      brief.repairReview.resolved.some((f: { check: string }) => f.check === 'responsive-layout'),
    ).toBe(true)
    await rm(before.file)
    const missing = await (await get(after.id)).json()
    expect(missing.comparisonAvailability).toBe('baseline_unavailable')
    expect(missing.repairReview).toBeNull()
  })
  it('does not expose an oversized or corrupt report as valid evidence', async () => {
    const { id, file } = await reportJob()
    await writeFile(file, 'x'.repeat(2 * 1024 * 1024 + 1))
    expect((await get(id)).status).toBe(503)
    await writeFile(file, '{"id":')
    expect((await get(id)).status).toBe(503)
  })
})
