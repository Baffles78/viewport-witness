# Agent discovery and pay-flow audit, 21 December 2026

Scope: how an AI agent finds Viewport Witness, understands the price, and makes its first paid call. Checked against the live service `https://qa.honeygate.app` (read-only requests, no paid calls) and this branch.

## What was already good

| Surface | State |
| --- | --- |
| `/` | JSON service descriptor, links to docs, prices for five products |
| `/llms.txt`, `/skill.md`, `/openapi.json` | Served, 3.1 spec with `x-guidance` and a payment security scheme |
| `/.well-known/x402` | Base and Solana recipients, all five products |
| `/.well-known/agent.json` | Static file served by nginx (`deploy/discovery/`), used by Open-402 |
| `POST /v1/*` unpaid | HTTP 402 with a `PAYMENT-REQUIRED` header and Bazaar extension |
| Official MCP Registry | Listed as `io.github.Baffles78/viewport-witness`, latest 0.2.3 |
| Glama connector page | Live (HTTP 200) |
| CDP x402 Bazaar | 5 resources indexed for our recipient address |

## Gaps found and what this change does about each

| Gap | Effect on an agent | Fix in this change |
| --- | --- | --- |
| `/` had no payment block, no free `get_report`, no path from first call to paid call | An agent that only reads `/` could not tell how to pay or that polling is free | `/` now carries `payment` (protocol, networks, no account) with a four-step `howToStart`, plus a `tools` list including free `get_report`. Existing keys are unchanged. |
| No `Link` headers | Crawlers that follow RFC 8288 found nothing | `/` sends `Link` headers for OpenAPI, llms.txt, the server card, x402 and the quickstart |
| `/.well-known/mcp/server-card.json` returned 404 | MCP clients that look for a server card got nothing | New server card with the remote URL, "no API key", per-tool price and the pay flow |
| The 402 JSON body was just `Payment required` plus a feedback block | An agent that ignores the header had no next step | 402 bodies gain `howToPay` (read the header, sign, repeat, try the free sample). Header and all existing fields untouched. |
| llms.txt buried the pay flow under setup prose | Models reading the top of the file missed it | Four-step pay-per-use block and the one-line MCP install added at the top |
| MCP traffic invisible in server-side counts ("HTTP stage counters do not cover MCP payments") | The main agent path had no funnel | New anonymous counters: `mcp_initialize`, `mcp_tools_list`, `mcp_tool_call` (unpaid), `mcp_payment_attempt` |
| No first-call or first-paid-call view | Could not see where agents drop off | `demand.agentFunnel` in the growth summary: discovery, connect, first call, payment attempt, paid job, first-time and repeat payers |

## Not changed here (owner or ops follow-ups)

1. `/.well-known/agent-card.json` (A2A name) returns 404 while `agent.json` exists. It is a static nginx file, so adding an alias is a deploy change. Suggested: add an exact-match location for the same file.
2. `/.well-known/mcp.json` says version 0.2.1 and the registry's latest is 0.2.3 (`server.json`). Pinned by `tests/server-manifest.test.ts` and the registry publish guard, so it needs its own reviewed change.
3. Cloudflare injects `beacon.min.js` on the HTML pages, which the page CSP blocks (issue #154). Turn off Web Analytics auto-injection for `qa.honeygate.app` in Cloudflare; GA4 already covers the pages.
4. `/terms` still says settled payments are non-refundable even if a check fails. It should be aligned with charge-on-success when that release goes live (issue #155).
5. Directories: Smithery and PulseMCP could not be queried from this machine (no response and a bot block). Submitting there needs an account sign-in, which is outside this task. Issue #88 tracks directory refresh.

## Counting the agent funnel

Server side, no cookies or IPs (see `docs/PRIVACY.md`): read `agentFunnel` from the growth summary (`node dist/growth-summary.js /path/to/vw.db`, key `demand.agentFunnel`). Stages are request counts, not unique agents, and source labels are caller-declared. First paid calls are distinct hashed payer identities whose earliest retained non-evaluation settled job falls in the last 30 days.

Human side (GA4): page views already give the funnel `/agents` then `/quickstart` then `/samples/release-demo/`. Enhanced measurement records outbound clicks. Custom click events would need a new inline script, which changes the CSP hash in nginx, so they are left out of this change.
