# ViewportWitness recovery backup

Owner: Aria. Writer: Aria, using already loaded preservation context. Exact-source independent review is required before installation. This is deterministic operations, with no agent or PC dependency.

Daily at 03:25 UTC, a separate oneshot takes an online SQLite backup of the live Docker named volume (including committed WAL), encrypts it in APEXREC1 AES-256-GCM, uploads to existing R2 under `viewport-witness/`, reads the entire object back, decrypts, and checks database integrity, byte identity and all table row counts. Only then does it atomically update `/var/lib/viewport-witness-backups/latest-success.json`. Failures return nonzero and preserve the previous receipt. Keys and database row values are never logged. Table names and aggregate counts appear in recovery receipts.

Uses existing host Python cryptography, rclone configuration and separately stored consolidation recovery key. No key is copied into Git/R2 or changed. No archive or R2 object is automatically deleted. Unique dated objects are immutable by normal operation; review storage retention separately. Working plaintext exists within a root-restricted temporary directory and is removed after ordinary success or handled exceptions. A timeout/OOM/kill can leave restricted temporary copies; inspect and explicitly clean these operational artifacts after resolving a failure. Memory and timeout limits bound stalled jobs; source database is opened read-only.

Source is deployed through a separate pull-only checkout at `/opt/viewport-witness-operations` pinned to the accepted commit; this does not change the live app checkout/image or restart any application. Before installing, create `/var/lib/viewport-witness-backups` root:root 0700, validate units with `systemd-analyze verify`, then install symlinks to the two versioned unit files, daemon-reload, run the service once and check its verified receipt, then enable the timer. Existing application/database recovery is preserved. Rollback: disable/stop only this timer; retained encrypted backups and recovery key remain intact. Do not delete product data.

Tests: `python3 operations/test_backup_sqlite.py`. Tests include a committed WAL record, a tampered offsite readback preserving old success, malformed key rejection before transfer and corrupt database failure.

A successful job proves saved SQLite data recovery, not public application/payment integration or alert delivery. The recurring schedule requires later evidence of an actual timer-triggered completion. An intentionally disabled or never-firing timer is not currently covered by a separate receipt-staleness alarm; check timer status and receipt age in operational acceptance. The systemd stop-post hook covers process errors, timeout and OOM exits. Failures append a fixed sanitized finding through the existing `/usr/local/bin/apex-error` helper into `/opt/apex-errors/errors.jsonl`, for the retained VPS alerter. No direct Telegram sender, routine message, or Sarah dependency is added. End-to-end delivery on a real failure is not proven by fixture tests.

# ViewportWitness error watch

The public `/health` check (apex-vps-http-health) only proves the app answers. `error_watch.py` catches errors that leave `/health` green. Every 5 minutes (`deploy/vps/viewport-witness-watch.timer`) it checks that the container is healthy, looks for new `error`, `exception`, `unhandled` or `fatal` lines in the container logs, and checks that all five paid routes still answer 402 with headers under `WATCH_HEADER_LIMIT` (default 3900 bytes; nginx fails at 4096). Each problem is reported once through `/usr/local/bin/apex-error`, so the existing alerter sends it to Telegram, and is muted for `ALERT_REPEAT_SECONDS` (default 3600) while it continues. It never restarts anything and makes no payments.

Install from the pull-only `/opt/viewport-witness-operations` checkout: `systemd-analyze verify` both units, symlink them into `/etc/systemd/system`, `daemon-reload`, run the service once and check its output says `ok`, then `systemctl enable --now viewport-witness-watch.timer`. Remove: `systemctl disable --now viewport-witness-watch.timer`.

Tests: `python3 operations/test_error_watch.py`.

Every paid-route health probe sends `X-ViewportWitness-Source: monitor`. The existing
growth counters retain those events under `source=monitor`, separately from agent-client
and unknown traffic. This is a caller-declared operational label, not authenticated buyer
identity. The shared uptime check requests only `/health`, which is not counted as a
documentation request or payment challenge by the product's growth middleware.

The labeling cutover is prospective: older `source=unknown` counters include unlabeled
probes and must not be relabeled or presented as unique visitors. The cutover UTC day is
mixed; use the next full UTC day for a complete post-cutover daily comparison. The release
receipt records the exact installation and observed counter changes. Monitor labels do
not make remaining unknown traffic verified organic demand. Controlled purchase job IDs
must be recorded separately and excluded from customer-demand summaries.

# New feedback notifications

Owner-approved on 2026-11-22: check every 15 minutes and send new production feedback
to Baffles's existing authorized Telegram DM. `feedback_notify.py` reads the live SQLite
database with `mode=ro`; no Docker socket, app endpoint, payment or AI call is needed.
It ignores test/testnet and expired feedback. Each message contains at most ten short,
untrusted suggestions with product, purchase blocker, declared intent and optional price.
No customer identity, job, wallet or payment record is read. There is no notification
when nothing new arrives and no automatic roadmap or ticket changes.

