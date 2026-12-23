/**
 * Paid settlement records ("charge on success").
 *
 * A paid job row carries a settlement_state. The only allowed transitions are:
 *
 *   authorized --(check complete, beginSettlement)--> settling
 *   authorized --(check failed or authorization expired)--> released   (terminal, never charged)
 *   authorized --(check complete, no conclusion reached)--> waived      (terminal, never charged, report delivered free)
 *   settling   --(facilitator success)--> settled                      (report delivered)
 *   settling   --(error, timeout, not success, crash)--> unknown       (report withheld)
 *   unknown    --(operator evidence of payment)--> settled
 *   unknown    --(operator evidence of no payment)--> rejected         (terminal, never charged)
 *
 * The verified signed payment of an `authorized` row is held in this process's
 * memory only, never written to disk (storing payment payloads was never
 * approved). It is dropped once the row settles or is released. After a
 * restart it is gone, so leftover authorized rows are released unpaid.
 * `settling` and `unknown` rows are unresolved: they never expire and count
 * toward the admission pause.
 */

import type { DatabaseSync } from 'node:sqlite'
import type { JobKind, JobRecord } from '../types.js'
import type { GrowthEvent } from '../growth.js'
import { canonicalTransaction, migrateSettlementTables, transactionOwner } from './settlement-receipts.js'
import { NOT_DISPATCHED, payerCoolingDown, permitDispatch, restoreUnsentClaim, undispatchedIds } from './settlement-dispatch.js'
import { waiveFinishedCheck } from './settlement-waive.js'

export { canonicalTransaction }

export type AdmissionRefusal = 'capacity' | 'payer_busy' | 'payer_cooldown' | 'payment_exists' | 'payment_used' | 'key_bound'

export type AdmissionResult =
  | { admitted: true }
  | { admitted: false; reason: AdmissionRefusal; existing?: JobRecord }

export interface SettlementDeps {
  getJob(id: string): JobRecord | null
  getJobByPaymentId(id: string): JobRecord | null
  getJobByIdempotencyKey(key: string): JobRecord | null
  recordJobGrowth(id: string, event: GrowthEvent): void
  afterAdmit(id: string): void
  /** Signed payments held in this process only; never written to disk. */
  authorizations: Map<string, HeldAuthorization>
}

/**
 * What this process holds in memory for an authorized job: the signed payment
 * and, once the check finished, the digest of the report it wrote. Settlement
 * charges only for that exact report.
 */
export interface HeldAuthorization {
  payload: unknown
  requirements: unknown
  reportDigest?: string
}

export interface StoredAuthorization extends HeldAuthorization {
  deadline: number | null
}

export const SETTLEMENT_COLUMNS = [
  ['settlement_state', 'TEXT'],
  ['settlement_network', 'TEXT'],
  ['settlement_tx', 'TEXT'],
  ['settlement_note', 'TEXT'],
  ['settlement_updated_at', 'INTEGER'],
  ['payment_proof', 'TEXT'],
  ['settle_deadline', 'INTEGER'],
  ['authorization_expires_at', 'INTEGER'],
  ['report_digest', 'TEXT'],
] as const

const UNRESOLVED = "('settling','unknown')"
// Admission reserves capacity for every payment that may still be collected.
const RESERVED = "('authorized','settling','unknown')"

export class SettlementStore {
  constructor(
    private readonly conn: DatabaseSync,
    private readonly deps: SettlementDeps,
  ) {}

  /** Receipt and payment-identity tables (src/db/settlement-receipts.ts). */
  migrate(): void {
    migrateSettlementTables(this.conn)
  }

