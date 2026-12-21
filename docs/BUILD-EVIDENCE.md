# ViewportWitness V1 build evidence

Runtime release commit: `462aad58fbf37f55fa3265f963206eab84421a71`
Build date: 2026-09-24
Implementation: bounded Claude build, then coordinator correction and verification

## Verified checks

All commands below ran from the repository root.

| Check | Result |
|---|---|
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| `npm test` | 88 passed |
| `ALLOW_EXTERNAL_E2E=true npm run test:e2e` | 10 passed, including a real three-viewport job against `https://example.com` |
| `npm run build` | Passed |
| `npm audit --omit=dev` | 0 production vulnerabilities |
| `docker compose config --quiet` | Passed |
| `docker build -t viewport-witness:local .` | Passed |
| Container health and readiness | Passed |
| Container job against `https://example.com` | `PASS`, three screenshots, `paymentMode: test` |
| Playwright CLI inspection of `/` | Clean snapshot, 0 console errors, 0 warnings |

The final container smoke run used about 316 MiB of its 1.5 GiB limit and 71 processes after the job completed. This is one sample, not a worst-case capacity guarantee.

## Solana dual-rail release

The optional Solana rail was independently reviewed, tested on Devnet, and enabled in production
on 2026-09-24 alongside the existing Base rail.

- `npm run typecheck`, `npm run lint`, `npm run build`, and `git diff --check`: passed.
- Unit and integration suite: 146 passed, including a locally generated Solana exact payload and
  delivery after a settled payment when optional customer attribution is unavailable.
- Full external browser suite: 10 of 10 passed.
- `npm audit --omit=dev`: 0 production vulnerabilities.
- Codex Security scan `4828126a-9ed4-4258-b941-6380b856b555`: complete with no findings after
  correcting a pre-release paid-without-delivery defect found by scan
  `30f98a67-0cb7-49c6-b875-42e1ce4fbf5d`.
- Sarah independently approved exact source commit
  `55f885d0c4422ba019cb52a2bd10280d509dab70` after its full check suite passed. The approved tree
  is unchanged in deployed merge commit `5808c697bb4aaa39daccd34bf63064750f26167b`. Independent
  scan `ff3ee632-46b7-4bc3-b805-1b30dece4716` reported no security findings.
- Coinbase's live facilitator advertised x402 v2 `exact` support for Solana Devnet and mainnet.
- Devnet transaction
  `5suFj4Vhkm1fmigXX2bQY6mfSqTQs8p7UwEd1ubvRw5qNTS8H1m6WriBunwiRKWnTdtwzj7ryukmsMWvnMH8Fy4`
  settled exactly 0.08 test USDC to the configured test receiver. Paid job
  `b3d22bfd-e7a7-4d7d-a871-0aee5f12bd9a` completed `PASS` across all three viewports.
- Mainnet transaction
  `5Y2srL5hD95t8UtzgZk1dCHckpBZzbd4vXbXAUjLgrWLCwKcANzN639wFkxqcd3jAdQdQtB1ybBkYFo2KQtvzhRU`
  finalized without error in slot `450173625` and moved exactly 0.08 USDC from the isolated smoke
  payer to `EcgBX5ydNsGfJDrmW2qzNtJenDud8sNGSZBtt3XH2WJk`. Paid production job
  `e2fd7f04-f24a-4734-b8d0-86ef68552c93` completed `PASS` across all three viewports.
- Post-release `/health` and `/ready` passed, the container was healthy, no fresh application errors
  were present, and public discovery advertised Base mainnet plus Solana mainnet at `$0.08 USDC`.

## Independent review

- Browser worker boundaries: passed for a non-public test deployment after cleanup and timeout hardening.
- Payment boundary: passed for a non-public test deployment; no mainnet settlement was attempted.
- URL and network filtering: no bypass found. The review's structural findings were corrected, while the DNS rebinding release limit below remains explicit.
- API safety: an initial review found validation ordering and duplicate-request weaknesses. Those were corrected, and the independent re-review passed at commit `8719379`.
- CDP money path: a separate read-only review returned a conditional pass for public testnet. Its price and route-order conditions were corrected and verified. The remaining condition was resolved directly against the pinned x402 2.27.0 package source: `extra.paymentFlow: "upfront"` selects `settleBeforeHandler: true`, and the Exact EVM scheme explicitly supports `upfront`. Coinbase CDP SDK 1.56.0 and all x402 packages are pinned exactly.
- VPS deployment: an initial independent review found three public-testnet blockers (swap headroom, a proxy hop-by-hop header, and IPv6 egress). All three were corrected. The exact corrected Docker, Nginx, firewall, and systemd package then passed independent re-review for public testnet. Compose parsing, firewall-script syntax, and an origin-side `nginx -t` also passed.
- Live firewall testing found and corrected a host-public-IP loopback path. The final rules block metadata, private, loopback, and same-VPS destinations while preserving host-initiated health and reverse-proxy replies. Both corrections passed exact-source independent review.
- Live proxy testing found and corrected an `http://` x402 resource URL. Express now trusts forwarded scheme headers only from loopback and the fixed Docker gateway; the exact correction passed independent review and the public challenge advertises `https://qa.honeygate.app/v1/checks`.
- Mainnet release review passed in focused exact-source packets for the payment/network gates, validation and settlement ordering, durable uniqueness, startup wiring, and deployment binding. The final blocker was fixed by pinning the Docker bridge gateway to the exact trusted proxy address; the immutable one-line fix passed independent review.

