import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as dns } from 'node:dns'
import { promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { createApp } from '../src/api/index.js'
import { JobStore } from '../src/db.js'
import { type QAReport, VIEWPORT_NAMES } from '../src/types.js'
import type { VerifyCheck } from '../src/verify-checks.js'
import { WorkerRunner } from '../src/worker/runner.js'
import { installDemoFixtureTransport } from '../scripts/lib/demo-fixture-transport.mjs'
import { makeConfig } from './helpers/mcp-server.js'

const targetUrl = 'https://example.com/tasks?state=OPEN&private=omit'
const html = `<!doctype html><html lang="en"><head><title>Tasks</title></head>
  <body><main>
    <h1>Task list</h1>
    <p class="card" hidden>Hidden</p>
    <p class="card">Visible near top</p>
    <div style="opacity:0"><p class="card">Hidden through ancestor opacity</p></div>
    <p class="card" style="visibility:hidden">Hidden through visibility</p>
    <p class="card" style="width:0;height:0;overflow:hidden">Zero area</p>
    <div style="height:1100px"></div>
    <p class="card">Visible below fold</p>
    <p id="late-article" hidden>Rendered article ready</p>
  </main>
  <script>setTimeout(() => document.querySelector('#late-article').hidden = false, 800)</script>
  <script>history.replaceState(null, '', '/results?state=OPEN&private=omit&extra=server#fragment')</script>
  </body></html>`

const countOf = (selector: string): VerifyCheck => ({
  type: 'visibleSelectorCount', selector, publicFinalPath: '/results', publicQueryKeys: ['state', 'extra'],
})

describe('Verify visible selector count through HTTP and MCP in test mode', () => {
  let server: Server
  let store: JobStore
  let runner: WorkerRunner
  let directory: string
  let baseUrl: string
  let baseline: QAReport

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-selector-count-'))
    vi.spyOn(dns, 'resolve4').mockResolvedValue(['93.184.216.34'])
    vi.spyOn(dns, 'resolve6').mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }))
    const browser = await chromium.launch({ headless: true })
    installDemoFixtureTransport(browser, async () => html)
    vi.spyOn(chromium, 'launch').mockResolvedValue(browser)
    const cfg = makeConfig({ DATA_DIR: directory, SCREENSHOTS_DIR: path.join(directory, 'screenshots') })
    store = new JobStore(path.join(directory, 'selector.db'))
    store.init()
    runner = new WorkerRunner(store, cfg.SCREENSHOTS_DIR, 120_000, 'test')
    await runner.start()
    server = createServer(createApp(store, runner, cfg))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const ordinary = await submit([{ type: 'selectorVisible', selector: 'h1' }])
    expect(ordinary.status).toBe(202)
    baseline = await finished((await ordinary.json()).id)
    expect(baseline.visibleSelectorCount).toBeUndefined()
  })

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    await runner?.stop()
    store?.close()
    vi.restoreAllMocks()
    if (directory && path.dirname(path.resolve(directory)) === path.resolve(os.tmpdir())
      && path.basename(directory).startsWith('vw-selector-count-')) {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  function submit(checks: VerifyCheck[], key?: string) {
    return fetch(baseUrl + '/v1/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) },
      body: JSON.stringify({ url: targetUrl, assertions: checks }),
    })
  }

  async function callMcp(name: string, args: unknown) {
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    return await response.json() as {
      result?: { isError?: boolean; content?: Array<{ text: string }> }
      error?: { code: number; message: string }
    }
  }

  async function callTool(name: string, args: unknown) {
    const payload = await callMcp(name, args)
    expect(payload.error).toBeUndefined()
    expect(payload.result?.isError).not.toBe(true)
    return JSON.parse(payload.result?.content?.[0]?.text ?? '{}')
  }

  async function finished(id: string): Promise<QAReport> {
    for (let i = 0; i < 200; i++) {
      const response = await fetch(baseUrl + '/v1/checks/' + id)
      expect(response.status).toBe(200)
      const body = await response.json() as QAReport & { jobStatus: string }
      if (body.jobStatus === 'complete') return body
      expect(body.jobStatus).not.toBe('failed')
      await delay(100)
    }
    throw new Error('Verify fixture did not finish')
  }

  async function expectMcpParity(report: QAReport) {
    const retrieved = await callTool('get_report', { jobId: report.id })
    expect(retrieved.status).toBe(report.status)
    expect(retrieved.verdict).toEqual(report.verdict)
    expect(retrieved.assertions).toEqual(report.assertions)
    expect(retrieved.visibleSelectorCount).toEqual(report.visibleSelectorCount)
  }

  function expectCount(report: QAReport, count: number, submittedAt: number) {
    for (const viewport of VIEWPORT_NAMES) {
      const observation = report.visibleSelectorCount?.viewports[viewport]
      expect(observation).toMatchObject({
        count,
        measured: true,
        finalUrl: 'https://example.com/results?state=OPEN',
        finalUrlRedacted: true,
      })
      expect(Date.parse(observation?.observedAt ?? '')).toBeGreaterThanOrEqual(submittedAt)
      expect(Date.parse(observation?.observedAt ?? '')).toBeLessThanOrEqual(Date.now())
      expect(report.viewports[viewport]).not.toHaveProperty('visibleSelectorCount')
    }
  }

  it('reports two rendered cards with observed destination and time across all viewports', async () => {
    const submittedAt = Date.now()
    const checks: VerifyCheck[] = [countOf('.card'), { type: 'selectorVisible', selector: 'h1' }]
    const response = await submit(checks, 'selector-count-replay')
    expect(response.status).toBe(202)
    const { id } = await response.json()
    const report = await finished(id)
    expect(report.visibleSelectorCount?.selector).toBe('.card')
    expect(report.assertions).toMatchObject({ passed: 3, failed: 0, unavailable: 0 })
    expect(report.status).toBe(baseline.status)
    expect(report.verdict).toEqual(baseline.verdict)
    expectCount(report, 2, submittedAt)
    await expectMcpParity(report)
    const mcpJob = await callTool('verify_page', { url: targetUrl, assertions: checks })
    const mcpReport = await finished(mcpJob.id)
    expectCount(mcpReport, 2, submittedAt)
    expect(mcpReport.assertions).toEqual(report.assertions)
    const create = vi.spyOn(store, 'createJob')
    try {
      const same = await submit(checks, 'selector-count-replay')
      expect((await same.json()).id).toBe(id)
      expect((await finished(id)).visibleSelectorCount).toEqual(report.visibleSelectorCount)
      const changed = await submit([countOf('.different')], 'selector-count-replay')
      expect(changed.status).toBe(409)
      expect(create).not.toHaveBeenCalled()
    } finally {
      create.mockRestore()
    }
  })

  it('reports measured zero for a count-only MCP request', async () => {
    const submittedAt = Date.now()
    const { id } = await callTool('verify_page', { url: targetUrl, assertions: [countOf('.absent')] })
    expect(id).toBeTypeOf('string')
    const report = await finished(id)
    expect(report.assertions).toMatchObject({ passed: 0, failed: 0, unavailable: 0 })
    expect(report.status).toBe(baseline.status)
    expect(report.verdict).toEqual(baseline.verdict)
    expectCount(report, 0, submittedAt)
    await expectMcpParity(report)
  })

  it('waits for delayed content, keeps measured zero, and inherits readiness for Compare', async () => {
    const response = await submit([{ type: 'captureReady', selector: '#late-article' }, countOf('.absent')])
    expect(response.status).toBe(202)
    const report = await finished((await response.json()).id)
    expect(report.verdict).toEqual(baseline.verdict)
    expectCount(report, 0, 0)
    const compareResponse = await fetch(baseUrl + '/v1/compare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl, baselineJobId: report.id }),
    })
    expect(compareResponse.status).toBe(202)
    const compared = await finished((await compareResponse.json()).id)
    expect(compared.comparison?.evidenceComplete).toBe(true)
    for (const viewport of VIEWPORT_NAMES) {
      expect(baseline.viewports[viewport]?.captureReadiness).toBeUndefined()
      expect(report.viewports[viewport]?.captureReadiness).toBe('ready')
      expect(compared.viewports[viewport]?.captureReadiness).toBe('ready')
      expect(report.viewports[viewport]?.screenshotBytes).toBeGreaterThan(0)
    }
  })

  it('is inconclusive without required content and does not report an unmeasured count as zero', async () => {
    const response = await submit([
      { type: 'captureReady', selector: '#never' }, countOf('.absent'),
      { type: 'selectorVisible', selector: 'h1' },
    ])
    expect(response.status).toBe(202)
    const report = await finished((await response.json()).id)
    expect(report.status).toBe('INCONCLUSIVE')
    expect(report.assertions).toMatchObject({ unavailable: 3, failed: 0, passed: 0 })
    for (const viewport of VIEWPORT_NAMES) {
      expect(report.viewports[viewport]?.captureReadiness).toBe('not_ready')
      expect(report.viewports[viewport]?.screenshotBytes).toBe(0)
      expect(report.visibleSelectorCount?.viewports[viewport]).toMatchObject({ count: null, measured: false })
    }
    expect((await submit([
      { type: 'captureReady', selector: 'h1' },
      { type: 'captureReady', selector: 'main' },
    ])).status).toBe(422)
  })

  it('returns unavailable for invalid CSS and rejects duplicate count requests', async () => {
    const duplicates = [countOf('.a'), countOf('.b')]
    const create = vi.spyOn(store, 'createJob')
    try {
      const rejected = await submit(duplicates)
      expect(rejected.status).toBe(422)
      expect((await rejected.json()).detail).toContain('at most one visibleSelectorCount')
      const duplicateMcp = await callMcp('verify_page', { url: targetUrl, assertions: duplicates })
      expect(duplicateMcp).toMatchObject({ result: { isError: true } })
      expect(JSON.stringify(duplicateMcp)).toContain('at most one visibleSelectorCount')
      expect(create).not.toHaveBeenCalled()
    } finally {
      create.mockRestore()
    }
    const checks = [countOf('[')]
    const response = await submit(checks, 'count-only-replay')
    expect(response.status).toBe(202)
    const { id } = await response.json()
    const report = await finished(id)
    expect(report.assertions).toMatchObject({ passed: 0, failed: 0, unavailable: 0 })
    expect(report.status).toBe(baseline.status)
    expect(report.verdict).toEqual(baseline.verdict)
    await expectMcpParity(report)
    const replay = await submit(checks, 'count-only-replay')
    expect((await replay.json()).id).toBe(id)
    expect((await finished(id)).visibleSelectorCount).toEqual(report.visibleSelectorCount)
    for (const viewport of VIEWPORT_NAMES) {
      expect(report.visibleSelectorCount?.viewports[viewport]).toEqual({
        count: null, measured: false, finalUrl: null, observedAt: null, reason: 'invalid_selector',
      })
    }
  })
})
