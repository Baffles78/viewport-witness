import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { LaunchStripeConfig } from './stripe.js'

const liveOrigin = 'https://qa.honeygate.app'
const credentialFile = z.object({
  LAUNCH_CHECK_ORIGIN: z.literal(liveOrigin),
  LAUNCH_CHECK_STRIPE_KEY: z.string().regex(/^rk_live_[A-Za-z0-9]{8,}$/),
  LAUNCH_CHECK_STRIPE_SIGNING_SECRET: z.string().regex(/^whsec_[A-Za-z0-9]{8,}$/),
  LAUNCH_CHECK_STRIPE_SINGLE_PRICE: z.string().regex(/^price_[A-Za-z0-9]+$/),
  LAUNCH_CHECK_STRIPE_PACK_PRICE: z.string().regex(/^price_[A-Za-z0-9]+$/),
}).strict()

export const liveControlDir = (dataDir: string): string => path.resolve(dataDir, 'launch-check-control')

function trustedFile(dir: string, name: string): string | null {
  try {
    const parent = lstatSync(dir)
    if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o777) !== 0o750) return null
    const fd = openSync(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const file = fstatSync(fd)
      if (!file.isFile() || file.uid !== 0 || (file.mode & 0o777) !== 0o640 || file.size > 4096)
        return null
      return readFileSync(fd, 'utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

export function readLiveStripeConfig(dir: string): LaunchStripeConfig | null {
  const raw = trustedFile(dir, 'stripe.json')
  if (!raw) return null
  try {
    const config = credentialFile.parse(JSON.parse(raw))
    const { LAUNCH_CHECK_STRIPE_SINGLE_PRICE: single, LAUNCH_CHECK_STRIPE_PACK_PRICE: pack } = config
    if (single !== pack) return {
      livemode: true, origin: config.LAUNCH_CHECK_ORIGIN, secret: config.LAUNCH_CHECK_STRIPE_KEY,
      signingSecret: config.LAUNCH_CHECK_STRIPE_SIGNING_SECRET, prices: { single, pack },
    }
  } catch { /* Credentials are unavailable. Keep the card lane closed. */ }
  return null
}

export function liveSalesOpen(dir: string): boolean {
  return trustedFile(dir, 'sales-enabled')?.trim() === 'true'
}
