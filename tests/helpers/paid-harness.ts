/**
 * Real Express routes, real x402 packages and a real SQLite JobStore for
 * paid-path tests. The facilitator must be mocked by the test file with
 * ./paid-facilitator.ts before this module is imported.
 */
import { expect, vi } from 'vitest'
import express from 'express'
import http from 'node:http'
import path from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { JobStore } from '../../src/db.js'
import type { Config } from '../../src/config.js'
import type { WorkerRunner } from '../../src/worker/runner.js'
import { createPaymentMiddleware } from '../../src/payment/index.js'
import { createChecksRouter } from '../../src/api/routes/checks.js'
import { createProductsRouter } from '../../src/api/routes/products.js'
import { createWebProductsRouter } from '../../src/api/routes/web-products.js'
import { createMcpRouter } from '../../src/mcp.js'
import { createConfiguredSettlement } from '../../src/payment/settler.js'
import { finishCheck, type JobSettlement } from '../../src/payment/settlement.js'
import { makeReport } from './qa-report-fixtures.js'

export const PAY_TO = '0xe5fa9502bd9f32a0fc90f2c809296b4835c2c400'
export const SOLANA_PAY_TO = 'EcgBX5ydNsGfJDrmW2qzNtJenDud8sNGSZBtt3XH2WJk'

export function makeCfg(screenshotsDir: string, limit = 20): Config {
  return {
    PAYMENT_MODE: 'production',
    ENABLE_MAINNET_PAYMENTS: true,
    ENABLE_SOLANA_PAYMENTS: true,
    CDP_API_KEY_ID: 'synthetic-id',
    CDP_API_KEY_SECRET: 'synthetic-secret',
    CUSTOMER_HASH_SECRET: '0123456789abcdef0123456789abcdef',
    PAY_TO,
    SOLANA_TEST_PAY_TO: 'AwnqYWr32DUJvk4XKxfUSpVVYcoUuMFNp8XoBShm5qSS',
    SOLANA_REVENUE_PAY_TO: SOLANA_PAY_TO,
    PRICE_USDC: '0.08',
    VERIFY_PRICE_USDC: '0.10',
    COMPARE_PRICE_USDC: '0.12',
    EXTRACT_PRICE_USDC: '0.005',
    SECURITY_PRICE_USDC: '0.05',
    RETENTION_DAYS: 7,
    SCREENSHOTS_DIR: screenshotsDir,
    PAYMENT_UNRESOLVED_LIMIT: limit,
  } as Config
}

export function makeRunner() {
  const enqueued: string[] = []
  let healthy = true
  let failEnqueue = false
  const runner = {
    isHealthy: () => healthy,
    enqueue: vi.fn(async (id: string) => {
      if (failEnqueue) throw new Error('Worker is shutting down')
      enqueued.push(id)
    }),
  } as unknown as WorkerRunner
  return {
    runner,
    enqueued,
    setHealthy: (v: boolean) => { healthy = v },
    setFailEnqueue: (v: boolean) => { failEnqueue = v },
  }
}

export async function serve(store: JobStore, cfg: Config, runner: WorkerRunner, servers: http.Server[]) {
  const admission = {
    store,
    unresolvedLimit: cfg.PAYMENT_UNRESOLVED_LIMIT ?? 20,
    ...(cfg.PAYMENT_UNRESOLVED_PER_PAYER ? { payerUnresolvedLimit: cfg.PAYMENT_UNRESOLVED_PER_PAYER } : {}),
    retentionDays: 7,
  }
  type Route = 'POST /v1/checks' | 'POST /v1/verify' | 'POST /v1/compare' | 'POST /v1/extract' | 'POST /v1/security-gate'
  const pm = (route: Route, price: string) =>
    createPaymentMiddleware({
      payTo: PAY_TO, solanaPayTo: SOLANA_PAY_TO, enableSolana: true, priceUsdc: price,
      mode: 'production', enableMainnet: true, cdpApiKeyId: 'synthetic-id', cdpApiKeySecret: 'synthetic-secret',
      customerHashSecret: cfg.CUSTOMER_HASH_SECRET, route, admission,
    })
  const app = express()
  app.set('trust proxy', false)
  app.use(express.json())
  app.use(createMcpRouter(store, runner, cfg))
  app.use(createProductsRouter(store, runner, cfg, pm('POST /v1/verify', '0.10'), pm('POST /v1/compare', '0.12')))
  app.use(createWebProductsRouter(store, runner, cfg, pm('POST /v1/extract', '0.005'), pm('POST /v1/security-gate', '0.05')))
  app.use(createChecksRouter(store, runner, cfg, pm('POST /v1/checks', '0.08')))
  const server = http.createServer(app)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    settlement: createConfiguredSettlement(store, cfg),
  }
}

