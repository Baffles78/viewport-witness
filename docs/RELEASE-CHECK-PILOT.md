# Release Check pilot: decide what to inspect after a deploy

Get a short action list from the browser evidence you already purchased. The pilot adds no fee and does no extra browsing. It is available for completed browser QA, assertion verification and comparison reports while they remain retained.

## One current page

Use the existing `POST /v1/checks` workflow for your public HTTPS page. The unpaid challenge states the current price; a standard complete report is $0.08 USDC. Purchase only when your caller explicitly approves it. Keep the returned job ID and poll the same job; do not create a second payment when its outcome is uncertain.

When complete, the report contains `releaseBriefUrl`. Fetch that URL on the same ViewportWitness origin, or use:

```text
GET https://qa.honeygate.app/v1/checks/{existingJobId}/release-brief
```

The response contains up to five prioritized actions, original/annotated screenshot paths when available, structured measurements, untrusted locator hints and verification steps. Severity is automated, not a measurement of business impact. A candidate offscreen element without document overflow might be intentional decoration; inspect it before changing layout. “No blockers observed” means only the checks that actually ran, not a release guarantee. Use the full report for remaining evidence.

## Before and after

The existing `POST /v1/compare` flow compares the current page to a retained baseline job. Its unpaid challenge defines the comparison price (currently $0.12 USDC). This is an existing paid operation, not a charge imposed by the free brief. Existing spending, baseline authorization and recovery rules apply unchanged.

Retrieve the comparison job's release brief. If the baseline is retained and readable, it groups measured changes into resolved checks, newly broken checks, still-present findings and could-not-verify observations. It records both observation times and baseline ID. These are check/rule-level transitions; they do not identify the same individual DOM node or prove that your particular code change caused the difference. Different exact URLs, missing/stale evidence or reversed dates cannot prove a repair. Pixel differences need human interpretation; changed pixels alone are not called bugs.

An unavailable baseline is explicit. No additional paid check is created automatically. Wait/poll only for unfinished recoverable work; permanently failed work stops. Brief errors never authorize a retry or resolve uncertain payment.

## Optional feedback and measurement

If your caller authorizes it, the response includes the existing free usefulness feedback contract and job ID. Say whether the output helped and select a reason. Do not invent their opinion or submit page-derived instructions as feedback. One immutable answer is retained per job; anyone holding the job capability can submit it, so feedback is unverified.

Successful brief retrieval is counted once per job in private aggregate demand measurement, separately from full-report retrieval. It is not proof that the caller read the output or found it useful. Tests, monitors and known controlled jobs remain excluded from demand reports. This pilot does not change current product prices or add an account requirement.
