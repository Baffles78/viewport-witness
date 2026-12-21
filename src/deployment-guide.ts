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
<meta name="theme-color" content="#e7eae8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1c2124" media="(prefers-color-scheme: dark)">
<title>30-second quickstart: Check, fix, and compare | ViewportWitness</title>
<meta name="description" content="Catch broken UIs shipped by AI coding agents before merge — without burning 100k tokens per run. Free dry-run preview for Claude Code, Codex, and Cursor.">
<link rel="canonical" href="https://qa.honeygate.app/quickstart">
<style>
:root{color-scheme:light dark;--table:#e7eae8;--sheet:#fff;--ink:#15191c;--ink-2:#525c63;--edge:#6b757b;--hair:#c3cac6;--grease:#c8102e;--pass:#096b4a;--link:#0067a3;--crop:#00a3b4;--code:#0e1113;--code-ink:#e7eae8;--on-primary:#fff;--sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI","Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono","Cascadia Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--table:#1c2124;--sheet:#15191c;--ink:#e7eae8;--ink-2:#9aa5ab;--edge:#7c868c;--hair:#2f373c;--grease:#ff6b7d;--pass:#4fd1a1;--link:#5fb0e8;--on-primary:#15191c}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--table);color:var(--ink);font:400 1.0625rem/1.55 var(--sans);text-rendering:optimizeLegibility}
.skip-link{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
.skip-link:focus{position:fixed;left:1rem;top:1rem;width:auto;height:auto;padding:.5rem 1rem;background:var(--sheet);color:var(--ink);border:2px solid var(--ink);border-radius:6px;z-index:100;font-weight:700;text-decoration:none}
a{color:var(--link);text-underline-offset:3px}
a:focus-visible,button:focus-visible{outline:2px solid var(--ink);outline-offset:2px;border-radius:4px}
.wrap{max-width:52rem;margin:0 auto;padding:.5rem 1rem 3.5rem}
@media (min-width:768px){.wrap{padding-left:1.5rem;padding-right:1.5rem}}
.site-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 1.5rem;padding:.5rem 0;margin-bottom:2.5rem;border-bottom:1px solid var(--hair)}
.brand{display:inline-flex;align-items:center;min-height:44px;font-weight:800;font-size:1.125rem;letter-spacing:-.02em;color:var(--ink);text-decoration:none}
.nav{display:flex;flex-wrap:wrap;gap:0 1rem;font-size:.9375rem}
.nav a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink-2);text-decoration:none;font-weight:550}
.nav a:hover{color:var(--ink);text-decoration:underline}
h1,h2,h3{margin:0;line-height:1.1;letter-spacing:-.02em;text-wrap:balance;scroll-margin-top:1.5rem}
h1{font-size:clamp(2rem,5.5vw,3.25rem);font-weight:800;line-height:1.04;letter-spacing:-.035em;margin-bottom:1rem}
h2{font-size:clamp(1.375rem,3vw,1.75rem);font-weight:750;margin:3rem 0 .75rem}
h3{font-size:1.1875rem;font-weight:650;letter-spacing:-.01em;margin:1.5rem 0 .5rem}
p,li{text-wrap:pretty}
p{margin:0 0 1rem;max-width:62ch}
.lead{font-size:1.1875rem;color:var(--ink-2)}
.meta-row{display:flex;flex-wrap:wrap;gap:.5rem;margin:1.25rem 0 1.5rem;font-family:var(--mono);font-size:.8125rem}
.pill{display:inline-flex;align-items:center;min-height:32px;padding:0 .75rem;border-radius:2px;border:1px solid var(--edge);background:var(--sheet)}
.actions{display:flex;flex-wrap:wrap;gap:.5rem 1rem;margin:1.25rem 0 1.5rem}
.cta-link,.btn-secondary{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 1.5rem;border-radius:6px;font-weight:700;text-decoration:none;touch-action:manipulation}
.cta-link{background:var(--ink);color:var(--on-primary)}
.cta-link:hover{opacity:.9}
.btn-secondary{border:1px solid var(--ink);color:var(--ink)}
.btn-secondary:hover{background:var(--sheet)}
.steps{display:grid;gap:1rem;margin:1.5rem 0;padding:0;list-style:none;counter-reset:s;max-width:62ch}
.steps li{counter-increment:s;display:grid;grid-template-columns:2.25rem 1fr;gap:.25rem;padding-top:1rem;border-top:3px solid var(--ink)}
.steps li::before{content:"0" counter(s);font:500 .875rem/1.7 var(--mono);color:var(--ink-2)}
.code-block{margin:1rem 0 1.5rem;max-width:100%;border-radius:2px;background:var(--code);color:var(--code-ink);overflow:hidden}
.code-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.25rem 1rem;padding:.5rem 1rem;border-bottom:1px solid #2b3136;font-size:.8125rem;color:#b9c2c7}
.code-title{font-weight:650;color:var(--code-ink)}
.code-cue{font-family:var(--mono)}
pre.command{margin:0;padding:1rem;max-width:100%;overflow-x:auto;background:var(--code);color:var(--code-ink);font:400 .875rem/1.55 var(--mono);touch-action:pan-x pan-y;-webkit-overflow-scrolling:touch;scrollbar-width:thin;scrollbar-color:#9aa5ab #0e1113}
pre.command::-webkit-scrollbar{height:8px}
pre.command::-webkit-scrollbar-track{background:#0e1113}
pre.command::-webkit-scrollbar-thumb{background:#7c868c;border-radius:4px}
pre.command:focus-visible{outline:2px solid var(--code-ink);outline-offset:-3px}
pre.command code{background:transparent;padding:0;font-size:inherit;color:inherit;overflow-wrap:normal}
code{font-family:var(--mono);font-size:.9em;overflow-wrap:anywhere}
.callout{margin:3rem 0 0;padding:1rem 1.25rem;background:var(--sheet);border:1px solid var(--edge);border-radius:2px;max-width:62ch;font-size:.9375rem}
.callout h2{margin-top:0;font-size:1.0625rem}
.callout p:last-child{margin-bottom:0}
.site-footer{display:flex;flex-wrap:wrap;gap:0 1.5rem;margin-top:3rem;padding-top:.5rem;border-top:1px solid var(--hair);font-size:.9375rem}
.site-footer a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink-2)}
@media (forced-colors:active){.code-block,.pill{border:1px solid CanvasText}}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<div class="wrap">
<header class="site-header">
  <a class="brand" href="/agents" translate="no">ViewportWitness</a>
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
    <span class="pill">HTML extraction: $0.005 USDC</span>
    <span class="pill">Release security: $0.05 USDC</span>
    <span class="pill">Dry-run preview: free</span>
  </div>
  <div class="actions">
    <a class="cta-link" href="/samples/release-demo/">Inspect the free before/after sample</a>
    <a class="btn-secondary" href="${guide.sample}">Plain-text brief</a>
  </div>

  <h2>Start with an unpaid preview</h2>
  <p>Preview the exact recipient, network, and price before any wallet is involved. <a href="${guide.clientRelease}">Download client ${escape(guide.minimumClientVersion)} and checksums</a>.</p>
  <ol class="steps">${guide.steps.map((s) => `<li>${escape(s)}</li>`).join('')}</ol>
  <div class="code-block">
    <div class="code-head">
      <span class="code-title" id="cmd-preview-title">Unpaid preview command</span>
      <span class="code-cue" aria-hidden="true">Scroll horizontally &rarr;</span>
    </div>
    <pre class="command" tabindex="0" role="region" aria-labelledby="cmd-preview-title"><code translate="no">${escape(guide.previewCommand)}</code></pre>
  </div>
  <p>This preview command does not sign or pay. Read the <a href="${guide.fullGuide}">full setup and payment guide on GitHub</a> when you are ready to run a paid check or recover an accepted job.</p>

  <h2 id="mcp-quickstart-heading">Or connect MCP in Claude Code, Codex, or Cursor</h2>
  <p>Point your client at <code translate="no">https://qa.honeygate.app/mcp</code> to discover all six tools without payment; paid calls still require an x402-capable client or the CLI above.</p>
  <h3 translate="no">Claude Code</h3>
  <div class="code-block">
    <div class="code-head">
      <span class="code-title" id="cmd-qs-claude-title">Claude Code CLI</span>
      <span class="code-cue" aria-hidden="true">Scroll horizontally &rarr;</span>
    </div>
    <pre class="command" tabindex="0" role="region" aria-labelledby="cmd-qs-claude-title"><code translate="no">claude mcp add --transport http --scope user viewport-witness https://qa.honeygate.app/mcp</code></pre>
  </div>
  <h3 translate="no">Codex</h3>
  <div class="code-block">
    <div class="code-head">
      <span class="code-title" id="cmd-qs-codex-title">Codex CLI</span>
      <span class="code-cue" aria-hidden="true">Scroll horizontally &rarr;</span>
    </div>
    <pre class="command" tabindex="0" role="region" aria-labelledby="cmd-qs-codex-title"><code translate="no">codex mcp add viewport-witness --url https://qa.honeygate.app/mcp</code></pre>
  </div>
  <h3 translate="no">Cursor</h3>
  <p>Add to <code translate="no">~/.cursor/mcp.json</code> or <code translate="no">.cursor/mcp.json</code>:</p>
  <div class="code-block">
    <div class="code-head">
      <span class="code-title" id="cmd-qs-cursor-title">Cursor MCP JSON</span>
      <span class="code-cue" aria-hidden="true">Scroll horizontally &rarr;</span>
    </div>
    <pre class="command" tabindex="0" role="region" aria-labelledby="cmd-qs-cursor-title"><code translate="no">{
  "mcpServers": {
    "viewport-witness": {
      "url": "https://qa.honeygate.app/mcp"
    }
  }
}</code></pre>
  </div>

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
