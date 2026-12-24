import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import type { Browser, LaunchOptions } from 'playwright'
import { browserLaunchOptions, isSandboxed, launchWorkerBrowser } from '../src/worker/launch-browser-options.js'

const SECRETS = {
  CDP_API_KEY_ID: 'cdp-id', CDP_API_KEY_SECRET: 'cdp-secret', CUSTOMER_HASH_SECRET: 'hash',
  LAUNCH_CHECK_STRIPE_KEY: 'sk', LAUNCH_CHECK_STRIPE_SIGNING_SECRET: 'whsec',
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('browser launch isolation', () => {
  it('gives the paid browser only PATH and LANG, never server secrets', () => {
    for (const [key, value] of Object.entries(SECRETS)) vi.stubEnv(key, value)
    const options = browserLaunchOptions(null, true)
    expect(Object.keys(options.env ?? {}).sort()).toEqual(['LANG', 'PATH'])
    expect(JSON.stringify(options)).not.toMatch(/cdp-secret|hash|whsec|"sk"/)
    expect(options.executablePath).toBeUndefined()
  })

  it('keeps the owner browser wrapper and its minimal environment', () => {
    vi.stubEnv('CDP_API_KEY_SECRET', 'cdp-secret')
    const options = browserLaunchOptions({ wrapper: '/opt/wrapper' }, true)
    expect(options.executablePath).toBe('/opt/wrapper')
    expect(Object.keys(options.env ?? {}).sort()).toEqual(['LANG', 'PATH', 'VW_LAUNCH_CHROMIUM'])
  })

  it('turns the Chromium sandbox on and never passes --no-sandbox', () => {
    const options = browserLaunchOptions(null, true)
    expect(options.chromiumSandbox).toBe(true)
    expect(options.args?.join(' ')).not.toMatch(/no-sandbox|disable-setuid-sandbox/)
    expect(options.args).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
  })

  it('launches sandboxed when the host allows it', async () => {
    const launch = vi.fn(async (_options: LaunchOptions) => ({}) as Browser)
    expect(isSandboxed(await launchWorkerBrowser(null, 'required', launch))).toBe(true)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch.mock.calls[0]![0].chromiumSandbox).toBe(true)
  })

  it('refuses to start unsandboxed in required mode', async () => {
    const launch = vi.fn(async () => { throw new Error('Chromium sandboxing failed!') })
    await expect(launchWorkerBrowser(null, 'required', launch)).rejects.toThrow('sandboxing failed')
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('falls back with a SECURITY warning in auto mode only for sandbox failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const launch = vi.fn(async (options: LaunchOptions) => {
      if (options.chromiumSandbox) throw new Error('No usable sandbox!')
      return {} as Browser
    })
    const fallback = await launchWorkerBrowser(null, 'auto', launch)
    expect(isSandboxed(fallback)).toBe(false)
    expect(launch.mock.calls.map(([options]) => options.chromiumSandbox)).toEqual([true, false])
    expect(launch.mock.calls[1]![0].env).toEqual(launch.mock.calls[0]![0].env)
    expect(warn.mock.calls[0]?.[0]).toMatch(/SECURITY: Chromium sandbox unavailable/)

    const broken = vi.fn(async () => { throw new Error('Executable does not exist') })
    await expect(launchWorkerBrowser(null, 'auto', broken)).rejects.toThrow('Executable')
    expect(broken).toHaveBeenCalledTimes(1)
  })
})

describe('container seccomp profile', () => {
  const profile = JSON.parse(readFileSync('deploy/chromium-seccomp.json', 'utf8')) as {
    defaultAction: string
    syscalls: Array<{ names: string[]; action: string; args?: unknown[]; includes?: unknown }>
  }
  const unconditional = new Set(profile.syscalls
    .filter((rule) => rule.action === 'SCMP_ACT_ALLOW' && !rule.args?.length
      && (!rule.includes || Object.keys(rule.includes).length === 0))
    .flatMap((rule) => rule.names))

  it('denies by default and adds only what the Chromium sandbox needs', () => {
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO')
    for (const name of ['chroot', 'clone', 'unshare']) expect(unconditional.has(name)).toBe(true)
    for (const name of ['setns', 'mount', 'bpf', 'ptrace', 'pivot_root', 'kexec_load', 'init_module'])
      expect(unconditional.has(name)).toBe(false)
  })

  it('is used by the Compose deployment, which requires the sandbox', () => {
    const compose = readFileSync('deploy/docker-compose.vps.yml', 'utf8')
    expect(compose).toContain('seccomp=/opt/viewport-witness/deploy/chromium-seccomp.json')
    expect(compose).toContain('BROWSER_SANDBOX: required')
  })
})
