import { createCheckRequestSchema } from './shared.js'
import { FEEDBACK_URL, QUICKSTART_ENTRY_URL } from '../public.js'
import { visualExclusionsInputSchema } from './visual-exclusions.js'

// OpenAPI section: Request bodies and service/status responses.
export const serviceSchemas = {
  VerifyRequest: {
    type: 'object',
    required: ['url', 'assertions'],
    additionalProperties: false,
    properties: {
      url: { type: 'string', format: 'uri' },
      assertions: {
        type: 'array',
        description: 'One to twenty Verify checks. Include at most one visibleSelectorCount and one captureReady.',
        minItems: 1,
        maxItems: 20,
        contains: { type: 'object', properties: { type: { const: 'visibleSelectorCount' } }, required: ['type'] },
        minContains: 0,
        maxContains: 1,
        allOf: [{
          contains: { type: 'object', properties: { type: { const: 'captureReady' } }, required: ['type'] },
          minContains: 0,
          maxContains: 1,
        }],
        items: {
          oneOf: [
            {
              type: 'object',
              required: ['type'],
              additionalProperties: false,
              properties: { type: { type: 'string', enum: ['noHorizontalOverflow'] } },
            },
            {
              type: 'object',
              required: ['type'],
              additionalProperties: false,
              properties: { type: { type: 'string', enum: ['noConsoleErrors'] } },
            },
            {
              type: 'object',
              required: ['type', 'value'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['textVisible'] },
                value: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
            {
              type: 'object',
              required: ['type', 'value'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['titleIncludes'] },
                value: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
            {
              type: 'object',
              required: ['type', 'selector'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['selectorExists'] },
                selector: { type: 'string', minLength: 1, maxLength: 300 },
              },
            },
            {
              type: 'object',
              required: ['type', 'selector'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['selectorVisible'] },
                selector: { type: 'string', minLength: 1, maxLength: 300 },
              },
            },
            {
              type: 'object',
              required: ['type', 'selector'],
              additionalProperties: false,
              properties: {
                type: { const: 'captureReady' },
                selector: { type: 'string', minLength: 1, maxLength: 300, pattern: '\\S' },
              },
            },
            {
              type: 'object',
              required: ['type', 'selector'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['visibleSelectorCount'] },
                selector: { type: 'string', minLength: 1, maxLength: 300, pattern: '\\S' },
                publicFinalPath: {
                  type: 'string',
                  maxLength: 1024,
                  pattern: '^/(?!/)[^?#\\s]*$',
                  description: 'An expected public same-origin destination path that may be shown after a redirect.',
                },
                publicQueryKeys: {
                  type: 'array',
                  maxItems: 10,
                  items: { type: 'string', minLength: 1, maxLength: 80 },
                  description: 'Names of public query parameters to echo when the submitted and observed values match on the same origin.',
                },
              },
            },
          ],
          discriminator: { propertyName: 'type' },
        },
      },
    },
  },
  CompareRequest: {
    type: 'object',
    required: ['url', 'baselineJobId'],
    additionalProperties: false,
    properties: {
      url: { type: 'string', format: 'uri' },
      baselineJobId: { type: 'string', format: 'uuid' },
      visualExclusions: visualExclusionsInputSchema,
    },
  },
  ServiceInfo: {
    type: 'object',
    properties: {
      service: { type: 'string', example: 'ViewportWitness by Apex Labs' },
      version: { type: 'string', example: '0.1.0' },
      docs: { type: 'string', example: '/openapi.json' },
      agentDocs: { type: 'string', example: '/llms.txt' },
      quickstart: { type: 'string', format: 'uri', example: QUICKSTART_ENTRY_URL },
      skillDocs: { type: 'string', example: '/skill.md' },
      health: { type: 'string', example: '/health' },
      paymentDiscovery: { type: 'string', example: '/.well-known/x402' },
      feedback: { type: 'string', example: FEEDBACK_URL },
    },
  },
  HealthResponse: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['ok'] },
      uptime: { type: 'number', description: 'Process uptime in seconds' },
    },
  },
  ReadyResponse: {
    type: 'object',
    properties: {
      ready: { type: 'boolean' },
      db: { type: 'string', enum: ['ok', 'fail'] },
      worker: { type: 'string', enum: ['ok', 'fail'] },
      browserSandbox: {
        type: 'string',
        enum: ['on', 'off', 'unknown'],
        description: 'Whether the check browser runs with the Chromium sandbox. off: started without it (BROWSER_SANDBOX=auto fallback).',
      },
    },
  },
  PaymentDiscovery: {
    type: 'object',
    properties: {
      version: { type: 'string' },
      paymentRequired: { type: 'boolean' },
      price: { type: 'string', example: '$0.08 USDC' },
      asset: { type: 'string', example: 'USDC' },
      network: { type: 'string', example: 'base (eip155:8453)' },
      payTo: { type: 'string', example: '0xe5fa9502bd9f32a0fc90f2c809296b4835c2c400' },
      accepts: {
        type: 'array',
        description: 'Every payment rail currently accepted by the service',
        items: {
          type: 'object',
          required: ['scheme', 'network', 'asset', 'payTo'],
          properties: {
            scheme: { type: 'string', enum: ['exact'] },
            network: { type: 'string', example: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
            asset: { type: 'string', enum: ['USDC'] },
            payTo: { type: 'string' },
          },
        },
      },
      testMode: { type: 'boolean' },
      endpoint: { type: 'string', example: 'POST https://qa.honeygate.app/v1/checks' },
      method: { type: 'string', example: 'POST' },
      description: { type: 'string' },
      skillMdUrl: { type: 'string', example: 'https://qa.honeygate.app/skill.md' },
      openapiUrl: { type: 'string', example: 'https://qa.honeygate.app/openapi.json' },
    },
  },
  CreateCheckRequest: createCheckRequestSchema,
  CreateCheckResponse: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['payment_pending', 'queued', 'running', 'retryable', 'complete', 'failed'] },
      jobStatus: { type: 'string', enum: ['payment_pending', 'queued', 'running', 'retryable', 'complete', 'failed'] },
      nextAction: { type: 'string', enum: ['poll_same_job', 'inspect_report', 'stop'] },
      retryAfterSeconds: { type: 'integer' },
      idempotent: { type: 'boolean' },
      paymentReplay: { type: 'boolean' },
      pollUrl: { type: 'string' },
      paymentMode: { type: 'string', enum: ['test', 'testnet', 'production'] },
      paymentOutcome: {
        type: 'string',
        enum: ['authorized', 'settling', 'unresolved', 'releasing', 'not_charged', 'settled'],
        description:
          'Charge on success. settled: payment confirmed for a definite result. authorized: verified, not yet charged; the payment settles only if the check completes. settling: the check completed and its report is being verified or its payment collected; a report that reached no conclusion is delivered at once, free of charge, while a report with a definite answer (PASS, FAIL, or a security scan with findings) is released once its payment settles (and only if it can be sent for settlement before the settlement deadline, set before the authorization expires; a request already sent settles or stays unresolved). unresolved: settlement not yet proven; do not send another payment, poll pollUrl or repeat the request with the same payment. releasing: the check failed and its payment is being released uncollected; poll pollUrl for not_charged. not_charged: the payment was never collected, because the check did not complete, because the settlement deadline (set before its authorization expires) passed before the payment for a definite-answer report (PASS, FAIL, or a security scan with findings) could be sent for settlement (that report is withheld), or because it completed without reaching a conclusion (an INCONCLUSIVE browser check; that report is delivered free), or because an operator proved that an unresolved payment never settled.',
      },
      paymentDetail: { type: 'string' },
      detail: { type: 'string' },
    },
  },
  CheckStatusResponse: {
    oneOf: [
      { $ref: '#/components/schemas/JobPending' },
      { $ref: '#/components/schemas/QAReport' },
      { $ref: '#/components/schemas/ExtractReport' },
      { $ref: '#/components/schemas/SecurityReport' },
      { $ref: '#/components/schemas/JobFailed' },
    ],
  },
  JobPending: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['payment_pending', 'queued', 'running', 'retryable'] },
      jobStatus: { type: 'string', enum: ['payment_pending', 'queued', 'running', 'retryable'] },
      nextAction: { type: 'string', const: 'poll_same_job' },
      retryAfterSeconds: {
        type: 'integer',
        enum: [5, 60],
        description: '5 while the check runs or settles; 60 while an unresolved payment awaits reconciliation.',
      },
      createdAt: { type: 'string', format: 'date-time' },
      pollUrl: { type: 'string' },
      paymentOutcome: { type: 'string', enum: ['authorized', 'settling', 'unresolved'] },
      paymentDetail: { type: 'string' },
      detail: { type: 'string' },
    },
  },
  JobFailed: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['failed'] },
      jobStatus: { type: 'string', const: 'failed' },
      nextAction: {
        type: 'string',
        enum: ['stop', 'poll_same_job'],
        description: 'poll_same_job only while a failed paid check\'s payment is still being released (paymentOutcome releasing).',
      },
      retryAfterSeconds: { type: 'integer' },
      createdAt: { type: 'string', format: 'date-time' },
      error: { type: 'string' },
      paymentOutcome: {
        type: 'string',
        enum: ['not_charged', 'releasing'],
        description: 'A paid check that was not charged: not_charged once released (an operator proved an unresolved payment never settled, or the check did not complete, or it finished but the settlement deadline (set before its payment authorization expires) passed before the payment could be sent for settlement, in which case the report is withheld); releasing (never collected) until then.',
      },
      detail: { type: 'string' },
    },
  },
  ReportReadError: {
    type: 'object',
    description: 'A finished report that could not be read. The payment outcome is kept.',
    properties: {
      id: { type: 'string' },
      error: { type: 'string', enum: ['report_temporarily_unavailable', 'report_unavailable'] },
      code: { type: 'string' },
      nextAction: { type: 'string', enum: ['poll_same_job', 'stop'] },
      retryAfterSeconds: { type: 'integer' },
      detail: { type: 'string' },
      paymentOutcome: { type: 'string', enum: ['not_charged', 'settled'], description: 'The confirmed payment outcome, when available.' },
      paymentDetail: { type: 'string' },
    },
  },
} as const
