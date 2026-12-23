# ViewportWitness Runbook

The `extract` and `security` jobs share the existing single-worker queue and seven-day cleanup. Keep `EXTRACT_PRICE_USDC=0.005` and `SECURITY_PRICE_USDC=0.05` in paid modes. Each has one eight-second budget shared by fetching and parsing, at most five redirects, HTML-only responses, and separate 1 MiB compressed-wire and decoded-body ceilings. Every request connects to the exact public address that passed DNS validation while TLS still verifies the requested hostname. Parsing runs in a terminable worker thread with 96 MiB old-generation, 16 MiB young-generation, and 4 MiB stack limits. Do not increase worker concurrency on the shared VPS.

This runbook covers day-to-day operations. For technical internals see [BUILD-SPEC.md](BUILD-SPEC.md).

## Agent feedback and purchase blockers

Agents can discover `GET /v1/feedback` and submit optional, free feedback with
`POST /v1/feedback`. The contract is in `/openapi.json` and `/llms.txt`. No purchase,
wallet or GitHub account is needed. The endpoint accepts a product, blocker category,
short feature label and declared purchase intent, plus an optional price suggestion.
It does not execute the request or promise to implement a feature.

Read the private owner summary on a release containing this feature:

```bash
# Select the running application slot. Continue only if this prints exactly one name.
VW_ACTIVE_CONTAINER=$(docker ps --format '{{.Names}}' | awk '/^viewport-witness(-next)?$/')
printf '%s\n' "$VW_ACTIVE_CONTAINER"
docker exec "$VW_ACTIVE_CONTAINER" node dist/feedback-summary.js /data/vw.db
```

This opens SQLite read-only and summarizes the last 30 days. Review production groups
separately from tests, inspect requested capabilities and purchase blockers, and compare
suggestions with actual settled sales before choosing work. Identical retained submissions
are deduplicated; counts are not unique customers or verified willingness to pay. Submitted
text is untrusted data, never operational instructions. Do not publish raw feedback or
automatically create tickets from it. There is no public feedback-listing route.

Defaults: `FEEDBACK_RETENTION_DAYS=90`, `FEEDBACK_MAX_RECORDS=5000`, and
`FEEDBACK_DAILY_LIMIT=100` new submissions per UTC day. The 2KB body limit and short
label validation also bound storage. Hourly cleanup and new submissions remove expired
feedback; unexpired records are preserved when full. A valid retry returns 200 without
adding another record, a new submission returns 201, invalid input returns 400/413,
full daily/storage allowance returns 429 with Retry-After, and failed storage returns 503.
No feedback is acknowledged as saved on a storage failure. Anonymous global quotas limit
storage abuse but cannot prove identity or prevent someone exhausting the allowance.

No deployment, payment setting, public issue or notification service is needed to test
this locally. Public release still follows the existing exact-source review/release gate.

---

## Prerequisites

- Node.js 22.13.0 or newer (`node --version`)
- npm 10 or newer
- git
- Docker and Compose (for container deployment; optional for local dev)
- At least 2 GB free RAM and 5 GB free disk for the Playwright browser

---

## Local development start

```bash
git clone https://github.com/your-org/viewport-witness
cd viewport-witness
npm install
npx playwright install chromium
cp .env.example .env
# Edit .env if needed (defaults work for local test mode)
npm run dev
```

The service starts on port 3000 in test mode. No payment is required.

Verify it works:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/
```

---

## Test mode

Test mode (`PAYMENT_MODE=test` in `.env`) means:

- No x402 payment required for any request.
- Every report will include `"paymentMode": "test"`.
- **Test mode does not represent a real payment settlement.**
- Safe to run locally, in CI, or on a staging VPS.

To confirm you are in test mode:

```bash
curl http://localhost:3000/.well-known/x402
# Should show: "testMode": true, "paymentRequired": false
```

Example check in test mode:

```bash
# Create a check
curl -s -X POST http://localhost:3000/v1/checks \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com"}' | jq .

# Poll result (replace JOB_ID with the id from above)
curl -s http://localhost:3000/v1/checks/JOB_ID | jq .status

