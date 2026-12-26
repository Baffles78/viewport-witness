# Paid admission, charge on success and recovery

Status: charge on success (owner decision, December 21, 2026: "charge on
success"), refined the same day to "middle" (owner reply "middel": "charge for a
clear pass or fail, and make an unclear result free ... you pay when you get an
answer"). The charge follows whether the buyer got a definite answer, not the
label alone: PASS, FAIL and a security-gate scan with any confirmed finding are
charged when their payment settles; a completed check that reached no conclusion is not (its report is
delivered free). `src/payment/charge-class.ts` is the one place that decides. Verified offline against the real pinned x402 2.32.0 packages with a
scripted facilitator, including seeded randomized event sequences. Not yet
verified with a funded payment on either rail.

## Money contract

These rules hold for every paid job, over HTTP and MCP:

1. **Evidence before work.** A paid job exists only after the facilitator
   verified (read-only `/verify`) the signed payment for this route, price and
   network. Nothing is charged at that point.
2. **Charge only for delivery.** A payment is settled only for a job whose
   check completed with a definite answer (PASS, FAIL, or a security scan with
   a confirmed finding) and whose report is stored.
3. **Settle at most once.** A settle is dispatched only by moving the job's row
   from `authorized` to `settling` in one compare-and-set update. One payment
   maps to one job, so a retried, duplicated or concurrent request never
   settles twice.
4. **No report without settlement, except a waived one.** A paid job's report,
   screenshots, diffs, annotations, release brief, history snapshot and use as
   a comparison baseline are all withheld until its payment is `settled`. The
   one exception is rule 6: a result that reached no conclusion is never
   collected, so its verified report is delivered free once the row is `waived`.
5. **Failure is free.** A failed check, or a check with a definite answer that cannot be
   sent for settlement before the settlement deadline (set before the authorization lapses; the margin depends on the rail), is `released`: settle is never
   called, the buyer is told `paymentOutcome: "not_charged"` and the
   idempotency key is freed so they may retry with a new payment.
6. **No conclusion is free, and delivered.** What is charged and what is free
   is decided by `chargeClassOf` (`src/payment/charge-class.ts`) on the
   digest-verified report:

   | Report | Decision |
   | --- | --- |
   | status PASS or FAIL (any product) | charged when its payment settles |
   | security gate, status INCONCLUSIVE, at least one finding (medium or low only) | charged when its payment settles: the scan found real issues, a definite answer |
   | browser check (check, verify, compare) with status INCONCLUSIVE (limited scanner coverage, page not ready, missing viewport or evidence, incomplete baseline comparison), even if one viewport showed a problem: the overall verdict is undetermined | `waived`: free |
   | no explicit PASS, FAIL or INCONCLUSIVE status | never charged, released (withheld) |

   Verdict labels are unchanged: the security gate still labels a scan with
   only medium or low findings INCONCLUSIVE; only the charge decision
   reads the findings. A report that reached no conclusion is `waived`: settle is never called, the signed
   payment is dropped, and the report is delivered at once with
   `paymentOutcome: "not_charged"`. The idempotency key stays bound, so a
   retry recovers the same job and report. `released` and `waived` are
   mutually exclusive with `settling`: all three leave `authorized` through
   one compare-and-set, so one payment is never both waived and charged. The
   decision reads only the digest-verified bytes the check wrote, and that
   digest is stored on the row (`report_digest`) when the report is held:
   delivery, the release brief, the archive and a comparison baseline serve
   only those exact bytes, for charged (`settled`) reports as well. A charge needs the same verified read to classify
   as `charge`; a report that is unreadable, or has no PASS, FAIL
   or INCONCLUSIVE status, is never charged and is released (withheld). Page
   text extraction is always PASS, so it is never waived (it is charged when its payment settles, and not sent for settlement, so released unpaid, if the settlement deadline passes first; a request already sent settles or stays unresolved). Expiry never
   discards a finished report: the expiry release applies only to the status
   the sweep observed, and a check the worker is still running is left alone
   past its deadline until the worker's timeout (`WORKER_TIMEOUT_MS` plus a
   minute) has passed, so a late report that reached no conclusion is free while a late
   report with a definite answer is released unpaid. A held report that cannot be read
   because of an I/O error that may pass (EIO, EBUSY, EMFILE, a stalled read
   cut off after five seconds) is never discarded on it: each attempt makes
   exactly one digest-verified read and that single read decides waive, charge
   or release, with the settle claim following it and nothing awaited in
   between (the file handle is closed without waiting); one attempt per job
   runs at a time and the worker is never held up by retries; if the read
   fails the report stays pending and the next sweep reads it again, until
   ten minutes after the authorization deadline. A read that stalls cannot be
   cancelled, so at most one is outstanding per job and eight overall; further
   attempts count as a failed read until it returns. A
   tampered, missing or unparseable report is final at once. A held
   report that reached no conclusion is waived even after the authorization deadline.