  countUnresolved(customerId?: string, states = UNRESOLVED): number {
    const row = (customerId
      ? this.conn
          .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE settlement_state IN ${states} AND customer_id = ?`)
          .get(customerId)
      : this.conn.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE settlement_state IN ${states}`).get()) as {
      n: number
    }
    return Number(row.n)
  }

  /** A row whose payment may still be (or may have been) collected: never deleted by cleanup. */
  isHeld(id: string): boolean {
    const row = this.conn.prepare(`SELECT 1 AS held FROM jobs WHERE id = ? AND settlement_state IN ${RESERVED}`).get(id)
    return row !== undefined
  }

  listUnresolvedIds(): string[] {
    const rows = this.conn
      .prepare(`SELECT id FROM jobs WHERE settlement_state IN ${UNRESOLVED} ORDER BY created_at ASC`)
      .all() as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /**
   * Admit a verified payment as a queued job in one transaction. Nothing is
   * settled here: the signed payment is stored so it can be settled only after
   * the check succeeds.
   */
  admit(params: {
    id: string
    url: string
    kind: JobKind
    request: JobRecord['request']
    baselineJobId?: string
    idempotencyKey?: string
    paymentId: string
    paymentProof?: string
    paymentAliases?: string[]
    customerId?: string
    network: string
    expiresAt: number
    unresolvedLimit: number
    payerUnresolvedLimit?: number
    payload: unknown
    requirements: unknown
    settleDeadline: number
    authorizationExpiresAt?: number | undefined
  }): AdmissionResult {
    const now = Date.now()
    this.conn.exec('BEGIN IMMEDIATE')
    let result: AdmissionResult
    try {
      let byPayment = this.deps.getJobByPaymentId(params.paymentId)
      for (const alias of params.paymentAliases ?? []) {
        if (byPayment) break
        byPayment = this.deps.getJobByPaymentId(alias)
      }
      const byKey = params.idempotencyKey ? this.deps.getJobByIdempotencyKey(params.idempotencyKey) : null
      if (byPayment) {
        result = { admitted: false, reason: 'payment_exists', existing: byPayment }
      } else if (byKey) {
        result = { admitted: false, reason: 'key_bound', existing: byKey }
      } else if (this.paymentUsed([params.paymentId, ...(params.paymentAliases ?? [])])) {
        result = { admitted: false, reason: 'payment_used' }
      } else if (params.customerId && payerCoolingDown(this.conn, params.customerId, now)) {
        result = { admitted: false, reason: 'payer_cooldown' }
      } else if (params.customerId && params.payerUnresolvedLimit !== undefined
        && this.countUnresolved(params.customerId, RESERVED) >= params.payerUnresolvedLimit) {
        result = { admitted: false, reason: 'payer_busy' }
      } else if (this.countUnresolved(undefined, RESERVED) >= params.unresolvedLimit) {
        result = { admitted: false, reason: 'capacity' }
      } else {
        this.conn
          .prepare(
            `INSERT INTO jobs (id, url, status, idempotency_key, payment_id, customer_id, created_at,
               expires_at, kind, request_json, baseline_job_id, settlement_state, settlement_network,
               settlement_updated_at, payment_proof, settle_deadline, authorization_expires_at)
             VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, 'authorized', ?, ?, ?, ?, ?)`,
          )
          .run(
            params.id,
            params.url,
            params.idempotencyKey ?? null,
            params.paymentId,
            params.customerId ?? null,
            now,
            params.expiresAt,
            params.kind,
            JSON.stringify(params.request),
            params.baselineJobId ?? null,
            params.network.slice(0, 100),
            now,
            params.paymentProof ?? null,
            params.settleDeadline,
            params.authorizationExpiresAt ?? null,
          )
        if (params.idempotencyKey) {
          this.conn
            .prepare('INSERT INTO idempotency_keys (key, job_id, created_at) VALUES (?, ?, ?)')
            .run(params.idempotencyKey, params.id, now)
        }
        const remember = this.conn.prepare('INSERT OR IGNORE INTO payment_identities (payment_id, job_id, admitted_at) VALUES (?, ?, ?)')
        for (const id of [params.paymentId, ...(params.paymentAliases ?? [])]) remember.run(id, params.id, now)
        result = { admitted: true }
      }
      this.conn.exec('COMMIT')
    } catch (error) {
      try { this.conn.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
    if (result.admitted) {
      this.deps.authorizations.set(params.id, { payload: params.payload, requirements: params.requirements })
      this.deps.afterAdmit(params.id)
    }
    return result
  }

  /** The signed payment for an authorized job, if this process still holds it. */
  getAuthorization(id: string): StoredAuthorization | null {
    const row = this.conn
      .prepare("SELECT settle_deadline FROM jobs WHERE id = ? AND settlement_state = 'authorized'")
      .get(id) as { settle_deadline: number | null } | undefined
    const held = this.deps.authorizations.get(id)
    if (!row || !held) return null
    return { ...held, deadline: row.settle_deadline }
  }

  /**
   * Startup: the signed payment is never stored, so authorized jobs from an
   * earlier process can no longer be collected. Release them unpaid. A held
   * report with its digest is left for the sweep to classify first: an
   * undetermined one (see payment/charge-class.ts) is free and needs no signed payment, so it is delivered.
   */
  releaseUnheldAtStartup(reason: string): number {
    // No worker runs yet, so an authorized row still marked running was interrupted.
    this.conn.prepare("UPDATE jobs SET status = 'retryable' WHERE settlement_state = 'authorized' AND status = 'running'").run()
    const rows = this.conn
      .prepare(
        `SELECT id FROM jobs WHERE settlement_state = 'authorized'
           AND NOT (status = 'payment_pending' AND report_path IS NOT NULL AND report_digest IS NOT NULL)`,
      )
      .all() as Array<{ id: string }>
    let released = 0
    for (const { id } of rows) {
      if (!this.deps.authorizations.has(id) && this.release(id, reason)) released++
    }
    return released
  }

  /** The check succeeded: keep its report but withhold it until settlement. */
  holdCompletedCheck(id: string, reportPath: string, reportDigest?: string): boolean {
    const result = this.conn
      .prepare(
        `UPDATE jobs SET status = 'payment_pending', completed_at = ?, report_path = ?, report_digest = ?
         WHERE id = ? AND status = 'running' AND settlement_state = 'authorized'`,
      )
      .run(Date.now(), reportPath, reportDigest ?? null, id)
    const held = this.deps.authorizations.get(id)
    if (held && reportDigest && Number(result.changes) === 1) held.reportDigest = reportDigest
    return Number(result.changes) === 1
  }

  /**
   * The single point where a settle may be dispatched: only a completed check
   * still authorized moves to settling, and only once.
   */
  beginSettlement(id: string, now = Date.now(), tracked = false): boolean {
    // The deadline is part of the claim, so a settle is never dispatched after it.
    const result = this.conn
      .prepare(
        `UPDATE jobs SET settlement_state = 'settling', settlement_updated_at = ?, settlement_note = ?
         WHERE id = ? AND settlement_state = 'authorized' AND status = 'payment_pending' AND report_path IS NOT NULL
           AND (settle_deadline IS NULL OR settle_deadline > ?)`,
      )
      .run(now, tracked ? NOT_DISPATCHED : null, id, now)
    const begun = Number(result.changes) === 1
    // Once dispatched, the signed payment is never needed again.
    if (begun) this.deps.authorizations.delete(id)
    return begun
  }

  /**
   * Authoritative settlement success. A completed check becomes deliverable;
   * a legacy row admitted before its work ran is queued. Idempotent.
   */
  recordSettlement(id: string, settlement: { network: string; transaction: string }): boolean {
    const network = settlement.network.slice(0, 100)
    const tx = canonicalTransaction(network, settlement.transaction)
    let changed = false
    this.conn.exec('BEGIN IMMEDIATE')
    try {
      const owner = this.transactionOwner(tx)
      if (owner === null || owner === id) {
        const now = Date.now()
        const result = this.conn
          .prepare(
            `UPDATE jobs SET settlement_state = 'settled', settlement_network = ?, settlement_tx = ?,
               settlement_updated_at = ?,
               expires_at = MAX(expires_at, ? + (expires_at - created_at)),
               status = CASE
                 WHEN status = 'payment_pending' AND report_path IS NOT NULL THEN 'complete'
                 WHEN status = 'payment_pending' THEN 'queued'
                 ELSE status END
             WHERE id = ? AND settlement_state IN ${UNRESOLVED}`,
          )
          .run(network, tx, now, now, id)
        changed = Number(result.changes) === 1
        if (changed) {
          this.conn
            .prepare('INSERT OR IGNORE INTO settlement_receipts (transaction_id, network, job_id, recorded_at) VALUES (?, ?, ?, ?)')
            .run(tx, network, id, now)
        }
      }
      this.conn.exec('COMMIT')
    } catch (error) {
      this.conn.exec('ROLLBACK')
      throw error
    }
    this.deps.authorizations.delete(id)
    if (changed) {
      this.deps.recordJobGrowth(id, 'accepted_paid_job')
      if (this.deps.getJob(id)?.status === 'complete') this.deps.recordJobGrowth(id, 'job_complete')
    }
    const job = changed ? null : this.deps.getJob(id)
    return changed || (job?.settlementState === 'settled' && canonicalTransaction(network, job.settlementTx ?? '') === tx)
  }

  /**
   * The check completed without reaching a conclusion (the guard decided, see payment/charge-class.ts): never settle, drop the
   * signed payment and deliver the report free. Idempotent.
   */
  waiveInconclusive(id: string, reportDigest: string): boolean {
    const changed = waiveFinishedCheck(this.conn, id, reportDigest)
    if (changed) {
      this.deps.authorizations.delete(id)
      this.deps.recordJobGrowth(id, 'job_complete')
    }
    return changed
  }

  private paymentUsed(ids: string[]): boolean {
    const row = this.conn
      .prepare('SELECT 1 AS used FROM payment_identities WHERE payment_id IN (SELECT value FROM json_each(?)) LIMIT 1')
      .get(JSON.stringify(ids))
    return row !== undefined
  }

  private transactionOwner(canonicalTx: string): string | null {
    return transactionOwner(this.conn, canonicalTx)
  }

  /** The other job (even a deleted one) already settled by this transaction: one transaction pays for one job. */
  transactionUsedBy(network: string, transaction: string, exceptId: string): string | null {
    const owner = this.transactionOwner(canonicalTransaction(network, transaction))
    return owner !== null && owner !== exceptId ? owner : null
  }

  permitDispatch(id: string): boolean { return permitDispatch(this.conn, id) }

  releaseUnsentClaim(id: string, reason: string, requireEvidence = false): boolean {
    return restoreUnsentClaim(this.conn, id, requireEvidence) && this.release(id, reason)
  }

  /**
   * Storage eviction must keep a paid job while its payment may still be
   * collected, and a settled one until it expires, so its idempotency key keeps
   * protecting the buyer from paying twice.
   */
  protectedFromEviction(id: string, now = Date.now()): boolean {
    const row = this.conn
      .prepare(
        `SELECT 1 AS kept FROM jobs WHERE id = ? AND (settlement_state IN ${RESERVED}
           OR (settlement_state IN ('settled', 'waived') AND expires_at > ?)
           OR (settlement_state IS NULL AND payment_id IS NOT NULL AND expires_at > ?))`,
      )
      .get(id, now, now)
    return row !== undefined
  }

  /** A released or rejected job keeps its record (its not-charged answer) until it expires; only its files may go. */
  keepsOutcome(id: string, now = Date.now()): boolean {
    const row = this.conn
      .prepare("SELECT 1 AS kept FROM jobs WHERE id = ? AND settlement_state IN ('released', 'rejected') AND expires_at > ?")
      .get(id, now)
    return row !== undefined
  }

  /** Delivered (settled or free) browser reports from the last week that have no archive copy yet. */
  listDeliveredWithoutArchive(now = Date.now(), skip: string[] = []): string[] {
    const rows = this.conn
      .prepare(
        `SELECT id FROM jobs j WHERE settlement_state IN ('settled', 'waived') AND status = 'complete' AND settlement_updated_at > ?
           AND kind IN ('check', 'verify', 'compare')
           AND NOT EXISTS (SELECT 1 FROM archive_snapshots a WHERE a.source_job_id = j.id)
           AND id NOT IN (SELECT value FROM json_each(?))
         ORDER BY settlement_updated_at DESC LIMIT 50`,
      )
      .all(now - 7 * 86_400_000, JSON.stringify(skip)) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  markUnknown(id: string, note: string): boolean {
    const result = this.conn
      .prepare(
        `UPDATE jobs SET settlement_state = 'unknown', settlement_note = ?, settlement_updated_at = ?
         WHERE id = ? AND settlement_state = 'settling'`,
      )
      .run(note.slice(0, 500), Date.now(), id)
    return Number(result.changes) === 1
  }

  releaseUndispatchedClaims(before: number): number {
    return undispatchedIds(this.conn, before).filter((id) => this.releaseUnsentClaim(id, NOT_DISPATCHED, true)).length
  }

  /** Startup recovery keeps only claims that may have been sent. */
  recoverInterrupted(): number {
    this.releaseUndispatchedClaims(Number.MAX_SAFE_INTEGER)
    const result = this.conn
      .prepare(
        `UPDATE jobs SET settlement_state = 'unknown',
           settlement_note = COALESCE(settlement_note, 'interrupted_during_settlement'),
           settlement_updated_at = ?
         WHERE settlement_state = 'settling'`,
      )
      .run(Date.now())
    return Number(result.changes)
  }

  /**
   * Never settle this authorization: the check failed or the payment expired
   * before it could be collected. The job fails honestly, the stored payment
   * is discarded and the idempotency key is freed so the buyer may retry.
   * Like a settle, a late resolution gets a fresh retention period.
   * `onlyFromStatus`: release only a job still in the status the caller
   * observed, so a sweep that saw `running` cannot discard a report the
   * worker held (and may be free to deliver) in the meantime.
   */
  release(id: string, reason: string, onlyFromStatus?: string): boolean {
    this.conn.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now()
      const result = this.conn
        .prepare(
          `UPDATE jobs SET settlement_state = 'released', settlement_note = ?, settlement_updated_at = ?,
             idempotency_key = NULL,
             error = CASE WHEN status = 'failed' THEN error ELSE ? END,
             completed_at = COALESCE(completed_at, ?), status = 'failed',
             expires_at = MAX(expires_at, ? + (expires_at - created_at))
           WHERE id = ? AND settlement_state = 'authorized'
             AND status IN ('failed', 'payment_pending', 'queued', 'retryable', 'running')
             AND (? IS NULL OR status = ?)`,
        )
        .run(reason.slice(0, 500), now, reason.slice(0, 1000), now, now, id, onlyFromStatus ?? null, onlyFromStatus ?? null)
      const changed = Number(result.changes) === 1
      if (changed) this.conn.prepare('DELETE FROM idempotency_keys WHERE job_id = ?').run(id)
      this.conn.exec('COMMIT')
      if (changed) this.deps.recordJobGrowth(id, 'job_failed')
      if (changed) this.deps.authorizations.delete(id)
      return changed
    } catch (error) {
      try { this.conn.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }

  /** Authorized rows whose check has finished, or whose payment expired unstarted. */
  /**
   * Authorized jobs the sweep must resolve: finished ones, and any not yet
   * finished whose deadline passed. That includes `running`: past its deadline
   * the payment can no longer be collected whatever the worker does (a lost
   * failure write must not hold the payment and its key forever), and a
   * worker that finishes later finds the job released and delivers nothing.
   */
  listPendingSettlementIds(now = Date.now()): string[] {
    const rows = this.conn
      .prepare(
        `SELECT id FROM jobs WHERE settlement_state = 'authorized' AND (
           status IN ('payment_pending', 'failed')
           OR (status IN ('queued', 'retryable', 'running') AND settle_deadline IS NOT NULL AND settle_deadline <= ?)
         ) ORDER BY created_at ASC`,
      )
      .all(now) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** Operator-only: authoritative evidence proved an unknown payment never settled. */
  markRejected(id: string, evidence: string): boolean {
    this.conn.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now()
      const result = this.conn
        .prepare(
          `UPDATE jobs SET settlement_state = 'rejected', settlement_note = ?, settlement_updated_at = ?,
             status = 'failed', completed_at = ?, error = 'payment_not_settled', idempotency_key = NULL,
             expires_at = MAX(expires_at, ? + (expires_at - created_at))
           WHERE id = ? AND settlement_state = 'unknown' AND status = 'payment_pending'`,
        )
        .run(evidence.slice(0, 500), now, now, now, id)
      const changed = Number(result.changes) === 1
      if (changed) this.conn.prepare('DELETE FROM idempotency_keys WHERE job_id = ?').run(id)
      this.conn.exec('COMMIT')
      if (changed) this.deps.recordJobGrowth(id, 'payment_pending_failed')
      return changed
    } catch (error) {
      try { this.conn.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }
}
