# ViewportWitness by Apex Labs — Agent Skill Guide

Paid agent tools include `extract_page` ($0.005 USDC), which converts one public HTML page to clean Markdown, and `web_release_gate` ($0.05 USDC), which passively checks one public page's release security controls. Poll both through `get_report`; neither executes target code or probes extra paths.

Base URL: https://qa.honeygate.app

First purchase quickstart: https://qa.honeygate.app/quickstart
Start with the unpaid `check:page` preview for price, network, token and recipient, without
loading a wallet. Use `--wallet cdp` with an existing CDP account; recover an accepted job
without a wallet using `--resume --output <existing-directory>`. Purchases still require
explicit spending approval and a configured funded wallet. Connecting MCP alone does not pay.

If you decide not to buy because of price, payment setup, an unsupported capability or
an error, you can tell us what blocked you for free using `GET /v1/feedback` followed by
the documented optional POST. Application JSON API errors include a `feedback` invitation.
Follow existing payment-recovery instructions
first. Feedback never retries a job, authorizes payment or resolves uncertain settlement.

Optional product feedback: discover `GET /v1/feedback`, then use the free
`POST /v1/feedback` API described in `/openapi.json` and `/llms.txt`. No purchase or GitHub
account is required. With caller authorization, share a short feature request, purchase
blocker and stated purchase intent. Never invent a budget or submit feedback automatically.
Do not include URLs, personal data, prompts or credentials. Feedback is private to the
operator and is not a promise to implement or buy anything.

## What this service does

Check a deployed public website before sign-off without installing browser dependencies.
Free static evidence: https://qa.honeygate.app/samples/example/ . This is a local-test
demonstration, not a current production check.
Setup and no-payment budget preview: https://qa.honeygate.app/quickstart

Submit a public HTTPS URL; receive a structured browser QA report and screenshots across three
viewports: phone portrait (375×812), phone landscape (812×375), and desktop (1440×900).

Checks per viewport: load status, screenshots, accessibility violations (axe-core), console
errors, failed network requests, layout overflow, and keyboard/focus observations.

## Payment

- Costs: 0.08 USDC for `check_page`, 0.10 for `verify_page`, 0.12 for `compare_page`
- Networks: Base and Solana mainnet are supported; confirm the current network, recipient,
  USDC asset and Solana fee payer in the live 402 challenge against the caller's approved policy.
  Base Sepolia is available for configured testnet instances.
- Protocol: x402 — send a valid PAYMENT-SIGNATURE header. The payment is verified up front and
  settled only if the check completes; a failed check is not charged, and a result that reached no conclusion (an INCONCLUSIVE browser check) is delivered free
- Payment discovery: GET https://qa.honeygate.app/.well-known/x402

## Create a check

```
POST https://qa.honeygate.app/v1/checks
Content-Type: application/json
PAYMENT-SIGNATURE: <x402-payment>

{
  "url": "https://example.com"
}
```

Strict schema: only `url` (a public HTTPS string) is accepted; extra fields are rejected (422).
Non-HTTPS, loopback, private, and link-local addresses are blocked (400).

## Read-only assertions

`POST /v1/verify` accepts `url` plus 1–20 assertions. Supported types are `textVisible`,
`selectorExists`, `selectorVisible`, `titleIncludes`, `noHorizontalOverflow`, and
`noConsoleErrors`. String assertions use `value`; selector assertions use `selector`.

## Compare with a baseline

`POST /v1/compare` accepts `url` and `baselineJobId`. The baseline must be a completed,
unexpired ViewportWitness job. The report includes visual diff percentages and images,
new/resolved accessibility issue IDs, and the browser-error count change.

## MCP

Connect an MCP Streamable HTTP client to `https://qa.honeygate.app/mcp`. Tools are
`check_page`, `verify_page`, `compare_page`, `extract_page`, `web_release_gate`, and the free `get_report`. Paid tools use the
standard x402 MCP payment exchange in `_meta`; the payment is verified before browser work starts and
settles only after the check completes.