7. **Uncertain is held, never guessed.** If a settle throws, times out or does
   not report success, the row becomes `unknown`: the report stays withheld,
   the buyer is told not to pay again, and only an operator with authoritative
   evidence resolves it.
8. **Durable and fail-closed.** Every state is in SQLite. Unresolved rows
   (`authorized`, `settling`, `unknown`) never expire automatically.

The single guard is `src/payment/settlement.ts` (`settleFinishedJob`, used by
the worker, the 60-second sweep and startup). State changes live in
`src/db/settlement.ts`. `tests/settlement-sequences.test.ts` checks the rules
above after every event of 400 seeded random sequences (verify, start, fail,
retry, timeout, settle failure, duplicate and concurrent settles, crashes
before and during settle, time passing, operator actions); a failure prints its
seed, replayable with `SEQUENCE_SEED=<seed>`.

## Settlement states

```
authorized --check complete (definite answer)--> settling --success--> settled      (report delivered)
authorized --check complete (no conclusion)--> waived                 (never charged, report delivered free)
authorized --check failed / settlement deadline passed before sending / restart--> released  (never charged)
settling --guard proves nothing was sent (deadline passed)--> released  (never charged)
settling --error, timeout, not success, crash--> unknown          (report withheld)
unknown --operator: settled--> settled
unknown --operator: unpaid--> rejected                            (never charged)
```

The job `status` follows: a paid check that finished waits in
`payment_pending` (`paymentOutcome: "settling"` or `"unresolved"`) and becomes
`complete` only when its payment settles. A check that reached no conclusion becomes
`complete` at once (`waived`), with `paymentOutcome: "not_charged"` and a
`paymentDetail` that says the buyer was not charged.

## What happens to a paid request

1. Unsigned request: the 402 challenge (Base and, when enabled, Solana). Job
   routes use the x402 `authorization` flow; `POST /v1/history` keeps `upfront`.
2. Every payment gets one id from the authorization settlement would spend:
   EVM (network, asset, payer, nonce); Solana, the signed transaction message.
   Encoding and transport do not change it, so the same payment over HTTP and
   MCP is one payment. A payment whose id or payer cannot be derived gets 400
   `payment_unrecognized` before any facilitator call. A payment that already
   has a job gets that job back for the same work, or 409 for different work.
3. The same payment arriving concurrently in one process waits for the first
   request. Across processes the unique payment id and idempotency key do the
   same.
4. At `PAYMENT_UNRESOLVED_LIMIT` (default 20) unresolved payments, new paid
   requests get 503 `payment_admission_paused` before any facilitator call. One
   payer may hold at most `PAYMENT_UNRESOLVED_PER_PAYER` (default 3) settling or
   unknown payments; further payments get 429 `payment_payer_busy`. At admission
   (step 6) both limits also count `authorized` payments, so capacity is
   reserved for every payment that may still be collected: a payer cannot queue
   more uncollected payments than the limit while earlier checks are running.
5. The facilitator verifies the payment. Invalid payments and verify outages
   stop here; nothing is stored and no key is bound.
6. A verified payment is written as a `queued` job (`authorized`) with its key
   in one `BEGIN IMMEDIATE` transaction, and the buyer gets 202 with
   `paymentOutcome: "authorized"`. No settlement receipt header is sent.
