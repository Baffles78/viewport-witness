/**
 * x402 payment adapter.
 *
 * Test mode deliberately bypasses payment and never claims settlement. Paid
 * modes use the official x402 v2 packages. Job routes use the `authorization`
 * flow: the payment is verified before the job is queued and settled only
 * after the check succeeds (src/payment/settlement.ts). `/v1/history` keeps
 * the `upfront` flow.
 *
 * Testnet and production use Coinbase CDP API key authentication. The official
 * CDP SDK binds a short-lived JWT to each facilitator endpoint. Credentials are
 * never logged and the receiver wallet needs no signing key on this server.
 */

import { createHash, createHmac } from 'node:crypto'
import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { createCdpFacilitatorClient } from '../cdp/facilitator.js'
import { paymentMiddleware } from '@x402/express'
import { x402HTTPResourceServer, x402ResourceServer } from '@x402/core/server'
import type { PaymentOption } from '@x402/core/http'
import type { Network } from '@x402/core/types'
import { ExactEvmScheme } from '@x402/evm/exact/server'
import { ExactSvmScheme } from '@x402/svm/exact/server'
import {
  decodeTransactionFromPayload,
  getTokenPayerFromTransaction,
  validateSvmAddress,
} from '@x402/svm'
import { bazaarResourceServerExtension } from '@x402/extensions/bazaar'
import { createBazaarDiscovery } from './bazaar-discovery.js'
export { createBazaarDiscovery } from './bazaar-discovery.js'
import { decodePaymentHeader, legacyHeaderPaymentId, legacyMcpPaymentId, paymentIdentity } from './identity.js'
import type { PaymentMode } from '../types.js'
import type { JobStore } from '../db.js'
import type { JobIntent } from '../idempotency-replay.js'
import { createHttpAdmission } from './http-admission.js'

export interface PaymentResult {
  /** True only when x402 settled before the handler (routes without admission). */
  settled: boolean
  paymentId?: string
  customerId?: string
  mode: PaymentMode
  /**
   * Durable job admitted after the facilitator verified the payment. Nothing
   * is charged yet: the payment settles only if the job's check completes.
   */
  admittedJobId?: string
}

/** A paid request may proceed: settled up front, or verified and admitted. */
export function paymentAccepted(result: PaymentResult | undefined): boolean {
  return result?.settled === true || Boolean(result?.admittedJobId)
}

export const DEFAULT_SOLANA_SETTLE_WINDOW_MS = 45_000

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      paymentResult?: PaymentResult
      /** Validated work, set by the route before the paid middleware runs. */
      jobIntent?: JobIntent
    }
  }
}

export interface PaymentAdmissionOptions {
  store: JobStore
  unresolvedLimit: number
  /** Unresolved attempts one payer may hold; omitted means no per-payer cap. */
  payerUnresolvedLimit?: number
  retentionDays: number
  /** How long a Solana payment is assumed to stay settleable after admission. */
  solanaSettleWindowMs?: number
}

export interface PaymentMiddlewareOptions {
  payTo: string
  solanaPayTo?: string | undefined
  enableSolana?: boolean | undefined
  priceUsdc: string
  mode: PaymentMode
  enableMainnet: boolean
  facilitatorUrl?: string | undefined
  cdpApiKeyId?: string | undefined
  cdpApiKeySecret?: string | undefined
  customerHashSecret?: string | undefined
  route?:
    | 'POST /v1/checks'
    | 'POST /v1/verify'
    | 'POST /v1/compare'
    | 'POST /v1/extract'
    | 'POST /v1/security-gate'
    | 'POST /v1/history'
  description?: string
  /** Verify, admit, and settle only after a successful check (job-creating routes). */
  admission?: PaymentAdmissionOptions | undefined
}

