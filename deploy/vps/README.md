# VPS deployment notes

Target: `qa.honeygate.app` on the existing HoneyGate VPS.

Nginx is the public entry point. Managed production forwards traffic to the
release relay on `127.0.0.1:3403`. The relay selects the active application
slot on loopback port 3402 or 3404.
The browser container has a fixed private subnet, and `viewport-witness-egress`
blocks private, reserved, metadata, and same-VPS destinations independently of
the application URL checks.

Protected values belong in `/etc/viewport-witness/viewport-witness.env`, owned by
root with mode `0600`. Never copy that file into the repository or container image.
`CUSTOMER_HASH_SECRET` is a separate random secret used only to turn a settled payer address into
a stable anonymous customer label. Never reuse a wallet key or CDP credential for it. Preserve the
value across releases; rotating it resets repeat-customer measurement for future jobs. Attribution
is best-effort analytics and must never block a job after a verified payment.

## First install on a new host

Use this order for a new instance. For the running production service, use
the managed release process below.

1. Install Docker Engine and the Compose plugin from the Ubuntu repository.
   Install `docker-daemon.json` as `/etc/docker/daemon.json` so Docker IPv6 is
   disabled. The Compose network and container also disable IPv6 independently.
2. Place the exact reviewed repository at `/opt/viewport-witness`.
3. Create the protected environment file from `viewport-witness.env.example`.
4. Install the egress script, both systemd units, and the Docker service drop-in.
5. Build once with `docker compose -f deploy/docker-compose.vps.yml build`.
6. Start `viewport-witness-egress`, then `viewport-witness`.
7. Install the Nginx vhost and both Cloudflare snippets, run `nginx -t`, and reload Nginx.
   The vhost forwards to the release relay on port 3403; on a first, unmanaged instance with no
   relay, change both `proxy_pass` directives to port 3402. It also needs the paid ingress snippets (see "Paid ingress switch").
8. Add the proxied Cloudflare DNS record for `qa.honeygate.app`.
9. Verify origin health, public TLS, payment discovery, 402 behavior, and a paid
   Base Sepolia request before considering mainnet.

Mainnet remains a separate release. It requires an exact-source review, changing
both `PAYMENT_MODE` and `ENABLE_MAINNET_PAYMENTS`, and a real $0.08 smoke payment.

## Browser sandbox

Chromium runs with its own sandbox and an environment that holds only `PATH`
and `LANG`, never the service's secrets. Docker's default seccomp profile
blocks the user namespaces the sandbox needs, so every slot is created with
`--security-opt seccomp=/opt/viewport-witness-release/chromium-seccomp.json`
and `BROWSER_SANDBOX=required` (the Compose file does the same for the
first-install path). The profile is Docker's default plus `chroot`, `clone`
and `unshare`; no capability is added and `no-new-privileges` stays on. Keep
Docker's default AppArmor profile: Ubuntu 24.04 refuses user namespaces to
unconfined processes.

Install `chromium-seccomp.json` beside the release controller modules
(`/opt/viewport-witness-release/`, root, mode 0644) together with
`release_sandbox.py`. The controller compares each slot's seccomp profile with
that pinned copy and refuses any other profile. The two slots must otherwise
match, but one may carry the sandbox hardening while the other does not, so
the sandbox can be rolled out and rolled back one slot at a time. A slot with
`BROWSER_SANDBOX=required` and no profile is refused.

`/ready` reports `browserSandbox` (`on`, `off` or `unknown`). `off` means the
`auto` fallback started Chromium without its sandbox and logged
`[worker] SECURITY: Chromium sandbox unavailable`. The release controller
treats a slot that reports `off` as not ready, so such a build is never
promoted; older builds that omit the field stay valid rollback targets. To
undo the hardening, recreate a slot without the seccomp option and without
`BROWSER_SANDBOX`.

## Managed production releases

`viewport-witness-live-release.timer` processes the protected queue under
`/var/lib/viewport-witness-release-control`. Use
`python3 -B /opt/viewport-witness-release/release_controller.py status` on the
host to see the selected slot and its exact running revision. Both slots use
the same SQLite volume. The relay drains traffic and the outgoing container
exits before the controller starts the incoming container.

