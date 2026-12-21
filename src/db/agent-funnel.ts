// Agent-side revenue funnel from anonymous daily counters and retained settled jobs:
// discovery -> connect -> first call -> payment attempt -> first paid call -> repeat payer.
// Counts are requests and wallet-hash identities, not verified people. Test and monitor
// traffic is excluded.
import type { DatabaseSync } from 'node:sqlite'

const DAY = 86400000
const STAGES: Array<{ stage: string; events: string[] }> = [
  { stage: 'discovery', events: ['document_request', 'quickstart_open'] },
  { stage: 'mcp_connect', events: ['mcp_initialize'] },
  { stage: 'mcp_tools_list', events: ['mcp_tools_list'] },
  { stage: 'first_call_unpaid', events: ['unpaid_challenge', 'mcp_tool_call'] },
  { stage: 'payment_attempt', events: ['payment_header_attempt', 'mcp_payment_attempt'] },
  { stage: 'paid_job_accepted', events: ['accepted_paid_job'] },
]

export function summarizeAgentFunnel(db: DatabaseSync, now: number) {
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
    const stages = STAGES.map(({ stage, events }) => {
      const bySource: Record<string, number> = {}
      let total = 0
      for (const r of rows)
        if (events.includes(String(r.event))) {
          bySource[String(r.source)] = (bySource[String(r.source)] ?? 0) + Number(r.n)
          total += Number(r.n)
        }
      return { stage, events: total, bySource }
    })
    const first = new Map<string, number>()
    const jobs = new Map<string, number>()
    for (const r of db
      .prepare(
        `SELECT customer_id,MIN(at) AS first,COUNT(*) AS jobs FROM demand_jobs
         WHERE customer_id IS NOT NULL AND source NOT IN ('monitor','test-client') AND evaluation=0
         GROUP BY customer_id`,
      )
      .all()) {
      first.set(String(r.customer_id), Number(r.first))
      jobs.set(String(r.customer_id), Number(r.jobs))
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
