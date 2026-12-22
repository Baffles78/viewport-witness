// Anonymous server-side funnel counters for the MCP path, which the HTTP growth middleware
// cannot see (the body is JSON-RPC on one URL). Only the JSON-RPC method, the tool name from a
// fixed allowlist and whether a payment key is present are read; nothing else is kept.
import type { Request, Response } from 'express'
import { MCP_PAYMENT_META_KEY } from '@x402/mcp'
import type { JobStore } from '../db.js'
import { growthSource, type GrowthEvent, type GrowthProduct } from '../growth.js'
import type { PaymentMode } from '../types.js'

const TOOL_PRODUCT: Record<string, GrowthProduct> = {
  check_page: 'check',
  verify_page: 'verify',
  compare_page: 'compare',
  extract_page: 'extract',
  web_release_gate: 'security',
}

type RpcMessage = { method?: unknown; params?: { name?: unknown; _meta?: unknown } }

// Runs after the response is sent and only for requests the transport accepted, so a rejected
// or malformed message adds no counts and the SQLite write never delays the reply.
export function recordMcpFunnel(store: JobStore, mode: PaymentMode, req: Request, res: Response): void {
  res.once('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return
    countMcpFunnel(store, mode, req)
  })
}

function countMcpFunnel(store: JobStore, mode: PaymentMode, req: Request): void {
  try {
    const source = growthSource(req.headers['x-viewportwitness-source'])
    const label = source === 'unknown' ? 'mcp' : source
    const body: unknown = req.body
    const messages = (Array.isArray(body) ? body : [body]) as RpcMessage[]
    for (const m of messages.slice(0, 20)) {
      if (!m || typeof m !== 'object') continue
      let event: GrowthEvent | undefined
      let product: GrowthProduct = 'discovery'
      if (m.method === 'initialize') event = 'mcp_initialize'
      else if (m.method === 'tools/list') event = 'mcp_tools_list'
      else if (m.method === 'tools/call') {
        const tool = typeof m.params?.name === 'string' ? TOOL_PRODUCT[m.params.name] : undefined
        if (!tool) continue
        product = tool
        const meta = m.params?._meta
        const paid =
          meta !== null && typeof meta === 'object' && MCP_PAYMENT_META_KEY in (meta as object)
        event = paid ? 'mcp_payment_attempt' : 'mcp_tool_call'
      }
      if (event) store.recordGrowth(product, label, event, mode)
    }
  } catch {
    /* Measurement must never affect an MCP response. */
  }
}
