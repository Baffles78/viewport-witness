import { CLIENT_PREVIEW_COMMAND } from './client-distribution.js'
import { quickstartRunHash } from './quickstart-attribution.js'
import { ga4Tag } from './ga4.js'

const CURSOR_CONFIG = `{
  "mcpServers": {
    "viewport-witness": {
      "url": "https://qa.honeygate.app/mcp"
    }
  }
}`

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
      'The service measurement store keeps no cookies, raw referrer URLs or IPs. Issued setup IDs are hashed; allowlisted directory labels are optional and unverified. Guide/events retain up to 30 days; a matched purchase ledger retains the hash and existing pseudonymous payer label up to 90 days. Use /quickstart?tracking=off before requesting a guide to avoid issuing an ID; set VW_DISABLE_USAGE_TRACKING=1 locally to stop sending it. Direct API use does not require tracking. Aggregate request counts still apply when optional linkage is disabled. Separately, when enabled, Google Analytics 4 measures visits to these web pages, plus which buttons are clicked, which commands are copied and whether the payment step is viewed, and can set _ga cookies. In the EEA, UK, Switzerland and nearby territories, and with Global Privacy Control, it sets no analytics cookies and stores no identifiers, but Google still receives a basic cookieless page-view signal and those counts (page address with no query string, a fixed button label, browser details; the IP address is used in transit and not stored). ?tracking=off serves the page without Google Analytics. See /privacy.',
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
  const command = (event: string, item: string, title: string, text: string, see = '') =>
    `<div class="cmd" data-event="${event}" data-item="${item}">
<div class="cmd-head">${escape(title)}</div>
<pre class="wrapped"><code translate="no">${escape(text)}</code></pre>
</div>${see ? `\n<p class="see">You should see <code translate="no">${escape(see)}</code></p>` : ''}`
  const journey = guide.journeyId ? ` --journey ${guide.journeyId}` : ''
  const page = '--url https://example.com'
  const doctor = `${CLIENT_PREVIEW_COMMAND} doctor ${page}`
  const pay = `${guide.previewCommand} --execute --network base --recipient APPROVED_RECIPIENT --wallet cdp`
  const compare = `${CLIENT_PREVIEW_COMMAND} ${page} --run-id deploy-124 --baseline-job-id BASELINE_JOB_ID --budget ${guide.comparisonPriceUsdc}${journey}`
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#e7eae8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1c2124" media="(prefers-color-scheme: dark)">
<title>Quickstart: run your first browser check | ViewportWitness</title>
<meta name="description" content="Check a public page in a real browser from Claude Code, Codex, Cursor or your terminal. The price preview is free and needs no wallet; a full report costs $${escape(guide.priceUsdc)} USDC.">
<link rel="canonical" href="https://qa.honeygate.app/quickstart">
<link rel="icon" href="/assets/icon-64.png" type="image/png">
<link rel="preload" href="/assets/fonts/archivo.woff2" as="font" type="font/woff2" crossorigin>
<style>
@font-face{font-family:Archivo;src:url(/assets/fonts/archivo.woff2) format("woff2");font-weight:400 800;font-stretch:100% 125%;font-display:swap}
@font-face{font-family:"IBM Plex Mono";src:url(/assets/fonts/ibm-plex-mono.woff2) format("woff2");font-weight:400;font-display:swap}
/* Metric-matched stand-ins so nothing moves when the web fonts arrive (or never do). */
@font-face{font-family:"Archivo Fallback";src:local("Arial");size-adjust:98.6%;ascent-override:89.1%;descent-override:21.3%;line-gap-override:0%}
@font-face{font-family:"Archivo Wide Fallback";src:local("Arial Bold"),local("Arial-BoldMT");size-adjust:116.1%;ascent-override:75.6%;descent-override:18.1%;line-gap-override:0%}
:root{color-scheme:light dark;--table:#e7eae8;--sheet:#fff;--ink:#15191c;--ink-2:#525c63;--edge:#6b757b;--hair:#c3cac6;--grease:#c8102e;--on-grease:#fff;--pass:#096b4a;--link:#0067a3;--crop:#00a3b4;--code:#0e1113;--code-ink:#e7eae8;--code-2:#b9c2c7;--code-edge:#2b3136;--on-primary:#fff;--s-1:4px;--s-2:8px;--s-3:16px;--s-4:24px;--s-5:40px;--s-6:64px;--s-7:104px;--sans:Archivo,"Archivo Fallback",system-ui,sans-serif;--wide:Archivo,"Archivo Wide Fallback",system-ui,sans-serif;--mono:"IBM Plex Mono","Courier New",monospace}
@media (prefers-color-scheme:dark){:root{--table:#1c2124;--sheet:#15191c;--ink:#e7eae8;--ink-2:#9aa5ab;--edge:#7c868c;--hair:#2f373c;--grease:#ff6b7d;--on-grease:#15191c;--pass:#4fd1a1;--link:#5fb0e8;--on-primary:#15191c}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
::selection{background:var(--ink);color:var(--table)}
body{margin:0;background:var(--table);color:var(--ink);font:400 1.0625rem/1.55 var(--sans);text-rendering:optimizeLegibility}
a{color:var(--link);text-underline-offset:3px}
a:focus-visible,button:focus-visible,pre:focus-visible,.strip:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.skip-link{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
.skip-link:focus{position:fixed;left:var(--s-3);top:var(--s-3);width:auto;height:auto;padding:var(--s-2) var(--s-3);background:var(--sheet);color:var(--ink);border:2px solid var(--ink);border-radius:6px;z-index:100;font-weight:700}
.sr{position:absolute;width:1px;height:1px;margin:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
code,pre,.mono{font-family:var(--mono);font-weight:400}
code{font-size:.9em;overflow-wrap:anywhere}
h1,h2,h3{margin:0;line-height:1.1;text-wrap:balance;letter-spacing:-.015em;scroll-margin-top:var(--s-4)}
h1{font-family:var(--wide);font-size:clamp(2.25rem,5.5vw,3.5rem);font-weight:800;font-stretch:112%;line-height:1.02;letter-spacing:-.025em}
h2{font-size:clamp(1.375rem,3vw,1.75rem);font-weight:700}
h3{font-size:1.1875rem;font-weight:600;letter-spacing:-.005em}
p{margin:0 0 var(--s-3);max-width:62ch;text-wrap:pretty}
.wrap{max-width:54rem;margin:0 auto;padding:0 var(--s-3)}
@media (min-width:768px){.wrap{padding:0 var(--s-4)}}
.site-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0 var(--s-4);padding:var(--s-2) 0;border-bottom:1px solid var(--hair)}
.brand{display:inline-flex;align-items:center;min-height:44px;font-family:var(--wide);font-weight:800;font-stretch:112%;font-size:1.0625rem;letter-spacing:-.01em;color:var(--ink);text-decoration:none}
.nav{display:flex;flex-wrap:wrap;gap:0 var(--s-4);font-size:.9375rem}
.nav a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink-2);text-decoration:none;font-weight:500}
.nav a:hover{color:var(--ink);text-decoration:underline}
.lead{margin:0;font-size:clamp(1.125rem,1.6vw,1.25rem);line-height:1.5;color:var(--ink-2);max-width:58ch}
.actions{display:flex;flex-wrap:wrap;gap:var(--s-2) var(--s-3)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 var(--s-4);border:1px solid var(--ink);border-radius:6px;font-weight:700;text-decoration:none;touch-action:manipulation}
.btn-primary{background:var(--ink);color:var(--on-primary)}
.btn-secondary{color:var(--ink)}
.btn-primary:hover{opacity:.88}
.btn-secondary:hover{background:var(--sheet)}
@media (max-width:479px){.btn{flex:1 1 100%}}
.cmd{margin:0;border-radius:2px;background:var(--code);color:var(--code-ink)}
.cmd-head{display:flex;align-items:center;justify-content:space-between;gap:var(--s-3);min-height:48px;padding:0 var(--s-1) 0 var(--s-3);border-bottom:1px solid var(--code-edge);font-size:.9375rem;color:var(--code-2)}
.copy{min-height:44px;padding:0 var(--s-3);border:0;border-radius:6px;background:none;color:var(--code-ink);font:600 .9375rem/1 var(--sans);text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.copy:hover{background:var(--code-edge)}
.copy:focus-visible,.cmd pre:focus-visible{outline-color:var(--code-ink);outline-offset:-3px}
pre{margin:0;padding:var(--s-3);max-width:100%;overflow-x:auto;font-size:.9375rem;line-height:1.55}
pre.wrapped{white-space:pre-wrap;overflow-wrap:anywhere}
pre code{font-size:inherit;overflow-wrap:inherit}
.see{margin:0;padding:var(--s-3);background:var(--sheet);border:1px solid var(--edge);border-top:0;border-radius:0 0 2px 2px;max-width:none;font-size:.9375rem;color:var(--ink-2)}
.see>code{display:block;margin-top:var(--s-1);color:var(--ink)}
[role=tablist]{display:flex;border-bottom:1px solid var(--edge);margin-bottom:var(--s-3)}
[role=tab]{min-height:48px;padding:0 var(--s-3);border:0;border-bottom:3px solid transparent;margin-bottom:-1px;background:none;color:var(--ink-2);font:600 1rem/1 var(--sans);cursor:pointer}
[role=tab]:hover{color:var(--ink)}
[role=tab][aria-selected=true]{border-color:var(--ink);color:var(--ink)}
[role=tab]:focus-visible{outline-offset:-4px}
.tabs{margin-top:var(--s-4)}
.install+.install{margin-top:var(--s-4)}
.install h3,.ask h3{margin-bottom:var(--s-2)}
.site-footer{display:flex;flex-wrap:wrap;gap:0 var(--s-4);margin-top:var(--s-7);padding:var(--s-3) 0 var(--s-5);border-top:1px solid var(--hair);font-size:.9375rem}
.site-footer a{display:inline-flex;align-items:center;min-height:44px;color:var(--ink-2)}
main{padding-top:var(--s-5)}
.lead{margin:var(--s-3) 0}
.actions{margin-top:var(--s-4)}
.path{margin:var(--s-6) 0 0;padding:0;list-style:none;counter-reset:s}
.path>li{counter-increment:s;padding:var(--s-4) 0 var(--s-5);border-top:3px solid var(--ink)}
.step-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--s-1) var(--s-3);margin-bottom:var(--s-3)}
.step-head h2::before{content:counter(s) ". "}
.cost{font-family:var(--mono);font-size:.9375rem;color:var(--ink-2)}
.after{margin:var(--s-3) 0 0;font-size:.9375rem;color:var(--ink-2)}
.mcp{padding-top:var(--s-4);border-top:3px solid var(--ink)}
.mcp h2{margin-bottom:var(--s-3)}
details{margin-top:var(--s-6);border-top:1px solid var(--hair)}
summary{display:flex;align-items:center;min-height:52px;font-weight:600;cursor:pointer}
summary::before{content:"+";width:1.25rem;font-family:var(--mono)}
details[open] summary::before{content:"\\2212"}
summary:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
details p{font-size:.9375rem;color:var(--ink-2)}
.site-footer{margin-top:var(--s-5)}
</style>
<script src="/assets/site.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<div class="wrap">
<header class="site-header">
  <a class="brand" href="/agents" translate="no">ViewportWitness</a>
  <nav class="nav" aria-label="Primary">
    <a href="/agents">Overview</a>
    <a href="/samples/release-demo/">Sample</a>
    <a href="/agents#tools">Pricing</a>
    <a href="/llms.txt">Docs</a>
  </nav>
</header>
<main id="main">
  <h1>Run your first check</h1>
  <p class="lead">The first two commands are free and never touch a wallet. The third requests one full report for $${escape(guide.priceUsdc)} USDC, and only runs after you approve the price and recipient.</p>
  <p>You need Node.js 22.13 or newer and npm. There is no browser to install and no account to create. Swap <code translate="no">https://example.com</code> for your own public HTTPS page.</p>
  <div class="actions">
    <a class="btn btn-secondary" href="/samples/release-demo/" data-event="cta_click" data-item="quickstart_sample">See what a report looks like</a>
  </div>

  <ol class="path">
    <li>
      <div class="step-head"><h2>Check that your page can be tested</h2><span class="cost">Free</span></div>
      ${command('command_copy', 'doctor', 'Run in your terminal', doctor, 'PASS target_dns: TARGET_PUBLIC')}
    </li>
    <li>
      <div class="step-head"><h2>Preview the exact price</h2><span class="cost">Free, no wallet</span></div>
      ${command('command_copy', 'preview', 'Run in your terminal', guide.previewCommand, `Pages: 1. Additional quoted price: ${guide.priceUsdc} USDC. Configured budget limit: ${guide.priceUsdc} USDC.`)}
      <p class="after">It also prints the network and recipient. Check those before step 3. Use a new <code translate="no" style="white-space:nowrap">--run-id</code> for each deployment.</p>
    </li>
    <li data-view="pay_step_view" id="pay">
      <div class="step-head"><h2>Approve the price and request the report</h2><span class="cost">$${escape(guide.priceUsdc)} USDC</span></div>
      <p>You pay nothing if the service fails to complete a check or the overall browser verdict is undetermined. A completed PASS or FAIL is charged when payment settles.</p>
      <p>This is the same command with your approval added. Replace <code translate="no">APPROVED_RECIPIENT</code> with the recipient from step 2.</p>
      ${command('command_copy', 'pay', 'Run in your terminal', pay)}
      <p class="after"><code translate="no">--wallet cdp</code> uses an existing Coinbase CDP account holding USDC on Base. For any other wallet, or Solana, use <code translate="no">--wallet-module</code>. Both are covered in the <a href="${guide.fullGuide}" data-event="cta_click" data-item="payment_guide">full setup and payment guide on GitHub</a>. Never paste a key or seed phrase on the command line.</p>
      <p class="after">Your screenshots, findings and fixes are saved in <code translate="no">out/first-check/deploy-123</code>. If the run stops partway, run <code translate="no">viewport-witness</code> again with only <code translate="no">--resume --output out/first-check/deploy-123</code> in place of the options above. An accepted job is never paid for twice, and an uncertain payment stops until you check it.</p>
    </li>
    <li>
      <div class="step-head"><h2>Fix, then compare the next build</h2><span class="cost">$${escape(guide.comparisonPriceUsdc)} USDC, separate purchase</span></div>
      <p>The report gives you the job ID to use as a baseline, which lasts seven days. This preview is free too. Add the same approval as step 3 to buy the comparison.</p>
      ${command('command_copy', 'compare', 'Run in your terminal', compare)}
    </li>
  </ol>

  <section class="mcp" aria-labelledby="mcp-quickstart-heading">
    <h2 id="mcp-quickstart-heading">Or connect it to your agent</h2>
    <p>Connecting over MCP is free and lists all six tools. Paid calls need an x402-capable client, or the commands above. In any client that supports Streamable HTTP, add <code translate="no">https://qa.honeygate.app/mcp</code> as a remote server. Run <code translate="no">tools/list</code> to check the connection.</p>
    <div class="tabs" data-tabs="Choose your agent">
      <div class="install"><h3 translate="no">Claude Code</h3>
      ${command('install_copy', 'claude_code', 'Run in your terminal', 'claude mcp add --transport http --scope user viewport-witness https://qa.honeygate.app/mcp', 'Added HTTP MCP server viewport-witness with URL: https://qa.honeygate.app/mcp to user config')}</div>
      <div class="install"><h3 translate="no">Codex</h3>
      ${command('install_copy', 'codex', 'Run in your terminal', 'codex mcp add viewport-witness --url https://qa.honeygate.app/mcp', "Added global MCP server 'viewport-witness'.")}</div>
      <div class="install"><h3 translate="no">Cursor</h3>
      ${command('install_copy', 'cursor', 'Add to ~/.cursor/mcp.json or .cursor/mcp.json', CURSOR_CONFIG)}</div>
    </div>
    <p class="after">Prices per call in USDC: page check $${escape(guide.priceUsdc)}, assertions $0.10, comparison $${escape(guide.comparisonPriceUsdc)}, release security $0.05, Markdown extraction $0.005. Retrieving a report is free. <a href="/agents#tools">Compare the tools</a></p>
    <p class="after">You pay nothing if the service fails to complete a check or the overall browser verdict is undetermined. A completed PASS or FAIL is charged when payment settles. A security scan with confirmed findings is also charged on settlement, even if labeled INCONCLUSIVE. <a href="/terms">Payment terms</a></p>
  </section>

  <details>
    <summary>Checksums, a plain-text sample and privacy</summary>
    <p>The commands download client ${escape(guide.minimumClientVersion)}. <a href="${guide.clientRelease}">Its release page</a> has the published checksums. The <a href="${guide.sample}">plain-text release brief</a> shows what an agent gets back.</p>
    <p>${escape(guide.privacy)}</p>
    <p><a href="/quickstart?tracking=off">Reload this guide without an anonymous setup ID</a></p>
  </details>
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
