/** Test-only: substitute synthetic HTML only after the worker validates the public target. */
export function installDemoFixtureTransport(browser, readHtml) {
  const newContext = browser.newContext.bind(browser)
  browser.newContext = async (...args) => {
    const context = await newContext(...args),
      newPage = context.newPage.bind(context)
    context.newPage = async () => {
      const page = await newPage(),
        register = page.route.bind(page)
      page.route = async (pattern, handler) =>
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
      return page
    }
    return context
  }
}
