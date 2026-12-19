// Opt-in only. Run with Node and an existing Playwright install. --soak extends sampling.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const started = performance.now()
const require = createRequire(import.meta.url)
const pw = process.env.MEMORY_PLAYWRIGHT || 'playwright'
const { chromium } = require(pw)
const root = fileURLToPath(new URL('../', import.meta.url))
const digest = (data) => createHash('sha256').update(data).digest('hex')
const read = (name) => readFileSync(root + name)
const origin = 'http://127.0.0.1'
const routes = new Map()
const html = (path, body) => routes.set(path, { contentType: 'text/html; charset=utf-8', body })
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

// Compare four successive equal windows. Require repeated increases beyond
// typical within-window scatter. One spike or one step to a plateau cannot fail.
function analyze(xs, heap = false) {
  const size = xs.length / 4
  const windows = Array.from({ length: 4 }, (_, i) => xs.slice(i * size, (i + 1) * size))
  const levels = windows.map(median)
  const scatter = median(windows.flatMap((w, i) => w.map((x) => Math.abs(x - levels[i]))))
  const rising = levels.slice(1).every((x, i) => x - levels[i] > scatter)
  // Heap includes Playwright and JIT caches. Report stair steps too, but require
  // a typical cycle increment above its measured jitter for heap-only failures.
  // Use five-cycle blocks in the soak so periodic retention is visible
  // even when most individual cycles add nothing.
  const width = size / 3
  const blocks = Array.from({ length: 12 }, (_, i) => median(xs.slice(i * width, (i + 1) * width)))
  const steps = blocks.slice(1).map((x, i) => x - blocks[i])
  const increment = median(steps)
  const jitter = median(steps.map((d) => Math.abs(d - increment)))
  return {
    levels,
    scatter,
    width,
    increment,
    jitter,
    rising,
    growing:
      rising &&
      (!heap ||
        (increment > jitter &&
          median(steps.slice(0, 5)) > jitter &&
          median(steps.slice(-5)) > jitter)),
  }
}
assert(analyze(Array.from({ length: 12 }, (_, i) => i)).growing)
assert(!analyze([1, 1, 1, 1, 1, 99, 1, 1, 1, 1, 1, 1]).growing)
assert(!analyze([1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2]).growing)

assert(
  analyze(
    Array.from({ length: 60 }, (_, i) => Math.floor(i / 5)),
    true,
  ).growing,
)

const control = process.argv.includes('--control')
const browser = await chromium.launch()
const errors = []
const samples = []
const openReports = []
const warmup = 6
const count = process.argv.includes('--soak') ? 60 : 12
try {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  })
  context.setDefaultTimeout(6000)
  context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)))
  await context.routeWebSocket('**/*', (socket) => {
    errors.push('Unexpected socket')
    return socket.close()
  })
  await context.route('**/*', (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const resource = routes.get(url.pathname)
    if (url.origin === origin && req.method() === 'GET' && resource)
      return route.fulfill(typeof resource === 'function' ? resource() : resource)
    if (req.resourceType() !== 'image') errors.push('Blocked ' + url.pathname)
    return route.abort()
  })
  const page = await context.newPage()
  html('/agents', read('agents.html'))
  const prefix = '/samples/example/'
  html(prefix, read('samples/example/index.html'))
  for (const name of ['phonePortrait.png', 'phoneLandscape.png', 'desktop.png'])
    routes.set(prefix + name, { contentType: 'image/png', body: read('samples/example/' + name) })
  await page.goto(origin + '/agents')
  const link = page.getByRole('link', { name: 'Inspect free sample report' })
  async function cycle() {
    const [report] = await Promise.all([
      context.waitForEvent('page'),
      link.click({ modifiers: ['ControlOrMeta'] }),
    ])
    try {
      await report.getByRole('heading', { name: 'See what a deployment check returns' }).waitFor()
      assert.equal(report.url(), origin + prefix)
      const images = report.locator('figure img')
      assert.equal(await images.count(), 3)
      for (const img of await images.all()) {
        await img.scrollIntoViewIfNeeded()
        await img.evaluate((el) => el.decode())
      }
      const session = await context.newCDPSession(report)
      openReports.push(await sample(session))
      await session.detach()
    } finally {
      // The negative test deliberately leaves one report per three cycles open.
      if (!control || samples.length % 3 !== 0) await report.close()
    }
    await link.waitFor()
  }
  const sessions = await Promise.all(context.pages().map((p) => context.newCDPSession(p)))
  async function sample(session) {
    await session.send('HeapProfiler.collectGarbage')
    const { nodes, jsEventListeners, documents } = await session.send('Memory.getDOMCounters')
    const { usedSize } = await session.send('Runtime.getHeapUsage')
    return { nodes, listeners: jsEventListeners, documents, heapBytes: usedSize }
  }
  for (let i = 0; i < warmup + count; i++) {
    await cycle()
    if (control)
      await page.evaluate(() => {
        const retained = document.createElement('span')
        const payload = new Array(16384).fill(performance.now())
        retained.addEventListener('probe', () => payload.length)
        document.body.append(retained)
      })
    const row = { pages: context.pages().length }
    for (const [index, session] of sessions.entries()) {
      for (const [name, value] of Object.entries(await sample(session)))
        row[index + '.' + name] = value
    }
    samples.push(row)
    assert.deepEqual(errors, [])
  }
  const results = Object.fromEntries(
    Object.keys(samples[0]).map((key) => [
      key,
      analyze(
        samples.slice(warmup).map((row) => row[key]),
        key.endsWith('.heapBytes'),
      ),
    ]),
  )
  const failures = Object.keys(results).filter((key) => results[key].growing)
  const watch = Object.keys(results).filter((key) => results[key].rising && !results[key].growing)
  console.log(JSON.stringify({ results, failures, watch, control }))
  if (control)
    for (const key of ['pages', '0.nodes', '0.listeners', '0.heapBytes'])
      assert(failures.includes(key), key)
  if (failures.length) process.exitCode = 1
} finally {
  const chromiumVersion = browser.version()
  await browser.close()
  console.log(
    JSON.stringify({
      chromiumVersion,
      playwright: require(pw + '/package.json').version,
      script: digest(readFileSync(new URL(import.meta.url))),
      elapsedMs: Math.round(performance.now() - started),
      warmup,
      count,
      samples,
      openReports,
      errors,
      control,
    }),
  )
}
