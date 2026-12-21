import { FEEDBACK_URL } from '../public.js'
import { visualComparisonSchema } from './visual-exclusions.js'

/** Present on a completed paid report only when it was delivered free (no conclusion reached). */
export const freeReportPaymentProperties = {
  paymentOutcome: {
    type: 'string',
    const: 'not_charged',
    description:
      'Present only when the check completed without reaching a conclusion (an INCONCLUSIVE browser check, whose overall verdict is undetermined even if one viewport showed a problem): the payment authorization was released and never collected, and this report is delivered free. PASS and FAIL reports omit this field (in paid modes they are charged when their payment settles; test-mode reports are free), and so does a security-gate report with INCONCLUSIVE status that confirmed medium or low findings (a definite answer, charged when its payment settles).',
  },
  paymentDetail: { type: 'string' },
} as const

// OpenAPI section: QA report, agent result and assertion results.
export const reportSchemas = {
  QAReport: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      url: { type: 'string' },
      kind: { type: 'string', enum: ['check', 'verify', 'compare'] },
      status: { type: 'string', enum: ['PASS', 'FAIL', 'INCONCLUSIVE'] },
      ...freeReportPaymentProperties,
      jobStatus: { type: 'string', const: 'complete' },
      nextAction: { type: 'string', const: 'inspect_report' },
      paymentMode: { type: 'string', enum: ['test', 'testnet', 'production'] },
      createdAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' },
      checksPerformed: { type: 'array', items: { type: 'string' } },
      limitations: { type: 'array', items: { type: 'string' } },
      contentHash: {
        type: 'string',
        description:
          'SHA-256 of report content. Evidence of integrity, not a cryptographic signature.',
      },
      feedbackUrl: { type: 'string', example: FEEDBACK_URL },
      agent: { $ref: '#/components/schemas/AgentResult' },
      nextComparison: {
        type: 'object',
        description:
          'Optional preview-only next step on complete, unexpired standard baselines with bound evidence. Also returned by MCP get_report and the free release brief. It grants no payment approval; eligibility is revalidated before purchase.',
        properties: {
          baselineJobId: { type: 'string', format: 'uuid' },
          baselineExpiresAt: { type: 'string', format: 'date-time' },
          previewCommand: { type: 'string' },
          priceUsdc: { type: 'string' },
          spendingApproved: { const: false },
          requiresFreshSpendingApproval: { const: true },
        },
      },
      summary: {
        type: 'object',
        properties: {
          totalViolations: {
            type: 'integer',
            description:
              'Legacy sum of violation rule entries across viewports; not distinct rule IDs or affected-node count.',
          },
          criticalViolations: {
            type: 'integer',
            description:
              'Serious/critical rule occurrences summed across viewports; repeated rules count separately.',
          },
          accessibilityCoverage: {
            type: 'object',
            description:
              'Optional additive counts. A completed scan may still contain inconclusive rule checks needing manual review. Incomplete checks are not confirmed violations and do not independently change PASS/FAIL policy.',
            properties: {
              distinctViolationRules: {
                type: 'integer',
                minimum: 0,
                description: 'Distinct rule IDs among collected violation entries.',
              },
              violationRuleOccurrences: {
                type: 'integer',
                minimum: 0,
                description:
                  'Per-viewport rule entries; three rules repeated in three viewports produce nine occurrences.',
              },
              incompleteRuleOccurrences: {
                type: 'integer',
                minimum: 0,
                description:
                  'Known inconclusive rule checks summed across viewports; not affected nodes or confirmed violations.',
              },
              scanCompletedViewports: { type: 'integer', minimum: 0, maximum: 3 },
              expectedViewports: { type: 'integer', const: 3 },
              scanUnavailableViewports: {
                type: 'array',
                maxItems: 3,
                items: { type: 'string', enum: ['phonePortrait', 'phoneLandscape', 'desktop'] },
              },
              viewportsWithIncompleteChecks: {
                type: 'array',
                maxItems: 3,
                items: { type: 'string', enum: ['phonePortrait', 'phoneLandscape', 'desktop'] },
              },
            },
          },
          totalErrors: { type: 'integer' },
          overallLoadStatus: { type: 'string' },
        },
      },
      verdict: {
        type: 'object',
        required: ['decision', 'blockingIssues', 'warnings', 'reasons', 'recommendedActions'],
        properties: {
          decision: { type: 'string', enum: ['safe_to_ship', 'review', 'failed'] },
          blockingIssues: { type: 'integer' },
          warnings: { type: 'integer' },
          reasons: { type: 'array', items: { type: 'string' } },
          recommendedActions: { type: 'array', items: { type: 'object' } },
        },
      },
      diagnosis: {
        type: 'object',
        required: ['overview', 'findings'],
        description:
          'Bounded, deterministic plain-English diagnosis and repair guidance derived from collected evidence.',
        properties: {
          overview: { type: 'string' },
          findings: {
            type: 'array',
            maxItems: 12,
            items: {
              type: 'object',
              required: ['code', 'severity', 'viewports', 'diagnosis', 'fix', 'locatorHints'],
              properties: {
                code: { type: 'string' },
                severity: { type: 'string', enum: ['high', 'medium', 'low'] },
                viewports: {
                  type: 'array',
                  items: {
                    type: 'string',
                    enum: ['phonePortrait', 'phoneLandscape', 'desktop'],
                  },
                },
                diagnosis: { type: 'string' },
                fix: { type: 'string' },
                locatorHints: {
                  type: 'array',
                  maxItems: 5,
                  description:
                    'Structural tag and nth-of-type hints only; page text and element attributes are excluded.',
                  items: { type: 'string' },
                },
              },
            },
          },
        },
      },
      assertions: {
        type: 'object',
        description:
          'Verify result counts. Unavailable assertions were not measured and are excluded from failed.',
        properties: {
          passed: { type: 'integer' },
          failed: { type: 'integer' },
          unavailable: { type: 'integer' },
          results: {
            type: 'object',
            properties: {
              phonePortrait: {
                type: 'array',
                items: { $ref: '#/components/schemas/AssertionResult' },
              },
              phoneLandscape: {
                type: 'array',
                items: { $ref: '#/components/schemas/AssertionResult' },
              },
              desktop: { type: 'array', items: { $ref: '#/components/schemas/AssertionResult' } },
            },
          },
        },
      },
      visibleSelectorCount: {
        type: 'object',
        description:
          'Optional Verify observation for the requested CSS selector across the three viewports.',
        required: ['selector', 'viewports'],
        properties: {
          selector: { type: 'string' },
          viewports: {
            type: 'object',
            required: ['phonePortrait', 'phoneLandscape', 'desktop'],
            properties: {
              phonePortrait: { $ref: '#/components/schemas/VisibleSelectorCount' },
              phoneLandscape: { $ref: '#/components/schemas/VisibleSelectorCount' },
              desktop: { $ref: '#/components/schemas/VisibleSelectorCount' },
            },
          },
        },
      },
      comparison: {
        type: 'object',
        properties: {
          baselineJobId: { type: 'string' },
          evidenceComplete: { type: 'boolean' },
          evidenceLimitations: { type: 'array', items: { type: 'string' } },
          visual: { type: 'object', additionalProperties: visualComparisonSchema },
          accessibility: { type: 'object' },
          errors: { type: 'object' },
          repairVerification: { $ref: '#/components/schemas/RepairVerification' },
        },
      },
      viewports: {
        type: 'object',
        properties: {
          phonePortrait: { $ref: '#/components/schemas/ViewportResult' },
          phoneLandscape: { $ref: '#/components/schemas/ViewportResult' },
          desktop: { $ref: '#/components/schemas/ViewportResult' },
        },
      },
    },
  },
  AgentResult: {
    type: 'object',
    required: [
      'schema',
      'reportID',
      'kind',
      'decision',
      'reportExpiresAt',
      'evidenceBound',
      'findings',
      'allowedNextSteps',
      'dataTrust',
    ],
    description:
      'Bounded browser evidence for agent callers. Does not authorize deployment, fixes or payment. Re-evaluated at report retrieval.',
    properties: {
      schema: { type: 'string', const: 'viewport-witness-agent-result/v1' },
      reportID: { type: 'string' },
      kind: { type: 'string' },
      decision: { type: 'string', enum: ['safe_to_ship', 'review', 'failed', 'inconclusive'] },
      reportExpiresAt: { type: 'string' },
      evidenceBound: { type: 'boolean' },
      dataTrust: { type: 'string' },
      allowedNextSteps: {
        type: 'array',
        items: { type: 'string', enum: ['inspect_report', 'recheck', 'compare', 'none'] },
      },
      findings: {
        type: 'array',
        maxItems: 12,
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium', 'low'] },
            viewports: {
              type: 'array',
              items: { type: 'string', enum: ['phonePortrait', 'phoneLandscape', 'desktop'] },
            },
            locators: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 200 } },
            fix: { type: 'string', maxLength: 500 },
          },
        },
      },
      comparisonBaseline: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          expiresAt: { type: 'string', format: 'date-time' },
        },
      },
      recheck: {
        type: 'object',
        properties: {
          tool: { type: 'string', enum: ['check_page', 'verify_page'] },
          assertions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['noHorizontalOverflow', 'noConsoleErrors'] },
              },
            },
          },
          requiresFreshBudget: { type: 'boolean', const: true },
          requiresCallerFix: { type: 'boolean', const: true },
        },
      },
    },
  },
  AssertionResult: {
    type: 'object',
    required: ['assertion', 'passed', 'detail'],
    properties: {
      assertion: { type: 'object' },
      passed: {
        type: 'boolean',
        description: 'True only when the assertion was measured and passed.',
      },
      measured: {
        type: 'boolean',
        description:
          'False means the assertion could not be measured; it is neither a pass nor a failure.',
      },
      detail: { type: 'string' },
    },
  },
  VisibleSelectorCount: {
    oneOf: [
      {
        type: 'object',
        required: ['measured', 'count', 'finalUrl', 'observedAt', 'finalUrlRedacted'],
        properties: {
          measured: { type: 'boolean', const: true },
          count: { type: 'integer', minimum: 0 },
          finalUrl: { type: 'string', format: 'uri' },
          observedAt: { type: 'string', format: 'date-time' },
          finalUrlRedacted: { type: 'boolean' },
        },
      },
      {
        type: 'object',
        required: ['measured', 'count', 'finalUrl', 'observedAt', 'reason'],
        properties: {
          measured: { type: 'boolean', const: false },
          count: { type: 'null' },
          finalUrl: { type: 'null' },
          observedAt: { type: 'null' },
          reason: {
            type: 'string',
            enum: [
              'scan_limited',
              'page_unavailable',
              'invalid_selector',
              'evaluation_unavailable',
              'timeout',
              'navigation_changed',
              'match_limit',
            ],
          },
        },
      },
    ],
  },
} as const
