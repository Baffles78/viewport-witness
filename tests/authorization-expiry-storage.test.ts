import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { JobStore } from '../src/db.js'
import { admitVerifiedPayment } from '../src/payment/admission.js'

it('migrates legacy jobs and records only the verified expiry for new authorizations', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'vw-expiry-'))
  const file = path.join(directory, 'jobs.db')
  let store = new JobStore(file)
  store.init()
  const customerTimestamp = Math.floor(Date.now() / 1000) + 300
  try {
    store.createJob({ id: 'legacy', url: 'https://example.com', idempotencyKey: null, expiresAt: Date.now() + 86_400_000 })
    store.close()
    const previous = new DatabaseSync(file)
    previous.exec('ALTER TABLE jobs DROP COLUMN authorization_expires_at')
    previous.close()

    store = new JobStore(file)
    store.init()
    expect(store.getJob('legacy')?.authorizationExpiresAt).toBeNull()
    const payload = {
      payload: { authorization: {
        validBefore: String(customerTimestamp), from: 'fixture-address-not-for-storage', nonce: 'fixture-nonce-not-for-storage',
      }, signature: 'fixture-signature-not-for-storage' },
    } as unknown as PaymentPayload
    const requirements = { scheme: 'exact', network: 'eip155:8453', maxTimeoutSeconds: 60 } as PaymentRequirements
    expect(admitVerifiedPayment(store, {
      jobId: 'fresh', paymentId: 'synthetic-payment-id', expiresAt: Date.now() + 86_400_000,
      intent: { kind: 'check', url: 'https://example.com' },
    }, payload, requirements, { unresolvedLimit: 20, solanaSettleWindowMs: 45_000 })).toEqual({ admitted: true })
    store.close()

    store = new JobStore(file)
    store.init()
    const row = store.getJob('fresh')!
    expect(row.authorizationExpiresAt).toBe(customerTimestamp * 1000)
    expect(row.settleDeadline).toBeLessThan(row.authorizationExpiresAt!)
    expect(JSON.stringify(row)).not.toMatch(/fixture-(address|nonce|signature)-not-for-storage/)
  } finally {
    store.close()
    rmSync(directory, { force: true, recursive: true })
  }
})
