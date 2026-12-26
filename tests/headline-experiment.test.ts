import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  EXP1_CONTROL_HEADLINE,
  EXP1_READER_HEADLINE,
  exp1Variant,
  withExp1Headline,
} from '../src/headline-experiment.js'

const agentsHtml = readFileSync(new URL('../agents.html', import.meta.url), 'utf8')

describe('/agents headline experiment 1', () => {
  it('alternates whole New York days', () => {
    expect(exp1Variant(new Date('2026-12-26T15:00:00Z'))).toBe('control')
    expect(exp1Variant(new Date('2026-12-27T15:00:00Z'))).toBe('reader')
    expect(exp1Variant(new Date('2026-12-28T15:00:00Z'))).toBe('control')
    // 03:00 UTC on December 28 is still December 27 in New York.
    expect(exp1Variant(new Date('2026-12-28T03:00:00Z'))).toBe('reader')
    expect(exp1Variant(new Date('2026-12-28T05:00:00Z'))).toBe('control')
  })

  it('gives each headline every weekday over fourteen days', () => {
    const days = { control: new Set<number>(), reader: new Set<number>() }
    for (let i = 0; i < 14; i++) {
      const at = new Date(Date.UTC(2026, 11, 28 + i, 17))
      days[exp1Variant(at)].add(at.getUTCDay())
    }
    expect(days.control.size).toBe(7)
    expect(days.reader.size).toBe(7)
  })

  it('swaps only the page headline, which the served page still carries once', () => {
    expect(agentsHtml.split(`<h1>${EXP1_CONTROL_HEADLINE}</h1>`)).toHaveLength(2)
    const control = withExp1Headline(agentsHtml, new Date('2026-12-26T15:00:00Z'))
    expect(control).toBe(agentsHtml)
    const reader = withExp1Headline(agentsHtml, new Date('2026-12-27T15:00:00Z'))
    expect(reader).toContain(`<h1>${EXP1_READER_HEADLINE}</h1>`)
    expect(reader).not.toContain(EXP1_CONTROL_HEADLINE)
    expect(reader.replace(`<h1>${EXP1_READER_HEADLINE}</h1>`, '')).toBe(
      agentsHtml.replace(`<h1>${EXP1_CONTROL_HEADLINE}</h1>`, ''),
    )
  })
})
