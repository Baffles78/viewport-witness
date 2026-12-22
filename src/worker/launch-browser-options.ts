import { chromium, type LaunchOptions } from 'playwright'

export interface LaunchBrowserOptions {
  wrapper?: string | undefined
}

export function launchBrowserOptions(options: LaunchBrowserOptions): LaunchOptions {
  if (process.platform === 'linux' && !options.wrapper)
    throw new Error('launch_check_requires_linux_socket_wrapper')
  return {
    ...(options.wrapper ? { executablePath: options.wrapper } : {}),
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      VW_LAUNCH_CHROMIUM: chromium.executablePath(),
    },
  }
}
