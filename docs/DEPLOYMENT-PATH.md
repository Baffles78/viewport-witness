# Deployment-to-comparison measurement

Client 0.4.0 makes the existing paid comparison usable from the one-page CLI. No prices,
signer contracts, payment admission, checkpoint reservations or report retention change.

## Customer path

1. Open [/quickstart](https://qa.honeygate.app/quickstart), or request JSON with Accept: application/json.
   It returns an unpaid guide, pinned client release and optional server-issued journey ID.
2. Run the preview command with your own public HTTPS page. Copy its optional --journey
   flag into the client command to link that guide to the preview and purchase.
3. Independently approve the recipient, network and budget, then execute with your existing
   connector using the [full guide](AGENT-CLIENT.md). Preview never loads a wallet or pays.
4. Retrieve the report and free release brief. Eligible standard reports include nextComparison:
   a preview command, baseline ID, expiry and separate $0.12 USDC price. Replace the placeholder
   URL and use a new deployment run ID/output. Fresh spending approval is required.
5. Keep the accepted job/checkpoint. Resume retrieves the same job without a wallet or repayment.
   Reconcile uncertain payments before retrying. A baseline normally expires after seven days;
   storage cleanup may remove it earlier. Preview/execution revalidate current availability.

A baseline ID is a bearer access capability. Share it privately. Commands use a placeholder
URL so untrusted scanned-page text cannot become executable shell instructions. Comparison
manifests use baselineJobIds aligned with pages and bind those IDs into the checkpoint hash.
Existing standard manifests and checkpoint hashes remain compatible.

## Owner evidence

The existing private growth-summary command now includes demand.deploymentPath. The
controlled-ledger quickstart_summary.py wrapper exposes it as deploymentPath. Run the updated wrapper from the application checkout:

```sh
python3 /opt/viewport-witness/operations/quickstart_summary.py
```

It loads the mandatory controlled-job ledger. The separately pinned operations checkout
remains unchanged for existing monitors; its older quickstart wrapper omits this new section. There is no public analytics endpoint, and this measurement uses no external analytics service. The human web pages separately load Google Analytics 4 (see docs/PRIVACY.md).

The prospective guide cohort counts issued GET sessions, matching check previews, authoritative
settled baseline purchases, completed reports and retrieved reports. Its conversion denominator
is issued guide sessions, including bots and abandoned guides, not unique visitors. A session
can purchase more than once but contributes once per stage. An optional directory label is
an allowlisted observed_referrer, caller-declared label or unknown; none proves attribution.
No raw referrer path/query, IP, customer label, job ID or usage token is emitted in the summary.

The separate purchase ledger records baseline lineage and actual settlement time. It distinguishes
paid comparisons, linked paid baselines, same pseudonymous payer, missing/different payer,
unmatched baselines and unknown legacy settlement timestamps. A later UTC date is reported
separately. These are observed paid reuse signals, not proof of deployment, a unique person,
usefulness, causal attribution, profitability or a retention rate. Baseline follow-up windows
may still be incomplete. Comparisons without a retained baseline also include incomplete,
evaluation or excluded baselines. Offer returned means an HTTP response finished, or an MCP
response was prepared; it does not mean the customer read it.

Known controlled jobs and associated sessions, labelled monitors/tests, nonproduction events
and known evaluation targets are excluded from repeat-purchase signals. Unknown operator
activity may remain. Legacy rows are not backfilled with invented settlement dates. Old clients,
opt-outs and missing referrers undercount. Cap drops/write failures mark complete=false;
query failures return available=false instead of a misleading zero.

## Privacy and retention

Use /quickstart?tracking=off to avoid issuing a guide ID. Set VW_DISABLE_USAGE_TRACKING=1 to
stop sending the optional client ID. Direct API use needs no measurement token. These are
not authentication or payment tokens; opting out does not disable mandatory settlement records.
Guide/events retain up to 30 days, configurable down to 14; hashed purchase/session linkage
and existing pseudonymous payer labels retain up to 90 days. Existing caps and cleanup apply;
normal job/report deletion remains seven days. This guide linkage adds no cookies, third-party
assets or beacons. The page separately loads Google Analytics 4 when its measurement ID is set;
see "Website analytics (Google Analytics 4)" in docs/PRIVACY.md.

The complete flag covers observed write/cap loss only. windowFullyObserved separately states
whether tracking predates the entire requested event window; early cohorts are partial.

If purchase retention is configured shorter than event retention, this summary shortens its
cohort window accordingly. Guide purchase stages include evaluation purchases; paid baseline
and repeat-payer signals exclude them. Shared payer labels are not globally excluded: only
known controlled jobs, sessions and labelled test/monitor traffic are excluded.
