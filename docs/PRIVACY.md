# Privacy Policy

Markdown extraction and web release gate jobs retain the submitted public URL and generated report for the same seven-day period as browser QA. The service does not accept caller-supplied HTML, cookies, credentials, or custom headers. Extracted public page text may appear in the Markdown report; security evidence is bounded and response bodies are not stored separately.

This policy describes how the ViewportWitness service handles data submitted to it, and how the
website's human-readable pages use Google Analytics 4 and Cloudflare Web Analytics.

Last updated: December 2026.

## Website analytics (Google Analytics 4)

This section covers only the human-readable web pages: `/agents`, `/quickstart`,
`/research/starter-templates`, `/samples/example/` and `/samples/release-demo/`. The service's own first-party records described
elsewhere in this policy are unchanged: they still add no cookies, fingerprints, raw referrer URLs
or request IPs.

- **What it does.** Google Analytics 4, provided by Google LLC, measures visits to these pages,
  which pages are read, whether the pricing and payment steps come into view, which marked links are
  clicked and which commands are copied. Each count carries a fixed label we wrote, such as
  `install_copy` and `codex`, never the text you copy, select or type. It sets first-party cookies (`_ga` and `_ga_<id>`) that last up to 2 years.
- **Cookieless in the EEA, UK, Switzerland and nearby territories, and with Global Privacy
  Control.** Google Consent Mode v2 still loads the tag for these visitors, but Google sets no
  analytics cookies and stores no identifiers for them. Google still receives a basic cookieless
  page-view signal and the counts above: the page address with no query string, the fixed label and
  browser details. The IP address is
  used in transit and not stored.
- **No advertising.** Advertising features, ad personalisation and Google signals are off, ad
  storage is denied everywhere, and the data is not used for ads.
- **No IP storage.** Google Analytics 4 does not log or store IP addresses.
- **No URL query strings.** The page address and referrer sent to Google have query strings and
  fragments removed. A referrer from this site is sent as the site address only, without a path.
- **Where it runs.** Only on the public pages listed above, and only on qa.honeygate.app; local
  and self-hosted copies of the service do not load it. It is never loaded on API, JSON,
  Markdown or text responses, the MCP or x402 payment endpoints, report pages, or `/privacy` and
  `/terms`. Launch Check also uses first-party counters without GA4.
