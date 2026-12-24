import type { JobRecord } from '../types.js'

/**
 * Anti-jam rules for the single browser worker. One payer's slow targets must
 * not hold the worker for everyone else, and a free timeout must not buy a
 * second free run.
 */

/**
 * Remove and return the next item in payer round-robin: the queued payer
 * served least recently goes first (never served counts as earliest). Jobs
 * with no payer label share one turn. Ties keep first-in-first-out order.
 */
export function takeFairly<T extends { jobId: string }>(
  queue: T[],
  lastServed: Map<string, number>,
  payerOf: (jobId: string) => string | null,
): T | undefined {
  let best = -1
  let bestTurn = Infinity
  queue.forEach((item, index) => {
    const turn = lastServed.get(payerOf(item.jobId) ?? '') ?? -1
    if (turn < bestTurn) {
      best = index
      bestTurn = turn
    }
  })
  return best < 0 ? undefined : queue.splice(best, 1)[0]
}

/** Record that a payer's job started, for takeFairly. Keeps the map bounded. */
export function markServed(lastServed: Map<string, number>, payer: string | null, turn: number): void {
  lastServed.delete(payer ?? '')
  lastServed.set(payer ?? '', turn)
  if (lastServed.size > 1000) lastServed.delete(lastServed.keys().next().value as string)
}

/** A timed-out paid check fails (free) instead of re-running; others retry once. */
export function retriesTimeout(job: Pick<JobRecord, 'settlementState'>, retryCount: number): boolean {
  return job.settlementState !== 'authorized' && retryCount <= 1
}
