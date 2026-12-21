/**
 * A completed check whose verdict is INCONCLUSIVE is not charged ("middle":
 * PASS and FAIL are charged, INCONCLUSIVE is free; owner decision, Dec 21, 2026).
 *
 * The payment authorization is released exactly like a failed check's: it is
 * never settled and the signed payment is dropped. Unlike a failed check, the
 * report exists, so it is delivered free. The row moves authorized -> waived
 * in one compare-and-set, the same one-way door beginSettlement uses, so a
 * waived job can never also be charged and a charged job can never be waived.
 */

import type { DatabaseSync } from 'node:sqlite'

/** Reason stored on the row: the check ran, its verdict was INCONCLUSIVE. */
export const CHECK_INCONCLUSIVE = 'check_inconclusive'

/**
 * The waiver is decided on one digest-verified report, and that digest is kept
 * with it (`check_inconclusive:<sha256>` in settlement_note), so delivery can
 * only ever serve the very bytes the buyer was waived for.
 */
export function waivedReportDigest(job: { settlementState?: string | null | undefined; settlementNote?: string | null | undefined }): string | undefined {
  if (job.settlementState !== 'waived') return undefined
  const digest = (job.settlementNote ?? '').slice(CHECK_INCONCLUSIVE.length + 1)
  return /^[0-9a-f]{64}$/.test(digest) ? digest : ''
}

/**
 * authorized -> waived for a finished (held) check. The idempotency key stays
 * bound, so a retry recovers this same job and its free report. Like a settle,
 * a late resolution gets a fresh retention period. `reportDigest` is the SHA-256
 * of the verified report the waiver was decided on. Returns whether this call
 * made the change.
 */
export function waiveFinishedCheck(conn: DatabaseSync, id: string, reportDigest: string, now = Date.now()): boolean {
  const result = conn
    .prepare(
      `UPDATE jobs SET settlement_state = 'waived', settlement_note = ?, settlement_updated_at = ?,
         expires_at = MAX(expires_at, ? + (expires_at - created_at)), status = 'complete'
       WHERE id = ? AND settlement_state = 'authorized' AND status = 'payment_pending' AND report_path IS NOT NULL`,
    )
    .run(`${CHECK_INCONCLUSIVE}:${reportDigest}`, now, now, id)
  return Number(result.changes) === 1
}
