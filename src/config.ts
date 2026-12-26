import path from 'path'
import { z } from 'zod'
import type { PaymentMode } from './types.js'

const paymentModeSchema = z.enum(['test', 'testnet', 'production'])
const usdcPriceSchema = z
  .string()
  .refine((value) => /^\d+(\.\d{1,6})?$/.test(value) && Number(value) > 0, {
    message: 'Price must be a positive USDC amount with at most 6 decimals',
  })

const configSchema = z.object({
  LAUNCH_CHECK_ENABLED: z.string().optional().transform((value) => value === 'true'),
  LAUNCH_CHECK_ORIGIN: z.string().optional(),
  LAUNCH_CHECK_BROWSER_WRAPPER: z.string().optional(),
  // Chromium sandbox: 'auto' falls back with a warning where the host forbids it.
  BROWSER_SANDBOX: z.enum(['auto', 'required']).default('auto'),
  LAUNCH_CHECK_STRIPE_KEY: z.string().optional(),
  LAUNCH_CHECK_STRIPE_SIGNING_SECRET: z.string().optional(),
  LAUNCH_CHECK_STRIPE_SINGLE_PRICE: z.string().optional(),
  LAUNCH_CHECK_STRIPE_PACK_PRICE: z.string().optional(),
  DEMAND_EVENT_RETENTION_DAYS: z.coerce.number().int().min(14).max(30).default(30),
  DEMAND_PURCHASE_RETENTION_DAYS: z.coerce.number().int().min(14).max(90).default(90),
  DEMAND_MAX_EVENTS: z.coerce.number().int().min(1).max(50000).default(50000),
  DEMAND_MAX_JOBS: z.coerce.number().int().min(1).max(50000).default(50000),
  DEMAND_MAX_FEEDBACK: z.coerce.number().int().min(1).max(5000).default(5000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '3000', 10))
    .pipe(z.number().int().min(1).max(65535)),
  DATA_DIR: z.string().default('./data'),
  SCREENSHOTS_DIR: z.string().default('./data/screenshots'),
  DB_PATH: z.string().default('./data/vw.db'),
  PAYMENT_MODE: paymentModeSchema.default('test'),
  ENABLE_MAINNET_PAYMENTS: z
    .string()
    .optional()
    .transform((v) => v === 'true')
    .pipe(z.boolean()),
  ENABLE_SOLANA_PAYMENTS: z
    .string()
    .optional()
    .transform((v) => v === 'true')
    .pipe(z.boolean()),
  FACILITATOR_URL: z.string().url().optional(),
  CDP_API_KEY_ID: z.string().optional(),
  CDP_API_KEY_SECRET: z.string().optional(),
  CUSTOMER_HASH_SECRET: z.string().min(32).optional(),
  PAY_TO: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/, 'PAY_TO must be a 20-byte EVM address')
    .default('0xe5fa9502bd9f32a0fc90f2c809296b4835c2c400'),
  SOLANA_TEST_PAY_TO: z
    .string()
    .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'SOLANA_TEST_PAY_TO must be a base58 Solana address')
    .default('AwnqYWr32DUJvk4XKxfUSpVVYcoUuMFNp8XoBShm5qSS'),
  SOLANA_REVENUE_PAY_TO: z
    .string()
    .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'SOLANA_REVENUE_PAY_TO must be a base58 Solana address')
    .default('EcgBX5ydNsGfJDrmW2qzNtJenDud8sNGSZBtt3XH2WJk'),
  PRICE_USDC: usdcPriceSchema.default('0.08'),
  VERIFY_PRICE_USDC: usdcPriceSchema.default('0.10'),
  COMPARE_PRICE_USDC: usdcPriceSchema.default('0.12'),
  EXTRACT_PRICE_USDC: usdcPriceSchema.default('0.005'),
  SECURITY_PRICE_USDC: usdcPriceSchema.default('0.05'),
  RETENTION_DAYS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '7', 10))
    .pipe(z.number().int().min(1)),
  MAX_STORAGE_GB: z
    .string()
    .optional()
    .transform((v) => parseFloat(v ?? '10'))
    .pipe(z.number().positive()),
  WORKER_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '120000', 10))
    .pipe(z.number().int().min(1000)),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  FEEDBACK_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(90),
  FEEDBACK_MAX_RECORDS: z.coerce.number().int().min(1).max(100000).default(5000),
  FEEDBACK_DAILY_LIMIT: z.coerce.number().int().min(1).max(10000).default(100),
  ARCHIVE_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true')
    .pipe(z.boolean()),
  ARCHIVE_DIR: z.string().default('./data/archive'),
  ARCHIVE_RETENTION_DAYS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '90', 10))
    .pipe(z.number().int().min(1).max(3650)),
  ARCHIVE_MAX_STORAGE_GB: z
    .string()
    .optional()
    .transform((v) => parseFloat(v ?? '5'))
    .pipe(z.number().positive()),
  ARCHIVE_MAX_SNAPSHOTS_PER_URL: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '30', 10))
    .pipe(z.number().int().min(1).max(1000)),
  HISTORY_MAX_RESULTS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '10', 10))
    .pipe(z.number().int().min(1).max(100)),
  HISTORY_PRICE_USDC: usdcPriceSchema.default('0.02'),
  PAYMENT_UNRESOLVED_LIMIT: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '20', 10))
    .pipe(z.number().int().min(1).max(1000)),
  PAYMENT_UNRESOLVED_PER_PAYER: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '3', 10))
    .pipe(z.number().int().min(1).max(100)),
  PAYMENT_SOLANA_SETTLE_WINDOW_SECONDS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '45', 10))
    .pipe(z.number().int().min(10).max(300)),
  PAYMENT_SETTLE_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => parseInt(v ?? '30000', 10))
    .pipe(z.number().int().min(1000).max(120000)),
})

