import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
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
  state: 'pending' | 'paid' | 'revoked'
}

export interface LaunchScan {
  id: string
  order_id: string
  created: number
  state: 'queued' | 'complete' | 'failed'
  evidence: string | null
}

const hour = 60 * 60_000
export const orderLifetime = 4 * hour
const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex')

export class LaunchOrders {
  private readonly db: DatabaseSync

  constructor(filename: string) {
    this.db = new DatabaseSync(filename)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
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
      CREATE INDEX IF NOT EXISTS launch_scans_queue ON launch_scans(state, created);
    `)
  }

  close(): void { this.db.close() }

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

  bindCheckout(id: string, checkout: string): boolean {
    return this.db.prepare(`
      UPDATE launch_orders SET checkout=? WHERE id=? AND checkout IS NULL AND state='pending'
    `).run(checkout, id).changes === 1
  }

  grant(id: string, checkout: string, intent: string, cents: number): boolean {
    const order = this.get(id)
    if (!order || cents !== plans[order.plan].cents) return false
    return this.db.prepare(`
      UPDATE launch_orders SET intent=?, state=CASE WHEN EXISTS (
        SELECT 1 FROM launch_reversals WHERE intent=?
      ) THEN 'revoked' ELSE 'paid' END
      WHERE id=? AND checkout=? AND state='pending'
        AND NOT EXISTS (SELECT 1 FROM launch_orders WHERE intent=?)
    `).run(intent, intent, id, checkout, intent).changes === 1 && this.get(id)?.state === 'paid'
  }

  revoke(intent: string, now = Date.now()): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT OR IGNORE INTO launch_reversals VALUES (?,?)').run(intent, now)
      this.db.prepare("UPDATE launch_orders SET state='revoked' WHERE intent=?").run(intent)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  reserve(order: LaunchOrder, requestKey: string, now = Date.now()): LaunchScan | null {
    this.db.prepare(`
      INSERT INTO launch_scans (id,order_id,request_key,created)
      SELECT ?,id,?,? FROM launch_orders WHERE id=? AND state='paid'
        AND (SELECT COUNT(*) FROM launch_scans WHERE order_id=? AND state!='failed') < ?
        AND NOT EXISTS (SELECT 1 FROM launch_scans WHERE order_id=? AND state='queued')
        AND (SELECT COUNT(*) FROM launch_scans WHERE state='queued') < 6
      ON CONFLICT(order_id, request_key) DO NOTHING
    `).run(randomUUID(), requestKey, now, order.id, order.id, plans[order.plan].scans, order.id)
    return this.db.prepare('SELECT * FROM launch_scans WHERE order_id=? AND request_key=?')
      .get(order.id, requestKey) as unknown as LaunchScan ?? null
  }

  list(orderId: string): LaunchScan[] {
    return this.db.prepare('SELECT * FROM launch_scans WHERE order_id=? ORDER BY created DESC')
      .all(orderId) as unknown as LaunchScan[]
  }

  next(): LaunchScan | null {
    return this.db.prepare("SELECT * FROM launch_scans WHERE state='queued' ORDER BY created LIMIT 1")
      .get() as unknown as LaunchScan ?? null
  }

  finish(id: string, evidence: string | null): void {
    this.db.prepare("UPDATE launch_scans SET state=?, evidence=? WHERE id=? AND state='queued'")
      .run(evidence === null ? 'failed' : 'complete', evidence, id)
  }

  prune(now = Date.now(), reportLifetimeMs = 7 * 24 * hour): void {
    this.db.prepare("DELETE FROM launch_orders WHERE state='pending' AND created < ?")
      .run(now - 72 * hour - orderLifetime)
    this.db.prepare("DELETE FROM launch_scans WHERE state='failed' AND created < ?")
      .run(now - 7 * 24 * hour)
    // Keep consumed credits after their evidence expires.
    this.db.prepare("UPDATE launch_scans SET evidence=NULL WHERE evidence IS NOT NULL AND created < ?")
      .run(now - reportLifetimeMs)
    // A test Checkout Session expires in hours. Keep out-of-order reversals beyond webhook retries.
    this.db.prepare('DELETE FROM launch_reversals WHERE created < ?').run(now - 30 * 24 * hour)
  }
}
