import { createReleaseBriefSampleRouter } from './routes/release-brief-sample.js'
import { createDeploymentGuideRouter } from './routes/deployment-guide.js'
import { createReleaseBriefRouter } from './routes/release-brief.js'
import { demandLimits } from '../config.js'
import { demandMiddleware } from '../demand.js'
import { createReportFeedbackRouter } from './routes/report-feedback.js'
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { v4 as uuidv4 } from 'uuid'
import { createInfoRouter } from './routes/info.js'
import { createSiteAssetsRouter } from './routes/site-assets.js'
import { TRUSTED_PROXIES } from './trust-proxy.js'
import { createFeedbackRouter } from './routes/feedback.js'
import { feedbackDiscovery } from './feedback-discovery.js'
import { createChecksRouter } from './routes/checks.js'
import { createAnnotationsRouter } from './routes/annotations.js'
import { createProductsRouter } from './routes/products.js'
import { createWebProductsRouter } from './routes/web-products.js'
import { createMcpRouter } from '../mcp.js'
import type { JobStore } from '../db.js'
import type { WorkerRunner } from '../worker/runner.js'
import {
  DEFAULT_PAYMENT_UNRESOLVED_LIMIT,
  DEFAULT_PAYMENT_UNRESOLVED_PER_PAYER,
  DEFAULT_SOLANA_SETTLE_WINDOW_SECONDS,
  type Config,
} from '../config.js'
import { createPaymentMiddleware, PAID_ROUTE_DESCRIPTIONS } from '../payment/index.js'
import { growthMiddleware, growthErrorObserver } from '../growth.js'
import { createHistoryRouter } from './routes/history.js'
import { createLaunchCheckRouter } from './routes/launch-check.js'
import type { LaunchRuntime } from '../launch-check/runtime.js'
import type { ArchiveManager } from '../archive.js'

export function createApp(
  store: JobStore,
  runner: WorkerRunner,
  cfg: Config,
  archive: ArchiveManager | null = null,
  launch: LaunchRuntime | null = null,
): Express {
  store.demand?.configure(demandLimits(cfg))
  const app = express()
  app.disable('x-powered-by')

  // Trusted reverse-proxy peers; see src/api/trust-proxy.ts.
  app.set('trust proxy', TRUSTED_PROXIES)

  app.use(demandMiddleware(store, cfg.PAYMENT_MODE))
  app.use(createReportFeedbackRouter(store))
  app.use(feedbackDiscovery)
  // Attach anonymous observation before parsing so rejected bodies are observable.
  app.use(growthMiddleware(store, cfg.PAYMENT_MODE))
  app.use(createFeedbackRouter(store, cfg))
  if (launch) app.use(createLaunchCheckRouter(launch, store))
  // Body parsing - strict 10KB limit
  app.use(express.json({ limit: '10kb' }))

  // Request ID injection
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const reqId = uuidv4()
    res.setHeader('X-Request-Id', reqId)
    next()
  })

  // Request logging (method, path, status, latency - no URL params in log values)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now()
    res.on('finish', () => {
      const latency = Date.now() - start
      // Route templates contain no caller-supplied IDs, URLs, or query values.
      const safePath = typeof req.route?.path === 'string' ? req.route.path : '[unmatched]'
      console.info(`${req.method} ${safePath} ${res.statusCode} ${latency}ms`)
    })
    next()
  })

  // Verify, admit, and settle only after a successful check, for every
  // job-creating route (charge on success).
  const admission = {
    store,
    unresolvedLimit: cfg.PAYMENT_UNRESOLVED_LIMIT ?? DEFAULT_PAYMENT_UNRESOLVED_LIMIT,
    payerUnresolvedLimit: cfg.PAYMENT_UNRESOLVED_PER_PAYER ?? DEFAULT_PAYMENT_UNRESOLVED_PER_PAYER,
    retentionDays: cfg.RETENTION_DAYS,
    solanaSettleWindowMs: (cfg.PAYMENT_SOLANA_SETTLE_WINDOW_SECONDS ?? DEFAULT_SOLANA_SETTLE_WINDOW_SECONDS) * 1000,
  }

  // Payment middleware (applied to POST /v1/checks in the checks router)
  const paymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.PRICE_USDC,
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/checks'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
    admission,
  })
  const verifyPaymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.VERIFY_PRICE_USDC,
    route: 'POST /v1/verify',
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/verify'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
    admission,
  })
  const comparePaymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.COMPARE_PRICE_USDC,
    route: 'POST /v1/compare',
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/compare'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
    admission,
  })
  const extractPaymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.EXTRACT_PRICE_USDC,
    route: 'POST /v1/extract',
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/extract'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
    admission,
  })
  const securityPaymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.SECURITY_PRICE_USDC,
    route: 'POST /v1/security-gate',
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/security-gate'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
    admission,
  })

  const historyPaymentMiddleware = createPaymentMiddleware({
    payTo: cfg.PAY_TO,
    solanaPayTo:
      cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
    enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
    priceUsdc: cfg.HISTORY_PRICE_USDC ?? '0.02',
    route: 'POST /v1/history',
    description: PAID_ROUTE_DESCRIPTIONS['POST /v1/history'],
    mode: cfg.PAYMENT_MODE,
    enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
    facilitatorUrl: cfg.FACILITATOR_URL,
    cdpApiKeyId: cfg.CDP_API_KEY_ID,
    cdpApiKeySecret: cfg.CDP_API_KEY_SECRET,
    customerHashSecret: cfg.CUSTOMER_HASH_SECRET,
  })

  // Mount routers
  const infoRouter = createInfoRouter(store, runner, cfg)
  app.use(createDeploymentGuideRouter(store, cfg))
  app.use(infoRouter)
  app.use(createSiteAssetsRouter())
  app.use(createReleaseBriefSampleRouter())

  app.use(createMcpRouter(store, runner, cfg))

  app.use(
    createProductsRouter(store, runner, cfg, verifyPaymentMiddleware, comparePaymentMiddleware),
  )
  app.use(
    createWebProductsRouter(
      store,
      runner,
      cfg,
      extractPaymentMiddleware,
      securityPaymentMiddleware,
    ),
  )

  app.use(createHistoryRouter(store, archive, cfg, historyPaymentMiddleware))

  const checksRouter = createChecksRouter(store, runner, cfg, paymentMiddleware)
  app.use(checksRouter)
  app.use(createAnnotationsRouter(store, cfg))
  app.use(createReleaseBriefRouter(store, cfg))

  // 404 handler
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', detail: 'Route not found', code: 'not_found' })
  })

  // Observe normalized parser failure categories without changing error responses.
  app.use(growthErrorObserver())
  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[api] unhandled error:', err instanceof Error ? err.message : String(err))
    if (!res.headersSent) {
      res.status(500).json({ error: 'internal_error', code: 'internal_error' })
    }
  })

  return app
}
