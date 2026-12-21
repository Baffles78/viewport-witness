/**
 * Which completed reports are charged: the one place that decides it.
 *
 * Rule (owner decision "middle", Dec 21, 2026; clarified the same day): a
 * buyer pays when the check gave a definite answer and pays nothing when it
 * could not reach one.
 *
 * - `charge`: PASS, FAIL, and a security-gate report that confirmed at least
 *   one finding of any severity. The security gate labels a report with only
 *   medium or low findings INCONCLUSIVE ("no blocking issue, but not clean"),
 *   which is still a definite answer: the scan found real issues.
 * - `waive`: any other INCONCLUSIVE report: a browser check whose overall
 *   verdict is undetermined (limited or incomplete coverage, a page that was not
 *   ready, an incomplete baseline comparison), even if one viewport showed a
 *   problem. A browser report is classified by its overall verdict only, never
 *   by individual findings. (The security scanner never labels a report with no
 *   finding INCONCLUSIVE, so a security INCONCLUSIVE with no finding cannot
 *   occur today; it would be waived, the safe side.)
 * - `null`: no explicit status, so no decision; the guard releases it unpaid.
 *
 * Verdict labels are unchanged; only the charge decision reads this.
 */

import type { StoredReport } from '../types.js'

export type ChargeClass = 'charge' | 'waive'

export function chargeClassOf(report: StoredReport): ChargeClass | null {
  if (!('status' in report)) return null
  if (report.status === 'PASS' || report.status === 'FAIL') return 'charge'
  if (report.status !== 'INCONCLUSIVE') return null
  if (report.kind === 'security' && 'findings' in report && Array.isArray(report.findings) && report.findings.length > 0) return 'charge'
  return 'waive'
}
