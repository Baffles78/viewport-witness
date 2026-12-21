/**
 * MCP paid admission (charge on success).
 *
 * Mirrors the HTTP path: the facilitator verifies the signed payment
 * (read-only), a verified payment becomes one queued job holding the signed
 * payment, and nothing settles until the job's check completes.
 */

import type { x402ResourceServer } from '@x402/core/server'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'

export type McpVerification =
  | { ok: true; payload: PaymentPayload; requirements: PaymentRequirements }
  | { ok: false; reason: string; unavailable?: boolean }

/** Read-only verification of an MCP payment against one tool's price list. */
export async function verifyMcpPayment(
  server: x402ResourceServer,
  accepts: PaymentRequirements[],
  toolName: string,
  rawPayload: unknown,
): Promise<McpVerification> {
  if (!rawPayload || typeof rawPayload !== 'object') return { ok: false, reason: 'invalid_payment' }
  const payload = rawPayload as PaymentPayload
  const transport = { toolName, meta: {} }
  try {
    const required = await server.createPaymentRequiredResponse(
      accepts,
      { url: `mcp://tool/${toolName}`, description: `Tool: ${toolName}`, mimeType: 'application/json' },
      undefined,
      undefined,
      transport,
    )
    const requirements = server.findMatchingRequirements(required.accepts, payload)
    if (!requirements) return { ok: false, reason: 'no_matching_payment_requirements' }
    const extensions = server.validateExtensions(required, payload)
    if (!extensions.valid) return { ok: false, reason: extensions.invalidReason ?? 'invalid_payment_extensions' }
    const verified = await server.verifyPayment(payload, requirements, undefined, transport)
    if (!verified.isValid) return { ok: false, reason: verified.invalidReason ?? 'invalid_payment' }
    return { ok: true, payload, requirements }
  } catch {
    return { ok: false, reason: 'payment_verification_unavailable', unavailable: true }
  }
}
