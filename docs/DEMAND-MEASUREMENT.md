# Demand measurement and private Release Check pilot

Status: tracking, optional usefulness feedback, the release-brief endpoint and its free saved example are live. Production source f8b8b2884ba1af57b33e28911c3caedf16130ae1 was independently reviewed and verified with unpaid checks. The local preview command remains available for saved reports.

## The decision we are testing

For fourteen days after deployment, ask whether outside users progress from discovering the service to previewing, buying, retrieving evidence, and returning. Review browser QA (check/verify/compare), extraction, and passive security separately. Do not interpret a small sample or a technical failure as proof of weak demand. Existing aggregate growth counters remain useful when session linkage is unavailable.

## What is measured

- Optional `X-ViewportWitness-Session` UUID v4 links service discovery/documentation requests, unpaid x402 challenges, signature-header attempts, and settled purchases. The existing `X-ViewportWitness-Quickstart-Run` header is also supported and already sent by the client; hashes use the existing quickstart algorithm. Reuse the random ID only within the same measurement session. No authentication or spending authority is conferred by it. Clients can omit it; existing client opt-out remains `VW_DISABLE_USAGE_TRACKING=1`.
- A 402 is an observed preview/challenge, not proof that someone understood a quote. Signature presence is an attempt, not a valid payment. Only authoritative settled production jobs enter purchase cohorts. Failed payment and service-unavailable events remain separate.
- Successful completed report responses and screenshot/diff responses are deduplicated per job. MCP `get_report` also observes successful retrieval. Polling a queued job and 404 artifacts do not count. Fetching a report delivers extraction output inline; there is no separate extraction download to invent. Cached client reads, aborted responses and actual human reading are not fully observable.
- Usefulness is an optional `POST /v1/report-feedback` with `jobId`, `useful` boolean, and one reason: `found_issue`, `confirmed_ready`, `saved_time`, `missed_issue`, `unclear`, `already_covered`, `other`. The report response contains the invitation. No free text or personal data. One immutable answer per completed unexpired job; the job UUID is a bearer capability, not proof of the buyer's identity. Existing general blocker feedback remains available unchanged.
- Returning wallets means the existing pseudonymous payer label bought another non-evaluation-target report on a different UTC day in the observed window. A wallet is not a person or agent. Example domains and usetested.com are flagged as likely evaluation, not attributed to a purchaser and not excluded from actual payment totals.

Discovery counts only requests reaching our service. External GitHub documentation visits and ordinary browser visits without the optional header cannot be linked. No cookie, fingerprint, referrer, name, IP address or raw wallet address is added. Never divide independent request counters and call that a customer conversion rate. The private report supplies matched chronological cohorts and nullable rates with explicit denominators.

## Private owner report

Build, then use the existing local `node dist/growth-summary.js /absolute/path/to/vw.db` command. Its `demand` section reports fourteen-day stages, per-product purchases, matched preview conversion, retrieval, usefulness and different-day repeat wallets. Set `VW_CONTROLLED_JOB_IDS` from the operator's existing authoritative controlled-job ledger. Do not guess controlled IDs or omit the ledger in production analysis. Monitor/test-client labels and linked sessions are excluded, but labels are caller-declared and unknown tests can remain.

`available:false` means storage cannot be read, never zero. `complete:false` means observed write failures or capacity drops; counts may be incomplete. `observation.started_at` establishes the instrumentation cutover. No expired purchase history is reconstructed. Purchase snapshots retain only job ID, product, existing payer hash, session hash, source, timestamp and evaluation flag, not submitted URLs. They survive report expiration for repeat-use measurement. Reports contain no payer/session identifiers.

Defaults: thirty-day events/feedback (50,000 events / 5,000 answers), ninety-day purchase metadata (50,000 jobs). Configuration in `src/config.ts`: `DEMAND_EVENT_RETENTION_DAYS` (14–30), `DEMAND_PURCHASE_RETENTION_DAYS` (14–90), `DEMAND_MAX_EVENTS`, `DEMAND_MAX_JOBS`, `DEMAND_MAX_FEEDBACK`. The existing hourly maintenance prunes these tables. Known controlled-session exclusions require the retained purchase metadata.

Review once a week and after fourteen days: little observed interest leaves distribution unproven; previews without purchases raise value/onboarding questions; attempted payments that fail indicate friction; purchases without helpful output raise report-quality questions; repeat purchases for different tasks are stronger evidence. Use feedback alongside counts, not an automatic pass/fail market verdict. No new scheduled automation is installed by this source change.

## Release Check pilot and local preview

The live free endpoint is `GET /v1/checks/{jobId}/release-brief`; completed HTTP/MCP browser reports link to it. [Inspect the synthetic saved example](https://qa.honeygate.app/samples/release-brief/) before buying. The brief does not scan, charge, or approve a release. A local command also works over saved reports. Use the current QA workflow to obtain a report only under its existing payment approval rules, or use a saved local/test report for free. The first version works with one current URL's report; a second saved report adds before-and-after analysis.

After `npm run build`:

```powershell
node dist/release-brief-preview.js C:/path/current-report.json
node dist/release-brief-preview.js C:/path/current-report.json C:/path/baseline-report.json
```

The brief prioritizes up to five actions, links observed screenshots, proposes verification steps, states limitations, and says “no blockers observed” rather than promising safety. Before/after mode uses existing measured repair-verification logic: resolved checks, newly broken checks, still-present findings, and could-not-verify observations. Different exact URLs, stale evidence or reversed dates cannot prove a repair. This is check/rule-level evidence, not identity tracking of a DOM element. Existing pixel comparison remains the source for visual differences; visual change alone is not called a regression. The pilot does not alter current prices, payment routes, scan behavior or public listings. Deployments retain exact-source independent review and release verification. Paid runs require spending approval.