/** Marketplace descriptions for each paid route, shared by the app and tests. */
export const PAID_ROUTE_DESCRIPTIONS = {
  'POST /v1/checks':
    'Check a public website before deploy: test mobile website layout, accessibility, browser errors and screenshots across three viewports',
  'POST /v1/verify':
    'Verify text, elements and layout on a public website across phone and desktop sizes',
  'POST /v1/compare': 'Visual and QA comparison against a completed baseline job',
  'POST /v1/extract': 'DOM to Markdown: extract readable content from a public HTML webpage',
  'POST /v1/security-gate': 'Passive public web release security gate',
  'POST /v1/history':
    'Page history archive: past ViewportWitness screenshots and QA findings for one public URL',
} as const

export interface PaymentDiscovery {
  version: string
  paymentRequired: boolean
  price: string
  asset: string
  network: string
  payTo: string
  accepts: Array<{
    scheme: 'exact'
    network: string
    asset: 'USDC'
    payTo: string
  }>
  facilitatorUrl?: string
  testMode: boolean
  // Crawler-facing discovery fields (present when baseUrl is supplied)
  endpoint?: string
  method?: string
  description?: string
  skillMdUrl?: string
  openapiUrl?: string
  products?: Array<{ name: string; endpoint: string; price: string; description: string }>
}

function unavailable(error: string, detail: string): RequestHandler {
  return (_req: Request, res: Response): void => {
    res.status(503).json({ error, detail })
  }
}

// One id per signed payment, whatever its encoding or transport. A header
// that cannot be decoded keeps a raw hash so it can still be serialized; such
// a payment fails verification and is never stored.
export function paymentFingerprint(req: Request): string | undefined {
  const signature = req.header('payment-signature') ?? req.header('x-payment')
  if (!signature) return undefined
  return (
    paymentIdentity(decodePaymentHeader(signature)) ??
    `raw_${createHash('sha256').update(signature).digest('hex')}`
  )
}

// Ids the same payment may carry in rows written before ids were unified.
export function paymentFingerprintAliases(req: Request): string[] {
  const signature = req.header('payment-signature') ?? req.header('x-payment')
  if (!signature) return []
  return [legacyHeaderPaymentId(signature), legacyMcpPaymentId(decodePaymentHeader(signature))].filter(
    (id): id is string => Boolean(id),
  )
}

export function customerFingerprint(
  paymentHeader: string | undefined,
  secret: string | undefined,
): string | undefined {
  if (!paymentHeader || !secret || secret.length < 32 || paymentHeader.length > 64 * 1024) {
    return undefined
  }
  try {
    const envelope = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8')) as {
      accepted?: { network?: unknown }
      payload?: {
        authorization?: { from?: unknown }
        permit2Authorization?: { from?: unknown }
        transaction?: unknown
      }
    }
    const hasAuthorization = envelope.payload?.authorization !== undefined
    const hasPermit2Authorization = envelope.payload?.permit2Authorization !== undefined
    const hasSolanaTransaction = envelope.payload?.transaction !== undefined
    const variantCount =
      Number(hasAuthorization) + Number(hasPermit2Authorization) + Number(hasSolanaTransaction)
    if (variantCount !== 1) {
      return undefined
    }

    let candidate: string
    if (hasSolanaTransaction) {
      if (
        typeof envelope.accepted?.network !== 'string' ||
        !envelope.accepted.network.startsWith('solana:') ||
        typeof envelope.payload?.transaction !== 'string'
      ) {
        return undefined
      }
      const transaction = decodeTransactionFromPayload({
        transaction: envelope.payload.transaction,
      })
      candidate = getTokenPayerFromTransaction(transaction)
      if (!validateSvmAddress(candidate)) {
        return undefined
      }
    } else {
      const evmCandidate = hasAuthorization
        ? envelope.payload?.authorization?.from
        : envelope.payload?.permit2Authorization?.from
      if (typeof evmCandidate !== 'string' || !/^0x[a-fA-F0-9]{40}$/.test(evmCandidate)) {
        return undefined
      }
      candidate = evmCandidate.toLowerCase()
    }
    return `cust_${createHmac('sha256', secret).update(candidate).digest('hex')}`
  } catch {
    return undefined
  }
}