export interface Accept {
  scheme: string; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds: number
  extra?: Record<string, unknown>
}
export type Required = { accepts: Accept[]; resource: { url: string } }

export async function challenge(base: string, route = '/v1/checks', body: unknown = { url: 'https://example.com' }) {
  const res = await fetch(`${base}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  expect(res.status).toBe(402)
  const header = res.headers.get('payment-required')
  expect(header).toBeTruthy()
  return JSON.parse(Buffer.from(header as string, 'base64').toString('utf8')) as Required
}

let nonceCounter = 0
export function evmPayment(
  required: Required,
  nonce?: string,
  from = '0x1111111111111111111111111111111111111111',
  validBefore = '9999999999',
): string {
  const accepted = required.accepts.find((a) => a.network.startsWith('eip155:')) as Accept
  const n = nonce ?? `0x${(++nonceCounter).toString(16).padStart(64, '0')}`
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: {
      authorization: { from, to: accepted.payTo, value: accepted.amount, validAfter: '0', validBefore, nonce: n },
      signature: `0x${'a'.repeat(130)}`,
    },
  })).toString('base64')
}

export async function paid(
  base: string,
  header: string,
  opts: { route?: string; body?: unknown; key?: string } = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(`${base}${opts.route ?? '/v1/checks'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'payment-signature': header,
      ...(opts.key ? { 'idempotency-key': opts.key } : {}),
    },
    body: JSON.stringify(opts.body ?? { url: 'https://example.com' }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers }
}

export async function poll(base: string, id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/v1/checks/${id}`)
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

export async function mcpCall(base: string, name: string, args: Record<string, unknown>, payment?: unknown) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args, ...(payment ? { _meta: { 'x402/payment': payment } } : {}) },
    }),
  })
  const text = await res.text()
  const json = JSON.parse(text.startsWith('{') ? text : text.split('\ndata: ')[1] ?? '{}') as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean; structuredContent?: unknown }
  }
  const content = json.result?.content?.[0]?.text ?? '{}'
  let body: Record<string, unknown>
  try { body = JSON.parse(content) as Record<string, unknown> } catch { body = { text: content } }
  return { isError: json.result?.isError, body, raw: json.result }
}

export async function mcpRequirements(base: string): Promise<Required> {
  const r = await mcpCall(base, 'check_page', { url: 'https://example.com' })
  expect(r.isError).toBe(true)
  const required = (r.raw as { structuredContent?: Partial<Required> }).structuredContent ?? (r.body as Partial<Required>)
  const accepts = required.accepts as Accept[]
  expect(accepts.length).toBeGreaterThan(0)
  return { accepts, resource: required.resource ?? { url: 'mcp://tool/check_page' } }
}

export function mcpPayment(required: Required): unknown {
  return JSON.parse(Buffer.from(evmPayment(required), 'base64').toString('utf8')) as unknown
}

/** Stand-in for the worker: run the job's check to an outcome, then settle or release it. */
export async function runCheck(
  store: JobStore,
  settlement: JobSettlement,
  screenshotsDir: string,
  id: string,
  outcome: 'complete' | 'failed' = 'complete',
): Promise<boolean> {
  store.updateJobStatus(id, 'running', { startedAt: Date.now() })
  if (outcome === 'failed') {
    store.updateJobStatus(id, 'failed', { completedAt: Date.now(), error: 'browser_crashed' })
    await settlement.settleFinishedJob(id)
    return false
  }
  const dir = path.join(screenshotsDir, id)
  mkdirSync(dir, { recursive: true })
  const reportPath = path.join(dir, 'report.json')
  const job = store.getJob(id)!
  const report = job.kind === 'extract' || job.kind === 'security'
    ? { id, kind: job.kind, status: 'PASS', markdown: 'paid report body' }
    : makeReport({ id, kind: job.kind, url: 'https://example.com/paid-report-body' } as never)
  const text = JSON.stringify(report)
  writeFileSync(reportPath, text)
  return finishCheck(store, settlement, store.getJob(id)!, reportPath, text)
}
