# Demand measurement and Release Check pilot evidence

Owner and sole writer: Codex. Standard reasoning profile. Baffles authorized all five measurement areas, then an additive private release brief for a current page and before-and-after comparison. Public release and spending are outside this implementation.

Implemented: optional hashed session linkage across discovery/docs/preview/payment attempt/settlement; separate product cohorts; deduplicated successful HTTP/MCP report and artifact retrieval; private predefined usefulness feedback; different-day pseudonymous repeat payers; likely evaluation classification; controlled-session exclusion; capped, retained metadata with loss diagnostics. Summaries are private through the existing local growth-summary command. No names, IPs, raw wallets, raw session headers or target URLs are added to event/purchase tables.

The Release Check pilot consumes existing browser QA reports locally. It ranks up to five action groups, links screenshot evidence, provides a fix verification step and explicit limits. Two-report mode reuses the existing repair verification engine. Stale, malformed, future or reversed evidence cannot support a repair claim. No new payment routes, scanners, source fetching or public release verdict guarantees.

Validation (2026-11-28):
- TypeScript strict type checking, lint and build passed.
- 720 unit/integration tests passed across 68 files.
- Local browser E2E: 32 passed, 2 skipped, across four files. No paid requests.
- Added 13 focused tracking/pilot tests, covering chronological conversion, controlled-session exclusion, mode isolation, reconciliation without the original request, repeated delivery deduplication, immutable feedback, evaluation targets, repeat days, bounded storage loss, maintenance pruning, missing tables, malformed/oversized bodies, failed artifact delivery, prioritized severe findings and stale comparisons.
- Local compiled pilot CLI exercised with synthetic current/baseline reports. Examples are private in artifacts/release-brief-pilot; they are demonstrations, not real customer results.
- Restored installed dependencies to the committed lockfile after discovering installed Zod did not match it. Used a working local npm cache; no dependency manifests or lockfiles changed.

Independent reviewer found parser-error leakage, test-mode deduplication collision, controlled-session denominator leakage, absent loss diagnostics, reconciliation session loss, missing chronological cohorts and write-only pruning. These were corrected and tested. Reviewer then found stale comparison claims and ranking truncation before severity sorting; both were corrected. Final acceptance receipt is recorded in the task after immutable commit review.

Remaining boundaries: not deployed, not independently verified live, not published as a client version. Session attribution remains optional and caller-declared; ordinary browser/external documentation visits are not linked. Retrieved does not mean read. Feedback is unverified bearer-job feedback, not confirmed buyer identity. Other-target traffic is not automatically real-world use. New instrumentation cannot reconstruct expired history. No scheduler was installed. No prospects were contacted during this build.

Subsequent release status, November28: tracking source 9d9c356, brief source 161f139 and saved-example source f8b8b28 were deployed and independently verified with unpaid checks. The earlier implementation-boundary paragraph records the pre-deployment checkpoint, not current availability. No paid requests or manufactured customer feedback were used for release acceptance. Public sample: https://qa.honeygate.app/samples/release-brief/ .
