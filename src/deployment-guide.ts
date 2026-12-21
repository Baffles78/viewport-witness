import { CLIENT_PREVIEW_COMMAND } from './client-distribution.js'
import { quickstartRunHash } from './quickstart-attribution.js'
import { ga4Tag } from './ga4.js'

export function deploymentGuide(journeyId?: string) {
  const journey = quickstartRunHash(journeyId) ? journeyId : undefined
  return {
    schema: 'viewport-witness-deployment-path/v1',
    journeyId: journey ?? null,
    minimumClientVersion: '0.4.0',
    fullGuide: 'https://github.com/Baffles78/viewport-witness/blob/client-v0.4.0/docs/AGENT-CLIENT.md',
    clientRelease: 'https://github.com/Baffles78/viewport-witness/releases/tag/client-v0.4.0',
    sample: '/samples/release-brief/',
    previewCommand: `${CLIENT_PREVIEW_COMMAND} --url https://example.com --run-id deploy-123${journey ? ` --journey ${journey}` : ''}`,
    priceUsdc: '0.08',
    comparisonPriceUsdc: '0.12',
    spendingApproved: false,
    tracking: journey
      ? 'optional anonymous setup ID issued with this guide request; not an access or payment token'
      : 'disabled',
    steps: [
      'Install the versioned client from the release link and verify its published checksum. Node.js 22.13 or newer and npm are required; no browser installation.',
      'Inspect the free synthetic before/after sample. Replace example.com with your public HTTPS page and deploy-123 with a new deployment identifier. Preview uses no wallet and purchases nothing.',
      'Only after independently approving the quoted recipient, network and spending ceiling, repeat with your existing wallet connector and --execute as described in the full guide. Never paste keys here. A standard check costs $0.08 USDC.',
      'Retrieve the accepted report and free prioritized release brief using the same job. Its nextComparison field supplies a preview-only command with the baseline ID and expiry. A later comparison is a separate $0.12 USDC purchase with fresh approval; baselines normally expire after seven days.',
      'Retain checkpoints. Resume retrieves accepted jobs without a wallet or repayment. An uncertain payment requires reconciliation, never a new ID to bypass the stop.',
    ],
    privacy:
      'The service measurement store keeps no cookies, raw referrer URLs or IPs. Issued setup IDs are hashed; allowlisted directory labels are optional and unverified. Guide/events retain up to 30 days; a matched purchase ledger retains the hash and existing pseudonymous payer label up to 90 days. Use /quickstart?tracking=off before requesting a guide to avoid issuing an ID; set VW_DISABLE_USAGE_TRACKING=1 locally to stop sending it. Direct API use does not require tracking. Aggregate request counts still apply when optional linkage is disabled. Separately, when enabled, Google Analytics 4 measures visits to these web pages and can set _ga cookies. In the EEA, UK, Switzerland and nearby territories, and with Global Privacy Control, it sets no analytics cookies and stores no identifiers, but Google still receives a basic cookieless page-view signal (page address with no query string, browser details; the IP address is used in transit and not stored). ?tracking=off serves the page without Google Analytics. See /privacy.',
  }
}

