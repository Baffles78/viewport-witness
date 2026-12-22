// Machine-readable descriptors for agents: the JSON at `/`, the MCP server card and the
// RFC 8288 Link header. Prices come from config so they cannot drift from the live x402 challenge.
import type { Config } from '../config.js'
import { FEEDBACK_URL, PUBLIC_BASE_URL, QUICKSTART_ENTRY_URL } from '../public.js'

type ToolEntry = {
  name: string
  endpoint: string
  priceUsdc: string | null
  answers: string
}

export function toolCatalog(cfg: Config): ToolEntry[] {
  return [
    {
      name: 'check_page',
      endpoint: 'POST /v1/checks',
      priceUsdc: cfg.PRICE_USDC,
      answers: 'Does this public page render and work at phone and desktop sizes?',
    },
    {
      name: 'verify_page',
      endpoint: 'POST /v1/verify',
      priceUsdc: cfg.VERIFY_PRICE_USDC,
      answers: 'Do my explicit assertions (text, selectors, no overflow, no console errors) hold?',
    },
    {
      name: 'compare_page',
      endpoint: 'POST /v1/compare',
      priceUsdc: cfg.COMPARE_PRICE_USDC,
      answers: 'What changed visually and in QA findings since a baseline check?',
    },
    {
      name: 'extract_page',
      endpoint: 'POST /v1/extract',
      priceUsdc: cfg.EXTRACT_PRICE_USDC,
      answers: 'What does this public page say, as clean Markdown?',
    },
    {
      name: 'web_release_gate',
      endpoint: 'POST /v1/security-gate',
      priceUsdc: cfg.SECURITY_PRICE_USDC,
      answers: 'Are security headers, cookie flags and script integrity sane before release?',
    },
    {
      name: 'get_report',
      endpoint: 'GET /v1/checks/{id}',
      priceUsdc: null,
      answers: 'Poll or retrieve a submitted job. Free; never pay again for the same job.',
    },
  ]
}

const usd = (amount: string) => `$${amount} USDC`

// Identity the MCP server announces on initialize and the server card repeats, so they cannot drift.
export const MCP_SERVER_IDENTITY = {
  name: 'io.github.Baffles78/viewport-witness',
  title: 'ViewportWitness by Apex Labs',
  version: '0.2.3',
} as const

// The same four steps appear in llms.txt, in the 402 body and here.
export function payFlow(): string[] {
  return [
    'Try for free first: GET /samples/release-demo/ shows a real broken-to-fixed report, and a preview needs no wallet (see quickstart).',
    'Call a paid tool with no payment. On the live service it answers HTTP 402 and a PAYMENT-REQUIRED header (MCP: a payment-required tool result) with the exact price, network and recipient. Self-hosted test mode needs no payment.',
    'Have your x402 client sign that requirement from your own funded USDC wallet and repeat the same call with PAYMENT-SIGNATURE (MCP: the x402 payment _meta key). Nothing is spent without your signature.',
    'You get a job ID. Poll GET /v1/checks/{id} (free) and follow its nextAction: poll_same_job keeps polling, inspect_report means read the result, stop means stop (status failed). Payment is verified first and settles only if the check completes; a failed check is not charged.',
  ]
}

export function serviceDescriptor(cfg: Config) {
  return {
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
    mcpServerCard: '/.well-known/mcp/server-card.json',
    mcp: '/mcp',
    privacy: '/privacy',
    terms: '/terms',
    logo: '/logo.png',
    products: {
      check: { endpoint: 'POST /v1/checks', price: usd(cfg.PRICE_USDC) },
      verify: { endpoint: 'POST /v1/verify', price: usd(cfg.VERIFY_PRICE_USDC) },
      compare: { endpoint: 'POST /v1/compare', price: usd(cfg.COMPARE_PRICE_USDC) },
      extract: { endpoint: 'POST /v1/extract', price: usd(cfg.EXTRACT_PRICE_USDC) },
      security: { endpoint: 'POST /v1/security-gate', price: usd(cfg.SECURITY_PRICE_USDC) },
    },
    tools: toolCatalog(cfg).map((t) => ({
      name: t.name,
      endpoint: t.endpoint,
      price: t.priceUsdc === null ? 'free' : usd(t.priceUsdc),
      answers: t.answers,
    })),
    payment: {
      protocol: 'x402',
      asset: 'USDC',
      networks: cfg.ENABLE_SOLANA_PAYMENTS ? ['base', 'solana'] : ['base'],
      mode: cfg.PAYMENT_MODE,
      perCall: true,
      accountRequired: false,
      terms: 'Per call, no account, subscription or API key. See /.well-known/x402 for live recipients.',
      howToStart: payFlow(),
    },
    feedback: FEEDBACK_URL,
    agentFeedback: '/v1/feedback',
  }
}

// MCP server card: what a client needs to connect and what each tool costs, in one document.
export function mcpServerCard(cfg: Config) {
  return {
    ...MCP_SERVER_IDENTITY,
    description:
      'Website QA, assertions, visual comparison, Markdown extraction and passive security checks via x402.',
    websiteUrl: PUBLIC_BASE_URL,
    documentationUrl: `${PUBLIC_BASE_URL}/llms.txt`,
    repository: {
      url: 'https://github.com/Baffles78/viewport-witness',
      source: 'github',
    },
    remotes: [{ type: 'streamable-http', url: `${PUBLIC_BASE_URL}/mcp` }],
    authentication: { required: false, note: 'No API key. Paid tools take an x402 payment instead.' },
    payment: {
      protocol: 'x402',
      asset: 'USDC',
      discovery: `${PUBLIC_BASE_URL}/.well-known/x402`,
      howToStart: payFlow(),
    },
    tools: toolCatalog(cfg).map((t) => ({
      name: t.name,
      description: t.answers,
      priceUsdc: t.priceUsdc ?? '0',
      paid: t.priceUsdc !== null,
    })),
    links: {
      openapi: `${PUBLIC_BASE_URL}/openapi.json`,
      quickstart: QUICKSTART_ENTRY_URL,
      sample: `${PUBLIC_BASE_URL}/samples/release-demo/`,
    },
  }
}

export const DISCOVERY_LINK_HEADER = [
  '</openapi.json>; rel="service-desc"; type="application/json"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
  '</.well-known/mcp/server-card.json>; rel="https://modelcontextprotocol.io/rel/server-card"; type="application/json"',
  '</.well-known/x402>; rel="payment"; type="application/json"',
  '</quickstart>; rel="help"; type="text/html"',
].join(', ')

// Added to the JSON body of an HTTP 402 so a caller that does not parse the PAYMENT-REQUIRED
// header can still see what to do next. The header and every existing field stay untouched.
export const paymentRequiredHint = {
  protocol: 'x402',
  readThis: 'The exact price, network and recipient are in the PAYMENT-REQUIRED response header.',
  next: 'Sign that requirement with your own funded USDC wallet and repeat the same request with a PAYMENT-SIGNATURE header. Nothing is charged until you do.',
  tryFirst: `${PUBLIC_BASE_URL}/samples/release-demo/`,
  setup: QUICKSTART_ENTRY_URL,
  discovery: '/.well-known/x402',
} as const

export function withPaymentHint(value: unknown, statusCode: number): unknown {
  return statusCode === 402 &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !('howToPay' in value)
    ? { ...value, howToPay: paymentRequiredHint }
    : value
}