- **How to opt out.** Adding `?tracking=off` to a page address (for example
  `/quickstart?tracking=off`) serves that page without the Google Analytics tag, so nothing is sent
  to Google for that page view. The Google Analytics opt-out browser add-on
  (https://tools.google.com/dlpage/gaoptout) stops the tag sending data. Your browser's
  Global Privacy Control signal is honoured: no analytics cookies are set and no identifiers are stored,
  but the basic cookieless page-view signal described above is still sent. You can also block or
  clear cookies in your browser.

## Website analytics (Cloudflare Web Analytics)

Cloudflare, which already delivers qa.honeygate.app, may add its Web Analytics script to the same
human-readable pages. It measures page views and page-load performance, and Cloudflare states that it
uses no cookies or local storage and does not fingerprint visitors. `?tracking=off` controls only the
Google Analytics tag above, not this script; a content blocker stops it.

## Data we process

**Submitted URLs.** When you submit a URL for a browser QA check, that URL is stored with the job record for the duration of the report retention period.

**Screenshots and reports.** Browser screenshots, accessibility findings, console error excerpts (with URLs redacted), and the structured QA report are stored on the server's local data volume and associated with your job ID. Once a paid job's payment has settled (or was not charged because the check reached no conclusion) they are accessible to anyone who has the job ID; until then the report is withheld, and a job whose payment was released is never served.

**Pseudonymous payment identifiers.** In paid modes (testnet, production), the service derives a one-way pseudonymous customer identifier from the payer wallet address using a server-side HMAC secret. The raw wallet address is not stored. The derived identifier is used only to associate repeat-use measurements within the same service instance; changing the HMAC secret starts a new series and never relinks old jobs. The signed payment authorization itself is kept only in the server's memory until it is settled or released, and is never written to disk. To prevent duplicate job creation from the same payment, the REST API stores a SHA-256 fingerprint of the received payment header. MCP requests instead store a SHA-256 fingerprint of canonical payment fields such as the network, payment scheme, and signed authorization or transaction identity. The service does not store the raw payment header in either flow.

**Payment and billing data.** Payment verification and settlement are handled by the Coinbase CDP facilitator on behalf of the x402 protocol. We do not receive, store, or process private keys, seed phrases, or full payment credentials. The service operator does not operate a payment processor.

**Browser request data.** During a check, the service opens the submitted URL in a headless browser. Response bodies, cookies, and authorisation headers from the checked page are not stored. Console error text is truncated and URL-redacted before storage.

**Network and operational data.** Cloudflare, the hosting provider, and the service process may temporarily process ordinary request metadata such as IP address, user agent, route, response status, and timing for delivery, abuse prevention, and troubleshooting. The application log does not intentionally record payment headers, wallet addresses, submitted page contents, or screenshots.

**Anonymous usage counts.** The application records bounded daily counts of successful documentation requests and unpaid payment challenges, using only predefined product, mode and caller-declared source labels. These counters contain no IP addresses, referrers, target URLs, arbitrary headers or payment credentials. Retained jobs carry a predefined source/mode label for offline product and repeat-use summaries. Source labels do not prove acquisition origin, and request counts do not identify unique visitors. There is no public analytics endpoint.

## Quickstart usage measurement

The `/quickstart` redirect records daily opens, not unique readers. The one-page quickstart
client creates a random per-output-directory usage ID and sends it with preview and purchase
requests. The server stores its SHA-256 hash to deduplicate setup runs and match them to an
accepted production purchase. It never uses this ID for authorization. Set
`VW_DISABLE_USAGE_TRACKING=1` locally to omit it; old clients and direct GitHub visits cannot
be matched. Setup-run records expire after 30 days, with a ceiling of 10,000 runs. A separate private
measurement ledger retains job ID, run hash, predefined source, existing HMAC customer label,
and purchase/completion times for up to 90 days (50,000 jobs), independently of seven-day
reports. It contains no target URLs, raw wallet addresses, signed payment data or credentials.
It provides first-observed payer history, not lifetime purchase identity. Monitors, test
clients, nonproduction modes and operator-known controlled jobs are excluded from the private
funnel summary. Labels are caller-declared; unidentified tests cannot be inferred. Analytics
is best effort and never blocks a purchase; missing measurements and capacity limits are
disclosed. Existing encrypted recovery backups can retain copies for their own lifecycle.

## Optional product feedback

The free `/v1/feedback` endpoint accepts a product category, purchase-blocker category,
short feature label (up to 80 characters and 8 words), caller-declared purchase intent and
optional price suggestion. It does not ask for a target URL, job ID, wallet, payment proof,
contact details or a full prompt. Do not submit personal data or secrets. Restricted text
validation rejects URLs, long key-like strings and wallet-phrase-length input; this is not
a general personal-data detector. Feedback bodies are not logged or publicly listed.
Operators can read them locally. Identical retained payloads within a payment mode are
deduplicated using a hash of those fields. No feedback customer identity or request IP is
stored in this table. Infrastructure may still process ordinary request metadata as described
above. Submit only with caller authorization. Suggestions do not prove purchases or demand.

## What we do not collect

- Private keys or seed phrases
- Browser cookies or session tokens from the checked page
- Full response bodies from the checked page
- Names, email addresses, or other personal identifiers

## Page history archive

The archive is off on the live service. If an operator enables it, completed browser QA reports and screenshots are also copied into a separate archive kept for 90 days by default. The archived copy contains the checked URL and the public page evidence only; it does not contain the job ID, payment identifiers or customer labels, or any assertions you supplied. Anyone who knows the exact URL can see how many archived snapshots exist and pay to retrieve them. Extraction and security gate reports are not archived.

## Retention

Product feedback is kept for 90 days by default, independently of seven-day reports, with
a default ceiling of 5,000 retained submissions and 100 new submissions per UTC day. Expired
feedback is deleted on new submissions and hourly cleanup while the service is running.
When full, new submissions are rejected instead of removing unexpired feedback. Local/testnet
feedback is labeled separately. The operator summary includes only the last 30 days. Encrypted
backups can retain copies for their separate recovery lifecycle described below.

Job records, screenshots, and reports are retained on the active service volume for seven days by default, then deleted. A configurable storage ceiling triggers oldest-first cleanup before the seven-day period if disk space is exhausted. Infrastructure backups or provider snapshots may retain encrypted or access-controlled copies for their own backup lifecycle; they are not available through the service API.

Anonymous daily counters retain up to 30 UTC day buckets including today. Older counters are pruned on tracked requests and by the existing hourly cleanup while the service runs. Job source/mode labels expire with their job records.

## Launch Check

Launch Check stores the verified site address, order and payment references, and the report needed to deliver the service. Your browser gets a cookie scoped to your order so it can open your report and request a refund. Checkout is hosted by Stripe, which processes card and billing details. Viewport Witness receives payment status and references from Stripe.

If you join the pilot waitlist, we use your email address to contact you about future availability. The active list keeps the email and signup date for up to 90 days.

## Service providers and data chains

The live service at qa.honeygate.app uses Cloudflare for public network delivery and an infrastructure hosting provider for compute and storage. Payment verification uses the Coinbase CDP facilitator API and the selected public blockchain. Google LLC receives website analytics from the human-readable pages through Google Analytics 4, as described in "Website analytics (Google Analytics 4)"; it does not receive submitted URLs, reports, screenshots or payment data from the service. Screenshots and reports are stored on the service's local filesystem; they are not uploaded to external object storage by the application.

## User controls

- You may retrieve your report at any time during the retention period using your job ID.
- There is no account system. Job IDs are unguessable UUIDs; treat them as access tokens.
- After the active retention period, the job is deleted from the live service and can no longer be retrieved through its API. Backup copies follow the infrastructure provider's separate lifecycle.
- Self-hosted instances may configure a shorter retention period or a smaller storage ceiling.

## Contact

For questions or concerns, use the feedback link at the `/` endpoint or the GitHub issues page linked in the service card.

## Optional demand measurement and report usefulness

An optional random session UUID (or the existing client setup-run UUID) is hashed to link requests to service discovery, documentation, preview challenges, payment attempts and settled jobs. Direct visits to external documentation and requests without the optional header cannot be linked. No cookie, fingerprint, raw referrer URL or request IP is added to these records. Existing client usage opt-out also omits the setup-run ID.

Private event metadata and optional usefulness responses expire after thirty days by default. Usefulness accepts only a job ID, a boolean and a predefined reason, with one immutable response per completed unexpired job; it does not ask for contact details or free text. Anyone holding a report job ID can submit its unverified feedback. Product/payer/session/source/timestamp metadata and a likely-evaluation flag are retained for ninety days by default, independently of report files. The additional purchase ledger contains no target URL, raw wallet address or payment proof. Defaults are capped at 50,000 events, 50,000 purchases and 5,000 usefulness answers; shorter configurable retention and lower caps are supported. Existing hourly maintenance enforces retention while the service runs. Operator reports expose aggregate counts, not payer/session IDs. Known controlled jobs and associated sessions are excluded from demand summaries; caller-declared labels and evaluation heuristics cannot establish customer identity or organic demand.

## Optional deployment guide linkage

GET /quickstart can issue an optional UUID for linking a guide to the client preview and
a settled purchase. Use /quickstart?tracking=off to avoid issuing it, and set
VW_DISABLE_USAGE_TRACKING=1 to omit it from the client. The measurement store retains only
a hash and an allowlisted directory label derived from an optional referrer or declared
source; it never stores raw referrer URLs, paths, queries or request IPs. Labels are unverified.
Guide/events retain up to thirty days; matched purchase/session hashes and existing
pseudonymous payer labels retain up to ninety days. Baseline lineage permits aggregate
paid comparison/repeat-payer analysis without identifying a person. Controlled traffic and
known evaluations are excluded; opt-outs and missing labels make this incomplete. This linkage
adds no cookie, third-party analytics asset or public customer-level dashboard. The separate
Google Analytics 4 tag on the quickstart page is described in "Website analytics (Google
Analytics 4)"; `?tracking=off` also serves the page without that tag.

Disabling optional linkage does not disable aggregate request counters.