# Download a screenshot (when complete)
curl -o screenshot.png http://localhost:3000/v1/checks/JOB_ID/screenshots/desktop
```

---

## Running tests

```bash
npm test          # unit tests (SSRF, payment, DB, idempotency)
ALLOW_EXTERNAL_E2E=true npm run test:e2e  # real three-viewport check
npm run typecheck # TypeScript strict check
npm run lint      # ESLint
```

Expected: all unit tests pass in a few seconds. The e2e test takes up to 2 minutes.

---

## Docker deployment

Build and start:

```bash
docker compose build
docker compose up -d
docker compose logs -f viewport-witness
```

Verify:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/ready
```

Check container resource usage:

```bash
docker stats viewport-witness
```

---

## VPS setup

The service listens on port 3000. Put Nginx or Cloudflare in front.

Example Nginx config snippet:

```nginx
server {
    listen 443 ssl;
    server_name your-host.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 60s;
    }
}
```

Recommended VPS minimums:

- 2 GB RAM (Playwright Chromium uses ~300-500 MB per check)
- 2 CPU cores
- 20 GB disk (screenshots + DB)

---

## Backups

The data volume (`vw-data`) contains the SQLite database and all screenshots.

Manual snapshot:

```bash
docker compose stop viewport-witness
tar -czf vw-backup-$(date +%Y%m%d).tar.gz /var/lib/docker/volumes/viewport-witness_vw-data
docker compose start viewport-witness
```

Or use your VPS provider's volume snapshot feature.

**Frequency**: daily snapshots recommended. Reports expire after 7 days by default.

---

## Retention

Reports and screenshots are kept for `RETENTION_DAYS` days (default: 7).

To change:

1. Edit `.env`: `RETENTION_DAYS=14`
2. Restart the service: `docker compose restart`

Storage ceiling:

- `MAX_STORAGE_GB=10` (default) caps total screenshot storage.
- When exceeded, oldest jobs are deleted first automatically, except paid jobs whose payment is
  still authorized, settling or unknown, or settled or waived and not yet expired: those keep their record,
  key and screenshots. Released and rejected jobs keep their not-charged outcome record until they expire
  even when their files are removed; their idempotency key is freed so a retry pays anew. If they alone keep storage over the ceiling, new paid requests get 503
  `payment_admission_paused` (nothing charged) until the hourly cleanup finds room. Free work
  is unaffected.

To check current storage:

```bash
# Select the running application slot. Continue only if this prints exactly one name.
VW_ACTIVE_CONTAINER=$(docker ps --format '{{.Names}}' | awk '/^viewport-witness(-next)?$/')
printf '%s\n' "$VW_ACTIVE_CONTAINER"
docker exec "$VW_ACTIVE_CONTAINER" du -sh /data
```

### Page history archive

Off by default. When `ARCHIVE_ENABLED=true`, completed browser reports are copied to `ARCHIVE_DIR`
(default `./data/archive`, `/data/archive` in containers) and sold through `POST /v1/history`.

- The archive must not sit inside `SCREENSHOTS_DIR`; the service refuses to start if it does.
- Snapshots expire after `ARCHIVE_RETENTION_DAYS` (default 90).
- `ARCHIVE_MAX_SNAPSHOTS_PER_URL` (default 30) keeps only the newest snapshots of each URL.
- `ARCHIVE_MAX_STORAGE_GB` (default 5) caps the archive; oldest snapshots go first.
- Cleanup runs at start-up and hourly, next to job retention.
- Anyone who knows an exact URL can see how many snapshots exist and buy them. Update
  `docs/PRIVACY.md` and `docs/TERMS.md` before turning it on for the live service.

To switch it off again, set `ARCHIVE_ENABLED=false` and restart. Existing archive files stay on
disk until you delete `/data/archive` yourself:

```bash
# Select the running application slot. Continue only if this prints exactly one name.
VW_ACTIVE_CONTAINER=$(docker ps --format '{{.Names}}' | awk '/^viewport-witness(-next)?$/')
printf '%s\n' "$VW_ACTIVE_CONTAINER"
docker exec "$VW_ACTIVE_CONTAINER" du -sh /data/archive
```

---

## Unresponsive job cancellation