export type Config = {
  LAUNCH_CHECK_ENABLED?: boolean
  LAUNCH_CHECK_ORIGIN?: string | undefined
  LAUNCH_CHECK_BROWSER_WRAPPER?: string | undefined
  BROWSER_SANDBOX?: 'auto' | 'required'
  LAUNCH_CHECK_STRIPE_KEY?: string | undefined
  LAUNCH_CHECK_STRIPE_SIGNING_SECRET?: string | undefined
  LAUNCH_CHECK_STRIPE_SINGLE_PRICE?: string | undefined
  LAUNCH_CHECK_STRIPE_PACK_PRICE?: string | undefined
  DEMAND_EVENT_RETENTION_DAYS?: number
  DEMAND_PURCHASE_RETENTION_DAYS?: number
  DEMAND_MAX_EVENTS?: number
  DEMAND_MAX_JOBS?: number
  DEMAND_MAX_FEEDBACK?: number
  NODE_ENV: 'development' | 'test' | 'production'
  PORT: number
  DATA_DIR: string
  SCREENSHOTS_DIR: string
  DB_PATH: string
  PAYMENT_MODE: PaymentMode
  ENABLE_MAINNET_PAYMENTS: boolean
  ENABLE_SOLANA_PAYMENTS: boolean
  FACILITATOR_URL: string | undefined
  CDP_API_KEY_ID: string | undefined
  CDP_API_KEY_SECRET: string | undefined
  CUSTOMER_HASH_SECRET: string | undefined
  PAY_TO: string
  SOLANA_TEST_PAY_TO: string
  SOLANA_REVENUE_PAY_TO: string
  PRICE_USDC: string
  VERIFY_PRICE_USDC: string
  COMPARE_PRICE_USDC: string
  EXTRACT_PRICE_USDC: string
  SECURITY_PRICE_USDC: string
  RETENTION_DAYS: number
  MAX_STORAGE_GB: number
  WORKER_TIMEOUT_MS: number
  LOG_LEVEL: 'debug' | 'info' | 'warn' | 'error'
  FEEDBACK_RETENTION_DAYS?: number
  FEEDBACK_MAX_RECORDS?: number
  FEEDBACK_DAILY_LIMIT?: number
  ARCHIVE_ENABLED: boolean
  ARCHIVE_DIR: string
  ARCHIVE_RETENTION_DAYS: number
  ARCHIVE_MAX_STORAGE_GB: number
  ARCHIVE_MAX_SNAPSHOTS_PER_URL: number
  HISTORY_MAX_RESULTS: number
  HISTORY_PRICE_USDC: string
  /** Paid attempts whose settlement is unproven; new paid work pauses at this count. */
  PAYMENT_UNRESOLVED_LIMIT?: number
  /** In-flight or unproven paid attempts one payer may hold before its new payments wait. */
  PAYMENT_UNRESOLVED_PER_PAYER?: number
  /** How long a Solana payment is assumed to stay settleable after admission. */
  PAYMENT_SOLANA_SETTLE_WINDOW_SECONDS?: number
  /** Longest wait for the facilitator to settle a completed check. */
  PAYMENT_SETTLE_TIMEOUT_MS?: number
}

