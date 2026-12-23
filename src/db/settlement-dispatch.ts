import type { DatabaseSync } from 'node:sqlite'

export const NOT_DISPATCHED = 'settlement_not_dispatched'

export function permitDispatch(conn: DatabaseSync, id: string): boolean {
  // In WAL mode a NORMAL commit can be lost on power failure. Flush the
  // dispatch fence before an irreversible request can leave this process.
  const previous = conn.prepare('PRAGMA synchronous').get()?.['synchronous']
  if (typeof previous !== 'number' || ![0, 1, 2, 3].includes(previous)) return false
  conn.exec('PRAGMA synchronous = FULL')
  try {
    return conn.prepare(`UPDATE jobs SET settlement_note = NULL
      WHERE id = ? AND settlement_state = 'settling' AND settlement_note = ?`)
      .run(id, NOT_DISPATCHED).changes === 1
  } finally {
    conn.exec('PRAGMA synchronous = ' + previous)
  }
}

export function restoreUnsentClaim(conn: DatabaseSync, id: string, requireEvidence: boolean): boolean {
  return conn.prepare(`UPDATE jobs SET settlement_state = 'authorized'
    WHERE id = ? AND settlement_state = 'settling' AND (? = 0 OR settlement_note = ?)`)
    .run(id, Number(requireEvidence), NOT_DISPATCHED).changes === 1
}

export function undispatchedIds(conn: DatabaseSync, before: number): string[] {
  return conn.prepare("SELECT id FROM jobs WHERE settlement_state = 'settling' AND settlement_note = ? AND settlement_updated_at <= ?")
    .all(NOT_DISPATCHED, before).map((row) => String(row['id']))
}

export function payerCoolingDown(conn: DatabaseSync, payer: string, now: number): boolean {
  const result = conn.prepare(`SELECT MAX(settlement_updated_at) AS most_recent, COUNT(*) AS failures
    FROM jobs WHERE customer_id = ? AND settlement_state = 'released' AND status = 'failed'
      AND settlement_updated_at > ? AND (
        settlement_note = 'check_failed:' || error AND (
          error IN ('redirect_without_location', 'redirect_limit_exceeded', 'unsupported_content_type',
            'response_too_large', 'empty_response', 'capture_not_ready')
          OR error GLOB 'upstream_http_[45][0-9][0-9]'
        )
      )`).get(payer, now - 10 * 60_000)
  return Number(result?.['failures']) >= 3 && Number(result?.['most_recent']) > now - 60_000
}
