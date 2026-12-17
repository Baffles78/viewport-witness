import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { observeLayout, evaluateNoHorizontalOverflow } from '../src/worker/layout.js'

describe('layout document extent', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    [375, 435, true],
    [435, 375, true],
    [375, 375, false],
  ])('measures body %i and root %i widths', async (bodyWidth, rootWidth, overflow) => {
    vi.stubGlobal('window', { innerWidth: 375 })
    vi.stubGlobal('document', {
      body: { scrollWidth: bodyWidth },
      documentElement: { scrollWidth: rootWidth },
      querySelectorAll: () => [],
    })
    const page = { evaluate: async (callback: () => unknown) => callback() } as unknown as Page
    const result = await observeLayout(page)
    expect(result.layoutObservation).toBe('measured')
    expect(result.overflowDetected).toBe(overflow)
    expect(evaluateNoHorizontalOverflow(result).passed).toBe(!overflow)
  })
})

describe('layout observation failures', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('isolates concurrent layout deadlines and clears the winning timeout', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { innerWidth: 375 })
    vi.stubGlobal('document', {
      body: { scrollWidth: 375 },
      documentElement: { scrollWidth: 375 },
      querySelectorAll: () => [],
    })
    const fastPage = {
      evaluate: async (callback: () => unknown) => callback(),
    } as unknown as Page
    const slowPage = { evaluate: () => new Promise<never>(() => {}) } as unknown as Page
    const fast = observeLayout(fastPage, 50)
    const slow = observeLayout(slowPage, 10)
    await vi.advanceTimersByTimeAsync(11)
    const [fastResult, slowResult] = await Promise.all([fast, slow])
    expect(fastResult.layoutObservation).toBe('measured')
    expect(slowResult.layoutObservation).toBe('unavailable')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('labels evaluation exceptions unavailable', async () => {
    const page = { evaluate: async () => { throw new Error('page closed') } } as unknown as Page
    expect(await observeLayout(page, 20)).toEqual({
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutObservation: 'unavailable',
    })
  })

  it('labels evaluation timeouts unavailable', async () => {
    const page = { evaluate: () => new Promise<never>(() => {}) } as unknown as Page
    expect(await observeLayout(page, 10)).toEqual({
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutObservation: 'unavailable',
    })
  })
})

describe('noHorizontalOverflow assertion', () => {
  it('does not pass or fail when layout evidence is unavailable', () => {
    expect(evaluateNoHorizontalOverflow({
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutObservation: 'unavailable',
    })).toEqual({
      assertion: { type: 'noHorizontalOverflow' },
      passed: false,
      measured: false,
      detail: 'Horizontal overflow could not be measured.',
    })
  })

  it('passes only after a clean measurement', () => {
    const result = evaluateNoHorizontalOverflow({
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutObservation: 'measured',
    })
    expect(result.passed).toBe(true)
    expect(result.measured).toBe(true)
  })

  it('fails when overflow is observed', () => {
    const result = evaluateNoHorizontalOverflow({
      overflowDetected: true,
      offscreenElements: 1,
      layoutLocatorHints: ['div:nth-of-type(1)'],
      layoutObservation: 'measured',
    })
    expect(result.passed).toBe(false)
    expect(result.measured).toBe(true)
  })
})
