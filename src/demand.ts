import type { RequestHandler } from 'express'
import type { JobStore } from './db.js'
import type { PaymentMode } from './types.js'
import { quickstartRunHash as demandSession } from './quickstart-attribution.js'
import { growthSource } from './growth.js'

export function demandMiddleware(store: JobStore, mode: PaymentMode): RequestHandler {
  return (req, res, next) => {
    const session = demandSession(
      req.headers['x-viewportwitness-session'] ?? req.headers['x-viewportwitness-quickstart-run'],
    )
    const source = growthSource(req.headers['x-viewportwitness-source'])
    const products: Record<string, string> = {
      '/v1/checks': 'check',
      '/v1/verify': 'verify',
      '/v1/compare': 'compare',
      '/v1/extract': 'extract',
      '/v1/security-gate': 'security',
    }
    const product = products[req.path]
    if (
      req.method === 'POST' &&
      product &&
      (req.headers['payment-signature'] || req.headers['x-payment'])
    )
      store.demand.record(session, product, 'payment_attempt', source, mode)
    res.once('finish', () => {
      if (req.method === 'GET' && res.statusCode < 400) {
        if (['/', '/agents', '/.well-known/x402', '/.well-known/mcp.json', '/.well-known/mcp/server-card.json'].includes(req.path))
          store.demand.record(session, 'discovery', 'discovery', source, mode)
        if (['/quickstart', '/openapi.json', '/skill.md', '/llms.txt'].includes(req.path))
          store.demand.record(session, 'discovery', 'documentation', source, mode)
        if (res.statusCode === 200) {
          const match = /^\/v1\/checks\/([0-9a-f-]{36})(\/(screenshots|diffs)\/[^/]+)?$/i.exec(
            req.path,
          )
          if (match && (match[2] || res.locals['demandReportDelivered']))
            store.demand.retrieved(match[1]!, Boolean(match[2]), source)
        }
      }
      if (req.method === 'POST' && product) {
        if (res.statusCode === 402) store.demand.record(session, product, 'preview', source, mode)
        if (
          res.statusCode === 402 &&
          (req.headers['payment-signature'] || req.headers['x-payment'])
        )
          store.demand.record(session, product, 'payment_rejected', source, mode)
        if (res.statusCode === 503)
          store.demand.record(session, product, 'service_unavailable', source, mode)
      }
    })
    next()
  }
}
export const usefulnessInvitation = {
  endpoint: '/v1/report-feedback',
  method: 'POST',
  optional: true,
  instruction:
    'Only submit caller-authorized feedback. Send jobId, useful (boolean), and reason: found_issue, confirmed_ready, saved_time, missed_issue, unclear, already_covered, or other. No purchase needed. One response per job; retrieval is not evidence of usefulness.',
}
