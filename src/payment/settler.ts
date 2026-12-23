/**
 * The facilitator client that settles completed paid checks. Test mode, or a
 * paid mode without credentials or mainnet approval, gets no settler: paid
 * work stays authorized (never charged, never delivered) until it can settle
 * or its authorization lapses and is released.
 */

import type { Config } from '../config.js'
import type { JobStore } from '../db.js'
import { createCdpFacilitatorClient } from '../cdp/facilitator.js'
import { createJobSettlement, type JobSettlement, type Settler } from './settlement.js'

export function createSettler(cfg: Config): Settler | null {
  if (cfg.PAYMENT_MODE === 'test') return null
  if (cfg.PAYMENT_MODE === 'production' && !cfg.ENABLE_MAINNET_PAYMENTS) return null
  if (!cfg.CDP_API_KEY_ID || !cfg.CDP_API_KEY_SECRET) return null
  const credentials = {
    apiKeyId: cfg.CDP_API_KEY_ID,
    apiKeySecret: cfg.CDP_API_KEY_SECRET,
    ...(cfg.FACILITATOR_URL ? { baseUrl: cfg.FACILITATOR_URL } : {}),
  }
  // One client per settle, so its send guard checks this job's deadline.
  return {
    tracksDispatch: true,
    settle: async (payload, requirements, guard) => {
      const verified = await createCdpFacilitatorClient(credentials).verify(payload, requirements)
      if (!verified.isValid) throw new Error('settlement_authorization_no_longer_verified')
      return createCdpFacilitatorClient({ ...credentials, ...(guard ? { beforeSend: () => guard.beforeSend() } : {}) })
        .settle(payload, requirements)
    },
  }
}

export function createConfiguredSettlement(store: JobStore, cfg: Config): JobSettlement {
  return createJobSettlement(store, createSettler(cfg), {
    screenshotsDir: cfg.SCREENSHOTS_DIR,
    // A running check may still finish after its deadline (a late undetermined report is free): wait out its timeout.
    runningGraceMs: cfg.WORKER_TIMEOUT_MS + 60_000,
    ...(cfg.PAYMENT_SETTLE_TIMEOUT_MS ? { timeoutMs: cfg.PAYMENT_SETTLE_TIMEOUT_MS } : {}),
  })
}
