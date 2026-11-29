import { z } from 'zod'
import { withErrorFeedback } from '../feedback/invitation.js'

// Shared MCP tool result shape and input schemas.
export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export function jsonResult(value: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(withErrorFeedback(value, isError)) }],
    ...(isError ? { isError: true } : {}),
  }
}

export { verifyChecksSchema as assertionsSchema } from '../verify-checks.js'

export const publicPageUrlSchema = z
  .string()
  .url()
  .max(2048)
  .describe(
    'Public HTTPS page URL. Private, loopback, credentialed, and non-HTTPS URLs are rejected.',
  )