1. Verify CI and obtain independent Peer Review for the exact source. Build
   that revision as `viewport-witness:release-<sha>` and retain the verified
   image used by the serving revision as the rollback target, but only if the
   rollback gate below accepts it. The serving image is not automatically a
   safe target: a build older than the charge-on-success change (PR #148,
   commit `981dd78`) can delete or serve paid reports it does not understand.
2. Prepare the reviewed candidate in the inactive slot, with Docker restart
   disabled and the same environment, volume and isolation settings as the
   active slot. Leave it stopped. Keep the previous slot until any active
   watch has finished.
3. Use the existing backup service and confirm a fresh encrypted readback
   with SQLite integrity verified. Record the exact source revisions, image
   and container IDs, review receipt, SQLite schema hash and backup receipt
   hash in `approved/<sha>.json`. Keep these records under the root-managed
   release directory.
   Record the schema hashes in the plan: `schemaSha256` is the volume's hash before the candidate starts
(checked at preflight and switch); `migratedSchemaSha256` is the hash after the candidate has migrated it
(accepted when checking a rollback). Take both from a rehearsed copy:
`python3 -c "from release_controller import database_ready; from pathlib import Path; print(database_ready(Path('vw.db').resolve())[1])"`.
Both hashes are required (equal when the candidate does not change the schema).
Record the rollback gate in the plan as `rollbackPolicy`: `payment-aware`
   when the previous revision contains `981dd78`, otherwise `pre-paid-window`.
   A `pre-paid-window` plan is an exception to the payment-aware rollback rule and is
   refused unless `rollbackException` names the recorded decision (for example the
   comment URL on issue #150).
   The controller computes the right value itself and refuses the release if
   the plan disagrees, or if the volume already holds paid records an older
   previous build could harm (see "Rollback gate" below).
4. Check `release_controller.py preflight --sha <sha>`. Write `queue.json`
   atomically with the approved `sha` at the root of the release directory.
   The timer performs the cutover and records the state in `queue-result.json`.
   The release is complete when that receipt says `deployed` and the live
   status confirms the same revision.

The timer verifies the public API and five unsigned payment challenges, then
checks live requests and resources for 15 minutes. It requests rollback when
those checks fail. It waits while active work or unsettled payments make it
unsafe to move the SQLite writer. After rollback it verifies the restored
release and records the failed revision under `rejected/`.

## Reload startup settings on the deployed slot

Use this only for a reviewed, reversible file change on the mounted data
volume, such as the Launch Check control file. Restarting the same fenced
container preserves its original environment. Environment changes require
a managed release. Have an operator present during a quiet period. Keep card sales closed and confirm there are no outstanding
card orders or scans. Save the old settings first. Install the reviewed
`restart_slot.py` beside the matching controller modules as root, mode 0644.
Check `release_controller.py status` and use its full running SHA below.
Take a fresh verified backup with the existing backup service.

```bash
cd /opt/viewport-witness-release
systemctl start viewport-witness-backup.service
python3 -B restart_slot.py --sha "$SHA"
python3 -B release_controller.py status
```

Exit 75 means the release lock is busy. Retry after the other operation finishes.
The command requires a completed approved deployment, an idle compatible
database, a verified route and a fresh backup. It holds and drains the relay,
checks again, and restarts only the saved container. It leaves the release
and rollback journal intact. Check the same revision, public readiness,
unsigned payment challenges, logs and the intended setting after the restart.

A slow drain or failed pre-stop check resumes the unchanged healthy slot
when the route and hold still match. Check status before retrying. If
interrupted or still held, keep the relay held. Inspect status,
restore the previous settings if needed, resolve pending Docker operations
and refresh an expired backup. Run
`python3 -B restart_slot.py --sha "$SHA" --recover`. Recovery only starts
the saved slot if stopped and verifies health before releasing its own hold.
It never stops a running slot. After recovery, repeat the normal command
if the running process still needs to load restored settings. Never clear
the hold, Docker intent or restart marker by hand. If a Docker transition
stays unconfirmed, compare the saved container ID and start time with
Docker status and escalate for supervised recovery. Do not issue manual
stop commands or enqueue another release. Resolve any restart marker
before the next deployment, even if traffic is already flowing.

## Rollback gate for paid reports

`paid_retention.py` decides whether a previous release is a safe rollback target.
A target is payment-aware when its source contains `981dd78`: it applies the
current charge rule (a definite answer is charged, an undetermined result is
free), understands the stored payment records (`settlement_state` including
`waived`, `report_digest`), keeps payment-aware retention and checks settlement on
the artifact routes. The controller checks the revision with
`git merge-base --is-ancestor` in `/opt/viewport-witness`, so that checkout needs
full history.

A build that is not payment-aware may run only while the volume holds no paid
record it could harm: any `authorized`, `settling` or `unknown` row, any
`settled`, `waived`, `released` or `rejected` row that has not expired, and any
unexpired legacy paid report (a payment id with no settlement state). The gate
runs at preflight and switch (previous and incoming image), again before every
rollback or restore, and at boot before a saved image starts. If it fails at
rollback time the controller returns `rollback-blocked` (exit 1) without holding
traffic or starting the old build. The live release service then closes paid
ingress itself (starting `viewport-witness-paid-ingress@close.service`), records `rollback-blocked` with
`paidIngressClosed` in `queue-result.json`, retries the closure until it is
confirmed publicly, and the fix goes forward on a payment-aware build.

## Paid ingress switch

The managed unit clears `ExecStop`, so stopping `viewport-witness` leaves the
container serving and paid ingress open. Use `paid_ingress.py` instead. nginx
refuses every paid route (`POST /v1/checks|verify|compare|extract|security-gate|history`,
any non-read method under those paths, and `POST /mcp`) with
`503 {"error":"paid_ingress_closed"}` before the application sees it, so nothing is
verified or charged. Reads, documentation and `/health` stay open.

```bash
python3 -B /opt/viewport-witness-release/paid_ingress.py close   # close, reload nginx, confirm publicly
python3 -B /opt/viewport-witness-release/paid_ingress.py status  # read-only public confirmation
python3 -B /opt/viewport-witness-release/paid_ingress.py open    # reopen, confirm 402 challenges are back
```

Each command exits non-zero unless the public endpoint shows the wanted state.
An nginx change that fails `nginx -t` is rolled back automatically. A failed
confirmation leaves the new state in place: treat paid ingress as unverified, not closed.
Payments already admitted keep settling; the switch stops only new ones. Wait for
`release_controller.py preflight` to report idle before retiring a build.

One-time install (a live change): copy `deploy/nginx/viewport-witness-paid-ingress-map.conf`
and `-server.conf` to `/etc/nginx/snippets/`, create `/etc/viewport-witness/paid-ingress.geo`
containing exactly `default open;`, install the updated vhost (two new `include` lines),
run `nginx -t`, reload, and renew the route proof, because the controller binds it to
the vhost's hash. Install the new `*.py` files and `viewport-witness-paid-ingress@.service`
(`/etc/systemd/system/`, then `systemctl daemon-reload`) in the release locations. The release
service is sandboxed (`ProtectSystem=strict`) and cannot write `/etc` or reload nginx itself, so it
starts that unit instead; an operator running the script directly takes the same lock. The unit
sandbox and the systemd start were not exercised here (no systemd on the test machine).

Keep the supervised boot drop-in installed. On the managed host, restarting by
running Compose can replace a pinned slot or take down the serving container.

## Files that must keep Unix line endings

Install files from a checkout with LF line endings (`.gitattributes` enforces this for `deploy/`
and `operations/`), so that a hash comparison of the host against this repository means something.

## Host-only dependencies and extras

- `operations/backup_sqlite.py` uploads and prunes R2 copies through
  `/opt/backups/r2-retention-guard.py`, which is shared host tooling outside this repository.
  Install `viewport-witness-backup.service.d/95-r2-backup-guard.conf` with the backup unit.
- `viewport-witness-pilot-public.service` and `.timer` run `operations/pilot_public_reply_notify.py`
  from `/opt/viewport-witness-pilot`. The script does nothing after 7 December 2026.

## Retiring an unmanaged instance

To remove only this service's firewall hooks, stop `viewport-witness`, disable
the egress unit, remove
`/etc/systemd/system/docker.service.d/viewport-witness-egress.conf`, and run
`systemctl daemon-reload` so a Docker restart cannot recreate the hooks. Then
delete the source-subnet jump from `DOCKER-USER` and `INPUT`, followed by the
empty `VW-EGRESS` and `VW-HOST-INPUT` chains. Never flush a shared chain; it may
contain unrelated rules. After any Docker or firewall reload, rerun the egress
script and verify a private-address request is blocked before restarting the
application.
