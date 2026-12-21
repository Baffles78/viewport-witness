/**
 * Durable settlement records that outlive job retention:
 * - settlement_receipts: one transaction pays for one job, for good.
 * - payment_identities: every admitted payment id, so a released (uncharged)
 *   payment can never be admitted and charged later.
 */

import type { DatabaseSync } from 'node:sqlite'

/** EVM hashes are case-insensitive hex; Solana signatures are case-sensitive base58. */
export function canonicalTransaction(network: string, transaction: string): string {
  const tx = transaction.trim().slice(0, 200)
  return network.startsWith('eip155:') ? tx.toLowerCase() : tx
}

export function transactionOwner(conn: DatabaseSync, canonicalTx: string): string | null {
  const row = conn
    .prepare('SELECT job_id FROM settlement_receipts WHERE transaction_id = ?')
    .get(canonicalTx) as { job_id: string } | undefined
  return row?.job_id ?? null
}

/** Create the tables and backfill them from existing rows (first job wins a shared receipt). */
export function migrateSettlementTables(conn: DatabaseSync): void {
  conn.exec(`CREATE TABLE IF NOT EXISTS settlement_receipts (
    transaction_id TEXT PRIMARY KEY, network TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL)`)
  // Backfill in JS so legacy rows are canonicalized exactly like new ones.
  // Rows are never changed here: legacy settled reports were already
  // delivered under upfront settlement, so a shared transaction is only
  // reported for the operator (see docs/PAID-ADMISSION-RECOVERY.md).
  const legacy = conn
    .prepare('SELECT id, settlement_network, settlement_tx, settlement_updated_at, created_at FROM jobs WHERE settlement_tx IS NOT NULL ORDER BY created_at ASC')
    .all() as Array<{ id: string; settlement_network: string | null; settlement_tx: string; settlement_updated_at: number | null; created_at: number }>
  const insert = conn.prepare(
    'INSERT OR IGNORE INTO settlement_receipts (transaction_id, network, job_id, recorded_at) VALUES (?, ?, ?, ?)',
  )
  const conflicts: string[] = []
  for (const row of legacy) {
    const tx = canonicalTransaction(row.settlement_network ?? '', row.settlement_tx)
    insert.run(tx, row.settlement_network ?? '', row.id, row.settlement_updated_at ?? row.created_at)
    if (transactionOwner(conn, tx) !== row.id) conflicts.push(row.id)
  }
  if (conflicts.length > 0) {
    console.error(`[payment] ${conflicts.length} legacy job(s) share a settlement transaction with an earlier job: ${conflicts.slice(0, 20).join(', ')}`)
  }
  conn.exec(`CREATE TABLE IF NOT EXISTS payment_identities (
    payment_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, admitted_at INTEGER NOT NULL)`)
  conn.exec(`INSERT OR IGNORE INTO payment_identities (payment_id, job_id, admitted_at)
    SELECT payment_id, id, created_at FROM jobs WHERE payment_id IS NOT NULL`)
}