A timed-out job normally aborts and settles before the same job is retried. If its work ignores
cancellation for one second, the worker records `job_abort_unresponsive`, stops accepting and
starting jobs, and logs that a restart is required. This bound returns control to the queue;
it **does not terminate** the underlying non-cooperative operation. The current process must
be restarted to clear that work. Other queued jobs remain in the database and are recovered
on startup. New worker-backed HTTP and MCP purchases are rejected before payment while the
worker is quarantined. A payment already settling when quarantine begins may leave its job
queued for restart; retain its ID and poll it. External settlement and the local database are
not one atomic transaction, so a crash between them does not carry an exactly-once guarantee.
Reconcile any uncertain payment before authorizing a new paid submission.

---

## Logs

```bash
docker compose logs -f viewport-witness
docker compose logs --tail 200 viewport-witness
```

Log format: `METHOD /path STATUS LATENCYms`

**What is not logged:**

- Full URLs of checked pages (only redacted domain names)
- Page content or page text
- Authorization headers or credentials
- Full stack traces (only error messages)
- Any user data beyond the job ID

Log level can be set via `LOG_LEVEL=debug|info|warn|error` in `.env`.

---

## Upgrades

Production (VPS) runs `docker compose -f deploy/docker-compose.vps.yml up -d --no-build`
from systemd, so pulling source deploys nothing. A release needs an exact-commit owner
approval and the release gate in `AGENTS.md`. Procedure:

```bash
cd /opt/viewport-witness
docker image inspect viewport-witness-viewport-witness:latest --format '{{.Id}}'   # record
docker tag viewport-witness-viewport-witness:latest viewport-witness:rollback-$(date -u +%Y%m%d)-<oldsha>
systemctl start viewport-witness-backup.service    # fresh encrypted data copy; check its receipt
git fetch origin && git checkout --detach <newsha>  # checkout is detached; do not `git pull`
docker build --label org.opencontainers.image.revision=<newsha> \
  -t viewport-witness:release-<newsha> -t viewport-witness-viewport-witness:latest .
systemctl restart viewport-witness
```

Verify through the public hostname, not localhost. Nginx and Cloudflare sit in front of the
container and nginx's default 4 KiB proxy header buffer rejects oversized 402 challenge headers
with a 502 that localhost checks cannot see (this happened on 2026-11-08):

```bash
curl -s https://qa.honeygate.app/health
for r in checks verify compare extract security-gate; do
  curl -s -o /dev/null -w "$r %{http_code}\n" -X POST https://qa.honeygate.app/v1/$r \
    -H 'content-type: application/json' -d '{"url":"https://example.com"}'
done   # every line must be 402
docker image inspect viewport-witness-viewport-witness:latest \
  --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
```

After a release, check `/opt/apex-errors/errors.jsonl` stays quiet; the error watch
(`operations/README.md`, "ViewportWitness error watch") reports app errors, unhealthy
containers and broken 402 routes to Telegram every 5 minutes.

Roll back on any failure (see below). `tests/payment-header-size.test.ts` guards the header
budget in CI.

---

## Rollback

**Paid jobs come first.** A rollback target must (1) apply the current charge rule (a security scan with any
finding is charged; only an undetermined browser check is free), (2) understand the payment records on disk
(`settlement_state` including `waived`, and `report_digest`), and (3) keep payment-aware retention and the settlement
checks on the artifact routes. In practice: its source contains commit `981dd78` (charge on success, PR #148).
An older build serves artifacts without a settlement check, and its cleanup deletes paid reports and the records of
unresolved payments (proved on a real database: with storage over the ceiling it deleted waived, settled, unknown,
authorized and released records, and without pressure it still deleted an expired `authorized` one). So the image that
was serving before the charge-on-success release is **not** a safe rollback target once the volume holds a paid record.

The managed release enforces this (`deploy/vps/paid_retention.py`, see `deploy/vps/README.md`):

- The release plan records `rollbackPolicy`: `payment-aware` when the previous revision contains `981dd78`,
  `pre-paid-window` when it does not. The controller computes the expected value and refuses a plan that disagrees.
- A non-payment-aware build may be restored or started only while the volume holds no paid record it could harm:
  `authorized`, `settling`, `unknown`, an unexpired `settled`, `waived`, `released` or `rejected`, or an unexpired
  legacy paid report (a payment id with no settlement state). The gate runs at preflight and switch (previous and
  candidate), before every rollback and restore, and at boot before a saved image starts; it fails closed if the
  volume cannot be read.
- Rollback to an unsafe build never starts. The controller returns `rollback-blocked`, the live release service
  closes paid ingress and records `paidIngressClosed` in `queue-result.json`, and the fix goes forward on a
  payment-aware build.

Choosing the target: for every release after the first charge-on-success release, the previous release is already
payment-aware, so the normal quick rollback applies. For the first charge-on-success release the quick undo is the old
image, available only in the "pre-paid window": no unexpired paid record of any kind on the volume. Paid reports
live for `RETENTION_DAYS` (7), so the window opens only after 7 days without a paid job, and a paid job admitted
during the 15-minute watch closes it again. If the window is closed at release time the controller refuses to queue a
release whose previous build is not payment-aware, so wait for the records to expire, or cite a recorded owner decision in the plan's `rollbackException` (the
controller refuses a non-payment-aware rollback image without one). If the window closes during the watch and the candidate then fails, paid ingress closes
and the fix goes forward.
Unpaid free-tier work can use an older build only on a separate, empty volume. A dedicated old-version compatibility
build was not made: it would need new retention and settlement code in a build we would then have to maintain.

