import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_PAYMENT_META_KEY } from '@x402/mcp'
import { JobStore } from '../src/db.js'
import { withPaymentHint } from '../src/discovery/descriptor.js'
import { servers, makeConfig, makeMockStore, startMcpServer } from './helpers/mcp-server.js'
import { startServer } from './helpers/info-server.js'

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

describe('agent descriptor at /', () => {
  it('stays JSON, keeps old keys, and adds the pay-per-use flow', async () => {
    const { port } = await startServer(makeConfig())
    const res = await fetch(`http://127.0.0.1:${port}/`)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('link')).toContain('rel="service-desc"')
    expect(res.headers.get('link')).toContain('server-card.json')
    const body = (await res.json()) as Record<string, any>
    expect(body.products.check.price).toBe('$0.08 USDC')
    expect(body.mcp).toBe('/mcp')
    expect(body.payment).toMatchObject({ protocol: 'x402', asset: 'USDC', accountRequired: false })
    expect(body.payment.howToStart).toHaveLength(4)
    expect(body.payment.howToStart[3]).toContain('nextAction')
    const names = body.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(['check_page', 'verify_page', 'compare_page', 'extract_page', 'web_release_gate', 'get_report'])
    expect(body.tools.find((t: { name: string }) => t.name === 'get_report').price).toBe('free')
  })

  it('serves an MCP server card with the tool prices', async () => {
    const { port } = await startServer(makeConfig({ EXTRACT_PRICE_USDC: '0.005' }))
    const res = await fetch(`http://127.0.0.1:${port}/.well-known/mcp/server-card.json`)
    expect(res.status).toBe(200)
    const card = (await res.json()) as Record<string, any>
    expect(card.remotes[0]).toEqual({ type: 'streamable-http', url: 'https://qa.honeygate.app/mcp' })
    expect(card.authentication.required).toBe(false)
    expect(card.description.length).toBeLessThanOrEqual(100)
    expect(card.$schema).toBeUndefined()
    expect(card.version).toBe('0.2.3')
    // The handshake announces the same identity as the card.
    const mcp = startMcpServer(makeConfig(), makeMockStore())
    const { port: mcpPort } = await mcp
    const init = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    })
    const info = ((await init.json()) as any).result.serverInfo
    expect(info).toMatchObject({ name: card.name, version: card.version })
    expect(card.tools.find((t: any) => t.name === 'extract_page')).toMatchObject({ priceUsdc: '0.005', paid: true })
    expect(card.tools.find((t: any) => t.name === 'get_report')).toMatchObject({ priceUsdc: '0', paid: false })
  })
})

describe('402 body hint', () => {
  it('adds howToPay to a 402 object body only', () => {
    expect(withPaymentHint({ error: 'Payment required' }, 402)).toMatchObject({
      error: 'Payment required',
      howToPay: { protocol: 'x402' },
    })
    expect(withPaymentHint({ error: 'bad' }, 400)).toEqual({ error: 'bad' })
    expect(withPaymentHint(['x'], 402)).toEqual(['x'])
    const done = { howToPay: 'keep' }
    expect(withPaymentHint(done, 402)).toBe(done)
  })
})

describe('MCP funnel counters', () => {
  async function rpc(port: number, message: unknown) {
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
    })
    await new Promise((r) => setTimeout(r, 30)) // counters are written after the response is sent
  }

  it('counts connect, list, unpaid call and payment attempt without reading anything else', async () => {
    const calls: unknown[][] = []
    const store = Object.assign(makeMockStore(), {
      recordGrowth: (...a: unknown[]) => void calls.push(a),
    })
    const { port } = await startMcpServer(makeConfig(), store)
    await rpc(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'secret-client', version: '1' } } })
    await rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await rpc(port, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check_page', arguments: { url: 'https://private.example' } } })
    await rpc(port, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'extract_page', arguments: { url: 'https://private.example' }, _meta: { [MCP_PAYMENT_META_KEY]: { junk: true } } } })
    await rpc(port, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_report', arguments: {} } })
    expect(calls.map((c) => [c[0], c[1], c[2]])).toEqual([
      ['discovery', 'mcp', 'mcp_initialize'],
      ['discovery', 'mcp', 'mcp_tools_list'],
      ['check', 'mcp', 'mcp_tool_call'],
      ['extract', 'mcp', 'mcp_payment_attempt'],
    ])
    expect(JSON.stringify(calls)).not.toContain('private')
  })

  it('adds nothing for a request the transport rejects', async () => {
    const calls: unknown[][] = []
    const store = Object.assign(makeMockStore(), { recordGrowth: (...a: unknown[]) => void calls.push(a) })
    const { port } = await startMcpServer(makeConfig(), store)
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }, // missing Accept: the transport refuses it
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toEqual([])
  })
})

describe('agent funnel summary', () => {
  it('reports stages and first paid callers from anonymous counters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vw-funnel-'))
    const store = new JobStore(join(dir, 'vw.db'))
    store.init()
    try {
      const now = Date.now()
      for (const [p, s, e] of [
        ['discovery', 'mcp', 'mcp_initialize'],
        ['discovery', 'mcp', 'mcp_tools_list'],
        ['check', 'mcp', 'mcp_tool_call'],
        ['check', 'unknown', 'unpaid_challenge'],
        ['check', 'mcp', 'mcp_payment_attempt'],
        ['check', 'monitor', 'unpaid_challenge'],
      ] as const)
        store.recordGrowth(p, s, e, 'production', now)
      store.recordGrowth('check', 'mcp', 'mcp_tool_call', 'test', now)
      const funnel = (store.demand.summary(now, []) as any).agentFunnel
      const count = (stage: string) => funnel.stages.find((x: any) => x.stage === stage).events
      expect(funnel.available).toBe(true)
      expect(count('mcp_connect')).toBe(1)
      expect(count('first_call_unpaid')).toBe(2)
      expect(count('payment_attempt')).toBe(1)
      expect(count('paid_job_accepted')).toBe(0)
      expect(funnel.payers).toEqual({ firstPaidCallsInWindow: 0, repeatPayers: 0, distinctPayers: 0 })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts a rejected signed call once and ignores controlled jobs when counting payers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vw-funnel-'))
    const store = new JobStore(join(dir, 'vw.db'))
    store.init()
    try {
      const now = Date.now()
      // One signed request rejected with 402 produces all three of these HTTP events.
      for (const e of ['payment_header_attempt', 'unpaid_challenge', 'payment_rejected_response'] as const)
        store.recordGrowth('check', 'unknown', e, 'production', now)
      const db = (store as any).conn
      const add = (job: string, customer: string) =>
        db.prepare("INSERT INTO demand_jobs (job_id,product,customer_id,session,source,at,evaluation) VALUES (?,?,?,?,?,?,0)").run(job, 'check', customer, null, 'unknown', now)
      add('real-1', 'c1')
      add('controlled-1', 'c2')
      add('controlled-2', 'c1')
      const funnel = (store.demand.summary(now, ['controlled-1', 'controlled-2']) as any).agentFunnel
      const count = (stage: string) => funnel.stages.find((x: any) => x.stage === stage).events
      expect(count('first_call_unpaid')).toBe(0)
      expect(funnel.stages.find((x: any) => x.stage === 'first_call_unpaid').bySource).toEqual({})
      expect(count('payment_attempt')).toBe(1)
      expect(funnel.payers).toEqual({ firstPaidCallsInWindow: 1, repeatPayers: 0, distinctPayers: 1 })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
