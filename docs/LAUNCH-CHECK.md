# Launch Check

Launch Check is a passive pre-launch check for a public HTTPS page. The free score summarizes header and cookie findings. The owner report requires the final page address with no redirect or query string. The owner report adds the existing release gate, redacted client bundle checks, and Chromium screenshots, layout and axe-core results at 375 × 812, 812 × 375, and 1440 × 900. It includes prompts for reviewing and fixing the findings.

## Card payment contract

- One order is bound to one HTTPS origin, URL, server-selected USD price and Stripe Checkout Session. Offer amounts are 1900 cents for one usable report and 3900 cents for three. Only card Checkout Sessions in the configured Stripe account and mode are accepted.
- Site control requires a random per-order DNS TXT challenge. The user must publish the value on the TXT name under the exact target hostname before checkout and keep it in place for each scan. Order access uses a separate secret stored as a digest.
- Only a signed webhook for the matching Checkout Session can create credits. A redirect or a browser-supplied Stripe identifier cannot grant credits. Order and payment binding are durable and unique. Duplicate deliveries cannot re-credit an order. Refunds and disputes revoke the order, even when their events arrive before Checkout completion.
- One credit is reserved atomically when a scan is admitted. A usable report consumes the credit. A scan that fails to produce all three screenshots, axe coverage and the passive checks returns the reserved credit for a re-run at no added charge. After a process restart, a queued or interrupted attempt needs fresh site proof and retains its original ten-minute reservation deadline. Ownership or target failures before admission use no credit.
- Order holders can request a refund for every unused credit once no scan is running. The original $19 order refunds $19 per unused scan and the $39 pack refunds $13 per unused scan. The refund request locks out new scans. Download completed reports before requesting a refund because a reversal closes the order and its links.
- Refund requests survive a restart. The captured amount, original PaymentIntent and server-calculated unused amount are the only inputs to the refund request. The same order-specific Stripe idempotency key is used for any retry. Unconfirmed submissions stop retrying before the key can expire. Reconcile holds against the Stripe sandbox before any further action. A signed, paid event that cannot be bound to the stored order remains on hold and requests webhook redelivery.
- Intentional omissions such as write-capable requests, cross-origin embeds and live connections are listed in each browser view. A page affected by a hard network restriction, or missing required screenshot, accessibility or layout evidence, remains incomplete and returns the credit.
- Card Checkout collects payment before scan admission. This lane reuses the existing worker and the same evidence-before-delivery rule as the x402 flow. It leaves x402 authorization and settlement untouched.
- Checkout stays disabled by default. The initial configuration accepts only Stripe test keys and test sessions. A live configuration needs its own reviewed candidate, Stripe test receipts and the repository's release gate.

## Demand check

[Vibe App Scanner](https://vibeappscanner.com/) advertises live scans starting at $29/month. [CheckVibe](https://checkvibe.dev/vibe-coding-security-scanner) advertises plans starting at €24/month. [VibeEval](https://vibe-eval.com/) emphasizes ongoing monitoring. These offers establish a paid category. The $19 one-time browser QA report and $39 three-scan offer still need conversion evidence. Gemma's proposal sets a 14-day goal of 100 completed free scans and a 3% conversion threshold. Track paid orders separately from sandbox purchases.

## Draft launch posts

**Product Hunt** — Before you share your AI-built app, see it at three screen sizes. Viewport Witness Launch Check gives you a free score for headers and cookies. Verify your site to get a full report with screenshots, accessibility findings and fix prompts for $19. Three scans are $39 if you want to check again after fixes. https://qa.honeygate.app/launch-check

**X** — About to ship an AI-built app? Run a free passive pre-launch check. The $19 owner report adds three browser screenshots, accessibility findings and fix prompts. https://qa.honeygate.app/launch-check

**Indie Hackers** — We built Launch Check for the moment between a working demo and sharing the link. The free score checks headers and cookies. After you verify your domain, the $19 report shows how the page renders at three sizes, what axe flagged and what to ask your coding agent to fix. If you try the free check, tell us which result you acted on. https://qa.honeygate.app/launch-check

## Local start and verification

Set `LAUNCH_CHECK_ENABLED=true` in a local or isolated test process. Leave it off on production. Start the service with `npm run dev` and open `/launch-check`. Without billing settings only the passive score and domain challenge are available. Billing needs both sandbox price IDs, a Stripe test key, a signing secret dedicated to this route, and the exact site origin. Forward Stripe test events for `checkout.session.completed`, `charge.refunded`, `charge.dispute.created`, `refund.created`, `refund.updated`, and `refund.failed` to `/launch-check/stripe/webhook`. Keep Stripe credentials in the test process only. Use Stripe test cards.

Use `npm run test:e2e -- tests/launch-check.e2e.ts` to exercise the public entry points with fixture DNS and Stripe, plus real Chromium rendering. The test also reads the service's growth summary for all six events. Use `VW_LAUNCH_SCREENSHOT_DIR` to save the two browser captures. The product's browser reports and payment ledger have separate storage from the agent API.


## Pre-enable operations

Linux uses the bundled socket wrapper at `/usr/local/bin/vw-launch-no-network` by default and refuses to start the owner browser if it is unavailable. For a standalone Linux rehearsal compile it with `cc -Wall -Wextra -Werror -O2 -o /absolute/path/vw-launch-no-network deploy/launch-check-no-network.c` and set `LAUNCH_CHECK_BROWSER_WRAPPER` to that path. It denies internet sockets in Chromium and its child processes while Node serves approved responses through the browser control pipe. Use the image's configured wrapper in any Linux rehearsal. Keep the existing host egress guard for the service. The nginx Launch Check policy permits local images, inline stylesheet rules and same-site forms plus the Stripe Checkout redirect.

Before Checkout, report storage reserves room for all the offered and previously committed unused credits. Failed scan artifacts are deleted while their retry credit and failure reason are retained. Completed reports retain their configured lifetime. Pending orders past the Stripe retry window and fully consumed or revoked orders with expired reports are pruned. Unused paid credits and unresolved refund records stay available. The order cap still rejects new orders if the ledger is occupied by unconsumed credits. A browser outage produces an operator warning, and attempts that exceed the reservation deadline return their credit.

The existing service error watcher picks up Launch Check incident lines. Watch service logs for `payment requires reconciliation`, `refund needs reconciliation`, and `owner browser unavailable`. Restore the browser or use Stripe's sandbox order history to investigate based on the event or order identifier. Never submit a fresh refund to clear an unconfirmed refund until Stripe has established its outcome. In the Stripe sandbox, inspect and redeliver the signed event after fixing a delivery or order-binding issue. For an irreconcilable payment, an authorized refund produces a signed reversal that closes the payment hold. A late refund failure requires operator review. If Stripe confirms the original refund failed and an authorized operator issues a replacement for the same amount, tag the replacement refund with `vw_launch_order` set to the original order ID so its signed event can close the review. Before production activation, verify those alerts reach the operator and rehearse the rollback with the exact deployment candidate.
