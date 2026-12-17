import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { observeInteraction } from '../src/worker/interaction.js'
import { observeLayout, evaluateNoHorizontalOverflow } from '../src/worker/layout.js'

describe('interaction observations in Chromium', () => {
  let browser: Browser
  let page: Page

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage()
  })

  afterAll(async () => {
    await browser?.close()
  })

  const cases = [
    ['disabled button', '<button disabled>Disabled</button>', 1, 0],
    ['disabled fieldset control', '<fieldset disabled><input></fieldset>', 1, 0],
    ['inert ancestor', '<div inert><button>Inert</button></div>', 1, 0],
    ['hidden control', '<button hidden>Hidden</button>', 0, 0],
    ['negative tab index', '<button tabindex="-1">Skipped</button>', 1, 0],
    ['aria disabled button', '<button aria-disabled="true">Unavailable</button>', 1, 0],
    ['enabled button', '<button>Enabled</button>', 1, 1],
    ['native link', '<a href="/next">Next</a>', 1, 1],
    ['custom tab stop', '<div tabindex="0">Focusable</div>', 0, 1],
    ['button with tab index counted once', '<button tabindex="0">Once</button>', 1, 1],
    ['role button without tab stop', '<div role="button">No tab stop</div>', 1, 0],
  ] as const

  for (const [name, html, visible, focusable] of cases) {
    it(name, async () => {
      await page.setContent('<!doctype html><html><body>' + html + '</body></html>')
      const result = await observeInteraction(page)
      expect(result.visible).toBe(visible)
      expect(result.focusable).toBe(focusable)
      expect(result.anyFocusable).toBe(focusable > 0)
    })
  }

  it('does not claim an enabled button can be activated', async () => {
    await page.setContent('<button id="target">Enabled</button>')
    const result = await observeInteraction(page)
    expect(result.anyFocusable).toBe(true)
    expect(await page.evaluate(() => document.activeElement?.id)).not.toBe('target')
  })
  it('records measured overflow and offscreen elements', async () => {
    await page.setContent('<!doctype html><html><body><div style="position:absolute;left:2000px;width:100px;height:20px">Offscreen</div></body></html>')
    const result = await observeLayout(page)
    expect(result.layoutObservation).toBe('measured')
    expect(result.offscreenElements).toBeGreaterThan(0)
  })

  it('records in-flow horizontal overflow', async () => {
    await page.setContent('<!doctype html><html><body style="margin:0"><div style="width:2000px;height:20px">Wide</div></body></html>')
    const result = await observeLayout(page)
    expect(result.layoutObservation).toBe('measured')
    expect(result.overflowDetected).toBe(true)
  })

  it.each([320, 390, 768])('does not flag an intentional nested scroller at %i px', async (width) => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width, height: 812 })
      await page.setContent('<!doctype html><html><body style="margin:0"><main><h1>Terms</h1><pre tabindex="0" style="max-width:100%;overflow-x:auto"><code>' + 'wide content '.repeat(80) + '</code></pre></main></body></html>')
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.overflowDetected).toBe(false)
      expect(result.offscreenElements).toBe(0)
      expect(result.layoutLocatorHints).toEqual([])
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it.each([320, 390, 768])('reports hidden clipping at %i px', async (width) => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width, height: 812 })
      await page.setContent('<!doctype html><html><body style="margin:0"><main><h1>Example</h1><div style="width:240px;overflow:hidden"><button style="width:320px">Clipped action</button></div></main></body></html>')
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.overflowDetected).toBe(false)
      expect(result.offscreenElements).toBe(0)
      expect(result.layoutDetails?.clippedElements).toBeGreaterThan(0)
      expect(result.layoutLocatorHints.length).toBeGreaterThan(0)
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('does not report aria-hidden or wholly off-canvas clipped content', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent('<!doctype html><html><body style="margin:0"><div style="width:120px;height:30px;overflow:hidden"><span aria-hidden="true" style="display:block;width:300px">Decorative clipped text</span><span style="position:relative;left:1000px;display:block;width:80px">Closed drawer content</span></div></body></html>')
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBe(0)
      expect(result.offscreenElements).toBe(0)
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('keeps fixed controls outside an ordinary overflow clip visible to offscreen checks', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent(
        '<!doctype html><html><body style="margin:0"><div style="width:240px;height:80px;overflow:hidden"><button style="position:fixed;left:500px;top:0;width:100px;height:30px">Fixed control</button></div></body></html>',
      )
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBe(0)
      expect(result.offscreenElements).toBeGreaterThan(0)
      expect(result.layoutLocatorHints).not.toEqual([])
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('honors clipping when a transformed overflow ancestor contains a fixed control', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent(
        '<!doctype html><html><body style="margin:0"><div style="width:240px;height:80px;overflow:hidden;transform:translateZ(0)"><button style="position:fixed;left:500px;top:0;width:100px;height:30px">Contained fixed control</button></div></body></html>',
      )
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBe(0)
      expect(result.offscreenElements).toBe(0)
      expect(result.layoutLocatorHints).toEqual([])
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('does not let an intervening overflow box clip an absolute child of a fixed containing block', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent(
        '<!doctype html><html><body style="margin:0"><div style="position:fixed;left:0;top:0;width:240px;height:80px"><div style="width:240px;height:80px;overflow:hidden"><button style="position:absolute;left:500px;top:0;width:100px;height:30px">Absolute control</button></div></div></body></html>',
      )
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBe(0)
      expect(result.offscreenElements).toBeGreaterThan(0)
      expect(result.layoutLocatorHints).not.toEqual([])
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('checks keyboard access once per nested scroller during layout scanning', async () => {
    await page.setContent(
      '<!doctype html><html><body style="margin:0"><div id="scroller" style="width:240px;height:80px;overflow-x:auto"><div style="width:1000px">' +
        '<button tabindex="-1">item</button>'.repeat(100) +
        '<button>last</button></div></div>',
    )
    const scroller = page.locator('#scroller')
    await scroller.evaluate((node) => {
      const element = node as HTMLElement
      const query = element.querySelectorAll.bind(element)
      element.querySelectorAll = (selector: string) => {
        element.dataset.queries = String(Number(element.dataset.queries ?? 0) + 1)
        return query(selector)
      }
    })
    const result = await observeLayout(page)
    expect(result.layoutDetails?.legalNestedScrollers).toHaveLength(1)
    expect(await scroller.getAttribute('data-queries')).toBe('1')
  })

  it('honors an overflow clip above a transformed fixed containing block', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent(
        '<!doctype html><html><body style="margin:0"><div style="width:240px;height:80px;overflow:hidden"><div style="width:200px;height:40px;transform:translateZ(0)"><button style="position:fixed;left:180px;top:0;width:100px;height:30px">Nested fixed control</button></div></div></body></html>',
      )
      const visibleTagAtClippedArea = await page.evaluate(
        () => document.elementFromPoint(250, 10)?.tagName ?? null,
      )
      expect(visibleTagAtClippedArea).not.toBe('BUTTON')
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBeGreaterThan(0)
      expect(result.offscreenElements).toBe(0)
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('does not treat will-change opacity as a fixed containing block', async () => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width: 375, height: 812 })
      await page.setContent(
        '<!doctype html><html><body style="margin:0"><div style="width:240px;height:80px;overflow:hidden;will-change:opacity"><button style="position:fixed;left:500px;top:0;width:100px;height:30px">Fixed control</button></div></body></html>',
      )
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.layoutDetails?.clippedElements).toBe(0)
      expect(result.offscreenElements).toBeGreaterThan(0)
      expect(result.layoutLocatorHints).not.toEqual([])
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it.each([320, 390, 768])('keeps a real page-wide overflow finding at %i px', async (width) => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width, height: 812 })
      await page.setContent('<!doctype html><html><body style="margin:0"><main style="width:calc(100vw + 24px);height:20px">Small page overflow</main></body></html>')
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.overflowDetected).toBe(true)
      expect(evaluateNoHorizontalOverflow(result).passed).toBe(false)
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it.each([
    [375, 812],
    [812, 375],
    [1440, 900],
  ])('records root-only overflow at %i x %i', async (width, height) => {
    const originalViewport = page.viewportSize()!
    try {
      await page.setViewportSize({ width, height })
      await page.setContent('<!doctype html><html><head><style>html{min-width:calc(100vw + 60px)}body{width:100vw;margin:0}</style></head><body><main>Root overflow</main></body></html>')
      const dimensions = await page.evaluate(() => ({
        body: document.body.scrollWidth,
        root: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      }))
      expect(dimensions.body).toBe(dimensions.viewport)
      expect(dimensions.root).toBe(dimensions.viewport + 60)
      const result = await observeLayout(page)
      expect(result.layoutObservation).toBe('measured')
      expect(result.offscreenElements).toBe(0)
      expect(result.overflowDetected).toBe(true)
      expect(evaluateNoHorizontalOverflow(result).passed).toBe(false)
    } finally {
      await page.setViewportSize(originalViewport)
    }
  })

  it('records a measured clean layout', async () => {
    await page.setContent('<!doctype html><html><body><main>In view</main></body></html>')
    const result = await observeLayout(page)
    expect(result).toEqual({
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutDetails: {
        clippedElements: 0,
        uncontainedOffscreenElements: 0,
        legalNestedScrollers: [],
      },
      layoutObservation: 'measured',
    })
  })

})
