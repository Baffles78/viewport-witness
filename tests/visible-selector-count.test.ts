import type { Page } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { observeVisibleSelectorCount, summarizeVisibleSelectorCount } from '../src/worker/visible-selector-count.js'

const target = 'https://example.com/tasks?state=OPEN'
const request = { type: 'visibleSelectorCount', selector: '.task-card', publicQueryKeys: ['state'] } as const
const check = { ...request, publicQueryKeys: [...request.publicQueryKeys] }

describe('visible selector count result boundaries', () => {
  it.each([
    'https://example.com/generated-path?state=OPEN',
    'https://other.example/tasks?state=OPEN',
  ])('keeps only the actual origin for undisclosed destinations: %s', async (url) => {
    const page = { url: () => url, evaluate: async () => ({ count: 2, url }) } as unknown as Page
    const result = await observeVisibleSelectorCount(page, target, check)
    expect(result).toMatchObject({
      measured: true, count: 2, finalUrl: new URL('/', url).href, finalUrlRedacted: true,
    })
  })

  it('returns unavailable if the page navigates during measurement', async () => {
    const url = vi.fn().mockReturnValueOnce(target).mockReturnValue('https://example.com/different')
    const page = { url, evaluate: async () => ({ count: 0, url: target }) } as unknown as Page
    expect(await observeVisibleSelectorCount(page, target, check)).toMatchObject({
      measured: false, count: null, finalUrl: null, observedAt: null, reason: 'navigation_changed',
    })
  })

  it('returns unavailable when evaluation exceeds its deadline', async () => {
    vi.useFakeTimers()
    try {
      const page = { url: () => target, evaluate: () => new Promise(() => {}) } as unknown as Page
      const result = observeVisibleSelectorCount(page, target, check)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await result).toMatchObject({ measured: false, count: null, reason: 'timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports unavailable for each missing viewport of a requested observation', () => {
    const report = summarizeVisibleSelectorCount([check], {})
    expect(report?.selector).toBe('.task-card')
    expect(Object.keys(report?.viewports ?? {})).toEqual(['phonePortrait', 'phoneLandscape', 'desktop'])
    expect(Object.values(report?.viewports ?? {})).toEqual(Array.from({ length: 3 }, () => ({
      measured: false, count: null, finalUrl: null, observedAt: null, reason: 'page_unavailable',
    })))
  })
})