7. The worker runs the check. Before starting, it refuses work whose
   authorization has already lapsed. On success the report is stored and held
   (`payment_pending`), then sent for settlement if that can happen before the settlement deadline (a definite answer: settled, or `unknown` until confirmed) or waived (no conclusion:
   delivered free, never settled). On failure the job is released unpaid.

## The signed payment is held in memory only

Storing payment payloads was never approved, so the verified signed payment is
kept in the process's memory from admission until the settle is dispatched,
and never written to disk. Consequences:

- A restart (deploy, crash) releases the paid jobs whose authorization was
  never claimed (still `authorized`) and that have no held report, and every
  held report that would be charged (a definite answer): the buyer is not
  charged and is told to retry. A job whose settle was already claimed
  (`settling`) is not released: it becomes `unknown` and its report stays
  withheld until an operator resolves it. The one exception is a held report
  that reached no conclusion (it has a stored digest): the first sweep after
  the restart reads it back, and only after that read succeeds and the bytes
  match the digest does it waive it; that buyer is not charged and should
  keep using the original job ID to fetch the free report, not retry. If the
  read fails the report stays pending and is read again by the next sweep. A
  deploy that drains active work first avoids this.
- The settle deadline is stored: EVM `validBefore` (and the quoted
  `maxTimeoutSeconds`) minus a 15-second margin; Solana
  `PAYMENT_SOLANA_SETTLE_WINDOW_SECONDS` (default 45) after admission, because
  its transaction expires with its blockhash.

## Operator reconciliation

An `unknown` row is resolved only by an operator with authoritative evidence tied to this job's exact authorization (payer address and authorization nonce on EVM, the exact signed transaction on Solana). A request sent just before the settle deadline can land after it, so a time window or a transfer with the same price and recipient is not proof; if the match cannot be proven, leave the job unresolved:

```bash
# Select the running application slot. Continue only if this prints exactly one name.
VW_ACTIVE_CONTAINER=$(docker ps --format '{{.Names}}' | awk '/^viewport-witness(-next)?$/')
printf '%s\n' "$VW_ACTIVE_CONTAINER"
docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js list
docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js settled <jobId> --tx <hash> --network <caip2>
docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js unpaid <jobId> --evidence "<proof>"
```

- Both commands refuse rows still `settling`: the service may still be waiting
  on the facilitator. Such rows resolve on their own or become `unknown` on
  restart.
- `settled` releases the held report (or queues a legacy row) exactly once and
  gives it a fresh retention period from the settlement time.
- `unpaid` fails the job and frees its key. Use it only with proof that the
  payment can no longer settle, for example an EVM transfer authorization still
  unused after its `validBefore`, or a Solana transaction whose blockhash has
  expired with no matching signature. A timeout or failed lookup is not proof.
- A settled job can never be marked unpaid.

## Known limitations

- **Solana checks may outrun the payment.** A Solana payment expires with its
  blockhash (about a minute). A check that takes longer than the settle window
  is released unpaid and its report is not delivered (a report that reached no
  conclusion and was already held is still delivered free, rule 6). Solana is off by default
  (`ENABLE_SOLANA_PAYMENTS`); measure check durations before enabling it.
- **Failed and no-conclusion checks are free.** A buyer is never charged for a
  failed check or one that reached no conclusion, so repeated failing or slow targets cost the
  service browser time. Per-payer and global
  limits still bound unresolved settlements.
- **A report damaged after its payment was claimed.** The settle claim follows
  the one verified read at once, but a report file that is damaged on disk
  afterwards (disk failure, an operator error) is withheld at delivery (the
  stored digest no longer matches), while the payment is already settled. The
  service fails closed rather than serve different bytes; recover the report
  from backup or reconcile by hand. The window is as small as the code can
  make it; it cannot be zero while reports live on disk.
- **Funded-wallet drain.** A buyer can pass verify and empty the wallet before
  settle; the completed report is then withheld as `unknown`. The per-payer cap
  limits one wallet to 3; enough wallets could still reach the global limit and
  pause paid admission until reconciled. This fails closed by design.
- Every settle failure, including a facilitator rejection such as
  `insufficient_funds`, is treated as unknown, not as proof of nonpayment.
- A paid replay returns the job only to the exact signed payment that created
  it. Payer and nonce alone get 409 with no job id.