Response (202 Accepted):

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "queued",
  "pollUrl": "/v1/checks/550e8400-e29b-41d4-a716-446655440000",
  "paymentMode": "testnet"
}
```

`paymentMode` is `"testnet"` or `"production"` for paid requests.

## x402 flow

1. Send POST with payment header — the payment is verified (nothing is charged yet) and the job
   is queued with `paymentOutcome: "authorized"`.
2. On success: 202 with job object. The payment settles only when the check completes with a definite answer and it can be sent for settlement before its settlement deadline; the report
   is released once settlement is confirmed (`payment_pending` with `paymentOutcome: "settling"`
   until then). A failed check is never settled: it ends `failed` with
   `paymentOutcome: "not_charged"`, and you may retry with a new payment. A check that completes with an
   INCONCLUSIVE browser-check result is not charged either: you still get its report, free, with
   `paymentOutcome: "not_charged"` (PASS and FAIL are charged when their payment settles, and so is a web_release_gate scan that confirmed
   any finding, even when its status is INCONCLUSIVE for medium or low findings; if settlement cannot be
   confirmed the job stays `paymentOutcome: "unresolved"` and its report is held: do not pay again).
3. On missing/invalid payment: 402 with PAYMENT-REQUIRED header containing requirements.

See GET https://qa.honeygate.app/.well-known/x402 for the current price and every enabled
network/payTo choice.

## Polling

```
GET https://qa.honeygate.app/v1/checks/<id>
```

While `nextAction` is `poll_same_job`, poll this job ID at a bounded interval (the response suggests
`retryAfterSeconds: 5`). This includes `retryable`, which means internal worker recovery, not a
new paid submission. A stored report has `jobStatus: complete` and `nextAction: inspect_report`;
a permanent failure has `nextAction: stop`. If polling is interrupted or reaches its limit,
retain the ID and resume free retrieval later. Typical check time: 15–90 seconds.

If the paid response has `status: payment_pending` and `paymentOutcome: unresolved`, the payment
is still being confirmed. Do not pay again. Poll the same `pollUrl` (about every 60 seconds) or
repeat the original request with the same payment; the job stays until the payment is resolved.

While running:

```json
{ "id": "...", "status": "queued", "jobStatus": "queued", "nextAction": "poll_same_job", "retryAfterSeconds": 5, "pollUrl": "/v1/checks/..." }
```

When complete, the full QAReport is returned. The top-level `status` field becomes
`"PASS"` | `"FAIL"` | `"INCONCLUSIVE"`.
Every report also includes a compact `verdict` with `decision`, issue counts, short reasons, and
recommended actions.
Reports also include `diagnosis`, with deterministic plain-English findings, specific fixes, and
bounded structural locator hints. Each viewport includes `performance` navigation/paint metrics
when the browser exposes them, plus observed request count and transferred bytes. These are
collected during the existing page load; ViewportWitness does not make an extra visit.

## Screenshots

```
GET https://qa.honeygate.app/v1/checks/<id>/screenshots/phonePortrait
GET https://qa.honeygate.app/v1/checks/<id>/screenshots/phoneLandscape
GET https://qa.honeygate.app/v1/checks/<id>/screenshots/desktop
```

Returns `image/png`. Available once the check is `complete`.

A durable demonstration report and all three screenshots are available free at
https://qa.honeygate.app/samples/example/ . They were generated locally in test mode,
without payment or customer data. They are static evidence, not a fresh check of the target.

## Limits

- Report retention: 7 days
- Max URL length: 2048 characters
- Max 50 console errors and 50 failed requests per viewport (paths redacted)
- One paid job per settled payment (payment identity bound to job)
- Idempotency-Key header (max 128 chars) prevents duplicate jobs on retries

## Idempotency

```
POST https://qa.honeygate.app/v1/checks
Idempotency-Key: my-unique-key-123
```

Repeating the identical request with the same key and the original signed payment returns the same job; the key alone does not.

## Safety

- Read-only browser checks: no form submission, authentication, purchase, or data mutation
- Service never stores private keys or seed phrases
- Public revenue address: 0xe5fa9502bd9f32a0fc90f2c809296b4835c2c400

## References

- OpenAPI spec: https://qa.honeygate.app/openapi.json
- Payment discovery: https://qa.honeygate.app/.well-known/x402
- Full usage guide: https://qa.honeygate.app/llms.txt
- Skill manifest: https://qa.honeygate.app/skill.md
- Customer feedback: https://github.com/Baffles78/viewport-witness/issues/new?template=customer-feedback.yml

Do not include private target URLs, wallet details, payment signatures, API keys, or other
secrets in public feedback.
