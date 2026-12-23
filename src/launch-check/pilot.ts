import type { DatabaseSync } from 'node:sqlite'

export const pilotLimit = 20
const waitlistLifetime = 90 * 24 * 3600_000

export class LaunchPilot {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS launch_pilot_sales (
        order_id TEXT PRIMARY KEY, credits INTEGER NOT NULL CHECK(credits IN (1,3)),
        sold INTEGER NOT NULL DEFAULT 0 CHECK(sold IN (0,1)),
        price_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts > 0)
      );
      CREATE TABLE IF NOT EXISTS launch_pilot_waitlist (
        email TEXT PRIMARY KEY, created INTEGER NOT NULL
      );
    `)
  }

  available(): number {
    return pilotLimit - Number(this.db.prepare(
      'SELECT COALESCE(SUM(credits),0) AS used FROM launch_pilot_sales',
    ).get()?.['used'])
  }

  soldOut(): boolean {
    return Number(this.db.prepare(
      'SELECT COALESCE(SUM(credits),0) AS sold FROM launch_pilot_sales WHERE sold=1',
    ).get()?.['sold']) >= pilotLimit
  }

  startAttempt(orderId: string, credits: number, price: string): boolean {
    return this.db.prepare(`
      INSERT INTO launch_pilot_sales(order_id,credits,price_id) VALUES (?,?,?)
      ON CONFLICT(order_id) DO UPDATE SET attempts=attempts+1 WHERE sold=0 AND price_id=excluded.price_id
    `).run(orderId, credits, price).changes === 1
  }

  matchesPrice(orderId: string, price: string | undefined): boolean {
    return !!price && !!this.db.prepare('SELECT 1 FROM launch_pilot_sales WHERE order_id=? AND price_id=?')
      .get(orderId, price)
  }

  firstAttempt(orderId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM launch_pilot_sales WHERE order_id=? AND sold=0 AND attempts=1')
      .get(orderId)
  }

  hasHold(orderId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM launch_pilot_sales WHERE order_id=? AND sold=0').get(orderId)
  }

  sell(orderId: string): void {
    this.db.prepare('UPDATE launch_pilot_sales SET sold=1 WHERE order_id=?').run(orderId)
  }

  release(orderId: string): void {
    this.db.prepare('DELETE FROM launch_pilot_sales WHERE order_id=? AND sold=0').run(orderId)
  }

  join(email: string, now = Date.now()): boolean {
    this.db.prepare(`INSERT OR IGNORE INTO launch_pilot_waitlist
      SELECT ?,? WHERE (SELECT COUNT(*) FROM launch_pilot_waitlist) < 1000`).run(email, now)
    return !!this.db.prepare('SELECT 1 FROM launch_pilot_waitlist WHERE email=?').get(email)
  }

  prune(now: number): void {
    this.db.prepare('DELETE FROM launch_pilot_waitlist WHERE created < ?').run(now - waitlistLifetime)
  }
}
