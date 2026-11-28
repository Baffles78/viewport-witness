import type { Request, Response, Router } from 'express'
import { Router as createRouter } from 'express'
import { openApiSpec } from '../../openapi.js'
import type { WorkerRunner } from '../../worker/runner.js'
import type { JobStore } from '../../db.js'
import type { Config } from '../../config.js'
import { getPaymentDiscovery } from '../../payment/index.js'
import { FEEDBACK_URL, PUBLIC_BASE_URL, QUICKSTART_URL, QUICKSTART_ENTRY_URL } from '../../public.js'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const startTime = Date.now()

const __dirname = dirname(fileURLToPath(import.meta.url))
const llmsPath = join(__dirname, '../../../llms.txt')
const skillPath = join(__dirname, '../../../skill.md')
const privacyPath = join(__dirname, '../../../docs/PRIVACY.md')
const termsPath = join(__dirname, '../../../docs/TERMS.md')
const logoPath = join(__dirname, '../../../assets/viewport-witness.png')
const agentsPath = join(__dirname, '../../../agents.html')
const samplesPath = join(__dirname, '../../../samples/example')
const releaseDemoPath = join(__dirname, '../../../samples/release-demo')

// mcpub.dev probes this location before accepting a remote MCP listing.
// Keep this payload aligned with the validated official MCP Registry manifest in server.json.
const mcpRegistryManifest = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name: 'io.github.Baffles78/viewport-witness',
  title: 'ViewportWitness by Apex Labs',
  description:
    'Agent website testing: browser QA, visual regression, Markdown extraction, and security checks.',
  version: '0.2.1',
  repository: {
    url: 'https://github.com/Baffles78/viewport-witness',
    source: 'github',
    id: '1386004607',
  },
  websiteUrl: PUBLIC_BASE_URL,
  icons: [
    {
      src: `${PUBLIC_BASE_URL}/logo.png`,
      mimeType: 'image/png',
      sizes: ['1254x1254'],
    },
  ],
  remotes: [
    {
      type: 'streamable-http',
      url: `${PUBLIC_BASE_URL}/mcp`,
    },
  ],
}

let llmsContent: string
try {
  llmsContent = readFileSync(llmsPath, 'utf8')
} catch {
  llmsContent = 'ViewportWitness by Apex Labs: see /openapi.json for full API documentation.'
}

let skillContent: string
try {
  skillContent = readFileSync(skillPath, 'utf8')
} catch {
  skillContent = 'ViewportWitness by Apex Labs: see /openapi.json and /llms.txt for documentation.'
}

let privacyContent: string
try {
  privacyContent = readFileSync(privacyPath, 'utf8')
} catch {
  privacyContent = '# Privacy Policy\n\nSee /openapi.json for service documentation.'
}

let termsContent: string
try {
  termsContent = readFileSync(termsPath, 'utf8')
} catch {
  termsContent = '# Terms of Service\n\nSee /openapi.json for service documentation.'
}

