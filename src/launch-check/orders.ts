import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { LaunchRefunds, type LaunchRefund } from './refunds.js'
import { LaunchPilot } from './pilot.js'
import { orderSecret, ownershipToken } from './ownership.js'

export const plans = { single: { cents: 1900, scans: 1 }, pack: { cents: 3900, scans: 3 } } as const
export type Plan = keyof typeof plans

export interface LaunchOrder {
  id: string
  url: string
  challenge: string
  plan: Plan
  created: number
  checkout: string | null
  intent: string | null
  state: 'pending' | 'paid' | 'revoked' | 'expired'
}

export interface LaunchScan {
  id: string
  order_id: string
  created: number
  state: 'queued' | 'complete' | 'failed'
  evidence: string | null
}

const hour = 60 * 60_000
const closedOrderLifetime = 90 * 24 * hour
export const orderLifetime = 4 * hour
const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex')

export class LaunchOrders {
  private readonly db: DatabaseSync
  readonly refunds: LaunchRefunds
  readonly pilot: LaunchPilot | null

  constructor(filename: string, live = false) {
    this.db = new DatabaseSync(filename)
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS launch_orders (
          id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, url TEXT NOT NULL,
          challenge TEXT NOT NULL, plan TEXT NOT NULL, created INTEGER NOT NULL,
          checkout TEXT UNIQUE, intent TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending'
        );
        CREATE TABLE IF NOT EXISTS launch_reversals (intent TEXT PRIMARY KEY, created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS launch_scans (
          id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES launch_orders(id) ON DELETE CASCADE,
          request_key TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
          evidence TEXT, UNIQUE(order_id, request_key)
        );
        CREATE TABLE IF NOT EXISTS launch_checkout_admission (
          order_id TEXT PRIMARY KEY REFERENCES launch_orders(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS launch_payment_hold_intents (
          event_id TEXT PRIMARY KEY REFERENCES launch_payment_holds(event_id) ON DELETE CASCADE,
          intent TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS launch_payment_holds (
          event_id TEXT PRIMARY KEY, reason TEXT NOT NULL, created INTEGER NOT NULL,
          resolved_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS launch_scans_queue ON launch_scans(state, created);
      `)
      this.refunds = new LaunchRefunds(this.db)
      this.pilot = live ? new LaunchPilot(this.db) : null
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  close(): void { this.db.close() }

  private transaction<T>(change: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = change()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  create(url: string, plan: Plan, now = Date.now()): { id: string; secret: string } | null {
    const id = randomUUID()
    const secret = orderSecret()
    const inserted = this.db.prepare(`
      INSERT INTO launch_orders (id,secret_hash,url,challenge,plan,created)
      SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM launch_orders) < 10000
    `).run(id, hash(secret), url, ownershipToken(), plan, now)
    return inserted.changes === 1 ? { id, secret } : null
  }

  authenticate(id: string, secret: string): LaunchOrder | null {
    if (!/^[\w-]{43}$/.test(secret)) return null
    return this.db.prepare('SELECT * FROM launch_orders WHERE id=? AND secret_hash=?')
      .get(id, hash(secret)) as unknown as LaunchOrder ?? null
  }

  get(id: string): LaunchOrder | null {
    return this.db.prepare('SELECT * FROM launch_orders WHERE id=?')
      .get(id) as unknown as LaunchOrder ?? null
  }

  admitCheckout(order: LaunchOrder, slots: number, price?: string): boolean {
    return this.transaction(() => {
      if (this.get(order.id)?.state !== 'pending' || (this.pilot && !price)) return false
      const offered = plans[order.plan].scans
      const prior = this.db.prepare('SELECT 1 FROM launch_checkout_admission WHERE order_id=?')
        .get(order.id)
      if (prior) return !this.pilot || !!price && this.pilot.startAttempt(order.id, offered, price)
      if (this.pilot && this.pilot.available() < offered) return false
      const inserted = this.db.prepare(`
        INSERT INTO launch_checkout_admission(order_id)
        SELECT id FROM launch_orders WHERE id=? AND state='pending' AND (
          SELECT COALESCE(SUM((CASE WHEN plan='pack' THEN 3 ELSE 1 END) - (
            SELECT COUNT(*) FROM launch_scans WHERE order_id=orders.id AND state='complete'
          )),0)
          FROM launch_orders AS orders WHERE
            (state='pending' AND (checkout IS NOT NULL OR EXISTS (
              SELECT 1 FROM launch_checkout_admission WHERE order_id=orders.id
            ))) OR (state='paid' AND NOT EXISTS (
              SELECT 1 FROM launch_refunds WHERE order_id=orders.id
            ))
        ) + ? <= ?
        ON CONFLICT(order_id) DO NOTHING
      `).run(order.id, offered, slots)
      if (inserted.changes !== 1) return false
      return !this.pilot || !!price && this.pilot.startAttempt(order.id, offered, price)
    })
  }

  bindCheckout(id: string, checkout: string): boolean {
    return this.db.prepare(`
      UPDATE launch_orders SET checkout=? WHERE id=? AND checkout IS NULL AND state='pending'
    `).run(checkout, id).changes === 1
  }

  grant(id: string, checkout: string, intent: string, cents: number): boolean {
    return this.transaction(() => {
      const order = this.get(id)
      if (order?.state !== 'pending' || cents !== plans[order.plan].cents) return false
      if (this.pilot ? !this.pilot.hasHold(id) || (order.checkout !== null && order.checkout !== checkout)
        : order.checkout !== checkout) return false
      const paid = this.db.prepare(`
        UPDATE launch_orders SET checkout=?, intent=?, state=CASE WHEN EXISTS (
          SELECT 1 FROM launch_reversals WHERE intent=?
        ) THEN 'revoked' ELSE 'paid' END
        WHERE id=? AND NOT EXISTS (SELECT 1 FROM launch_orders WHERE intent=? OR checkout=? AND id!=?)
      `).run(checkout, intent, intent, id, intent, checkout, id).changes === 1
      if (paid) this.pilot?.sell(id)
      return paid && this.get(id)?.state === 'paid'
    })
  }

  expireCheckout(id: string, checkout: string): void {
    this.transaction(() => {
      const order = this.get(id)
      if (order?.state !== 'pending' || (this.pilot ? !this.pilot.hasHold(id)
        || (order.checkout !== null && order.checkout !== checkout) : order.checkout !== checkout)) return
      if (!this.db.prepare(`UPDATE launch_orders SET state='expired', checkout=? WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM launch_orders WHERE checkout=? AND id!=?)`)
        .run(checkout, id, checkout, id).changes) return
      this.releaseCheckout(id)
    })
  }

  rejectFirstCheckout(id: string): boolean {
    return this.transaction(() => {
      if (!this.pilot?.firstAttempt(id) || !this.db.prepare(
        "UPDATE launch_orders SET state='expired' WHERE id=? AND checkout IS NULL AND state='pending'",
      ).run(id).changes) return false
      this.releaseCheckout(id)
      return true
    })
  }

  private releaseCheckout(id: string): void {
    this.pilot?.release(id)
    this.db.prepare('DELETE FROM launch_checkout_admission WHERE order_id=?').run(id)
  }

  revoke(intent: string, now = Date.now()): void {
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO launch_reversals VALUES (?,?)').run(intent, now)
      this.db.prepare("UPDATE launch_orders SET state='revoked' WHERE intent=?").run(intent)
      this.db.prepare(`UPDATE launch_payment_holds SET resolved_at=? WHERE resolved_at IS NULL
        AND event_id IN (SELECT event_id FROM launch_payment_hold_intents WHERE intent=?)`).run(now, intent)
    })
  }

  requestRefund(order: LaunchOrder, now = Date.now()) {
    const plan = plans[order.plan]
    return this.refunds.request(order.id, plan.scans, plan.cents / plan.scans, now)
  }

  finishRefund(
    refund: LaunchRefund, stripeId: string, status: LaunchRefund['status'], failed = false,
  ): void {
    this.transaction(() => {
      this.refunds.observe(refund.order_id, stripeId, status, failed)
      if (this.refunds.get(refund.order_id)?.status === 'succeeded')
        this.db.prepare("UPDATE launch_orders SET state='revoked' WHERE id=? AND intent=?")
          .run(refund.order_id, refund.intent)
    })
  }

  reserve(order: LaunchOrder, requestKey: string, now = Date.now(), slots = 6): LaunchScan | null {
    this.db.prepare(`
      INSERT INTO launch_scans (id,order_id,request_key,created)
      SELECT ?,id,?,? FROM launch_orders WHERE id=? AND state='paid'
        AND NOT EXISTS (SELECT 1 FROM launch_refunds WHERE order_id=launch_orders.id)
        AND (SELECT COUNT(*) FROM launch_scans WHERE order_id=? AND state!='failed') < ?
        AND NOT EXISTS (SELECT 1 FROM launch_scans WHERE order_id=? AND state='queued')
        AND (SELECT COUNT(*) FROM launch_scans WHERE state='queued') < MIN(6, ?)
      ON CONFLICT(order_id, request_key) DO NOTHING
    `).run(randomUUID(), requestKey, now, order.id, order.id, plans[order.plan].scans, order.id, slots)
    return this.db.prepare('SELECT * FROM launch_scans WHERE order_id=? AND request_key=?')
      .get(order.id, requestKey) as unknown as LaunchScan ?? null
  }

  list(orderId: string): LaunchScan[] {
    return this.db.prepare('SELECT * FROM launch_scans WHERE order_id=? ORDER BY created DESC')
      .all(orderId) as unknown as LaunchScan[]
  }

  failedScanIds(): string[] {
    return this.db.prepare("SELECT id FROM launch_scans WHERE state='failed'").all()
      .map((row) => String(row['id']))
  }

  countQueued(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS count FROM launch_scans WHERE state='queued'")
      .get()?.['count'])
  }

  holdPayment(eventId: string, reason: string, intent: string | null, now = Date.now()): 'new' | 'held' | 'reversed' {
    const fresh = this.db.prepare('INSERT OR IGNORE INTO launch_payment_holds(event_id,reason,created) VALUES (?,?,?)')
      .run(eventId, reason, now).changes === 1
    if (intent) this.db.prepare('INSERT OR IGNORE INTO launch_payment_hold_intents VALUES (?,?)')
      .run(eventId, intent)
    if (intent && this.db.prepare('SELECT 1 FROM launch_reversals WHERE intent=?').get(intent)) {
      this.resolvePaymentHold(eventId, now)
      return 'reversed'
    }
    return fresh ? 'new' : 'held'
  }

  resolvePaymentHold(eventId: string, now = Date.now()): void {
    this.db.prepare('UPDATE launch_payment_holds SET resolved_at=? WHERE event_id=? AND resolved_at IS NULL')
      .run(now, eventId)
  }

  next(): LaunchScan | null {
    return this.db.prepare("SELECT * FROM launch_scans WHERE state='queued' ORDER BY created LIMIT 1")
      .get() as unknown as LaunchScan ?? null
  }

  finish(id: string, evidence: string | null, reason?: string): void {
    this.db.prepare("UPDATE launch_scans SET state=?, evidence=? WHERE id=? AND state='queued'")
      .run(evidence === null ? 'failed' : 'complete', evidence ?? reason ?? null, id)
  }

  prune(now = Date.now(), reportLifetimeMs = 7 * 24 * hour): void {
    this.pilot?.prune(now)
    this.db.prepare("DELETE FROM launch_orders WHERE state='expired' AND created < ?").run(now - orderLifetime)
    const keepReservations = this.pilot
      ? 'AND NOT EXISTS(SELECT 1 FROM launch_pilot_sales WHERE order_id=orders.id AND sold=0)' : ''
    this.db.prepare(`DELETE FROM launch_orders AS orders WHERE state='pending' ${keepReservations} AND (
      created < ? OR (created < ? AND checkout IS NULL AND NOT EXISTS (
        SELECT 1 FROM launch_checkout_admission WHERE order_id=orders.id
      ))
    )`).run(now - 72 * hour - orderLifetime, now - orderLifetime)
    this.db.prepare("DELETE FROM launch_scans WHERE state='failed' AND created < ?")
      .run(now - 7 * 24 * hour)
    // Keep consumed credits after their evidence expires.
    this.db.prepare("UPDATE launch_scans SET evidence=NULL WHERE evidence IS NOT NULL AND created < ?")
      .run(now - reportLifetimeMs)
    // Retain active or unused credits and any refund that still needs follow-up.
    this.db.prepare(`
      DELETE FROM launch_orders AS orders WHERE created < ?
        AND NOT EXISTS (SELECT 1 FROM launch_refunds WHERE order_id=orders.id AND status!='succeeded')
        AND NOT EXISTS (SELECT 1 FROM launch_scans WHERE order_id=orders.id AND (state='queued' OR evidence IS NOT NULL))
        AND (state='revoked' OR (state='paid' AND (
          SELECT COUNT(*) FROM launch_scans WHERE order_id=orders.id AND state='complete'
        ) >= CASE WHEN plan='pack' THEN 3 ELSE 1 END))
    `).run(now - closedOrderLifetime)
    this.db.prepare('DELETE FROM launch_payment_holds WHERE resolved_at < ?').run(now - closedOrderLifetime)
    // A Checkout Session expires in hours. Keep out-of-order reversals beyond webhook retries.
    this.db.prepare('DELETE FROM launch_reversals WHERE created < ?').run(now - 30 * 24 * hour)
  }
}
