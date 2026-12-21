import { x402Security, createCheckRequestSchema } from './shared.js'

// OpenAPI section: Browser QA checks: create, status and screenshots.
export const checkPaths = {
  '/samples/release-brief/preview.json': {
    get: {
      summary: 'Inspect a free synthetic release brief before buying',
      security: [],
      description:
        'Saved real browser captures of synthetic local HTML, with before/after check-level evidence. No wallet, signing, payment or production API call. Historical demonstration, not current target health or customer evidence.',
      responses: {
        '200': { description: 'Labelled saved before/after brief with screenshot links.' },
      },
    },
  },
  '/v1/checks/{id}/release-brief': {
    get: {
      summary: 'Get a prioritized release brief from an existing browser report',
      security: [],
      description:
        'Pilot. Free derivative output, no extra browser visit or payment. The job ID is a bearer capability. At most five prioritized action groups, evidence links and verification steps; no release-safety guarantee. Comparison jobs include before/after check-level findings when their retained baseline is available. GET is observed for private aggregate usage; it does not submit feedback.',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      ],
      responses: {
        '200': { description: 'Release brief and optional feedback invitation.' },
        '404': { description: 'Missing, expired or nonbrowser job.' },
        '409': { description: 'Report is not complete; poll the same job without repaying.' },
        '503': { description: 'Report could not be read.' },
      },
    },
  },
  '/v1/checks': {
    post: {
      summary: 'Create a browser QA check',
      operationId: 'createCheck',
      description:
        'Submit a public HTTPS URL for browser QA. Returns a job ID for polling. ' +
        'In test mode, no payment is required. In production mode, include a PAYMENT-SIGNATURE header ' +
        'with a valid $0.08 USDC payment using one of the networks in the live 402 challenge and ' +
        '/.well-known/x402 discovery response.',
      security: x402Security,
      'x-payment-info': {
        protocols: [{ x402: {} }],
        price: { mode: 'fixed', currency: 'USD', amount: '0.08' },
      },
      parameters: [
        {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          schema: { type: 'string', maxLength: 128 },
          description: 'Optional client-generated key to prevent duplicate job creation',
        },
        {
          name: 'PAYMENT-SIGNATURE',
          in: 'header',
          required: false,
          schema: { type: 'string' },
          description: 'x402 payment header (required in production mode)',
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            // Keep this schema inline as well as in components. Discovery crawlers
            // deliberately avoid resolving third-party $ref values when building
            // an unpaid probe request.
            schema: createCheckRequestSchema,
            example: { url: 'https://example.com' },
          },
        },
      },
      responses: {
        '202': {
          description: 'Job accepted and queued',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateCheckResponse' },
            },
          },
        },
        '400': {
          description: 'Invalid request (bad URL, blocked destination, etc.)',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        '402': {
          description: 'Payment required (production mode only)',
          headers: {
            'PAYMENT-REQUIRED': {
              schema: { type: 'string' },
              description: 'x402 payment requirements',
            },
          },
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        '422': {
          description: 'Validation error',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        '503': {
          description: 'Service unavailable (payment infrastructure not configured)',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
      },
    },
  },
  '/v1/checks/{id}': {
    get: {
      summary: 'Get check job status and result',
      operationId: 'getCheck',
      security: [],
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string' },
          description: 'Job ID returned by POST /v1/checks',
        },
      ],
      responses: {
        '200': {
          description: 'Job status or complete report',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CheckStatusResponse' },
            },
          },
        },
        '404': {
          description: 'Job not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        '500': {
          description:
            'The finished report is missing or failed its integrity check and is never served. Final: nextAction is stop. When paymentOutcome is present it says whether the check was charged (not_charged for a free report that reached no conclusion). An omitted paymentOutcome does not prove whether a charge happened: do not assume either way, and do not pay again for this job.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ReportReadError' },
            },
          },
        },
        '503': {
          description:
            'The report could not be read just now (a temporary read error). Poll the same job again after retryAfterSeconds and do not pay again; paymentOutcome is kept.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ReportReadError' },
            },
          },
        },
      },
    },
  },
  '/v1/checks/{id}/screenshots/{viewport}': {
    get: {
      summary: 'Get a screenshot for a specific viewport',
      operationId: 'getScreenshot',
      security: [],
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string' },
        },
        {
          name: 'viewport',
          in: 'path',
          required: true,
          schema: {
            type: 'string',
            enum: ['phonePortrait', 'phoneLandscape', 'desktop'],
          },
        },
      ],
      responses: {
        '200': {
          description: 'PNG screenshot image',
          content: { 'image/png': {} },
        },
        '400': {
          description: 'Invalid viewport name',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
        '404': {
          description: 'Screenshot not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
            },
          },
        },
      },
    },
  },
} as const
