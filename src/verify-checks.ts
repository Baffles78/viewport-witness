import { z } from 'zod'

const selector = z.string().min(1).max(300)
const verifyCheckSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noHorizontalOverflow') }).strict(),
  z.object({ type: z.literal('noConsoleErrors') }).strict(),
  z.object({ type: z.literal('textVisible'), value: z.string().min(1).max(200).describe('Visible text to find on the rendered page.') }).strict(),
  z.object({ type: z.literal('titleIncludes'), value: z.string().min(1).max(200).describe('Text that the document title must include.') }).strict(),
  z.object({ type: z.literal('selectorExists'), selector: selector.describe('CSS selector that must exist in the DOM.') }).strict(),
  z.object({ type: z.literal('selectorVisible'), selector: selector.describe('CSS selector that must be visibly rendered.') }).strict(),
  z.object({
    type: z.literal('captureReady'),
    selector: selector.refine((value) => value.trim().length > 0, 'Supply a CSS selector.')
      .describe('CSS selector whose first match must become visible before screenshot capture.'),
  }).strict(),
  z.object({
    type: z.literal('visibleSelectorCount'),
    selector: selector.refine((value) => value.trim().length > 0, 'Supply a CSS selector.'),
    publicFinalPath: z.string().max(1024).regex(/^\/(?!\/)[^?#\s]*$/u)
      .describe('An expected public same-origin destination path that may be shown after a redirect.')
      .optional(),
    publicQueryKeys: z.array(z.string().min(1).max(80)).max(10)
      .describe('Public query parameter names to echo when the submitted and observed values match on the same origin.')
      .optional(),
  }).strict(),
])

export type VerifyCheck = z.infer<typeof verifyCheckSchema>
export type VisibleSelectorCountRequest = Extract<VerifyCheck, { type: 'visibleSelectorCount' }>
export type CaptureReadyRequest = Extract<VerifyCheck, { type: 'captureReady' }>
export type PageAssertion = Exclude<VerifyCheck, VisibleSelectorCountRequest | CaptureReadyRequest>

export const verifyChecksSchema = z.array(verifyCheckSchema).min(1).max(20)
  .refine(
    (checks) => checks.filter((check) => check.type === 'visibleSelectorCount').length <= 1,
    'Supply at most one visibleSelectorCount observation.',
  )
  .refine(
    (checks) => checks.filter((check) => check.type === 'captureReady').length <= 1,
    'Supply at most one captureReady condition.',
  )
  .describe('Up to twenty Verify checks, with at most one visibleSelectorCount and one captureReady.')