The reviewed release is publicly deployed at `https://qa.honeygate.app` with Base and Solana mainnet
payments active.

## Behaviors exercised

- Three viewports: 375x812, 812x375, and 1440x900.
- Screenshot creation and retrieval.
- Accessibility, layout, console, failed-request, and focusability collection.
- Stable job creation, polling, completion, expiry metadata, and idempotency.
- Restart recovery for queued, running, and retryable jobs.
- Test mode is always labeled and never claims settlement.
- Production mode refuses to start without the mainnet flag and facilitator configuration.
- Official x402 v2 packages are installed and compile against their current types.
- Paid routes request the `upfront` flow on every enabled rail so settlement precedes browser work. (Historical: superseded by charge on success, see docs/PAID-ADMISSION-RECOVERY.md.)
- A payment-signature fingerprint is stored uniquely to prevent one payment from creating multiple jobs.
- Non-HTTPS URLs, credentials, unsafe ports, local/private/reserved IPs, empty DNS results, and local hostnames are rejected.
- The complete URL and DNS policy runs for the initial navigation, every redirect, and every subrequest.
- More than five redirects, 100 requests, or 15 MiB transferred ends or blocks further work.
- A timed-out or interrupted worker closes its browser context and leaves the job retryable.

## Container controls

- Non-root Playwright user.
- Read-only root filesystem with dedicated data and temporary volumes.
- `no-new-privileges` and all Linux capabilities dropped.
- 1.5 GiB memory, 1.5 CPU, and 256 process limits.
- Health check in the image and Compose configuration.
- Mainnet payments disabled by default in committed example configuration; the protected production environment enables them after the recorded review gate.

## Remaining release limits

1. **No receiver signer is present.** The VPS stores only the public revenue address. This is intentional.
2. **The smoke payer is deliberately low balance.** It held 4.92 USDC after the single paid smoke and is not a revenue or treasury wallet.
3. **Evidence is hashed, not signed.** A signing key and signed receipts are outside V1 until a reviewed key-custody design exists.
4. **Capacity is bounded, not proven at high volume.** The service has container limits and monitoring, but the launch evidence is a single-job production proof rather than a load test.

## Public Base Sepolia release evidence

- Cloudflare proxied A record: `qa.honeygate.app` -> origin `5.161.82.9`.
- Public `/health`, `/ready`, and `/.well-known/x402` passed through Cloudflare TLS.
- CDP credential is restricted to project `ViewportWitness`, VPS IP `5.161.82.9/32`, and View access; Trade, Transfer, Receive, Export, and Manage remain disabled.
- The VPS authenticated to Coinbase's facilitator and confirmed exact x402 support for `eip155:84532`.
- A dedicated root-only test payer completed a real protocol payment of 80,000 atomic test USDC (0.08 USDC).
- Settlement transaction: `0x4404814645f75ecbc30d58a3bdde3184adf8e10fc06cef01c408812677493aee`, successful in Base Sepolia block `47251956`.
- The public revenue address received exactly 0.08 test USDC.
- Paid job `c323de23-f76c-48bc-aa44-4ac7c060fe03` completed `PASS` with three retained screenshots and `paymentMode: testnet`.

## Public Base mainnet release evidence

- The protected environment was changed to `PAYMENT_MODE=production` and `ENABLE_MAINNET_PAYMENTS=true` only after the exact-source release reviews passed.
- The VPS authenticated to Coinbase's facilitator and confirmed x402 v2 `exact` support for `eip155:8453`.
- Public `/health` and `/ready` passed, and `/.well-known/x402` advertised `$0.08 USDC`, Base `eip155:8453`, the intended revenue address, and `testMode: false`.
- An unauthenticated public request returned HTTP 402 with HTTPS resource binding, the Base USDC contract, and exactly 80,000 atomic USDC.
- The isolated root-only smoke payer sent exactly 0.08 USDC through the live x402 flow. Settlement transaction: `0x68cec2895b4bcbb3141dcca17cdf681d359cebd10a52ffc456d01bac6dd0b4c1`, successful in Base block `51742143`.
- The payer balance moved from 5.00 to 4.92 USDC and the revenue address received exactly 0.08 USDC.
- Paid production job `d185bd84-a0da-49de-bc3f-4057b972337c` completed `PASS` across all three viewports with three retained screenshots and `paymentMode: production`.

