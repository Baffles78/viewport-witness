import { recordMcpFunnel } from './mcp/funnel.js'
import { MCP_SERVER_IDENTITY } from './discovery/descriptor.js'
import { reconcileJobStatus } from './job-reconciliation.js'
import type { Request, Response, Router } from 'express'
import { Router as createRouter } from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createPaymentWrapper, MCP_PAYMENT_META_KEY, type MCPToolContext } from '@x402/mcp'
import { createCdpFacilitatorClient } from './cdp/facilitator.js'
import { x402ResourceServer } from '@x402/core/server'
import type { Network, PaymentRequirements } from '@x402/core/types'
import {
  describePayment,
  legacyMcpPaymentId,
  payerCustomerId,
  replayAllowed,
  type PaymentDescription,
} from './payment/identity.js'
import { ExactEvmScheme } from '@x402/evm/exact/server'
import { ExactSvmScheme } from '@x402/svm/exact/server'
import { z } from 'zod'
import { visualExclusionsSchema, normalizeVisualExclusions, type VisualExclusions } from './visual-exclusions.js'
import type { Config } from './config.js'
import type { JobStore } from './db.js'
import { PUBLIC_BASE_URL } from './public.js'
import { validatePublicHttpsUrl } from './ssrf.js'
import type { VerifyCheck } from './types.js'
import type { WorkerRunner } from './worker/runner.js'
import { assertionsSchema, jsonResult, publicPageUrlSchema, type ToolResult } from './mcp/tool-schemas.js'
import { registerGetReportTool } from './mcp/get-report.js'
import { mcpFeedbackInvitation } from './feedback/invitation.js'
import { mcpSetupGuidance } from './mcp/setup-guidance.js'
import { createProductJob, hasCompleteBaselineScreenshots } from './api/routes/products.js'
import { sameJobIntent, type JobIntent } from './idempotency-replay.js'
import { randomUUID } from 'node:crypto'
import { DEFAULT_PAYMENT_UNRESOLVED_LIMIT, DEFAULT_PAYMENT_UNRESOLVED_PER_PAYER, DEFAULT_SOLANA_SETTLE_WINDOW_SECONDS } from './config.js'
import { admissionPausedBody, admitVerifiedPayment, notAdmittedReply, type AdmissionContext } from './payment/admission.js'
import { replayBody } from './payment/http-admission.js'
import { verifyMcpPayment } from './mcp/paid-admission.js'

// Kept for callers and tests that compare against pre-unification MCP ids.
export const mcpPaymentFingerprint = legacyMcpPaymentId

async function createMcpPaymentContext(cfg: Config): Promise<{
  server: x402ResourceServer
  requirements: Record<
    'check' | 'verify' | 'compare' | 'extract' | 'security',
    PaymentRequirements[]
  >
} | null> {
  if (cfg.PAYMENT_MODE === 'test') return null
  if (!cfg.CDP_API_KEY_ID || !cfg.CDP_API_KEY_SECRET) throw new Error('mcp_payment_not_configured')
  const baseNetwork: Network = cfg.PAYMENT_MODE === 'production' ? 'eip155:8453' : 'eip155:84532'
  const solanaNetwork: Network =
    cfg.PAYMENT_MODE === 'production'
      ? 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
      : 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
  const facilitator = createCdpFacilitatorClient({
    apiKeyId: cfg.CDP_API_KEY_ID,
    apiKeySecret: cfg.CDP_API_KEY_SECRET,
    ...(cfg.FACILITATOR_URL ? { baseUrl: cfg.FACILITATOR_URL } : {}),
  })
  const server = new x402ResourceServer(facilitator).register(baseNetwork, new ExactEvmScheme())
  if (cfg.ENABLE_SOLANA_PAYMENTS) server.register(solanaNetwork, new ExactSvmScheme())
  // Paid calls are verified here (read-only) and settled by the worker only
  // after the check completes; x402 never settles an MCP call itself.
  await server.initialize()
  const build = async (price: string): Promise<PaymentRequirements[]> => {
    const options = [
      { scheme: 'exact', network: baseNetwork, payTo: cfg.PAY_TO, price: `$${price}` },
      ...(cfg.ENABLE_SOLANA_PAYMENTS
        ? [
            {
              scheme: 'exact',
              network: solanaNetwork,
              payTo:
                cfg.PAYMENT_MODE === 'production'
                  ? cfg.SOLANA_REVENUE_PAY_TO
                  : cfg.SOLANA_TEST_PAY_TO,
              price: `$${price}`,
            },
          ]
        : []),
    ]
    return server.buildPaymentRequirementsFromOptions(options, {})
  }
  return {
    server,
    requirements: {
      check: await build(cfg.PRICE_USDC),
      verify: await build(cfg.VERIFY_PRICE_USDC),
      compare: await build(cfg.COMPARE_PRICE_USDC),
      extract: await build(cfg.EXTRACT_PRICE_USDC),
      security: await build(cfg.SECURITY_PRICE_USDC),
    },
  }
}

