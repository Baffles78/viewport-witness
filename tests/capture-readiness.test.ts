import { describe, expect, it } from 'vitest'
import type { JobRecord } from '../src/types.js'
import { captureReadinessFor } from '../src/worker/capture-readiness.js'

const marker = { type: 'captureReady', selector: 'main' } as const
const job = { kind: 'compare', baselineJobId: 'baseline', request: {} } as JobRecord
const baseline = {
  kind: 'verify',
  status: 'complete',
  reportPath: 'report.json',
  expiresAt: Date.now() + 60_000,
  request: { assertions: [marker] },
} as JobRecord

describe('capture readiness baseline handoff', () => {
  it('inherits the exact opt-in requirement and leaves ordinary baselines unchanged', () => {
    expect(captureReadinessFor({ getJob: () => baseline }, job)).toEqual(marker)
    expect(captureReadinessFor({ getJob: () => ({ ...baseline, request: {} }) }, job)).toBeUndefined()
  })

  it('does not run an ungated comparison if the baseline disappeared or expired in the queue', () => {
    expect(() => captureReadinessFor({ getJob: () => null }, job)).toThrow('baseline_unavailable')
    expect(() => captureReadinessFor({
      getJob: () => ({ ...baseline, expiresAt: Date.now() - 1 }),
    }, job)).toThrow('baseline_unavailable')
  })
})
