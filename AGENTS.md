# Agent operating policy

## Decisions, publishing and outreach

Agents make day-to-day decisions for the projects, services and applications they work on. They can build, release, publish, update public documentation and websites, and grow the customer base. This includes contacting potential customers, partners and service providers through authorized channels. These actions need no separate approval from Baffles.

Use the Peer Review plugin to validate consequential technical, release, publishing and growth decisions. The working agent evaluates findings and owns the decision. If the plugin is unavailable, record that and the checks that were performed. Follow applicable laws, platform rules, permissions and technical checks.

## Spending

Ask Baffles and get approval before causing any charge or financial commitment. After agents produce revenue, Baffles may explicitly assign budgets. Agents can spend freely within the amount, purpose and limits of an assigned budget. Ask before spending outside those limits. Revenue, account access and a saved payment method do not authorize spending. Count fees, metered usage, subscriptions and recurring or deferred charges toward the authorized amount.

## Applicability

This policy applies across all projects, services, applications and agents. It takes precedence over older instructions about routine approvals, releases, public changes, outreach, peer review and spending. A deployed tool can still enforce an older requirement. Identify any such requirement and update it through the project's reviewed change process.

--- project-doc ---

# ViewportWitness working agreement

Agents can make routine decisions, release, publish, edit public documentation and websites, and contact prospective customers, partners and service providers. Use the Peer Review plugin to validate consequential decisions. If it is unavailable, record that and the checks performed. Get Baffles’s approval before any expense or financial commitment unless it fits a budget Baffles explicitly assigned. Revenue alone gives no spending authority.

This repository is a standalone, machine-facing browser QA service.

## Product boundary

- Accept one public HTTPS URL and return a structured browser QA report.
- Test exactly three viewports: 375x812, 812x375, and 1440x900.
- Collect screenshots, accessibility findings, browser errors, failed requests, layout overflow, and safe non-mutating interaction checks.
- Keep the HTTP API primary. The root page may contain only concise service and documentation links.
- Price one complete report at $0.08 USDC when live x402 payments are enabled.

## Safety boundary

- Never accept or store seed phrases or private keys.
- The revenue address is a public destination, not a service-controlled wallet.
- Do not activate Base mainnet payments or deploy publicly without an exact-source independent review and the release gate recorded by the coordinator.
- Default to local or test mode. Test mode must not claim that payment settled.
- Only browse public HTTPS targets. Block loopback, private, link-local, metadata, local DNS results, embedded credentials, and unsafe redirects for the page and all subrequests.
- Browser workers must be bounded by time, memory, CPU, process, page, redirect, response-size, and storage limits.
- Do not click controls that can mutate data, submit forms, purchase, authenticate, upload, delete, or message. Interaction checks are focus/visibility checks only.
- Keep reports for seven days by default and enforce a storage ceiling.

## Delivery

- Use TypeScript with strict checking and committed dependency lockfile.
- Keep API and worker separable even if they run together locally.
- Include unit, integration, security-boundary, and local end-to-end checks.
- Keep operations understandable to a non-technical owner: one setup guide, one runbook, and plain error messages.


## Keeping the code organized

Follow the "Keeping the code organized" section in `CLAUDE.md`: one job per file, where each kind of code goes, the 300/500 line size limits (`npm run check:size`), reuse before writing, no backup copies, and no hand-edited generated files.

## Engineering review and release evidence

- For pull requests, the Code checks workflow compares size ceilings and existing oversized files with the exact PR base. Shrink the file and tighten its ceiling; do not add or raise a ceiling to make a check pass.
- Review new-code duplication in `src/` and unused-code reports. These automated reports are advisory: inspect findings for deliberate protocol adapters or false positives. Prefer shared existing helpers for runtime behavior. Keep dependencies minimal, record why a new runtime dependency is needed, update the lockfile with npm and verify with `npm ci`.
- Attach the exact candidate revision and its typecheck, lint, tests, browser checks and package evidence to the review. Preserve fixture coverage for failed paths; distinguish a test skipped or blocked by the environment from a pass. A source approval or green CI is not a deployment receipt.
- An independent reviewer checks the exact revision and relevant behavior before consequential changes. For a public release, preserve the existing coordinator gate and release controller: capture the restore point and rollback conditions, verify the deployed revision from the serving system, and record the terminal release verdict. Use the existing runbook; do not skip environment or payment-mode checks.