- The in-process wait is per process; a second process gets 409 or a replay.
- `POST /v1/history` still settles before its handler (upfront). The route is
  disabled in production.

## Review hardening (PR #148)

- A paid browser check where no viewport ran at all (for example, every
  browser context failed to open) fails with `no_viewport_completed` and is
  released unpaid. A check that ran and gave a definite answer is charged when its payment settles (otherwise it stays unresolved and held); one that
  reached no conclusion is waived (free, report delivered).
- Settlement evidence is bound to the payment. It must match the authorized
  network and be a well-formed transaction id (EVM `0x` + 64 hex; a Solana
  signature as the Solana SDK validates it); a payer or amount the facilitator
  reports must match the authorization; and one transaction settles one job
  only, for good: a `settlement_receipts` table (EVM hashes lower-cased,
  Solana signatures kept as is) is written in the same transaction as the
  settlement and outlives job retention. Existing settled rows are backfilled
  at start-up, canonicalized in code exactly like new receipts. Legacy rows are
  never changed: they were settled and delivered under the old upfront flow.
  If legacy rows share a transaction, the first keeps the receipt and start-up
  logs the others (`[payment] N legacy job(s) share a settlement transaction`).
  Before releasing this change, check the production log line (expected: none)
  and reconcile any by hand.
- Every admitted payment identity is kept in `payment_identities` after its
  job is deleted. A payment already used for an earlier request, even one that
  was released uncharged, gets 409 `payment_already_used`; the buyer signs a
  new payment only if the earlier job is confirmed not charged (an earlier job
  may have been charged and its report since expired: then keep its job ID and
  do not pay again). Anything else is held
  as `unknown` (`settle_network_mismatch`, `settle_transaction_malformed`,
  `settle_payer_mismatch`, `settle_amount_mismatch`, `settle_transaction_reused`)
  and the report stays withheld. The reconcile CLI checks only the network, the transaction id format and that no other job used the transaction. It does not verify payer or amount, so before `settled` the operator must prove the transfer belongs to this job (payer and nonce on EVM, the exact signed transaction on Solana).
- The settle deadline is part of the atomic `authorized -> settling` claim, and
  the clock is read again after the claim and once more by the facilitator
  client after it prepares its auth headers, the last step before the request
  leaves. A settle stopped there was provably never sent and is released
  unpaid; any later failure stays `unknown`.
- When the check finishes, the SHA-256 of the exact text it serialized (the
  bytes written to disk) is kept in memory with the signed payment and stored
  on the job row (`report_digest`; a digest is not sensitive). Right
  before every settle claim the report is read once, and that one buffer must
  match the digest, parse, and build the buyer's response; any change (even
  one that still parses, or one made before the hold) releases it unpaid.
- Right before every settle claim (worker and sweep) the report is read back
  with the same size and structure checks used to serve it, and the buyer's
  response is built from it (the HTTP and MCP report response). A report that
  cannot be read or turned into that response is released unpaid
  (`report_unreadable`).
- `settlement_note` stores only locally defined reasons (`settle_timeout`,
  `settle_exception`, `settle_not_success:<code>` where `<code>` is a known x402
  reason or `unspecified`). Facilitator text is never stored, because some
  echoes the signed payment.
- The worker only fails a job that is still running (or queued/retryable for
  its outer error path). An error after a paid report was held or charged,
  such as a transient store failure, never overwrites it as a failed check.
- A facilitator response that reports success together with an error reason
  or error message is contradictory and is held as `unknown`
  (`settle_contradictory_response`); the message is never stored.
- Between a failed check's failure write and its release (normally the same
  moment; longer if the database is briefly locked), the job answers
  `paymentOutcome: "releasing"` with `nextAction: "poll_same_job"`, never a
  terminal answer without the payment outcome.
- Storage pressure removes a released or rejected job's files but keeps its
  record until it expires, so the buyer still gets the not-charged answer. A
  report the worker writes after its job was released is deleted unpublished.
- A payment released or rejected late (for example by the sweep after a long
  database lock, or by operator reconciliation days later) gets a fresh
  retention period from that moment, like a late settle, so its not-charged
  answer does not vanish at the next cleanup.