function bazaarTags(route: PaymentMiddlewareOptions['route']): string[] {
  switch (route) {
    case 'POST /v1/verify':
      return ['website-assertions', 'browser-testing', 'regression-testing', 'accessibility', 'qa']
    case 'POST /v1/compare':
      return ['visual-regression', 'screenshot-diff', 'website-testing', 'browser-qa', 'qa']
    case 'POST /v1/extract':
      return [
        'web-to-markdown',
        'html-to-markdown',
        'content-extraction',
        'web-content',
        'markdown',
      ]
    case 'POST /v1/history':
      return ['page-history', 'website-snapshots', 'screenshot-archive', 'browser-qa', 'qa']
    case 'POST /v1/security-gate':
      return [
        'website-security',
        'security-headers',
        'cookie-security',
        'mixed-content',
        'release-gate',
      ]
    default:
      return ['browser-qa', 'website-testing', 'screenshots', 'accessibility', 'responsive-design']
  }
}

export function createPaymentMiddleware(opts: PaymentMiddlewareOptions): RequestHandler {
  const {
    mode,
    enableMainnet,
    facilitatorUrl,
    cdpApiKeyId,
    cdpApiKeySecret,
    customerHashSecret,
    payTo,
    solanaPayTo,
    enableSolana = false,
    priceUsdc,
    route = 'POST /v1/checks',
    description = 'ViewportWitness browser QA report across three viewports',
  } = opts

  if (mode === 'test') {
    return (req: Request, _res: Response, next: NextFunction): void => {
      req.paymentResult = { settled: false, mode: 'test' }
      next()
    }
  }

  if (mode === 'production' && !enableMainnet) {
    return unavailable(
      'mainnet_payments_disabled',
      'Production payment mode requires ENABLE_MAINNET_PAYMENTS=true and a reviewed release.',
    )
  }

  if (!cdpApiKeyId || !cdpApiKeySecret) {
    return unavailable(
      'payment_not_configured',
      'CDP_API_KEY_ID and CDP_API_KEY_SECRET are required for testnet and production payment modes.',
    )
  }

  if (enableSolana && !solanaPayTo) {
    return unavailable(
      'payment_not_configured',
      'A Solana payment destination is required when Solana payments are enabled.',
    )
  }

  const network: Network = mode === 'production' ? 'eip155:8453' : 'eip155:84532'
  const solanaNetwork: Network =
    mode === 'production'
      ? 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
      : 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
  const facilitator = createCdpFacilitatorClient({
    apiKeyId: cdpApiKeyId,
    apiKeySecret: cdpApiKeySecret,
    ...(facilitatorUrl ? { baseUrl: facilitatorUrl } : {}),
  })
  const resourceServer = new x402ResourceServer(facilitator).register(network, new ExactEvmScheme())
  if (enableSolana) {
    resourceServer.register(solanaNetwork, new ExactSvmScheme())
  }
  resourceServer.registerExtension(bazaarResourceServerExtension)
  const bazaarDiscovery = createBazaarDiscovery(route)

  // Job routes verify up front and settle only after a successful check, so
  // they use the default `authorization` flow and x402 never settles them in
  // the request. Routes without admission keep `upfront`: they settle before
  // the handler runs.
  const flowExtra = opts.admission ? {} : { extra: { paymentFlow: 'upfront' } }
  const accepts: PaymentOption[] = [
    { scheme: 'exact' as const, network, payTo, price: `$${priceUsdc}`, ...flowExtra },
    ...(enableSolana && solanaPayTo
      ? [{ scheme: 'exact' as const, network: solanaNetwork, payTo: solanaPayTo, price: `$${priceUsdc}`, ...flowExtra }]
      : []),
  ]
  const routes = {
    [route]: {
      accepts,
      description,
      mimeType: 'application/json',
      serviceName: 'ViewportWitness by Apex Labs',
      tags: bazaarTags(route),
      extensions: bazaarDiscovery,
    },
  }
  // Signed requests on admission routes never reach this middleware.
  const x402 = paymentMiddleware(routes, resourceServer)

  const legacy = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await x402(req, res, (err?: unknown) => {
        if (err) {
          next(err)
          return
        }
        const paymentId = paymentFingerprint(req)
        const paymentHeader = req.header('payment-signature') ?? req.header('x-payment')
        const customerId = customerFingerprint(paymentHeader, customerHashSecret)
        req.paymentResult = {
          settled: true,
          mode,
          ...(paymentId ? { paymentId } : {}),
          ...(customerId ? { customerId } : {}),
        }
        next()
      })
    } catch (error: unknown) {
      if (!res.headersSent) {
        res.status(503).json({
          error: 'payment_infrastructure_unavailable',
          detail: 'Payment verification or settlement is temporarily unavailable.',
        })
      } else {
        next(error)
      }
    }
  }

  const admission = opts.admission
  if (!admission) return legacy
  return createHttpAdmission({
    store: admission.store,
    httpServer: new x402HTTPResourceServer(resourceServer, routes),
    mode,
    customerHashSecret,
    limits: {
      unresolvedLimit: admission.unresolvedLimit,
      payerUnresolvedLimit: admission.payerUnresolvedLimit,
      solanaSettleWindowMs: admission.solanaSettleWindowMs ?? DEFAULT_SOLANA_SETTLE_WINDOW_MS,
    },
    retentionDays: admission.retentionDays,
    paymentAliases: paymentFingerprintAliases,
    challenge: legacy,
  })
}

