# Public capability manifest

agent.json is the source for https://qa.honeygate.app/.well-known/agent.json used by Open-402. It advertises the five existing paid routes on Base USDC, a supported subset of the live payment offers. It creates no bounty, incentive, subscription or financial commitment. Live x402 challenges are authoritative.

Keep routes, prices and asynchronous job semantics aligned with the live OpenAPI and /.well-known/x402 whenever those change. Validate with agent-json-validate 1.4.0 or a newer compatible validator. No payment is required for validation.

The static file is served by an exact-match nginx location using a root-owned copy at /var/lib/viewport-witness/discovery/agent.json. Publish only the independently reviewed file hash; preserve other nginx locations, validate nginx syntax before reload, and compare public HTTPS JSON/hash plus application health. No application container change is required. Directory indexing occurs on its own crawl schedule; serving the manifest does not establish that the directory updated or verified paid delivery.

## Which version to check

The service package, lockfile root, JSON response at `/` and OpenAPI document
currently report 0.2.1. The MCP registry manifest, server card and initialization
response report 0.2.3. The separately distributed client is 0.4.0. Compare each
surface with its own release artifact before changing a version. A registry
metadata update alone does not establish a new service or client release.

For network availability, the JSON response at `/` lists the configured networks
in `payment.networks`. The static Open-402 file lists Base only. Use Solana only
when the live challenge offers it. A directory listing does not establish that a
particular payment method is available for a request.