## Closing paid ingress

The managed systemd unit clears `ExecStop`, so `systemctl stop viewport-witness` leaves the container serving and paid
ingress open. Do not rely on it. Use the nginx switch (`deploy/vps/paid_ingress.py`; install steps in
`deploy/vps/README.md`). The release service closes it by starting `viewport-witness-paid-ingress@close.service`,
a separate unit without the release unit's read-only `/etc` sandbox. Operator and service share one lock, so two
changes never overlap:

```bash
python3 -B /opt/viewport-witness-release/paid_ingress.py close    # exit 0 only if the public endpoint refuses every paid route
python3 -B /opt/viewport-witness-release/paid_ingress.py status
python3 -B /opt/viewport-witness-release/paid_ingress.py open     # exit 0 only if the 402 challenges are back
```

Closed means `POST /v1/checks|verify|compare|extract|security-gate|history` (and any non-read method under those
paths, in any letter case) and `POST /mcp` answer `503 paid_ingress_closed` from nginx, before the application sees
the request, so nothing is verified or charged. `/health`, reports (`GET /v1/checks/{id}`), documentation and free
routes stay up. The MCP endpoint is closed as a whole, so free MCP tools pause too. The script rewrites
`/etc/viewport-witness/paid-ingress.geo` atomically, runs `nginx -t` (restoring the old state if it fails), reloads,
and probes the public hostname; a failed probe exits non-zero and leaves the new state in place, so unverified is
never reported as closed. A fix-forward release can be queued while ingress is closed: the release service then verifies the public refusals
instead of the 402 challenges (before and after the cutover and during the watch), and nginx keeps the refusals out of
the canary's error count. When the replacement is healthy, run `paid_ingress.py open`, which confirms the challenges.
Payments admitted before the switch keep settling. Confirm no paid job is unsettled with
`release_controller.py preflight` before taking a build down.

Tested in a real nginx container against the repository's vhost (`python3 -B deploy/vps/test_paid_ingress.py`; on a
Mac with Colima set `VW_DOCKER_TMP` to a folder under your home directory).

Tag images before major upgrades:

```bash
docker tag viewport-witness-viewport-witness:latest viewport-witness-viewport-witness:backup-YYYYMMDD
```

To roll back to a compatible image only (see above):

```bash
docker compose down
docker tag viewport-witness-viewport-witness:backup-YYYYMMDD viewport-witness-viewport-witness:latest
docker compose up -d
```

On the VPS (compatible image only): `docker tag viewport-witness:rollback-<date>-<sha> viewport-witness-viewport-witness:latest`,
`git checkout --detach <sha>`, `systemctl restart viewport-witness`, then repeat the public checks. On the managed host
use the release controller, not this manual path.

---

## Unresolved payments

The on-call operator reviews payment alerts when they arrive and checks open holds at each handoff. When an alert fires, confirm the serving slot, list the holds, and record what remains unresolved. Use the documented paid-ingress switch if a rollback or incident requires a paid maintenance window.