## Re-run commands

```bash
npm ci
npx playwright install chromium
npm run typecheck
npm run lint
npm test
ALLOW_EXTERNAL_E2E=true npm run test:e2e
npm run build
npm audit --omit=dev
docker compose config --quiet
docker build -t viewport-witness:local .
```

## Page history archive candidate (prepared, off by default, not deployed)

- Completed check, verify and compare reports are copied into a separate `ARCHIVE_DIR` with their screenshots; extract and security reports are not archived. The copy drops the job ID, payment identity, caller assertions and baseline references, and rewrites screenshot links to archive URLs.
- New routes: free `GET /v1/history/availability`, x402-paid `POST /v1/history` (default 0.02 USDC via `HISTORY_PRICE_USDC`), and `GET /v1/history/snapshots/:id` plus its screenshots. All return `404 archive_disabled` and issue no payment challenge while `ARCHIVE_ENABLED=false`. Signed requests for an empty archive are refused before settlement.
- Archive retention (90 days), storage ceiling (5 GB), per-URL cap (30) and per-request result cap (10) are configurable in `.env`. Configuration refuses an archive directory that overlaps `SCREENSHOTS_DIR`.
- `npm run typecheck`, `npm run lint` and `npm test` (27 files, 417 tests, 14 new in `tests/archive.test.ts`) passed. `npm run test:e2e` could not launch Chromium in this build container (Playwright browser version not installed); the same failure occurs on `main`.
- Not yet listed in OpenAPI, `/.well-known/x402`, MCP or `llms.txt`, so the live service does not advertise a product it has switched off.

## Parser and passive security gate candidate (prepared, not deployed)

- Added queued `extract` and `security` job kinds without increasing worker concurrency.
- Added HTTP and MCP surfaces at fixed reviewed prices of 0.005 and 0.05 USDC.
- The fetch path accepts one public HTTPS URL, validates every redirect, sends no caller headers or credentials, and enforces HTML-only, five-redirect, 1 MiB, and eight-second bounds.
- Cheerio 1.1.2 and Turndown 7.2.1 are exact-pinned; all Coinbase and x402 package pins remain exact. `npm audit` reported zero vulnerabilities.
- Typecheck, lint, build, and 269 unit/integration tests passed. Local end-to-end tests passed 10 with 2 intentionally skipped. A separate live read-only exercise processed both new HTTP routes against `https://example.com`; extraction returned PASS and the security gate returned its expected evidence-based FAIL.
- Exact-source review follow-up pins each HTTPS connection to the public address that passed validation, preserves hostname/SNI/certificate checks, caps both wire and decoded bytes, and terminates redirect response bodies. Resolver-seam tests prove a simulated rebind cannot replace the pinned public address with loopback.
- Both extraction and security parsing run outside the service process in a resource-limited worker thread. The worker receives only the time remaining from the shared eight-second fetch-and-parse budget; timeout, abort, and resource failure terminate it and fail the bounded job safely. Adversarial nested-markup tests cover both parsers.
- OpenAPI status responses now include distinct ExtractReport and SecurityReport schemas. Schema tests cover actual completed report shapes and keep QAReport limited to check, verify, and compare.
- No deployment, public configuration change, chain request, or paid transaction was performed for this candidate.

## Root-only horizontal overflow correction (8 November 2026, not deployed)

