# ViewportWitness by Apex Labs

**Check a deployed website before sign-off.** Get screenshots, accessibility and layout
evidence across three screen sizes without setting up a browser. Public HTTPS pages only.
A standard report costs **$0.08 USDC**; its prioritized release brief adds no fee.

[Inspect the free before/after example](https://qa.honeygate.app/samples/release-brief/) · [Start with a no-payment budget preview](docs/QUICKSTART.md)

[Tell us what you use to check releases and whether anything is missing](https://github.com/Baffles78/viewport-witness/issues/73).
No purchase or page URL is needed; this is a public feedback thread.

## See the evidence before setting up payment

This saved synthetic demonstration shows phone layout overflow, an unnamed button and a
console error, followed by their resolution at automated check/rule level. It is not a
customer result, a current-site assessment, or proof that a release is safe. No wallet or
payment is needed to inspect it.

| Before: phone layout overflow | After: wrapping layout and a labelled button |
| --- | --- |
| ![Synthetic phone page before repair, with content clipped at the right edge and an unnamed button](samples/release-brief/broken/phonePortrait.png) | ![Synthetic phone page after repair, with wrapped content and a Choose Starter button](samples/release-brief/fixed/phonePortrait.png) |

The [saved brief and full evidence](https://qa.honeygate.app/samples/release-brief/) include
all three viewports and the observed changes. A real before/after comparison is a separate
**$0.12 USDC** operation requiring a completed, unexpired baseline; it is not included in
the $0.08 standard report. Findings and fix-verification steps guide further checks and do
not replace manual testing.

## Start with the current client

Published [client 0.4.0](https://github.com/Baffles78/viewport-witness/releases/tag/client-v0.4.0)
provides free doctor diagnostics and staged Windows setup. Copy its pinned command from the
[setup guide](docs/CLIENT-SETUP.md). Doctor needs no credentials and never signs or pays.
Use Node.js 22.13.0 or newer for the setup guide and service development.
The standalone client declares Node.js 22.12.0 as its minimum. Running it through
`npx` needs no checkout, build or local browser installation.

The [first-purchase quickstart](docs/QUICKSTART.md) shows an unpaid budget preview with network,
recipient and price, the `--wallet cdp` shortcut for an existing CDP Base account, and
`--resume --output <same-directory>` to retrieve an accepted job without signing or paying again.
Paid execution requires an existing compatible wallet and explicit spending approval.

Released capabilities include [repair verification, annotated screenshots, visual exclusions
and resource evidence](docs/QA-EVIDENCE.md), plus the [release brief](docs/RELEASE-CHECK-PILOT.md).
Historical release evidence remains in the [clarity receipt](docs/CLARITY-RELEASE-20261122.md)
and [dependency receipt](docs/DEPENDENCY-RELEASE-20261122.md); older immutable client releases remain available.

Two low-resource paid agent tools complement browser QA: `extract_page` converts one public HTML page to deterministic Markdown for $0.005 USDC, and `web_release_gate` passively checks one public page's release security controls for $0.05 USDC. Both share the Base/Solana x402 rails, idempotency protection, single-worker queue, and seven-day report lifecycle. They do not accept caller-supplied HTML, credentials, cookies, custom headers, uploads, or private-network targets.

Remote MCP server and x402 API for AI-agent browser QA. Submit a public HTTPS URL and receive
screenshots, accessibility findings, layout analysis, and structured JSON across phone and
desktop viewports.

The live service is at **https://qa.honeygate.app**. A standard report costs $0.08 USDC,
read-only assertions cost $0.10, and a baseline comparison costs $0.12. Local instances can run
in test mode without payment.

- [Official MCP Registry listing](https://registry.modelcontextprotocol.io/v0.1/servers?search=viewport-witness)
- [MCP setup for ChatGPT, Claude, Codex, Cursor, and VS Code](docs/MCP-INSTALL.md)
- [Privacy policy](https://qa.honeygate.app/privacy) · [Terms](https://qa.honeygate.app/terms) · [Support](https://github.com/Baffles78/viewport-witness/issues)

---

## Live service

```bash
# Probe the live service (returns 402 with payment requirements)
curl -s -X POST https://qa.honeygate.app/v1/checks \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com"}'

# Payment discovery
curl -s https://qa.honeygate.app/.well-known/x402 | jq .

# Agent skill manifest
curl -s https://qa.honeygate.app/skill.md
```

Use an x402-aware client (e.g. `@x402/fetch` with a funded wallet) for paid requests.
See [llms.txt](llms.txt) for the full agent usage guide.

---

## Paid product examples

An ordinary HTTP request to any paid endpoint returns **HTTP 402** — an x402 challenge
containing the network, asset, amount, and destination address. An x402-aware client
(such as `@x402/fetch` with a funded wallet) signs a payment authorization for the challenge and retries automatically (job routes verify it and settle it later, only if the check completes with a definite answer; `POST /v1/history` settles before its handler);
your code receives the successful JSON result. The examples below show the request shape only
— do not call the live service or send payment during development; use `PAYMENT_MODE=test`
locally (see [Local development](#local-development)).

### POST /v1/checks — 0.08 USDC

Submit a public HTTPS URL and receive screenshots, accessibility findings, layout analysis,
and browser errors across phone and desktop viewports.

```ts
// x402-aware client pays the 402 challenge and retries automatically
const { id, pollUrl } = await fetch402('https://qa.honeygate.app/v1/checks', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ url: 'https://example.com' }),
}).then((r) => r.json())
// Poll GET pollUrl until jobStatus === 'complete'.
// The completed report's status is PASS, FAIL, or INCONCLUSIVE.
// A job status of 'failed' is terminal; 'retryable' means the worker will retry.
```

### POST /v1/verify — 0.10 USDC

Run explicit read-only assertions against a live public HTTPS URL. The worker performs only
non-mutating checks — no forms are submitted, no purchase or delete controls are clicked.

```ts
const { id, pollUrl } = await fetch402('https://qa.honeygate.app/v1/verify', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://example.com',
    assertions: [
      { type: 'selectorVisible', selector: 'h1' },
      { type: 'titleIncludes', value: 'Example Domain' },
    ],
  }),
}).then((r) => r.json())
```

For a count, supply `{ type: 'visibleSelectorCount', selector: '.task-card', publicQueryKeys: ['state'] }`
as an item in `assertions`. This can be the only item, or it can accompany ordinary assertions.
The HTTP report and MCP `get_report` return it under `visibleSelectorCount.viewports` for each
viewport. The count includes rendered matches below the fold. It leaves the assertion verdict
unchanged.

A measured zero has `count: 0` and `measured: true`. An unavailable result has `count: null`,
`measured: false`, and a reason. Measured results include an ISO observation time and the
observed HTTPS destination. The submitted path is included when it matches the observed
same-origin path. Set `publicFinalPath` to disclose a known public same-origin redirect path.
Opted-in query values are included on those paths when they match the submitted URL. Other
same-origin paths retain the origin only, and fragments are omitted. `finalUrlRedacted`
indicates that destination details were omitted. Cross-origin navigation makes the count unavailable.

### POST /v1/compare — 0.12 USDC

Diff the current render against a baseline job. `baselineJobId` must identify a completed,
unexpired ViewportWitness check that has screenshots for all three viewports (phonePortrait,
phoneLandscape, desktop). Baselines expire after seven days. The request is rejected if the
baseline job is pending, failed, or missing any viewport screenshot.

```ts
const { id, pollUrl } = await fetch402('https://qa.honeygate.app/v1/compare', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://example.com',
    baselineJobId: 'JOB_ID_FROM_PREVIOUS_CHECKS',
  }),
}).then((r) => r.json())
```

> **Safety**: Only public HTTPS URLs are accepted. Loopback, private, link-local, and metadata
> addresses are blocked at every hop. The browser worker is non-mutating — no forms are submitted
> and no state-changing interactions are performed.

---

## Local development

```bash
npm install
npx playwright install chromium
cp .env.example .env
npm run dev
```

```bash
# Create a check (test mode — no payment required)
curl -s -X POST http://localhost:3000/v1/checks \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com"}' | jq .

# Poll result
curl -s http://localhost:3000/v1/checks/JOB_ID | jq '{jobStatus, status}'

# Get screenshot
curl -o desktop.png http://localhost:3000/v1/checks/JOB_ID/screenshots/desktop
```

Local defaults to `PAYMENT_MODE=test`. No CDP keys needed for test mode. Results are labeled
`paymentMode: "test"` and do not represent real payment settlements.

The bundled Google Analytics tag only runs on qa.honeygate.app. Local, Docker and self-hosted
copies serve the HTML pages without it. The page security headers come from the nginx config, not the app.

---

## API

| Method | Path                                   | Description                               |
| ------ | -------------------------------------- | ----------------------------------------- |
| GET    | `/`                                    | Service info                              |
| GET    | `/health`                              | Liveness probe                            |
| GET    | `/ready`                               | Readiness probe (DB + worker)             |
| GET    | `/openapi.json`                        | OpenAPI 3.1 spec                          |
| GET    | `/llms.txt`                            | Agent usage guide                         |
| GET    | `/skill.md`                            | Concise agent skill manifest              |
| GET    | `/privacy`                             | Privacy policy                            |
| GET    | `/terms`                               | Terms of service                          |
| GET    | `/logo.png`                            | Directory and integration logo            |
| GET    | `/.well-known/x402`                    | Payment discovery                         |
| POST   | `/v1/checks`                           | Create a QA check job                     |
| POST   | `/v1/verify`                           | Check explicit read-only assertions       |
| POST   | `/v1/compare`                          | Compare against an unexpired baseline job |
| POST   | `/mcp`                                 | Remote MCP interface with x402-paid tools |
| GET    | `/v1/checks/:id`                       | Poll job status / get report              |
| GET    | `/v1/checks/:id/screenshots/:viewport` | Download screenshot PNG                   |
| GET    | `/v1/checks/:id/diffs/:viewport`       | Download comparison diff PNG              |

Verify supports one optional `{ "type": "captureReady", "selector": "main article" }` in
`assertions`. It waits up to two seconds per viewport after navigation for the first CSS match
to be visible. If readiness cannot be established, the report is inconclusive and omits the
affected screenshot. A Compare job inherits the marker from its Verify baseline and only
computes each visual diff when both captures confirmed readiness. Ordinary jobs are unchanged.
This does not follow links or submit forms; use visible selector counts to verify already-filtered URLs.

### Page history archive (off by default)

With `ARCHIVE_ENABLED=true`, every completed check, verify and compare report is also copied into a
separate archive (`ARCHIVE_DIR`) that outlives the seven-day job retention. Agents can then ask for
past snapshots of one exact public URL. The archived copy holds only public page evidence (screenshots,
findings, verdict); it drops the job ID, payment data, caller assertions and baseline references.

| Method | Path                                              | Description                                       |
| ------ | ------------------------------------------------- | ------------------------------------------------- |
| GET    | `/v1/history/availability?url=`                   | Free: how many snapshots exist and their range    |
| POST   | `/v1/history`                                     | Paid (`HISTORY_PRICE_USDC`, default 0.02): list   |
| GET    | `/v1/history/snapshots/:id`                       | Full archived snapshot (ID from the paid listing) |
| GET    | `/v1/history/snapshots/:id/screenshots/:viewport` | Archived screenshot PNG                           |

`POST /v1/history` takes `{ "url": "https://example.com", "limit": 5, "before": "<ISO time>" }`
and returns snapshots newest first with a `nextBefore` cursor. A signed request for a URL with no
snapshots gets `404 no_snapshots` before any payment settles. Limits are set in `.env`:
`ARCHIVE_RETENTION_DAYS` (90), `ARCHIVE_MAX_STORAGE_GB` (5), `ARCHIVE_MAX_SNAPSHOTS_PER_URL` (30),
`HISTORY_MAX_RESULTS` (10).

Viewports: `phonePortrait` (375×812), `phoneLandscape` (812×375), `desktop` (1440×900)

---

## Payment modes

| Mode         | Payment required       | Network                               |
| ------------ | ---------------------- | ------------------------------------- |
| `test`       | No                     | — (local dev only)                    |
| `testnet`    | Yes (x402)             | Base Sepolia; optional Solana Devnet  |
| `production` | Yes (x402, $0.08 USDC) | Base mainnet; optional Solana mainnet |

Production mode requires `ENABLE_MAINNET_PAYMENTS=true` and a reviewed release.
Solana is separately off by default. Enabling it requires `ENABLE_SOLANA_PAYMENTS=true`, the
public test and revenue destinations, facilitator capability confirmation, and its own settlement
test. The application selects the correct destination from `PAYMENT_MODE`.
Paid modes also require a private `CUSTOMER_HASH_SECRET` of at least 32 characters. It creates a
stable, one-way customer label for repeat-use measurements; raw payer wallet addresses are not
stored. Attribution is best-effort and never blocks delivery after a verified payment. Changing
this secret starts a new measurement series and does not rewrite old jobs.
A paid job request (check, verify, compare, extract, security gate) is verified and recorded durably; nothing is charged until its check completes
(charge on success). Only a completed check with a definite answer is settled, and only if it can be sent for settlement before its settlement deadline (set before the payment authorization expires; a request already sent settles or stays unresolved); its report is released once settlement
is confirmed. A failed check, or one whose payment could not be sent for settlement before the settlement deadline, is not charged and
ends with `paymentOutcome: not_charged` (a request already sent settles or stays unresolved: keep the job ID and do not pay again). A completed check that reached no conclusion (an `INCONCLUSIVE` browser-check
result, even if one viewport showed a problem) is not charged either: its payment is released and the report is delivered free with
`paymentOutcome: not_charged`. A definite answer is charged when its payment settles: `PASS` (including a clean security scan), `FAIL`, and a security-gate scan that
confirmed any finding (its `INCONCLUSIVE` status, for medium or low findings only, is still charged). If the settlement outcome cannot be proven, the job stays `payment_pending` with `paymentOutcome: unresolved` until an operator
reconciles it; the buyer is told not to pay again. See
[docs/PAID-ADMISSION-RECOVERY.md](docs/PAID-ADMISSION-RECOVERY.md).
See [docs/RUNBOOK.md](docs/RUNBOOK.md) for activation steps.

---

## Run tests

```bash
npm test              # unit tests (no browser required)
npm run test:e2e      # local e2e (requires Playwright Chromium)
npm run typecheck     # TypeScript strict check
```

---

## Docker

```bash
docker compose build
docker compose up -d
curl http://localhost:3000/health
```

---

## Further reading

- [Build specification](docs/BUILD-SPEC.md) — full product and safety spec
- [Runbook](docs/RUNBOOK.md) — operations, backups, upgrades, mainnet activation
- [Agent guide](llms.txt) — machine-readable usage instructions
- [Skill manifest](skill.md) — concise agent skill guide
- [MCP install guide](docs/MCP-INSTALL.md) — connect ChatGPT, Claude, Codex, Cursor, and VS Code
- [Privacy policy](docs/PRIVACY.md) and [terms](docs/TERMS.md)
- [Customer feedback](https://github.com/Baffles78/viewport-witness/issues/new?template=customer-feedback.yml) — request a capability or report a result without posting secrets
- [Build evidence](docs/BUILD-EVIDENCE.md) — test results and known limits
- [Paid admission and recovery](docs/PAID-ADMISSION-RECOVERY.md) — payment states, reconciliation and limits

---

MIT License