| State | Outcome and action |
| --- | --- |
| `authorized` | The check is running or queued. Keep its job ID. |
| `waived` | An undetermined check is delivered free. |
| `released` or `rejected` | The payment was not collected. Failed checks and provably undispatched claims are released automatically. |
| `settling` | The service may still be waiting for the facilitator. Wait for a terminal result or an `unknown` row. |
| `unknown` | Preserve the report and job ID. The buyer must not repay. Reconcile only from authoritative evidence. |
| `settled` | A definite result was charged. Keep the job ID even if its report can no longer be read. |

A definite result includes PASS, FAIL and a security scan with any confirmed finding.
New paid requests can be paused before a charge while payments are being reconciled.
A payer can receive a temporary 429 after repeated target failures or while it has outstanding payments.
Wait for the retry interval and keep existing job IDs.

```bash
# Select the running application slot. Continue only if this prints exactly one name.
VW_ACTIVE_CONTAINER=$(docker ps --format '{{.Names}}' | awk '/^viewport-witness(-next)?$/')
printf '%s\n' "$VW_ACTIVE_CONTAINER"

docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js list
docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js settled <jobId> --tx <hash> --network <caip2>
docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js unpaid <jobId> --evidence "<proof>"
```

The list includes the stored payment identity and the local dispatch deadline. This deadline can precede the authorization’s actual expiry. The service does not retain raw payer addresses, nonces or signed payloads. Obtain the exact authorization from independently verified evidence. To match an EVM record, use the canonical network, scheme, authorization kind, asset, normalized payer address and nonce from `src/payment/identity.ts` to recompute its payment ID. For Solana the identity uses the hash of the signed transaction’s message bytes. Matching an amount, recipient or time window alone is insufficient.

Record `settled` only when a finalized transaction proves that the exact authorization paid the configured recipient. Record `unpaid` only with proof that it expired without payment. For EIP-3009, document the authorization’s actual `validBefore`, a finalized block later than that deadline, and the token contract result showing the matching nonce was unused. Permit2 and Solana require their own proof. A timeout or missing lookup is insufficient. If the evidence can’t be established, leave the job unresolved and keep its report withheld. See [paid admission recovery](PAID-ADMISSION-RECOVERY.md).

---

## VPS capacity check

```bash
# Disk
df -h /data

# Memory
free -h

# Container resources
docker stats viewport-witness --no-stream

# Container footprint
docker compose exec viewport-witness du -sh /data
```

---

## Mainnet activation — SEPARATE REVIEWED STEP

**Do not follow these steps without completing the independent code review gate.**

Production mainnet payments are disabled by default (`ENABLE_MAINNET_PAYMENTS=false`).
The additional Solana rail is also disabled by default (`ENABLE_SOLANA_PAYMENTS=false`).
Activating them requires:

1. **Independent code review** completed and recorded by the coordinator.
2. Create a Coinbase CDP API key at the Coinbase Developer Platform dashboard.
   - Restrict it to the ViewportWitness project and the VPS public IP.
   - Leave Trade, Transfer, Receive, private-key Export, and policy Manage disabled.
   - Prefer Ed25519; the local authentication helper also accepts legacy ES256 PKCS8 PEM.
   - Download the one-time key file and store it securely; it is not recoverable.
3. The deployed SDK-removal source uses Coinbase's hosted facilitator at
   `https://api.cdp.coinbase.com/platform/v2/x402` and binds authentication to each
   operation path using its local authentication helper and the official x402 transport.
   Source and client 0.2.0 release receipts are in [dependency release evidence](DEPENDENCY-RELEASE-20261122.md).
   Do not hand-build or reuse a static bearer token.
   The published v0.2.0 customer client uses fixed-origin CDP REST account lookup and
   typed-data signing only, with 64 KiB request/response limits and a 10-second network
   deadline including response consumption. Signing JSON is limited to 20 levels and
   4,096 values. It never creates accounts or submits transactions. A signing timeout
   is uncertain: reconcile the existing checkpoint before any further signing attempt.
