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
8. Add the proxied Cloudflare DNS record for `qa.honeygate.app`.
9. Verify origin health, public TLS, payment discovery, 402 behavior, and a paid
   Base Sepolia request before considering mainnet.

Mainnet remains a separate release. It requires an exact-source review, changing
both `PAYMENT_MODE` and `ENABLE_MAINNET_PAYMENTS`, and a real $0.08 smoke payment.

## Managed production releases

`viewport-witness-live-release.timer` processes the protected queue under
`/var/lib/viewport-witness-release-control`. Use
`python3 -B /opt/viewport-witness-release/release_controller.py status` on the
host to see the selected slot and its exact running revision. Both slots use
the same SQLite volume. The relay drains traffic and the outgoing container
exits before the controller starts the incoming container.

1. Verify CI and obtain independent Peer Review for the exact source. Build
   that revision as `viewport-witness:release-<sha>` and retain the verified
   image used by the serving revision as the rollback target.
2. Prepare the reviewed candidate in the inactive slot, with Docker restart
   disabled and the same environment, volume and isolation settings as the
   active slot. Leave it stopped. Keep the previous slot until any active
   watch has finished.
3. Use the existing backup service and confirm a fresh encrypted readback
   with SQLite integrity verified. Record the exact source revisions, image
   and container IDs, review receipt, SQLite schema hash and backup receipt
   hash in `approved/<sha>.json`. Keep these records under the root-managed
   release directory.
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

Keep the supervised boot drop-in installed. On the managed host, restarting by
running Compose can replace a pinned slot or take down the serving container.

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
