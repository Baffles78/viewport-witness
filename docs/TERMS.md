# Terms of Service

The extraction result is a deterministic convenience transformation, not a guarantee of completeness. The web release gate is a passive, single-response review and is not a penetration test, repository audit, or assurance that a site is secure. Customers remain responsible for release decisions.

By using this service you agree to the following terms.

## What this service does

ViewportWitness provides paid automated browser QA. You submit a public HTTPS URL; the service visits it in a headless browser across three viewport sizes and returns screenshots, accessibility findings, layout analysis, and a structured report.

## Authorisation

By submitting a URL you confirm that you are authorised to have it accessed by an automated browser on the public internet. Do not submit URLs that you do not control or that belong to services that prohibit automated access. The service is intended for public HTTPS targets.

## Non-mutating behaviour

All browser checks are strictly read-only. The service does not click buttons that submit forms, authenticate, purchase, upload, delete, or send messages. Interaction checks are limited to focus and visibility observations. Screenshots are taken after a passive page load.

## Report expiry

Reports are retained on the active service for seven days. After that period the job record, screenshots, and report are deleted from the live service; infrastructure backups may follow a separate limited lifecycle. Do not rely on this service as a permanent archive.

## Paid use

Standard checks cost $0.08 USDC, assertion checks cost $0.10 USDC, comparison checks cost $0.12 USDC, page text extraction costs $0.005 USDC and the web release gate costs $0.05 USDC on the live service. Retrieving a report is free. You authorise payment via the x402 protocol when you submit a check. The service verifies the authorisation before browser work starts but collects (settles) it only if the check completes with a definite answer and its report is stored and verified, and only if the service can send it for settlement before the settlement deadline passes. A settlement request sent before the deadline is never cancelled: it either settles (you are charged and receive the report) or stays unresolved until confirmed. You are charged only when your payment settles for a completed check that gives you a definite answer, and its report is released once the payment has settled (if a settled payment's report is later lost or fails integrity verification, see below). A completed check that could not reach a conclusion is free (see below).

If a check fails, or it finishes but the service cannot send its payment for settlement before the settlement deadline (a cutoff set before the payment authorisation expires; the margin depends on the payment network) (this applies to every result with a definite answer: PASS, FAIL, or a security scan with findings, including one labelled `INCONCLUSIVE`), the payment is never collected, no report is delivered, and you are not charged (a result that reached no conclusion is delivered free even if the authorisation has expired, provided the service can read the finished report back; a finished report that cannot be read back and verified before the service sends the payment for settlement is not delivered and not charged; once the payment has been sent for settlement the outcome is settled or held, never guessed, and if the report is lost afterwards you should keep the job ID and contact support rather than pay again); you may retry with a new payment. If the service cannot confirm whether a payment settled, the report is held and you should not pay again until the outcome is confirmed. A "completed" check means the service produced its report. Which completed checks are charged depends on whether you got a definite answer:

- **Charged when the payment settles (if settlement cannot be confirmed, the report is held and the job stays unresolved until confirmed):** a result of PASS; a result of FAIL; and a web security gate scan (`web_release_gate`) that confirmed at least one finding of any severity. The scan reports `INCONCLUSIVE` when it found only medium or low severity findings (nothing blocking, but not clean). That is still a definite answer, because the scan found real issues, so it is charged. Page text extraction always completes with a PASS result and is charged when its payment settles (it is never waived, but like any check it is not sent for settlement, and so not charged, if the settlement deadline passes first).
- **Free (never charged):** a check that fails or cannot be completed; a check in which no viewport could be run at all; a check with a definite answer (PASS, FAIL, or a security scan with findings, including one labelled `INCONCLUSIVE`) that finishes but cannot be sent for settlement before the settlement deadline, in which case no report is delivered and the response also says `paymentOutcome: "not_charged"`; and a completed check that reached no conclusion, meaning an `INCONCLUSIVE` browser-check result (its overall verdict is undetermined, even when one viewport showed a problem) (for example limited scanner coverage, a page that was not ready, evidence missing for a viewport, or an incomplete baseline comparison; a browser check whose overall result is `INCONCLUSIVE` is always free, even if one viewport showed a failure). For that last case the payment authorisation is released and never collected, the report is still delivered to you free of charge, the response says `paymentOutcome: "not_charged"`, and you may run the check again with a new payment.

**Crypto payment finality.** Payments are on-chain. Blockchain transactions are irreversible once confirmed. The service does not process refunds for settled payments.

## No warranty

The service is provided as-is. We do not guarantee uptime, response time, accuracy of accessibility findings, correctness of screenshots, or completeness of any report. Browser checks are best-effort across the three configured viewports at the time of the request. Results may differ from manual browser testing.

## Prohibited use

You must not:
- Submit URLs for services you are not authorised to access or test
- Use the service to probe internal networks, loopback addresses, or cloud metadata endpoints (these are blocked, but attempts are still prohibited)
- Attempt to use the service as an attack vector against the target URL or its hosting provider
- Deliberately exhaust the service's storage, CPU, or network resources
- Circumvent payment requirements

## Changes

These terms may change. The current version is always at `/terms` on the service endpoint.