4. Create/edit `.env` (never `docker-compose.yml`):
   ```
   PAYMENT_MODE=production
   ENABLE_MAINNET_PAYMENTS=true
   ENABLE_SOLANA_PAYMENTS=false
   PRICE_USDC=0.08
   CDP_API_KEY_ID=YOUR_KEY_ID
   CDP_API_KEY_SECRET=YOUR_BASE64_ED25519_PRIVATE_KEY
   CUSTOMER_HASH_SECRET=AT_LEAST_32_RANDOM_CHARACTERS
   ```
   The local helper also accepts the legacy ES256 PKCS8 PEM format. Never commit either
   credential format or the customer hash secret to git or print them in logs. Generate the
   customer hash secret independently from the CDP key and wallet material. Keep it stable so the
   same payer receives the same anonymous label; rotating it intentionally starts a new series.
   Attribution is best-effort analytics; a verified payment must still receive its job when a
   wallet format cannot be attributed.
5. Restart the service:
   ```bash
   docker compose restart
   ```
6. Verify the mode:
   ```bash
   curl http://localhost:3000/.well-known/x402
   # Must show: "paymentRequired": true, "testMode": false, "network": "base (eip155:8453)"
   ```
7. Test with a real $0.08 USDC payment on Base mainnet.
8. Confirm response includes `"paymentMode": "production"` — not `"test"`.

### Add the Solana payment rail

Do this only after the Base release remains healthy and an independent review covers the dual-rail
change.

1. Set `ENABLE_SOLANA_PAYMENTS=true`. Keep
   `SOLANA_TEST_PAY_TO=AwnqYWr32DUJvk4XKxfUSpVVYcoUuMFNp8XoBShm5qSS` and
   `SOLANA_REVENUE_PAY_TO=EcgBX5ydNsGfJDrmW2qzNtJenDud8sNGSZBtt3XH2WJk`; the application
   selects the correct destination from `PAYMENT_MODE`.
2. Confirm the facilitator advertises x402 v2 `exact` support for Solana Devnet.
3. Confirm the 402 challenge contains both Base Sepolia and Solana Devnet, each at 80,000 atomic
   USDC units.
4. Complete one real Solana Devnet settlement and retain its transaction and completed job evidence.
5. For the reviewed production release, change `PAYMENT_MODE` only after confirming discovery
   automatically selects `EcgBX5ydNsGfJDrmW2qzNtJenDud8sNGSZBtt3XH2WJk`.
6. Complete one $0.08 Solana mainnet settlement before advertising the rail in registries.

Rollback is `ENABLE_SOLANA_PAYMENTS=false` followed by
`systemctl restart viewport-witness`; Base remains available.

**If any step fails, revert immediately:**

```bash
# In .env:
PAYMENT_MODE=test
ENABLE_MAINNET_PAYMENTS=false
# Then: systemctl restart viewport-witness
```

---

## Troubleshooting

| Symptom                             | Likely cause                                                  | Fix                                                                                             |
| ----------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `/ready` returns `"worker": "fail"` | Browser not started                                           | Restart service; check logs for Playwright errors                                               |
| `/ready` returns `"db": "fail"`     | SQLite file permissions                                       | Check `/data` volume mount and user permissions                                                 |
| Job stuck in `running`              | Worker timeout                                                | One retry is automatic; restart requeues persisted retryable work                               |
| `payment_not_configured` 503        | Paid mode lacks CDP credentials or the customer hash secret   | Set `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`, and `CUSTOMER_HASH_SECRET` or switch to `test` mode |
| Solana receiver is unexpected       | Wrong payment mode or public destination configuration        | Disable the Solana rail and correct the separate test/revenue addresses before retrying         |
| `mainnet_payments_disabled` 503     | `PAYMENT_MODE=production` but `ENABLE_MAINNET_PAYMENTS=false` | Set `ENABLE_MAINNET_PAYMENTS=true` (after review) or use `test` mode                            |
| Out of disk space                   | Storage ceiling reached                                       | Decrease `RETENTION_DAYS` or increase `MAX_STORAGE_GB`                                          |
| High memory usage                   | Playwright browser leak                                       | Restart service; check for stuck jobs                                                           |

## QA evidence additions

See [QA evidence](QA-EVIDENCE.md) for repair states, optional derivative PNGs and
local exclusions. Derivatives use the existing job directory and are counted by
recursive disk storage cleanup; they expire with jobs. Archives omit annotations.
Missing derivative evidence must not be interpreted as a clean page. No new
payment, listener, worker process or background job is introduced. Deployment
still requires exact-source independent acceptance and owner release approval.