export function getPaymentDiscovery(
  opts: PaymentMiddlewareOptions,
  baseUrl?: string,
): PaymentDiscovery {
  const baseNetworkId = opts.mode === 'production' ? 'eip155:8453' : 'eip155:84532'
  const baseNetwork =
    opts.mode === 'production' ? `base (${baseNetworkId})` : `base-sepolia (${baseNetworkId})`
  const accepts: PaymentDiscovery['accepts'] = [
    { scheme: 'exact', network: baseNetworkId, asset: 'USDC', payTo: opts.payTo },
  ]
  if (opts.enableSolana && opts.solanaPayTo) {
    accepts.push({
      scheme: 'exact',
      network:
        opts.mode === 'production'
          ? 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
          : 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
      asset: 'USDC',
      payTo: opts.solanaPayTo,
    })
  }
  return {
    version: '2',
    paymentRequired: opts.mode !== 'test',
    price: `$${opts.priceUsdc} USDC`,
    asset: 'USDC',
    network: baseNetwork,
    payTo: opts.payTo,
    accepts,
    ...(opts.facilitatorUrl ? { facilitatorUrl: opts.facilitatorUrl } : {}),
    testMode: opts.mode === 'test',
    ...(baseUrl
      ? {
          endpoint: `POST ${baseUrl}/v1/checks`,
          method: 'POST',
          description:
            'Browser QA report across three viewports — screenshots, accessibility, layout',
          skillMdUrl: `${baseUrl}/skill.md`,
          openapiUrl: `${baseUrl}/openapi.json`,
          products: [
            {
              name: 'check_page',
              endpoint: `POST ${baseUrl}/v1/checks`,
              price: '$0.08 USDC',
              description: 'Three-viewport browser QA report',
            },
            {
              name: 'verify_page',
              endpoint: `POST ${baseUrl}/v1/verify`,
              price: '$0.10 USDC',
              description: 'Read-only assertions across three viewports',
            },
            {
              name: 'compare_page',
              endpoint: `POST ${baseUrl}/v1/compare`,
              price: '$0.12 USDC',
              description: 'Visual and QA comparison to a baseline report',
            },
            {
              name: 'extract_page',
              endpoint: `POST ${baseUrl}/v1/extract`,
              price: '$0.005 USDC',
              description: 'Deterministic public HTML to clean Markdown',
            },
            {
              name: 'web_release_gate',
              endpoint: `POST ${baseUrl}/v1/security-gate`,
              price: '$0.05 USDC',
              description: 'Passive release security checks for one public page',
            },
            {
              name: 'mcp',
              endpoint: `POST ${baseUrl}/mcp`,
              price: 'per tool',
              description: 'Remote MCP interface for AI agents',
            },
          ],
        }
      : {}),
  }
}
