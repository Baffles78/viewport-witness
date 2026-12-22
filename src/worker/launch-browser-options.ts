import { chromium, type LaunchOptions } from 'playwright'

export interface LaunchBrowserOptions {
  wrapper?: string | undefined
}

export function launchBrowserOptions(options: LaunchBrowserOptions): LaunchOptions {
  // Production's immutable image provides the default without changing the
  // managed slots' shared environment. Playwright rejects a missing wrapper.
  const wrapper = options.wrapper?.trim()
    || (process.platform === 'linux' ? '/usr/local/bin/vw-launch-no-network' : undefined)
  return {
    ...(wrapper ? { executablePath: wrapper } : {}),
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      VW_LAUNCH_CHROMIUM: chromium.executablePath(),
    },
  }
}
