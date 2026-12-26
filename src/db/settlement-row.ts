import type { JobRecord } from '../types.js'

/** The settlement columns of a jobs row, as read from SQLite. */
export interface SettlementRow {
  settlement_state?: string | null
  settlement_network?: string | null
  settlement_tx?: string | null
  settlement_note?: string | null
  payment_proof?: string | null
  settle_deadline?: number | null
  authorization_expires_at?: number | null
  report_digest?: string | null
}

export function settlementRecordFields(row: SettlementRow): Pick<
  JobRecord, 'settlementState' | 'settlementNetwork' | 'settlementTx' | 'settlementNote' | 'paymentProof' | 'settleDeadline' | 'authorizationExpiresAt' | 'reportDigest'
> {
  return {
    settlementState: (row.settlement_state ?? null) as JobRecord['settlementState'],
    settlementNetwork: row.settlement_network ?? null,
    settlementTx: row.settlement_tx ?? null,
    settlementNote: row.settlement_note ?? null,
    paymentProof: row.payment_proof ?? null,
    settleDeadline: row.settle_deadline ?? null,
    authorizationExpiresAt: row.authorization_expires_at ?? null,
    reportDigest: row.report_digest ?? null,
  }
}