export const DEFAULT_PAYMENT_UNRESOLVED_LIMIT = 20
export const DEFAULT_PAYMENT_UNRESOLVED_PER_PAYER = 3
export const DEFAULT_SOLANA_SETTLE_WINDOW_SECONDS = 45

export function feedbackLimits(cfg: Config) {
  return {
    retentionDays: cfg.FEEDBACK_RETENTION_DAYS ?? 90,
    maxRecords: cfg.FEEDBACK_MAX_RECORDS ?? 5000,
    dailyLimit: cfg.FEEDBACK_DAILY_LIMIT ?? 100,
  }
}

function loadConfig(): Config {
  const result = configSchema.safeParse(process.env)
  if (!result.success) {
    throw new Error(`Invalid configuration: ${result.error.message}`)
  }
  return result.data as Config
}

export function validateConfig(cfg: Config): void {
  if (cfg.ARCHIVE_ENABLED) {
    const archiveRoot = path.resolve(cfg.ARCHIVE_DIR)
    const jobRoot = path.resolve(cfg.SCREENSHOTS_DIR)
    const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(b + path.sep)
    if (overlaps(archiveRoot, jobRoot) || overlaps(jobRoot, archiveRoot)) {
      throw new Error(
        'ARCHIVE_DIR must be separate from SCREENSHOTS_DIR so seven-day job cleanup cannot delete archived snapshots.',
      )
    }
  }
  if (cfg.PAYMENT_MODE !== 'test' && cfg.PRICE_USDC !== '0.08') {
    throw new Error('Paid modes require PRICE_USDC=0.08 for the reviewed V1 price.')
  }
  if (
    cfg.PAYMENT_MODE !== 'test' &&
    (cfg.VERIFY_PRICE_USDC !== '0.10' || cfg.COMPARE_PRICE_USDC !== '0.12')
  ) {
    throw new Error('Paid modes require the reviewed prices: verify=0.10 and compare=0.12 USDC.')
  }
  if (
    cfg.PAYMENT_MODE !== 'test' &&
    ((cfg.EXTRACT_PRICE_USDC ?? '0.005') !== '0.005' ||
      (cfg.SECURITY_PRICE_USDC ?? '0.05') !== '0.05')
  ) {
    throw new Error('Paid modes require the reviewed prices: extract=0.005 and security=0.05 USDC.')
  }
  if (cfg.PAYMENT_MODE === 'production') {
    if (!cfg.ENABLE_MAINNET_PAYMENTS) {
      throw new Error(
        'PAYMENT_MODE=production requires ENABLE_MAINNET_PAYMENTS=true. ' +
          'This gate must not be bypassed without an independent code review.',
      )
    }
    if (!cfg.CDP_API_KEY_ID || !cfg.CDP_API_KEY_SECRET) {
      throw new Error('PAYMENT_MODE=production requires CDP_API_KEY_ID and CDP_API_KEY_SECRET.')
    }
    if (!cfg.CUSTOMER_HASH_SECRET || cfg.CUSTOMER_HASH_SECRET.length < 32) {
      throw new Error(
        'PAYMENT_MODE=production requires CUSTOMER_HASH_SECRET with at least 32 characters.',
      )
    }
  }
  if (cfg.PAYMENT_MODE === 'testnet') {
    if (!cfg.CDP_API_KEY_ID || !cfg.CDP_API_KEY_SECRET) {
      throw new Error('PAYMENT_MODE=testnet requires CDP_API_KEY_ID and CDP_API_KEY_SECRET.')
    }
    if (!cfg.CUSTOMER_HASH_SECRET || cfg.CUSTOMER_HASH_SECRET.length < 32) {
      throw new Error(
        'PAYMENT_MODE=testnet requires CUSTOMER_HASH_SECRET with at least 32 characters.',
      )
    }
  }
}

export const config: Config = loadConfig()

export function demandLimits(cfg?: Config) {
  return {eventDays:cfg?.DEMAND_EVENT_RETENTION_DAYS??30, purchaseDays:cfg?.DEMAND_PURCHASE_RETENTION_DAYS??90,
    maxEvents:cfg?.DEMAND_MAX_EVENTS??50000,maxJobs:cfg?.DEMAND_MAX_JOBS??50000,maxFeedback:cfg?.DEMAND_MAX_FEEDBACK??5000}
}