- Retrying a request with the exact payment (or idempotency key) that already
  created a job is answered (replay or conflict) before the fresh DNS and
  comparison-baseline checks, on every paid route (checks, verify, compare,
  extract, security gate). A buyer who lost the first response can still
  recover the paid job after DNS fails or the baseline expires. The answer
  comes from a single lookup: a request that matches no job at that moment
  goes through full validation, so no new job ever skips a check.
- Test mode replays a job without payment only if that job was never paid. A
  paid record (for example a production database opened in test mode) still
  needs the exact payment that created it. An idempotency key over 128
  characters is refused (`key_too_long`) before any replay lookup.
- The bundled release-check client keeps polling while a failed check's
  payment is `releasing` and reports the final not-charged outcome.
- The sweep also releases an authorized job still marked `running`, but only
  after its deadline has passed and the worker's own timeout (`WORKER_TIMEOUT_MS`
  plus a minute) has run out since the check started (for example, when the
  worker's failure write was lost to a database lock). Until then a worker
  that finishes late is left to: its report that reached no conclusion is waived and
  delivered free, a report with a definite answer is released unpaid and withheld
  (it is not sent for settlement after the deadline). A worker finishing
  after the release finds the job released and delivers nothing.
- Known gap: if the database is locked while a successful settle is being
  recorded, the row can stay `settling` until the next restart turns it into
  `unknown`. It is never re-sent and its report stays withheld.
- Storage cleanup (expiry and the storage ceiling) never deletes a job whose
  payment is `authorized`, `settling` or `unknown`, nor its screenshots, and
  `deleteJob` refuses such rows inside its transaction. The storage ceiling
  also keeps settled paid jobs (and legacy paid rows with a payment id) until
  they expire, and `deleteJob` refuses them, so their idempotency keys
  keep stopping a buyer from paying twice. When kept paid jobs leave storage
  over `MAX_STORAGE_GB`, new paid work gets 503 `payment_admission_paused`
  before any facilitator call (nothing charged) until a cleanup run finds
  storage back under the ceiling. Cleanup runs at start-up and hourly, so the
  pause can lag storage by up to an hour.
- A report released late (by the sweep or operator reconciliation) is served
  with the job's extended expiry. A browser report's `contentHash` covers
  `expiresAt`, so it is recomputed when the stored hash is intact (otherwise
  the report is served unchanged). The server's minute sweep gives it the
  archive copy the worker would have made, trying each job once per process.
- Released payments explain what happened: the settlement deadline (set before the
  authorization expires) passed before the check started, before it could finish, or after it finished; lost on
  restart; check failed; or confirmed not collected.
- The settle deadline uses the earliest expiry of every authorization in the
  envelope (Permit2 `deadline` and EIP-3009 `validBefore`).

- No-conclusion waiver: the check is made before the authorization deadline
  check (a slow target is the usual cause of an undetermined result, and
  nothing is collected), and does not need a settler (a paid mode without
  facilitator credentials still delivers it free). It needs no signed payment:
  the stored digest proves the report is the one the check wrote, so a held
  report that reached no conclusion survives a restart and is waived by the first
  sweep, once its digest-verified read succeeds (start-up leaves held reports
  that have a digest for the sweep; a held report with a definite answer is then
  released unpaid, since its signed payment is gone:
  not charged, report withheld, retry with a new payment).
  A waived job keeps its idempotency key and its record until it expires, like
  a settled one, so a lost response is recovered by the same job id or key
  rather than by paying again; its payment id stays used, so the same signed
  payment cannot start a second job. Waived jobs do not count as paid jobs in
  growth and revenue measures. Cleanup, the archive copy and the late-expiry
  rewrite treat a waived report like a settled one. Web security-gate reports
  with only medium or low findings keep the label INCONCLUSIVE but are charged when their payment settles,
  because the scan confirmed real issues (a definite answer); page extraction
  reports are always PASS: they are never waived and are charged when their payment settles.

- A delivered report that cannot be read at that moment (HTTP `GET /v1/checks/{id}`
  and MCP `get_report`) answers with the confirmed payment outcome kept
  (`paymentOutcome: "not_charged"` for a free report that reached no conclusion; an omitted `paymentOutcome` does not prove whether a charge happened). An I/O error
  that may pass gets 503 `report_temporarily_unavailable` with `nextAction:
  poll_same_job`; a missing or damaged report stays final (500, `stop`), and its
  bytes are never served. The open-handle cap counts handles whose close is
  still pending.

## Release note: schema change

This change adds the `settlement_receipts` and `payment_identities` tables and
settlement columns (including `report_digest`). The release controller's automatic rollback compares the
database schema hash with the approved one, so this release needs an approved
schema-hash update and a rehearsed rollback (the old version ignores the new
tables and columns) before deploying. Also check the start-up log for
`legacy job(s) share a settlement transaction` (expected: none).

Rollback is not automatically safe. The previous version serves screenshots
and diffs without a settlement check, so after a rollback it would serve the
artifacts of paid jobs that were never charged (authorized, released or
rejected). Its storage cleanup is also not payment-aware, so it can delete the
report or the database record of a paid job whose payment is `authorized`,
`settling` or `unknown`, or settled or waived and not yet expired. A rollback
must therefore use a build that keeps both the settlement checks on the artifact
routes and payment-aware retention, applies the current charge rule and understands the stored payment records (a build at or after this change). Never start an older build against a data volume that
holds paid jobs (the live volume or a restored copy): its cleanup would delete unexpired paid
reports and unresolved payment records, and moving files aside does not protect a job record.
If no compatible build can start, keep paid traffic closed and fix forward (docs/RUNBOOK.md,
Rollback and Closing paid ingress). The release controller enforces this: the plan records `rollbackPolicy`
(`payment-aware`, or `pre-paid-window` for a previous build older than commit `981dd78`), a non-payment-aware
build can be restored or started only while the volume holds no unresolved or unexpired paid record (including legacy ones), and a blocked
rollback closes paid ingress at nginx and is reported as `rollback-blocked`.

What the release itself needs (decisions for the release, not for this change):

- Approve the schema hashes. The new `jobs.report_digest` column and the `settlement_receipts` and
  `payment_identities` tables change the SQLite schema hash (the `waived` value of `settlement_state` is data in a
  TEXT column and does not). The controller compares the volume's hash with the plan at preflight, before the
  candidate has migrated it, and again at rollback, after it has. The plan therefore records both:
  `schemaSha256` (before) and `migratedSchemaSha256` (after; required, equal when nothing changes), each taken from a rehearsed copy of the live volume
  (commands in `deploy/vps/README.md`). Rehearse the rollback with both.
- Install the paid-ingress switch on the host (nginx snippets, the state file, two vhost `include` lines and one log
  map line, renewed route proof, the new `*.py` files, the `viewport-witness-paid-ingress@.service` unit) and confirm `paid_ingress.py close` then `open` against the public hostname.
- Set `rollbackPolicy` in the plan. The first release from the pre-#148 image has no payment-aware rollback image, so it
  is `pre-paid-window` and the controller refuses it unless `rollbackException` cites the decision recorded on #150. Decide when
  to release: the controller queues the first release only after 7 days with no paid record, and the quick undo to the old
  image lasts only until the first new paid record.
- `src/release-check.ts` (the client) still needs a follow-up: handling of a permanent report-read error, and of a
  settled report with no `paymentOutcome` field. Shipping it is a separate client release; the server does not depend on it.
- Rehearse the rollback with the schema step (`deploy/vps/rehearse_release.py`).

Known, non-blocking: when a report settles at once, the archive copy is taken
from the report as written, while delivery states the extended expiry and its
recomputed content hash, so the two hashes differ for that report.

The settlement dispatcher records that a request may leave before it sends the request.
A claim explicitly recorded as not dispatched can be released on error, timeout or restart.
A missing marker, a sent request, or an ambiguous provider response still requires authoritative
evidence. The automatic release preserves replay protection and never makes a report deliverable.

The ledger records the verified EVM authorization expiry separately from the local dispatch cutoff.
This adds no payer address, nonce, signature or payload to storage. The expiry establishes only the time
boundary for a later finalized-ledger check. It does not establish that a dispatched payment was unpaid.
