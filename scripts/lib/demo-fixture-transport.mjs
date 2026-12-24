/** Test-only: substitute synthetic HTML only after the worker validates the public target. */
export function installDemoFixtureTransport(browser, readHtml) {
  // The worker routes at context level; older callers routed the page.
  const wrapRoute = (owner) => {
    if (typeof owner.route !== 'function') return owner
    const register = owner.route.bind(owner)
    owner.route = async (pattern, handler) =>
      register(pattern, (route) =>
        handler(
          new Proxy(route, {
            get(target, key) {
              if (key === 'continue')
                return async () => {
                  if (new URL(route.request().url()).origin !== 'https://example.com')
                    throw new Error('Fixture attempted an unexpected network target')
                  await route.fulfill({
                    status: 200,
                    contentType: 'text/html',
                    body: await readHtml(),
                  })
                }
              const value = Reflect.get(target, key)
              return typeof value === 'function' ? value.bind(target) : value
            },
          }),
        ),
      )
    return owner
  }
  const newContext = browser.newContext.bind(browser)
  browser.newContext = async (...args) => {
    const context = wrapRoute(await newContext(...args)),
      newPage = context.newPage.bind(context)
    context.newPage = async () => wrapRoute(await newPage())
    return context
  }
}
