/**
 * Charge on success: settlement charges only for the exact report the check
 * wrote. A stored report changed afterwards, even one that still parses and
 * serializes, is released unpaid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JobStore } from '../src/db.js'
import { createJobSettlement } from '../src/payment/settlement.js'
import { admitTestPayment } from './helpers/paid-rows.js'
import { makeReport } from './helpers/qa-report-fixtures.js'

const NET = 'eip155:8453'
let dir: string
let store: JobStore
let n = 0
const admit = (over: Partial<Parameters<typeof admitTestPayment>[1]> = {}) => {
  const jobId = `bbbbbbbb-0000-4000-8000-${(++n).toString().padStart(12, '0')}`
  const result = admitTestPayment(store, {
    id: jobId, url: 'https://example.com', kind: 'check', request: {}, paymentId: `pid_${jobId}`,
    customerId: 'payer-a', network: NET, expiresAt: Date.now() + 86_400_000, unresolvedLimit: 100, ...over,
  })
  return { jobId, result }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vw-integrity-'))
  store = new JobStore(path.join(dir, 'vw.db'))
  store.init()
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('reports that still serialize after damage', () => {
  const settleAfterDamage = async (kind: 'check' | 'extract', damage: (body: string) => string, damageBeforeHold = false) => {
    const { jobId } = admit({ kind })
    const report = kind === 'extract'
      ? { id: jobId, kind, status: 'PASS', markdown: 'body', expiresAt: new Date(Date.now() + 1e6).toISOString() }
      : makeReport({ id: jobId })
    mkdirSync(path.join(dir, jobId), { recursive: true })
    const file = path.join(dir, jobId, 'report.json')
    const text = JSON.stringify(report)
    writeFileSync(file, damageBeforeHold ? damage(text) : text)
    const { finishCheck } = await import('../src/payment/settlement.js')
    store.updateJobStatus(jobId, 'running', { startedAt: Date.now() })
    const settle = vi.fn(async () => ({ success: true, transaction: '0x' + jobId.replace(/-/g, '').padEnd(64, 'f').slice(0, 64), network: NET }))
    const settlement = createJobSettlement(store, { settle })
    // Hold without settling, damage the file, then let the sweep reach it.
    await finishCheck(store, null, store.getJob(jobId)!, file, text)
    if (!damageBeforeHold) writeFileSync(file, damage(readFileSync(file, 'utf8')))
    await settlement.sweep()
    return { settle, job: store.getJob(jobId)! }
  }

  it.each([
    ['check', (b: string) => b.replace('"viewports"', '"Viewports"')],
    ['check', (b: string) => JSON.stringify({ id: JSON.parse(b).id, kind: 'check' })],
    ['extract', (b: string) => b.replace('"markdown"', '"Markdown"')],
    ['extract', (b: string) => JSON.stringify({ id: JSON.parse(b).id, kind: 'extract' })],
  ] as const)('releases a %s report whose stored file changed', async (kind, damage) => {
    const { settle, job } = await settleAfterDamage(kind, damage)
    expect(settle).not.toHaveBeenCalled()
    expect(job).toMatchObject({ settlementState: 'released', error: 'report_unreadable' })
  })

  it('releases a report damaged after it was written but before it was held', async () => {
    const { settle, job } = await settleAfterDamage('check', (b) => b.replace('"viewports"', '"Viewports"'), true)
    expect(settle).not.toHaveBeenCalled()
    expect(job).toMatchObject({ settlementState: 'released', error: 'report_unreadable' })
  })

  it('still charges for the untouched report', async () => {
    const { settle, job } = await settleAfterDamage('check', (b) => b)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(job).toMatchObject({ settlementState: 'settled', status: 'complete' })
  })
})