- Prepared against main `972c4b10ea5a2ca75202e228e2d905b01f9675f6`. The layout collector now compares the maximum body/root scroll width with the existing viewport threshold. Timeout/unavailable handling, offscreen threshold, locator hints, API shape and payment paths are unchanged.
- Real Chrome reproduction in an independent static fixture showed a 689px body/viewport but a 749px root scrolling area. The old collector reported no overflow; a screenshot showed a horizontal scrollbar and scrolling reached 60px. A clean control had all widths equal to 689px. These fixtures were not submitted to the service API, and its public-HTTPS/SSRF boundaries were not changed.
- The exact candidate callback (SHA256 `cc02732cde2cca6be5e276f642895b1129b4866b3f55deb492f62ec549dd7a9c`) returned overflow true/false/true for root-only overflow, clean and body-overflow controls at the unchanged 689x920 top-level viewport. Independent same-origin Chromium frames at widths 375, 812 and 1440 passed the same three cases, with zero offscreen elements and empty locator hints. Frame checks are not top-level mobile or physical-phone acceptance.
- Offline commands `node --test dom-model.test.mjs` and `node --test candidate-model.test.mjs` each passed 7 controlled DOM-model cases using Node 24.22.1. The first preserves the old false-clear behavior; the second detects root overflow and preserves body, clean, exception and timeout controls. These evidence scripts remain outside Git. TypeScript syntax stripping/checks and clean patch application were also verified; syntax checks are not typechecking.
- Added repository unit regressions and three-viewport Chromium regression cases. The repository Vitest/e2e suites, strict typecheck, lint and build have not yet run for this candidate: available local worktrees lack the current base and complete installed test entrypoints. Normal and supported permission-escalated cloud Chromium launches both aborted before page creation; no browser result is claimed from those attempts. Exact-commit CI remains required.
- Independent source review found no blocker. No package download, production access, paid call, access change, merge or deployment occurred. Browser screenshots, fixture scripts and diagnostic artifacts remain outside Git.

## Paid admission and recovery (8 November 2026, deployed)

- Deployed 8 November 2026 at about 22:15Z as main `d9026dd` (PR #51), image `sha256:55c3f42c40ce…` with OCI revision label. Public-hostname checks after the restart: health and ready ok; all five paid routes return 402 (the checks challenge header is 3,336 bytes); llms.txt, openapi.json, skill.md and /.well-known/x402 return 200; MCP tools/list returns six tools; an unknown report returns 404 with `nextAction: stop`; the reconcile CLI reports no unresolved payments. No paid request was made. Rollback image `viewport-witness:rollback-20261108-73ab4d5` and a pre-release encrypted data copy are retained.
- Issue #31 regression check after release: POST /v1/checks returned 402, and GET openapi.json, llms.txt and /.well-known/x402 returned 200, for python-requests, Go-http-client, node, axios, undici and empty user agents.
- Funded buyer acceptance on Base and Solana has not been run.

- Supersedes the design-only PR #48. Built on main `9b9e799`. Design, flows and limits: `docs/PAID-ADMISSION-RECOVERY.md`.
- `tests/paid-admission-recovery.test.ts` (32 cases) drives the real x402 2.27.0 express, core, EVM, SVM and MCP packages, a real SQLite store and the real routes, with only the CDP facilitator scripted. It covers invalid and unverifiable payments (no row, no key bound), capacity pause before verify, concurrent duplicate payments (one settle), competing payments for one key, no cross-payment retrieval, thrown and `success:false` settles (unresolved, no re-settle, no expiry, no pay-again instruction), disconnects, a crash before enqueue (exactly one queued job after reopen), interrupted settles, operator reconciliation, quarantine after settle, all paid HTTP routes, the Solana rail and the MCP tools.
- `tests/payment-header-size.test.ts` keeps each route's 402 headers under 3,700 bytes with both rails. On 8 November 2026 a release of `9b9e799` produced 4,067-byte headers; nginx's 4 KiB proxy buffer turned paid POSTs into public 502s and the release was rolled back to `73ab4d5`. The bazaar output schemas were trimmed to fit.
- `tests/payment-reconcile-cli.test.ts` covers the operator CLI.
- Local results on the branch head: typecheck and lint clean; 38 unit/integration files, 549 tests passed; Chromium e2e 28 passed, 2 skipped (external-network cases gated by `ALLOW_EXTERNAL_E2E`); registry guard 10 passed; build passed. `npm audit --omit=dev` reports advisories in existing dependencies (`@modelcontextprotocol/sdk`, `@hono/node-server`, `body-parser`, `fast-uri`) that are unchanged from main and not addressed here.
- Independent review (separate agent, read-only, against x402 2.27.0 source) found five defects, all fixed with regression tests: re-encoded or cross-transport copies of one payment could be admitted twice (ids now key on the spendable authorization; a second review pass found numeric re-encodings and junk fields still slipped through, also fixed; a third pass found that keying on public values let a forged payment replay another payer's job, fixed by requiring a stored signed-payment hash to match); one wallet could fill global capacity (per-payer cap); unresolved responses could carry a failed settlement receipt header (removed); an operator could mark a still-settling payment unpaid (refused); a late reconciliation could leave an already-expired job (retention refreshed).
- Fourth review pass on `b49bd24` found no blocking defect. Residual, accepted: a forged payment carrying a public payer and nonce learns from a 409 that a job exists here (no job id is disclosed). Commits `5ba516c` and `c724594` used interim id schemes and were never deployed, so no stored rows use them.
- Not yet verified: the app-side facilitator `/verify` call against the live CDP facilitator, and any funded payment on Base or Solana.