The existing `/etc/apex-telegram-bot.env` supplies the existing bot and owner destination;
do not copy or print credentials or add recipients. Messages are plain text with link
previews disabled. State in `/var/lib/viewport-witness-feedback` is root-only and keeps
notified feedback IDs plus a bounded pending message, never the bot token. The pending
message is committed before sending and cleared only after Telegram acknowledges the
correct chat. Failures retain it for the next check. A crash/timeout after Telegram accepts
but before the local receipt is saved can produce a duplicate; delivery is at least once,
not a transactional exactly-once guarantee. Deleted/expired pending rows are not forwarded.
State corruption fails closed rather than silently forgetting prior notifications.

Install the independently accepted commit in `/opt/viewport-witness-operations`, validate
`deploy/vps/viewport-witness-feedback.{service,timer}` with `systemd-analyze verify`, symlink
only those units and run `daemon-reload`. Run the service once (quiet if empty), then enable
the timer. First scheduled check occurs after 15 seconds, then every 15 minutes. Confirm
an actual timer-triggered completion and its next run. `--test` sends one clearly labeled
setup check to the same owner, without inserting synthetic feedback. Preserve the app image,
protected app environment, database, existing timers and services; no app restart is needed.
Stop with `systemctl disable --now viewport-witness-feedback.timer` and stop its oneshot
if running; retain state to avoid duplicate alerts if resumed. Failure diagnostics use the
existing sanitized error book; raw feedback and Telegram HTTP exception strings are not logged.

Tests: `python3 operations/test_feedback_notify.py` (including readonly SQLite, retry,
deduplication, same-timestamp arrival, bounded batches, secret-safe errors and quiet runs).
Review the automation on 2026-12-22; retire if feedback is disabled or owner asks to stop.
Registry: `vault/automations/registry.yaml`, entry `viewport-witness-feedback`.

## Quickstart conversion report

Run `python3 operations/quickstart_summary.py` on the VPS for the private last-30-day setup
funnel. It reads the app database through the existing read-only summary and loads controlled
job exclusions from `/var/lib/viewport-witness-controlled/*.json`. No service, timer or wallet
is changed. Monitor/test-client sources and nonproduction modes are excluded. It refuses
missing/broken exclusion evidence or unavailable analytics instead of claiming zero sales.
Tests: `python3 operations/test_quickstart_summary.py`. Interpretation and retention:
`docs/GROWTH-ACTIVATION.md`, quickstart funnel section.

## First real purchase Telegram alerts

`purchase_notify.py` checks the production-only `quickstart_jobs` measurement ledger every
five minutes through a read-only SQLite connection. It selects the first accepted production
purchase per existing HMAC payer identity within retained 90-day history, excluding monitor,
test-client and owner-controlled job IDs loaded from `/var/lib/viewport-witness-controlled`.
It covers all observed access paths, including MCP, not only matched quickstart runs.
An accepted payment triggers the alert; it does not claim report completion or lifetime
customer/AI identity. Missing payer attribution cannot establish a first purchase.

First normal run establishes a quiet baseline. Later checks send at most ten new payer
alerts in one aggregate message and retain a durable outbox before network delivery. Successful
acknowledgements persist private hashes so repeats, restarts and expiry of the purchase ledger
do not re-alert the same observed payer. Transport failure retries next check; the acknowledged
send/local-state-write crash boundary can produce a duplicate (at-least-once delivery).
Pending candidates are revalidated against current exclusion evidence on every retry.
No raw customer labels, target URLs, payment proofs or job IDs are sent to Telegram.
Missing/broken ledger, analytics failures/capacity loss, or broken state fail the check rather
than guessing that a payment is real or first. Diagnostics use the existing sanitized error book.

Install only after exact-source independent review and green CI. Update the clean separate
operations checkout to that commit, preserving existing monitor/feedback file hashes and units.
Install `deploy/vps/viewport-witness-purchases.{service,timer}` under `/etc/systemd/system`.
The unit reuses `/etc/apex-telegram-bot.env` and its existing authorized owner chat. It grants
read-only DB/controlled-ledger access, bounded memory/CPU/time and mode-0700 state directory.
Run `systemctl daemon-reload`, then `systemctl start viewport-witness-purchases.service` to
establish the baseline. Send one explicitly labeled setup check using `purchase_notify.py
--test` with the existing protected environment loaded; do not insert a synthetic sale.
Enable `viewport-witness-purchases.timer`, verify a timer-triggered successful check and
its next run. State: `/var/lib/viewport-witness-purchases/state.json`, mode 0600. No app
deployment/restart, new credential, recipient or real payment is needed.

Rollback: disable/stop only the purchases timer and oneshot, retaining its state to prevent
re-alerts if resumed. Restore the prior operations commit if needed; existing feedback and
monitor timers stay active. Registry: `vault/automations/registry.yaml`, entry
`viewport-witness-purchases`. Review 2026-12-22; retire if purchase measurement is disabled
or the owner asks. Tests: `python3 operations/test_purchase_notify.py` (seven cases), plus
existing feedback and operator-report suites. Learning: count actual accepted payments,
baseline old history quietly, and revalidate exclusions before retrying queued notifications.