export function createInfoRouter(store: JobStore, runner: WorkerRunner, cfg: Config): Router {
  const router = createRouter()

  router.get('/', (_req: Request, res: Response) => {
    res.json({
      service: 'ViewportWitness by Apex Labs',
      version: '0.2.1',
      description:
        'Check a deployed public website before sign-off: three-viewport screenshots, accessibility and layout evidence without setting up a browser. Also offers assertions, visual comparison, HTML extraction and passive release security.',
      docs: '/openapi.json',
      agentDocs: '/llms.txt',
      quickstart: QUICKSTART_ENTRY_URL,
      skillDocs: '/skill.md',
      agentLanding: '/agents',
      sampleReport: '/samples/example/',
      releaseBriefSample: '/samples/release-brief/',
      health: '/health',
      ready: '/ready',
      paymentDiscovery: '/.well-known/x402',
      mcpDiscovery: '/.well-known/mcp.json',
      mcp: '/mcp',
      privacy: '/privacy',
      terms: '/terms',
      logo: '/logo.png',
      products: {
        check: { endpoint: 'POST /v1/checks', price: '$0.08 USDC' },
        verify: { endpoint: 'POST /v1/verify', price: '$0.10 USDC' },
        compare: { endpoint: 'POST /v1/compare', price: '$0.12 USDC' },
        extract: { endpoint: 'POST /v1/extract', price: '$0.005 USDC' },
        security: { endpoint: 'POST /v1/security-gate', price: '$0.05 USDC' },
      },
      feedback: FEEDBACK_URL,
      agentFeedback: '/v1/feedback',
    })
  })

  router.get('/quickstart', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store')
    res.redirect(302, QUICKSTART_URL)
  })

  router.get('/favicon.ico', (_req: Request, res: Response) => {
    res.sendFile(logoPath)
  })

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      uptime: Math.floor((Date.now() - startTime) / 1000),
    })
  })

  router.get('/ready', (_req: Request, res: Response) => {
    let dbOk = false
    try {
      store.getJob('__probe__')
      dbOk = true
    } catch {
      dbOk = false
    }

    const workerOk = runner.isHealthy()
    const ready = dbOk && workerOk

    res.status(ready ? 200 : 503).json({
      ready,
      db: dbOk ? 'ok' : 'fail',
      worker: workerOk ? 'ok' : 'fail',
    })
  })

  router.get('/openapi.json', (_req: Request, res: Response) => {
    res.json(openApiSpec)
  })

  router.get('/llms.txt', (_req: Request, res: Response) => {
    res.type('text/plain').send(llmsContent)
  })

  router.get('/skill.md', (_req: Request, res: Response) => {
    res.type('text/markdown').send(skillContent)
  })

  router.get('/agents', (_req: Request, res: Response) => {
    res.sendFile(agentsPath)
  })

  // Fixed public demonstration files; never serve a data directory or job ID here.
  router.get('/samples/example/', (_req: Request, res: Response) => {
    res.sendFile(join(samplesPath, 'index.html'))
  })
  for (const file of [
    'report.json',
    'provenance.json',
    'phonePortrait.png',
    'phoneLandscape.png',
    'desktop.png',
  ]) {
    router.get(`/samples/example/${file}`, (_req: Request, res: Response) => {
      res.sendFile(join(samplesPath, file))
    })
  }
  router.get('/samples/release-demo/', (_req: Request, res: Response) => {
    res.sendFile(join(releaseDemoPath, 'index.html'))
  })
  router.get('/samples/release-demo/proof.json', (_req: Request, res: Response) => {
    res.sendFile(join(releaseDemoPath, 'proof.json'))
  })
  for (const version of ['broken', 'fixed']) {
    for (const file of [
      'report.json',
      'report.md',
      'phonePortrait.png',
      'phoneLandscape.png',
      'desktop.png',
    ]) {
      router.get(`/samples/release-demo/${version}/${file}`, (_req: Request, res: Response) => {
        res.sendFile(join(releaseDemoPath, version, file))
      })
    }
  }

  router.get('/robots.txt', (_req: Request, res: Response) => {
    res
      .type('text/plain')
      .send(`User-agent: *\nAllow: /\nSitemap: ${PUBLIC_BASE_URL}/sitemap.xml\n`)
  })

  router.get('/sitemap.xml', (_req: Request, res: Response) => {
    const paths = ['/agents', '/samples/example/', '/llms.txt', '/skill.md', '/openapi.json']
    const urls = paths.map((path) => `  <url><loc>${PUBLIC_BASE_URL}${path}</loc></url>`).join('\n')
    res
      .type('application/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
      )
  })

  router.get('/privacy', (_req: Request, res: Response) => {
    res.type('text/markdown').send(privacyContent)
  })

  router.get('/terms', (_req: Request, res: Response) => {
    res.type('text/markdown').send(termsContent)
  })

  router.get('/logo.png', (_req: Request, res: Response) => {
    res.sendFile(logoPath)
  })

  router.get('/.well-known/x402', (_req: Request, res: Response) => {
    const discovery = getPaymentDiscovery(
      {
        payTo: cfg.PAY_TO,
        solanaPayTo:
          cfg.PAYMENT_MODE === 'production' ? cfg.SOLANA_REVENUE_PAY_TO : cfg.SOLANA_TEST_PAY_TO,
        enableSolana: cfg.ENABLE_SOLANA_PAYMENTS,
        priceUsdc: cfg.PRICE_USDC,
        mode: cfg.PAYMENT_MODE,
        enableMainnet: cfg.ENABLE_MAINNET_PAYMENTS,
        facilitatorUrl: cfg.FACILITATOR_URL,
      },
      PUBLIC_BASE_URL,
    )
    res.json(discovery)
  })

  router.get('/.well-known/mcp.json', (_req: Request, res: Response) => {
    res.json(mcpRegistryManifest)
  })

  return router
}
