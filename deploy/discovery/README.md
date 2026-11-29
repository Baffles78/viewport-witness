# Public capability manifest

agent.json is the source for https://qa.honeygate.app/.well-known/agent.json used by Open-402. It advertises the five existing paid routes on Base USDC, a supported subset of the live payment offers. It creates no bounty, incentive, subscription or financial commitment. Live x402 challenges are authoritative.

Keep routes, prices and asynchronous job semantics aligned with the live OpenAPI and /.well-known/x402 whenever those change. Validate with agent-json-validate 1.4.0 or a newer compatible validator. No payment is required for validation.

The static file is served by an exact-match nginx location using a root-owned copy at /var/lib/viewport-witness/discovery/agent.json. Publish only the independently reviewed file hash; preserve other nginx locations, validate nginx syntax before reload, and compare public HTTPS JSON/hash plus application health. No application container change is required. Directory indexing occurs on its own crawl schedule; serving the manifest does not establish that the directory updated or verified paid delivery.
