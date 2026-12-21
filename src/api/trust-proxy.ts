// Nginx reaches the loopback-published Docker port through the fixed bridge gateway declared in
// deploy/docker-compose.vps.yml. Trust only those host peers so x402 binds requirements to HTTPS
// without accepting forwarded headers from the worker or other networks.
export const TRUSTED_PROXIES = ['loopback', '172.31.250.1/32']