export function deploymentGuideHtml(
  guide: ReturnType<typeof deploymentGuide>,
  analytics = true,
): string {
  // Only server constants and a validated UUID are interpolated; no target or referrer text.
  const escape = (s: string) =>
    s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b1120" media="(prefers-color-scheme: dark)">
<title>30-second quickstart: Check, fix, and compare | ViewportWitness</title>
<meta name="description" content="Catch broken UIs shipped by AI coding agents before merge — without burning 100k tokens per run. Free dry-run preview for Claude Code, Codex, and Cursor.">
<link rel="canonical" href="https://qa.honeygate.app/quickstart">
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--surface:#ffffff;--surface-alt:#f1f5f9;--ink:#0f172a;--muted:#475569;--border:#cbd5e1;--accent:#0f766e;--accent-soft:#ccfbf1;--accent-ink:#115e59;--code-bg:#f1f5f9;--focus:#0d9488}
@media (prefers-color-scheme:dark){:root{--bg:#0b1120;--surface:#111827;--surface-alt:#1e293b;--ink:#f1f5f9;--muted:#94a3b8;--border:#334155;--accent:#2dd4bf;--accent-soft:#134e4a;--accent-ink:#99f6e4;--code-bg:#0f172a;--focus:#2dd4bf}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:400 1rem/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-rendering:optimizeLegibility}
::selection{background:var(--accent-soft);color:var(--accent-ink)}
.skip-link{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
.skip-link:focus{position:fixed;left:1rem;top:1rem;width:auto;height:auto;padding:.55rem .9rem;background:var(--surface);color:var(--ink);border:2px solid var(--focus);border-radius:8px;z-index:100;font-weight:600;text-decoration:none}
a{color:var(--accent);text-underline-offset:3px}
a:hover{opacity:.85}
a:focus-visible,button:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
.wrap{max-width:52rem;margin:0 auto;padding:1.25rem 1.25rem 3.5rem}
.site-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem 1.5rem;padding-bottom:1.25rem;margin-bottom:2rem;border-bottom:1px solid var(--border)}
.brand{font-weight:700;font-size:1.05rem;letter-spacing:-.01em;color:var(--ink);text-decoration:none}
.nav{display:flex;flex-wrap:wrap;gap:1rem;font-size:.92rem}
.nav a{color:var(--muted);text-decoration:none;font-weight:500}
.nav a:hover{color:var(--ink);text-decoration:underline}
h1,h2,h3{line-height:1.22;letter-spacing:-.02em;text-wrap:balance;scroll-margin-top:1.5rem}
h1{font-size:clamp(1.7rem,3.4vw,2.35rem);margin:0 0 .85rem}
h2{font-size:1.3rem;margin:2.25rem 0 .75rem}
p{margin:0 0 1rem;max-width:68ch}
.lead{font-size:1.08rem;color:var(--muted)}
.meta-row{display:flex;flex-wrap:wrap;gap:.6rem;margin:1rem 0 1.5rem;font-variant-numeric:tabular-nums}
.pill{display:inline-flex;align-items:center;padding:.35rem .75rem;border-radius:999px;border:1px solid var(--border);background:var(--surface);font-size:.88rem;font-weight:500}
.cta-link{display:inline-block;padding:.6rem 1rem;border-radius:10px;background:var(--accent);color:#ffffff;font-weight:600;text-decoration:none}
@media (prefers-color-scheme:dark){.cta-link{color:#042f2e}}
.cta-link:hover{opacity:.92}
.steps{padding-left:1.35rem;margin:1rem 0 1.5rem;max-width:68ch}
.steps li{margin-bottom:.85rem;padding-left:.25rem}
.steps li::marker{font-weight:700;color:var(--accent);font-variant-numeric:tabular-nums}
pre.command{margin:1rem 0;padding:1rem 1.1rem;background:var(--code-bg);border:1px solid var(--border);border-radius:12px;overflow-x:auto;font:500 .88rem/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}
.callout{margin:1.75rem 0;padding:1rem 1.15rem;background:var(--surface);border:1px solid var(--border);border-radius:12px;max-width:68ch}
.callout h2{margin-top:0;font-size:1.05rem}
.callout p:last-child{margin-bottom:0}
.site-footer{margin-top:3rem;padding-top:1.25rem;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;font-size:.9rem;color:var(--muted)}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<div class="wrap">
<header class="site-header">
  <a class="brand" href="/agents">ViewportWitness</a>
  <nav class="nav" aria-label="Primary">
    <a href="/agents">Overview</a>
    <a href="${guide.sample}">Release Brief Sample</a>
    <a href="/samples/example/">Example Report</a>
    <a href="/openapi.json">OpenAPI</a>
  </nav>
</header>
<main id="main">
  <h1>Check your deployment, fix what matters, and compare the next build.</h1>
  <p class="lead">Catch broken UIs shipped by AI coding agents before merge — without burning 100k tokens per run. Built for Claude Code, Codex, and Cursor with zero local browser setup.</p>
  <div class="meta-row">
    <span class="pill">Standard check: $${escape(guide.priceUsdc)} USDC</span>
    <span class="pill">Comparison: $${escape(guide.comparisonPriceUsdc)} USDC (separate purchase)</span>
    <span class="pill">Dry-run preview: free</span>
  </div>
  <p><a class="cta-link" href="${guide.sample}">Inspect the free before/after sample</a></p>

  <h2>Start with an unpaid preview</h2>
  <p>Preview the exact recipient, network, and price before any wallet is involved. <a href="${guide.clientRelease}">Download client ${escape(guide.minimumClientVersion)} and checksums</a>.</p>
  <ol class="steps">${guide.steps.map((s) => `<li>${escape(s)}</li>`).join('')}</ol>
  <pre class="command"><code>${escape(guide.previewCommand)}</code></pre>
  <p>This preview command does not sign or pay. Read the <a href="${guide.fullGuide}">full setup and payment guide on GitHub</a> when you are ready to run a paid check or recover an accepted job.</p>

  <section class="callout" aria-labelledby="measurement-heading">
    <h2 id="measurement-heading">Optional measurement and privacy</h2>
    <p>${escape(guide.privacy)}</p>
    <p><a href="/quickstart?tracking=off">Reload this guide without an anonymous setup ID</a></p>
  </section>
</main>
<footer class="site-footer">
  <a href="/openapi.json">HTTP API</a>
  <a href="/privacy">Privacy policy</a>
  <a href="/terms">Terms</a>
  <a href="https://registryhound.com/" rel="noopener noreferrer">RegistryHound (U.S. Registry MCP)</a>
</footer>
</div>
${analytics ? ga4Tag() : ''}</body>
</html>`
}
