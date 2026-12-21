/**
 * A completed check that reached no conclusion is not charged ("middle": a
 * definite answer is charged, an undetermined result is free; owner decision,
 * Dec 21, 2026). Which reports those are is decided by the guard
 * (payment/charge-class.ts), not here.
 *
 * The payment authorization is released exactly like a failed check's: it is
 * never settled and the signed payment is dropped. Unlike a failed check, the
 * report exists, so it is delivered free. The row moves authorized -> waived
 * in one compare-and-set, the same one-way door beginSettlement uses, so a
 * waived job can never also be charged and a charged job can never be waived.
 */

import type { DatabaseSync } from 'node:sqlite'

/** Reason stored on the row: the check ran but reached no conclusion. */
export const CHECK_INCONCLUSIVE = 'check_inconclusive'

/**
 * authorized -> waived for a finished (held) check. The idempotency key stays
 * bound, so a retry recovers this same job and its free report. Like a settle,
 * a late resolution gets a fresh retention period. `reportDigest` must be the
 * digest persisted when the check was held (the SHA-256 of the report the
 * waiver was decided on); delivery serves only those bytes. Returns whether this call
 * made the change.
 */
export function waiveFinishedCheck(conn: DatabaseSync, id: string, reportDigest: string, now = Date.now()): boolean {
  const result = conn
    .prepare(
      `UPDATE jobs SET settlement_state = 'waived', settlement_note = ?, settlement_updated_at = ?,
         expires_at = MAX(expires_at, ? + (expires_at - created_at)), status = 'complete'
       WHERE id = ? AND settlement_state = 'authorized' AND status = 'payment_pending' AND report_path IS NOT NULL
         AND report_digest = ?`,
    )
    .run(CHECK_INCONCLUSIVE, now, now, id, reportDigest)
  return Number(result.changes) === 1
}