## Fixed-window product validation scorecard

`validation_summary.py` reads SQLite without writing and requires the authoritative controlled-job ledger. It compares two consecutive seven-day windows from the explicit goal start, excludes known controls and labelled monitors/test clients, separates likely evaluations, and reports per-product purchases, different-UTC-day repeat payer labels, retained retrieval and unverified usefulness. It uses quickstart acceptance timestamps, not initial job creation time. Missing tables, missing ledger, capacity/write-loss diagnostics and unknown settlement times cannot become a clean zero-sales result. Output contains no customer/session labels, job IDs or target URLs.

For the November 28 goal, use `--start 2026-11-28T15:09:51Z`. The fixed window ends December 12 at 15:09:51Z (10:09:51 AM New York). Run against the live database with `--db /var/lib/docker/volumes/viewport-witness_vw-data/_data/vw.db --controlled-directory /var/lib/viewport-witness-controlled`; the existing operations directory must be on Python's import path. `--as-of` supports labelled retrospective/offline analysis, but cannot backdate the actual evidence-retention check. Purchase coverage defaults conservatively to fourteen days. Only use `--purchase-retention-days 90` after verifying that both source ledgers retained at least ninety days throughout the requested period; a later configuration increase cannot restore expired history. A window older than the verified retention returns incomplete measurement, never confirmed zero sales. Preserve a timely scorecard for the deadline rather than reconstructing expired records. A read transaction preserves one consistent snapshot. This helper installs no service or schedule.

The continuation bar remains ten qualifying purchases, five payer labels, three labels returning on later UTC dates, purchases on five dates, and a larger second week in both orders and payer labels. While the window is open, `decisionSupport` stays `window_open`. At closure the tool distinguishes the minimum sales bar from insufficient growth or missing measurement. Passing the bar is not proof of profitability, distinct people, recurring tasks or useful outcomes. Revenue/cost and customer outcome evidence must be reviewed separately; absent retained usage/feedback is not proof that nobody read or valued a report. Tests: `python operations/test_validation_summary.py`.

The quickstart wrapper also returns deploymentPath from the reviewed deployment-to-comparison
measurement. Missing new-server measurement is explicitly unavailable, never a zero purchase
count. It uses the same mandatory controlled-job exclusions as the existing funnel.

## Launch Check alerts and recovery

The managed VPS uses its existing five-minute watch with the Launch Check
drop-in. Fixed critical messages cover held payments, refund review, an
unavailable card ledger, failed or missing local backups, and failed Stripe
webhook deliveries. Verify incidents against the private logs or Stripe
before acting. The watcher also reads unresolved payment and refund flags
from the ledger in read-only mode. Each card alert keeps its one-hour mute
across quiet polls. The shared sender can mute duplicates longer.
Browser errors alone keep the usual priority. The delivery
check uses the current and previous nginx access logs, up to the last 32 MiB
of each, the exact host and path, and Stripe's user agent. This is a hint.
It cannot prove identity or detect notifications that never reach nginx.
The application still verifies signatures. Check destination history in Stripe.

Install the reviewed Python modules alongside the existing backup and watch
modules. Install the launch backup unit first. Leave the watch drop-in out for now.
Run `systemctl daemon-reload`, then
`systemctl enable --now viewport-witness-launch-backup.service`.
The existing daily backup service pulls in this separate oneshot through
its Wants directory. Verify that dependency, the latest local receipt and
the next scheduled run. Only after the first successful copy, install the
watch drop-in, reload systemd and run the watch. Its timer may already be active.
Run `VW_TEST_OWNER_ROUTER=1 python3 -B operations/test_launch_operations.py`
on the VPS to check the actual notification policy with outbound calls mocked.

Only the launch-check directory under the backup root contains these protected
snapshots and its own latest-success.json. The main release receipt and offsite
pool are independent. Each run checks the online SQLite copy and its decrypted
readback before publishing. Successful daily runs prune only matching snapshots
aged 89 days or more. A failed service reports immediately. The watch reports
a missing or damaged latest copy or a receipt older than 26 hours. Investigate
failed retention promptly to stay inside 90 days. Local recovery cannot cover
loss of this host. Offsite follow-up is tracked separately.

For recovery, close sales and preserve the live ledger. In a private, isolated
directory use the existing APEXREC1 key and the authenticated restore sequence
in `test_launch_operations.py` with the verified ciphertext. Check its receipt
hash, SQLite integrity, tables and the most recent order state. Reconcile Stripe
events and outstanding orders before a supervised restore with the writer
stopped. Never overwrite an active database or reuse its stale WAL files.
To roll back monitoring, restore the previous watcher and remove only this
drop-in, disable the launch backup dependency and reload systemd. Retain
protected copies and the key. Keep checkout closed without recovery coverage.
