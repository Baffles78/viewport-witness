import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { runReleaseCheck } from '../src/release-check.js'
import { comparisonOffer } from '../src/comparison-offer.js'
import type { QAReport } from '../src/types.js'
import {
  makeManifest,
  makeCheckpoint,
  noValidation,
  challengeResponse,
  jsonResponse,
  terminalReport,
} from './helpers/release-check-fixtures.js'

describe('comparison through the existing durable release runner', () => {
  it('previews compare body without a wallet, and binds accepted results/recovery to the baseline', async () => {
    const baseline = randomUUID(),
      id = randomUUID(),
      journey = randomUUID()
    const manifest = makeManifest({ maxBudgetUsdc: '0.12', baselineJobIds: [baseline.toUpperCase()] })
    const quote = () => challengeResponse('https://qa.honeygate.app/v1/compare', '120000')
    const preview = vi.fn(async (url, init) => {
      expect(url).toBe('https://qa.honeygate.app/v1/compare')
      expect(JSON.parse(init.body)).toEqual({ url: manifest.pages[0], baselineJobId: baseline })
      return quote()
    })
    const adapter = vi.fn()
    const result = await runReleaseCheck(manifest, {
      fetchFn: preview,
      adapter,
      validateTarget: noValidation,
    })
    expect(result.dryRun).toBe(true)
    expect(result.quotedAtomic).toBe('120000')
    expect(adapter).not.toHaveBeenCalled()
    const checkpoint = makeCheckpoint()
    const report = {
      ...terminalReport(id, manifest.pages[0]!),
      kind: 'compare',
      comparison: { baselineJobId: baseline, evidenceComplete: true },
    }
    const pay = vi.fn(async (input) => {
      expect(checkpoint.get()?.pages[0]?.state).toBe('payment-attempted')
      expect(JSON.parse(input.request.body)).toEqual({
        url: manifest.pages[0],
        baselineJobId: baseline,
      })
      expect(new Headers(input.request.headers).get('x-viewportwitness-quickstart-run')).toBe(
        journey,
      )
      expect(input.maximumAtomic).toBe('120000')
      return jsonResponse({ id }, 202)
    })
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(quote())
      .mockImplementation(async () => jsonResponse(report))
    const paid = await runReleaseCheck(manifest, {
      execute: true,
      fetchFn,
      adapter: pay,
      checkpoint,
      usage: { runId: journey },
      validateTarget: noValidation,
      pollIntervalMs: 0,
    })
    expect(paid.pages[0]).toMatchObject({ terminal: true, decision: 'PASS' })
    await runReleaseCheck(manifest, {
      execute: true,
      fetchFn: async () => jsonResponse(report),
      adapter: pay,
      checkpoint,
      validateTarget: noValidation,
      pollIntervalMs: 0,
    })
    expect(pay).toHaveBeenCalledTimes(1)
    await expect(
      runReleaseCheck(
        { ...manifest, baselineJobIds: [randomUUID()] },
        { execute: true, fetchFn, adapter: pay, checkpoint, validateTarget: noValidation },
      ),
    ).rejects.toThrow('Checkpoint')
  })
  it('fails closed for unknown attempts, wrong baseline results, expired/rejected baseline quotes and insufficient ceiling', async () => {
    const baseline = randomUUID(),
      manifest = makeManifest({ maxBudgetUsdc: '0.12', baselineJobIds: [baseline] })
    const checkpoint = makeCheckpoint(),
      adapter = vi.fn(async () => {
        throw Error('interrupted')
      })
    const fetchFn = async () => challengeResponse('https://qa.honeygate.app/v1/compare', '120000')
    await expect(
      runReleaseCheck(manifest, {
        execute: true,
        adapter,
        checkpoint,
        fetchFn,
        validateTarget: noValidation,
      }),
    ).rejects.toThrow('interrupted')
    await expect(
      runReleaseCheck(manifest, {
        execute: true,
        adapter,
        checkpoint,
        fetchFn,
        validateTarget: noValidation,
      }),
    ).rejects.toThrow()
    expect(adapter).toHaveBeenCalledTimes(1)
    await expect(
      runReleaseCheck(
        { ...manifest, maxBudgetUsdc: '0.08' },
        { adapter, fetchFn, validateTarget: noValidation },
      ),
    ).rejects.toThrow('budget')
    await expect(
      runReleaseCheck(manifest, {
        adapter,
        fetchFn: async () => jsonResponse({ error: 'baseline_unavailable' }, 400),
        validateTarget: noValidation,
      }),
    ).rejects.toThrow()
    const id = randomUUID()
    const wrong = await runReleaseCheck(manifest, {
      execute: true,
      testMode: true,
      serviceUrl: 'http://127.0.0.1:3000',
      checkpoint: makeCheckpoint(),
      fetchFn: vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ id }, 202))
        .mockResolvedValue(
          jsonResponse({
            ...terminalReport(id, manifest.pages[0]!),
            kind: 'compare',
            comparison: { baselineJobId: randomUUID() },
          }),
        ),
      validateTarget: noValidation,
      pollAttempts: 1,
    })
    expect(wrong.pages[0]?.terminal).toBe(false)
    for (const ids of [[], ['bad'], [baseline, baseline]])
      await expect(
        runReleaseCheck({ ...manifest, baselineJobIds: ids }, { validateTarget: noValidation }),
      ).rejects.toThrow('baseline')
  })
  it('only offers an eligible unexpired complete baseline; generated command contains no target data or execution authority', () => {
    const report = terminalReport(
      randomUUID(),
      'https://example.com/?secret=$(evil)',
    ) as unknown as QAReport
    const offer = comparisonOffer(report, '0.12')!
    expect(offer).toMatchObject({
      baselineJobId: report.id,
      priceUsdc: '0.12',
      spendingApproved: false,
      requiresFreshSpendingApproval: true,
    })
    expect(offer.previewCommand).toContain('--baseline-job-id ' + report.id)
    expect(offer.previewCommand).not.toMatch(/secret|evil|--execute|wallet/)
    expect(
      comparisonOffer({ ...report, expiresAt: new Date(0).toISOString() }, '0.12'),
    ).toBeUndefined()
    expect(comparisonOffer({ ...report, kind: 'compare' }, '0.12')).toBeUndefined()
    expect(comparisonOffer({ ...report, viewports: {} }, '0.12')).toBeUndefined()
    expect(comparisonOffer({ ...report, id: 'shell;command' }, '0.12')).toBeUndefined()
  })
})
