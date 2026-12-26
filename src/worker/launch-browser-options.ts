import { chromium, type Browser, type LaunchOptions } from 'playwright'

export interface LaunchBrowserOptions {
  wrapper?: string | undefined
}

/**
 * `required` refuses to start Chromium without its sandbox. `auto` (the default)
 * starts sandboxed and, only where the host forbids the sandbox, falls back with
 * a loud warning so the service keeps working until the container allows it.
 */
export type BrowserSandboxMode = 'auto' | 'required'

// No-network wrapper path for the owner-report (Launch Check) browser only.
function ownerWrapper(options: LaunchBrowserOptions): string | undefined {
  // Production's immutable image provides the default without changing the
  // managed slots' shared environment. Playwright rejects a missing wrapper.
  return options.wrapper?.trim()
    || (process.platform === 'linux' ? '/usr/local/bin/vw-launch-no-network' : undefined)
}

/**
 * Every browser gets an explicit, minimal environment. Playwright otherwise
 * hands Chromium the whole server environment, which holds payment and
 * hashing secrets.
 */
export function browserLaunchOptions(owner: LaunchBrowserOptions | null, sandbox: boolean): LaunchOptions {
  const wrapper = owner ? ownerWrapper(owner) : undefined
  return {
    ...(wrapper ? { executablePath: wrapper } : {}),
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      ...(owner ? { VW_LAUNCH_CHROMIUM: chromium.executablePath() } : {}),
    },
    headless: true,
    timeout: 15_000,
    chromiumSandbox: sandbox,
    args: [
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      // WebRTC traffic would bypass the per-request URL policy and caps.
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  }
}

export function isSandboxFailure(error: unknown): boolean {
  return /sandbox/i.test((error as Error)?.message ?? '')
}

type Launch = (options: LaunchOptions) => Promise<Browser>

// Browsers started by the auto fallback, without the Chromium sandbox.
const unsandboxed = new WeakSet<Browser>()

/** Whether this worker browser runs with the Chromium sandbox. */
export function isSandboxed(browser: Browser): boolean {
  return !unsandboxed.has(browser)
}

/** Start Chromium with its sandbox; see BrowserSandboxMode for the fallback. */
export async function launchWorkerBrowser(
  owner: LaunchBrowserOptions | null,
  mode: BrowserSandboxMode,
  launch: Launch = (options) => chromium.launch(options),
): Promise<Browser> {
  try {
    return await launch(browserLaunchOptions(owner, true))
  } catch (error) {
    if (mode === 'required' || !isSandboxFailure(error)) throw error
    console.warn('[worker] SECURITY: Chromium sandbox unavailable on this host; running the browser '
      + 'without it. Allow user namespaces (deploy/chromium-seccomp.json) and set BROWSER_SANDBOX=required.')
    const browser = await launch(browserLaunchOptions(owner, false))
    unsandboxed.add(browser)
    return browser
  }
}
