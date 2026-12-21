import { describe, expect, it } from 'vitest'
import { chargeClassOf } from '../src/payment/charge-class.js'
import type { StoredReport } from '../src/types.js'
import { makeReport } from './helpers/qa-report-fixtures.js'
import { makeSecurityReport } from './helpers/security-report-fixtures.js'

/** "Did the customer get a definite answer?" decides the charge, not the label alone. */
describe('chargeClassOf', () => {
  it('charges a PASS or FAIL browser report and waives an INCONCLUSIVE one', () => {
    expect(chargeClassOf(makeReport({ status: 'PASS' }))).toBe('charge')
    expect(chargeClassOf(makeReport({ status: 'FAIL' }))).toBe('charge')
    expect(chargeClassOf(makeReport({ status: 'INCONCLUSIVE' }))).toBe('waive')
  })

  it('keeps an INCONCLUSIVE browser report free even when one viewport showed a failure (the overall verdict is undetermined)', () => {
    const base = makeReport({ status: 'INCONCLUSIVE' })
    const withOverflow = { ...base, viewports: { ...base.viewports, phonePortrait: { ...base.viewports.phonePortrait!, overflowDetected: true } } }
    expect(chargeClassOf(withOverflow)).toBe('waive')
    for (const kind of ['check', 'verify', 'compare'] as const) expect(chargeClassOf({ ...base, kind })).toBe('waive')
  })

  it('charges every security-gate report that confirmed a finding, whatever its label', () => {
    const medium = makeSecurityReport('s', 'medium_low')
    expect(medium.status).toBe('INCONCLUSIVE') // the customer-visible label is unchanged
    expect(medium.findings.map((f) => f.severity).sort()).toEqual(['low', 'medium'])
    expect(chargeClassOf(medium)).toBe('charge')
    expect(chargeClassOf({ ...medium, findings: medium.findings.slice(0, 1) })).toBe('charge') // one finding is enough
    expect(chargeClassOf({ ...medium, findings: [{ ...medium.findings[0]!, severity: 'low' }] })).toBe('charge')
    expect(chargeClassOf(makeSecurityReport('s', 'high'))).toBe('charge')
    expect(chargeClassOf(makeSecurityReport('s', 'clean'))).toBe('charge')
  })

  it('waives a security-gate INCONCLUSIVE report that confirmed nothing', () => {
    expect(chargeClassOf({ ...makeSecurityReport('s', 'medium_low'), findings: [] })).toBe('waive')
  })

  it('makes no decision for a report without an explicit status', () => {
    for (const status of [undefined, null, '', 'UNKNOWN', 'pass']) {
      expect(chargeClassOf({ ...makeReport(), status } as unknown as StoredReport), String(status)).toBeNull()
    }
    const noStatus = { ...makeSecurityReport('s', 'medium_low') } as Record<string, unknown>
    delete noStatus['status']
    expect(chargeClassOf(noStatus as unknown as StoredReport)).toBeNull()
  })
})
