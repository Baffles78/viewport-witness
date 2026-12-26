// Marketing experiment 1 (December 2026): the /agents headline, the current one against one in the
// reader's own words. Whole days alternate in America/New_York, GA4's reporting time zone, so no
// cookie, script or analytics setting is needed: the weekly review reads each headline by GA4's
// date dimension. Fourteen alternating days give each headline every weekday once.
// The log and decision date live in the private marketing experiments log, not here.
export const EXP1_CONTROL_HEADLINE = 'Catch broken pages before your AI agent merges them.'
export const EXP1_READER_HEADLINE =
  'Your AI agent says “fixed.” The page is still broken on a phone.'

export type Exp1Variant = 'control' | 'reader'

const NEW_YORK_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

// The reader headline runs on New York dates whose day count since 1970-01-01 is even
// (2026-12-27, 2026-12-29, ...); the control runs on odd ones (2026-12-26, 2026-12-28, ...).
export function exp1Variant(now: Date = new Date()): Exp1Variant {
  const part = (type: string) =>
    Number(NEW_YORK_DATE.formatToParts(now).find((p) => p.type === type)?.value)
  const day = Date.UTC(part('year'), part('month') - 1, part('day')) / 86_400_000
  return day % 2 === 0 ? 'reader' : 'control'
}

const CONTROL_H1 = `<h1>${EXP1_CONTROL_HEADLINE}</h1>`

export function withExp1Headline(html: string, now: Date = new Date()): string {
  if (exp1Variant(now) === 'control') return html
  return html.replace(CONTROL_H1, `<h1>${EXP1_READER_HEADLINE}</h1>`)
}
