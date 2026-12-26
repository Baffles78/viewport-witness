import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installDemoFixtureTransport } from './demo-fixture-transport.mjs'
async function fixture(url) {
  let registered,
    fulfilled,
    continued = false,
    read = 0
  const original = {
    request: () => ({ url: () => url }),
    continue() {
      continued = true
    },
    fulfill(value) {
      fulfilled = value
    },
    abort() {
      return this === original
    },
  }
  const page = {
    route: async (_pattern, handler) => {
      registered = handler
    },
  }
  const browser = { newContext: async () => ({ newPage: async () => page }) }
  installDemoFixtureTransport(browser, async () => {
    read++
    return '<main>fixture</main>'
  })
  const context = await browser.newContext(),
    wrapped = await context.newPage()
  return {
    async run() {
      await wrapped.route('**/*', (route) => route.continue())
      await registered(original)
      return { fulfilled, continued, read }
    },
    async abort() {
      await wrapped.route('**/*', (route) => assert.equal(route.abort(), true))
      await registered(original)
    },
  }
}
test('supplies local fixture after the existing handler continues, without network continuation', async () => {
  const r = await (await fixture('https://example.com/')).run()
  assert.equal(r.fulfilled.body, '<main>fixture</main>')
  assert.equal(r.continued, false)
  assert.equal(r.read, 1)
})
test('rejects lookalike origins instead of substituting HTML for an unexpected target', async () => {
  await assert.rejects(
    (await fixture('https://example.com.evil.invalid/')).run(),
    /unexpected network target/,
  )
})
test('preserves abort binding so the production policy can still reject requests', async () => {
  await (await fixture('https://example.com/')).abort()
})
test('substitutes the fixture for context-level routes too', async () => {
  let registered, fulfilled
  const context = {
    route: async (_pattern, handler) => {
      registered = handler
    },
    newPage: async () => ({}),
  }
  const browser = { newContext: async () => context }
  installDemoFixtureTransport(browser, async () => '<main>ctx</main>')
  const wrapped = await browser.newContext()
  await wrapped.route('**/*', (route) => route.continue())
  await registered({
    request: () => ({ url: () => 'https://example.com/' }),
    continue() {
      throw new Error('network continuation')
    },
    fulfill(value) {
      fulfilled = value
    },
  })
  assert.equal(fulfilled.body, '<main>ctx</main>')
})
