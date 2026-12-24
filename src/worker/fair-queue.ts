import type { JobRecord } from '../types.js'

/**
 * Anti-jam rules for the single browser worker. One payer's slow targets must
 * not hold the worker for everyone else, and a free timeout must not buy a
 * second free run.
 */

/**
 * Remove and return the next item, taking turns between payers: prefer the
 * first item whose payer differs from the one just served. Jobs with no payer
 * label never wait behind anyone. Order is otherwise first in, first out.
 */
export function takeFairly<T extends { jobId: string }>(
  queue: T[],
  lastPayer: string | null,
  payerOf: (jobId: string) => string | null,
): T | undefined {
  if (lastPayer !== null) {
    const index = queue.findIndex((item) => payerOf(item.jobId) !== lastPayer)
    if (index > 0) return queue.splice(index, 1)[0]
  }
  return queue.shift()
}

/** A timed-out paid check fails (free) instead of re-running; others retry once. */
export function retriesTimeout(job: Pick<JobRecord, 'settlementState'>, retryCount: number): boolean {
  return job.settlementState !== 'authorized' && retryCount <= 1
}
