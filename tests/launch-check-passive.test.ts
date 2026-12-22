import { describe, expect, it } from 'vitest'
import { LaunchRateLimit } from '../src/launch-check/rate-limit.js'
import { launchTarget, ownershipName, ownershipToken } from '../src/launch-check/ownership.js'
import { bundleSignals, checkOwnedBundles } from '../src/launch-check/bundles.js'
import { launchHome, launchTerms } from '../src/launch-check/views.js'

describe('Launch Check public-page boundaries', () => {
  it('rejects unsafe inputs and binds a fresh TXT value to the normalized hostname', () => {
    for (const input of ['http://example.com', 'https://localhost', 'https://127.0.0.1',
      'https://10.0.0.5', 'https://[::1]', 'https://example.com:8443', 'https://u:p@example.com'])
      expect(launchTarget(input)).toBeNull()
    const url = launchTarget('https://EXAMPLE.COM./path#section')!
    expect(url.href).toBe('https://example.com/path')
    expect(ownershipName(url.href)).toBe('_viewport-witness.example.com')
    expect(ownershipToken()).not.toBe(ownershipToken())
  })

  it('bounds each key and the total count until the next time window', () => {
    const limiter = new LaunchRateLimit()
    expect(limiter.take('ip', 1, 0)).toBe(true)
    expect(limiter.take('ip', 1, 0)).toBe(false)
    for (let index = 0; index < 4095; index++) expect(limiter.take(String(index), 1, 0)).toBe(true)
    expect(limiter.take('additional', 1, 0)).toBe(false)
    expect(limiter.take('additional', 1, 600_000)).toBe(true)
  })

  it('does not start or complete bundle analysis after shutdown', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(checkOwnedBundles(new URL('https://example.com/'), controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('returns only redacted bundle categories and escapes page error text', () => {
    const fake = ['sk', 'live', 'X'.repeat(23)].join('_')
    expect(bundleSignals(fake)).toEqual(['Stripe secret'])
    expect(bundleSignals('public config')).toEqual([])
    expect(launchHome(undefined, undefined, '<img src=x>')).not.toContain('<img src=x>')
    expect(launchTerms()).toContain('passive pre-launch check')
  })
})