export function createMcpRouter(store: JobStore, runner: WorkerRunner, cfg: Config): Router {
  const router = createRouter()
  const inFlightPayments = new Map<string, Promise<void>>()
  let paymentContextPromise: ReturnType<typeof createMcpPaymentContext> | undefined
  const getPaymentContext = (): ReturnType<typeof createMcpPaymentContext> => {
    paymentContextPromise ??= createMcpPaymentContext(cfg)
    return paymentContextPromise
  }

  async function buildServer(): Promise<McpServer> {
    const mcp = new McpServer({ ...MCP_SERVER_IDENTITY }, { instructions: `${mcpSetupGuidance} ${mcpFeedbackInvitation}` })
    const context = await getPaymentContext()
    const intentForTool = (
      tier: 'check' | 'verify' | 'compare' | 'extract' | 'security',
      args: Record<string, unknown>,
    ): JobIntent => ({
      kind: tier,
      url: typeof args['url'] === 'string' ? args['url'] : '',
      ...(tier === 'verify' && Array.isArray(args['assertions'])
        ? { assertions: args['assertions'] as VerifyCheck[] } : {}),
      ...(tier === 'compare' && typeof args['baselineJobId'] === 'string'
        ? { baselineJobId: args['baselineJobId'] } : {}),
      ...(tier === 'compare' && args['visualExclusions'] !== undefined
        ? { visualExclusions: normalizeVisualExclusions(args['visualExclusions']) } : {}),
      ...(tier === 'extract' && typeof args['maxOutputTokens'] === 'number'
        ? { maxOutputTokens: args['maxOutputTokens'] } : {}),
    })
    const wrap = <T extends Record<string, unknown>>(
      tier: 'check' | 'verify' | 'compare' | 'extract' | 'security',
      handler: (args: T, context: MCPToolContext) => Promise<ToolResult>,
    ) => {
      if (!context) {
        return (args: T, extra: unknown): Promise<ToolResult> => {
          if (!runner.isHealthy()) {
            return Promise.resolve(jsonResult({ error: 'worker_unavailable', code: 'worker_unavailable' }, true))
          }
          const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
          return handler(args, {
            toolName:
              tier === 'check'
                ? 'check_page'
                : tier === 'security'
                  ? 'web_release_gate'
                  : `${tier}_page`,
            arguments: args,
            ...(meta ? { meta } : {}),
          })
        }
      }
      const toolName = tier === 'check' ? 'check_page' : tier === 'security' ? 'web_release_gate' : `${tier}_page`
      // Unsigned calls only: x402 returns the payment-required result.
      const challenge = createPaymentWrapper(context.server, {
        accepts: context.requirements[tier],
        resource: { url: `mcp://tool/${toolName}` },
      })(handler)
      const replayResult = (
        existing: import('./types.js').JobRecord,
        args: T,
        described: PaymentDescription | undefined,
      ): ToolResult => {
        if (!replayAllowed(existing, described) || !sameJobIntent(existing, intentForTool(tier, args))) {
          return jsonResult({ error: 'payment_replay_conflict', nextAction: 'stop' }, true)
        }
        return jsonResult({ ...replayBody(existing, cfg.PAYMENT_MODE), paymentReplay: true })
      }
      return async (args: T, extra: unknown) => {
        const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
        const paymentPayload = meta?.[MCP_PAYMENT_META_KEY]
        const described = describePayment(paymentPayload)
        const paymentId = described?.id
        const legacyId = legacyMcpPaymentId(paymentPayload)
        const paymentAliases = legacyId ? [legacyId] : []
        const findExisting = (): import('./types.js').JobRecord | null => {
          for (const id of [paymentId, ...paymentAliases]) {
            const found = id ? store.getJobByPaymentId(id) : null
            if (found) return found
          }
          return null
        }
        if (paymentId) {
          const existing = findExisting()
          if (existing) return replayResult(existing, args, described)
          let inFlight = inFlightPayments.get(paymentId)
          while (inFlight) {
            await inFlight
            const completedRace = findExisting()
            if (completedRace) return replayResult(completedRace, args, described)
            inFlight = inFlightPayments.get(paymentId)
          }
        }
        if (!runner.isHealthy()) {
          return jsonResult({ error: 'worker_unavailable', code: 'worker_unavailable' }, true)
        }
        if (paymentPayload === undefined) return challenge(args, extra)
        const customerId = described ? payerCustomerId(described.payer, cfg.CUSTOMER_HASH_SECRET) : undefined
        if (!paymentId || !customerId) {
          // Fail closed: an attempt that cannot be identified or bounded never
          // reaches the facilitator.
          return jsonResult({
            error: 'payment_unrecognized',
            code: 'payment_unrecognized',
            detail: 'The payment could not be identified. Nothing was charged.',
          }, true)
        }
        // Validate the work before the payment is verified or stored.
        const invalid = await preflightTool(tier, args)
        if (invalid) return invalid
        const paused = admissionPausedBody(store, cfg.PAYMENT_UNRESOLVED_LIMIT ?? DEFAULT_PAYMENT_UNRESOLVED_LIMIT)
        if (paused) return jsonResult(paused, true)
        let releasePayment: (() => void) | undefined
        inFlightPayments.set(paymentId, new Promise<void>((resolve) => { releasePayment = resolve }))
        try {
          const verified = await verifyMcpPayment(context.server, context.requirements[tier], toolName, paymentPayload)
          if (!verified.ok) {
            const code = verified.unavailable ? 'payment_verification_unavailable' : 'payment_invalid'
            return jsonResult({ error: code, code, reason: verified.reason, detail: 'Nothing was charged.' }, true)
          }
          const ctx: AdmissionContext = {
            jobId: randomUUID(),
            paymentId,
            paymentProof: described.proof,
            ...(paymentAliases.length ? { paymentAliases } : {}),
            customerId,
            intent: intentForTool(tier, args),
            expiresAt: Date.now() + cfg.RETENTION_DAYS * 24 * 60 * 60 * 1000,
          }
          const admitted = admitVerifiedPayment(store, ctx, verified.payload, verified.requirements, {
            unresolvedLimit: cfg.PAYMENT_UNRESOLVED_LIMIT ?? DEFAULT_PAYMENT_UNRESOLVED_LIMIT,
            payerUnresolvedLimit: cfg.PAYMENT_UNRESOLVED_PER_PAYER ?? DEFAULT_PAYMENT_UNRESOLVED_PER_PAYER,
            solanaSettleWindowMs: (cfg.PAYMENT_SOLANA_SETTLE_WINDOW_SECONDS ?? DEFAULT_SOLANA_SETTLE_WINDOW_SECONDS) * 1000,
          })
          if (!admitted.admitted) {
            if (admitted.reason === 'payment_exists' && admitted.existing) return replayResult(admitted.existing, args, described)
            return jsonResult(notAdmittedReply(admitted.reason).body, true)
          }
          const accepted = await createProductJob({ store, runner, cfg, kind: tier, url: ctx.intent.url, admittedJobId: ctx.jobId })
          return jsonResult({ ...accepted, ...reconcileJobStatus(accepted.status as import('./types.js').JobStatus) })
        } finally {
          releasePayment?.()
          inFlightPayments.delete(paymentId)
        }
      }
    }

    // Pre-payment validation shared by the paid wrapper and the handlers.
    const preflightTool = async (
      tier: 'check' | 'verify' | 'compare' | 'extract' | 'security',
      args: Record<string, unknown>,
    ): Promise<ToolResult | null> => {
      const url = typeof args['url'] === 'string' ? args['url'] : ''
      const valid = await validatePublicHttpsUrl(url)
      if (tier === 'compare') {
        if (!visualExclusionsSchema.optional().safeParse(args['visualExclusions']).success) {
          return jsonResult({ error: 'invalid_visual_exclusions', code: 'invalid_visual_exclusions' }, true)
        }
        const baselineJobId = typeof args['baselineJobId'] === 'string' ? args['baselineJobId'] : ''
        const baseline = store.getJob(baselineJobId)
        if (
          !valid.valid ||
          !baseline ||
          baseline.status !== 'complete' ||
          !baseline.reportPath ||
          baseline.expiresAt <= Date.now() ||
          !hasCompleteBaselineScreenshots(store, baseline.id)
        ) {
          return jsonResult({ error: 'baseline_or_url_unavailable' }, true)
        }
        return null
      }
      if (!valid.valid) return jsonResult({ error: 'invalid_url', code: valid.reason }, true)
      return null
    }

    // Test mode creates the job directly; paid calls are admitted by the
    // wrapper above and never reach this helper.
    const createToolJob = async (
      tier: 'check' | 'verify' | 'compare' | 'extract' | 'security',
      args: Record<string, unknown>,
      fields: Omit<Parameters<typeof createProductJob>[0], 'store' | 'runner' | 'cfg' | 'kind'>,
    ): Promise<ToolResult> => {
      // Paid calls are admitted by the wrapper and never reach a handler.
      if (context) return jsonResult({ error: 'payment_admission_unavailable' }, true)
      const invalid = await preflightTool(tier, args)
      if (invalid) return invalid
      return jsonResult(await createProductJob({ store, runner, cfg, kind: tier, ...fields }))
    }

    mcp.tool(
      'check_page',
      `Choose this for broad website testing when the caller wants screenshots, responsive layout checks, accessibility findings, console/network errors, performance evidence, and a release diagnosis across phone portrait, phone landscape, and desktop. For explicit pass/fail assertions use verify_page instead. Costs $${cfg.PRICE_USDC} USDC via x402. The payment is verified first and settles only if the check completes and its report is stored; a failed check is not charged, and neither is one that completes with an INCONCLUSIVE result (that report is delivered free; for PASS and FAIL the service sends the payment for settlement if it can before the settlement deadline and releases the report once settlement is confirmed). Settlement reduces the payer's balance and cannot be undone by this tool. The target website is not modified. Requires an x402-aware client to authorise payment; standard AI assistants cannot automatically sign x402. ${mcpFeedbackInvitation}`,
      { url: publicPageUrlSchema },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      wrap('check', async ({ url }: { url: string }) => createToolJob('check', { url }, { url })),
    )

    mcp.tool(
      'verify_page',
      `Use for explicit pass/fail assertions or a visible selector count across three viewports. For broad exploratory browser QA use check_page instead. Assertion types: noHorizontalOverflow, noConsoleErrors, textVisible, titleIncludes, selectorExists, selectorVisible. One visibleSelectorCount observation can be requested on its own or with assertions. Optional captureReady waits for the first matching CSS element to be visible; missing readiness is inconclusive. Costs $${cfg.VERIFY_PRICE_USDC} USDC via x402. The payment is verified first and settles only if the check completes and its report is stored; a failed check is not charged, and neither is one that completes with an INCONCLUSIVE result (that report is delivered free; for PASS and FAIL the service sends the payment for settlement if it can before the settlement deadline and releases the report once settlement is confirmed). Settlement reduces the payer's balance and cannot be undone by this tool. The target website is not modified. Requires an x402-aware client; standard AI assistants cannot automatically sign x402. ${mcpFeedbackInvitation}`,
      {
        url: publicPageUrlSchema,
        assertions: assertionsSchema,
      },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      wrap(
        'verify',
        async ({ url, assertions }: { url: string; assertions: VerifyCheck[] }) =>
          createToolJob('verify', { url, assertions }, { url, assertions }),
      ),
    )

    mcp.tool(
      'compare_page',
      `Choose this for visual regression testing after check_page has produced a completed, unexpired baseline. Compares screenshots and QA evidence, returning pixel-diff percentages, new or resolved accessibility issues, error deltas, performance evidence, and diagnosis. Compare inherits captureReady from a Verify baseline that requested it; both captures must establish readiness. Optional visualExclusions mask explicit rectangles only in visual diffs; raw changes and nonvisual findings remain. Costs $${cfg.COMPARE_PRICE_USDC} USDC via x402. The payment is verified first and settles only if the check completes and its report is stored; a failed check is not charged, and neither is one that completes with an INCONCLUSIVE result (that report is delivered free; for PASS and FAIL the service sends the payment for settlement if it can before the settlement deadline and releases the report once settlement is confirmed). Settlement reduces the payer's balance and cannot be undone by this tool. The target website and existing baseline report are not modified. Requires an x402-aware client; standard AI assistants cannot automatically sign x402. ${mcpFeedbackInvitation}`,
      {
        url: publicPageUrlSchema,
        baselineJobId: z
          .string()
          .uuid()
          .describe(
            'Completed, unexpired ViewportWitness check job to use as the visual baseline.',
          ),
        visualExclusions: visualExclusionsSchema.optional(),
      },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      wrap(
        'compare',
        async ({ url, baselineJobId, visualExclusions }: { url: string; baselineJobId: string; visualExclusions?: VisualExclusions | undefined }) => {
          const fields = { url, baselineJobId, ...(visualExclusions ? { visualExclusions } : {}) }
          return createToolJob('compare', fields, fields)
        },
      ),
    )

    mcp.tool(
      'extract_page',
      `Choose this when an agent needs the readable content of a public webpage as deterministic clean Markdown, without screenshots or browser execution. Costs $${cfg.EXTRACT_PRICE_USDC} USDC via x402. The payment is verified first and settles only if the check completes and its report is stored; a failed check is not charged. Settlement reduces the payer's balance and cannot be undone by this tool. The target website is not modified. Requires an x402-aware client to authorize payment. ${mcpFeedbackInvitation}`,
      {
        url: publicPageUrlSchema,
        maxOutputTokens: z
          .number()
          .int()
          .min(500)
          .max(12_000)
          .optional()
          .describe('Optional approximate output budget from 500 to 12000 tokens.'),
      },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      wrap(
        'extract',
        async ({ url, maxOutputTokens }: { url: string; maxOutputTokens: number | undefined }) =>
          createToolJob(
            'extract',
            { url, ...(maxOutputTokens ? { maxOutputTokens } : {}) },
            { url, ...(maxOutputTokens ? { maxOutputTokens } : {}) },
          ),
      ),
    )

    mcp.tool(
      'web_release_gate',
      `Choose this for a passive website release-security review of headers, cookie flags, mixed content, cross-origin script integrity, and server disclosure. It does not run browser QA, probe the site, execute code, or replace a security audit. Costs $${cfg.SECURITY_PRICE_USDC} USDC via x402. The payment is verified first and settles only if the check completes and its report is stored; a failed check is not charged. A completed scan with a definite answer (PASS, FAIL, or INCONCLUSIVE because it confirmed only medium or low findings) has its payment sent for settlement if that can happen before the settlement deadline, and its report released once settlement is confirmed; a clean scan is a PASS. Settlement reduces the payer's balance and cannot be undone by this tool. The target website is not modified. Requires an x402-aware client to authorize payment. ${mcpFeedbackInvitation}`,
      { url: publicPageUrlSchema },
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      wrap('security', async ({ url }: { url: string }) => createToolJob('security', { url }, { url })),
    )

    registerGetReportTool(mcp, store, cfg.SCREENSHOTS_DIR, cfg.COMPARE_PRICE_USDC, cfg.PAYMENT_MODE)
    return mcp
  }

  router.post('/mcp', async (req: Request, res: Response) => {
    const rawHost = req.header('host') ?? ''
    let hostname = ''
    try {
      hostname = new URL(`http://${rawHost}`).hostname
    } catch {
      res.status(403).json({ error: 'invalid_host' })
      return
    }
    const allowedHostnames = new Set([new URL(PUBLIC_BASE_URL).hostname, 'localhost', '127.0.0.1'])
    if (!allowedHostnames.has(hostname)) {
      res.status(403).json({ error: 'invalid_host' })
      return
    }
    recordMcpFunnel(store, cfg.PAYMENT_MODE, req, res)
    const server = await buildServer()
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined as never,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: [rawHost],
    })
    try {
      await server.connect(transport as unknown as Parameters<typeof server.connect>[0])
      await transport.handleRequest(req, res, req.body)
    } catch {
      if (!res.headersSent)
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        })
    } finally {
      await transport.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }
  })
  router.get('/mcp', (_req, res) => res.status(405).json({ error: 'method_not_allowed' }))
  router.delete('/mcp', (_req, res) => res.status(405).json({ error: 'method_not_allowed' }))
  return router
}
