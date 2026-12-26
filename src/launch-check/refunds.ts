import type { DatabaseSync } from 'node:sqlite'

export interface LaunchRefund {
  order_id: string
  amount: number
  intent: string
  created: number
  status: 'pending' | 'succeeded' | 'needs_review'
  stripe_id: string | null
}

export class LaunchRefunds {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_refunds (
      order_id TEXT PRIMARY KEY REFERENCES launch_orders(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL CHECK(amount > 0), intent TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', stripe_id TEXT UNIQUE,
      next_attempt INTEGER NOT NULL DEFAULT 0
    ); CREATE TABLE IF NOT EXISTS launch_refund_failures (stripe_id TEXT PRIMARY KEY)`)
  }

  get(orderId: string): LaunchRefund | null {
    return this.db.prepare('SELECT * FROM launch_refunds WHERE order_id=?')
      .get(orderId) as unknown as LaunchRefund ?? null
  }

  request(orderId: string, scans: number, centsPerScan: number, now = Date.now()): LaunchRefund | null {
    this.db.prepare(`
      WITH delivered AS (
        SELECT COUNT(*) AS count FROM launch_scans WHERE order_id=? AND state='complete'
      )
      INSERT INTO launch_refunds(order_id,amount,intent,created)
      SELECT id,(? - delivered.count) * ?,intent,? FROM launch_orders, delivered
      WHERE id=? AND state='paid' AND intent IS NOT NULL AND delivered.count < ?
        AND NOT EXISTS (SELECT 1 FROM launch_scans WHERE order_id=? AND state='queued')
      ON CONFLICT(order_id) DO NOTHING
    `).run(orderId, scans, centsPerScan, now, orderId, scans, orderId)
    return this.get(orderId)
  }

  claim(now = Date.now()): LaunchRefund | null {
    return this.db.prepare(`
      UPDATE launch_refunds SET next_attempt=? WHERE order_id=(
        SELECT order_id FROM launch_refunds WHERE status='pending' AND next_attempt<=? ORDER BY next_attempt LIMIT 1
      ) RETURNING *
    `).get(now + 60_000, now) as unknown as LaunchRefund ?? null
  }

  observe(
    orderId: string, stripeId: string | null, status: LaunchRefund['status'], failed = false,
  ): void {
    if (failed && stripeId) {
      this.db.prepare('INSERT OR IGNORE INTO launch_refund_failures VALUES (?)').run(stripeId)
      this.db.prepare(`
        UPDATE launch_refunds SET status='needs_review', stripe_id=?
        WHERE order_id=? AND (stripe_id IS NULL OR stripe_id=?)
      `).run(stripeId, orderId, stripeId)
      return
    }
    this.db.prepare(`
      UPDATE launch_refunds SET status=?, stripe_id=COALESCE(?,stripe_id)
      WHERE order_id=? AND status!='succeeded'
        AND (stripe_id IS NULL OR stripe_id=? OR EXISTS (
          SELECT 1 FROM launch_refund_failures WHERE stripe_id=launch_refunds.stripe_id
        ))
        AND NOT EXISTS (SELECT 1 FROM launch_refund_failures WHERE stripe_id=?)
    `).run(status, stripeId, orderId, stripeId, stripeId)
  }
}
