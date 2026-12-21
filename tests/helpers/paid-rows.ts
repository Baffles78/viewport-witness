/** Store-level fixtures for paid job rows in each settlement state. */
import type { JobStore } from '../../src/db.js'

type AdmitParams = Parameters<JobStore['admitPaymentAttempt']>[0]

/** Admit a verified (not yet settled) payment with a synthetic signed payment. */
export function admitTestPayment(
  store: JobStore,
  params: Omit<AdmitParams, 'payload' | 'requirements' | 'settleDeadline'> & Partial<AdmitParams>,
) {
  return store.admitPaymentAttempt({
    payload: { x402Version: 2, payload: { signature: 'synthetic' } },
    requirements: { scheme: 'exact', network: params.network, amount: '80000' },
    settleDeadline: Date.now() + 285_000,
    ...params,
  })
}

/** Drive an authorized row through a completed check to a dispatched settle. */
export function startSettlement(store: JobStore, id: string): void {
  store.updateJobStatus(id, 'running', { startedAt: Date.now() })
  if (!store.settlement.holdCompletedCheck(id, `/nonexistent/${id}/report.json`)) throw new Error('hold failed')
  if (!store.settlement.beginSettlement(id)) throw new Error('begin failed')
}

/** A completed check whose settle outcome is unproven. */
export function makeUnknown(store: JobStore, id: string, note = 'timeout'): void {
  startSettlement(store, id)
  store.markSettlementUnknown(id, note)
}
