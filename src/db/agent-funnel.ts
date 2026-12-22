// Agent-side revenue funnel from anonymous daily counters and retained settled jobs:
// discovery -> connect -> first call -> payment attempt -> first paid call -> repeat payer.
// Counts are requests and wallet-hash identities, not verified people. Test and monitor
// traffic is excluded.
import type { DatabaseSync } from 'node:sqlite'

const DAY = 86400000
const STAGES: Array<{ stage: string; events: string[]; minus?: string[] }> = [
  { stage: 'discovery', events: ['document_request', 'quickstart_open'] },
  { stage: 'mcp_connect', events: ['mcp_initialize'] },
  { stage: 'mcp_tools_list', events: ['mcp_tools_list'] },
  // A signed request that is rejected with 402 is also an unpaid_challenge; remove it here so
  // it counts once, as a payment attempt.
  { stage: 'first_call_unpaid', events: ['unpaid_challenge', 'mcp_tool_call'], minus: ['payment_rejected_response'] },
  { stage: 'payment_attempt', events: ['payment_header_attempt', 'mcp_payment_attempt'] },
  { stage: 'paid_job_accepted', events: ['accepted_paid_job'] },
]

export function summarizeAgentFunnel(db: DatabaseSync, now: number, excludedJobIds: string[] = []) {
  try {
    const from = new Date(now - 29 * DAY).toISOString().slice(0, 10)
    const to = new Date(now).toISOString().slice(0, 10)
    const rows = db
      .prepare(
        `SELECT source,event,SUM(count) AS n FROM growth_daily
         WHERE day>=? AND day<=? AND mode='production' AND source NOT IN ('monitor','test-client')
         GROUP BY source,event`,
      )
      .all(from, to)
    const stages = STAGES.map(({ stage, events, minus = [] }) => {
      // Sum every row per source first and clamp afterwards, so a subtraction that is read before
      // its matching addition is not lost.
      const sums: Record<string, number> = {}
      for (const r of rows) {
        const sign = events.includes(String(r.event)) ? 1 : minus.includes(String(r.event)) ? -1 : 0
        if (sign) sums[String(r.source)] = (sums[String(r.source)] ?? 0) + sign * Number(r.n)
      }
      const bySource: Record<string, number> = {}
      let total = 0
      for (const [source, n] of Object.entries(sums)) {
        if (n <= 0) continue
        bySource[source] = n
        total += n
      }
      return { stage, events: total, bySource }
    })
    const excluded = new Set(excludedJobIds)
    const first = new Map<string, number>()
    const jobs = new Map<string, number>()
    for (const r of db
      .prepare(
        `SELECT customer_id,job_id,at FROM demand_jobs
         WHERE customer_id IS NOT NULL AND source NOT IN ('monitor','test-client') AND evaluation=0`,
      )
      .all()) {
      if (excluded.has(String(r.job_id))) continue
      const id = String(r.customer_id)
      first.set(id, Math.min(first.get(id) ?? Infinity, Number(r.at)))
      jobs.set(id, (jobs.get(id) ?? 0) + 1)
    }
    const since = now - 30 * DAY
    return {
      available: true,
      windowDays: 30,
      stages,
      payers: {
        firstPaidCallsInWindow: [...first.values()].filter((t) => t >= since).length,
        repeatPayers: [...jobs.values()].filter((n) => n > 1).length,
        distinctPayers: first.size,
      },
      limitations: [
        'Stage counts are requests, not unique agents. The first-paid-call count is distinct hashed payer identities whose earliest retained non-evaluation settled job falls in the window.',
        'Settled-job history is retained for the purchase window only; an older first purchase can be counted as new.',
        'Source labels are caller-declared. MCP calls are counted from the JSON-RPC method and the presence of an x402 payment key, not from a verified payment.',
      ],
    }
  } catch {
    return { available: false, reason: 'Agent funnel unavailable; do not interpret as zero.' }
  }
}
