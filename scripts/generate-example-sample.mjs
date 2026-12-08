// Regenerate only the public Example Domain demonstration, never a paid service job.
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setServers } from 'node:dns'

// Optional process-only resolver override for development PCs with unavailable local DNS.
// Target addresses and all browser subrequests still pass the normal SSRF policy.
if (process.env.VW_SAMPLE_DNS_SERVERS) {
  setServers(process.env.VW_SAMPLE_DNS_SERVERS.split(',').map((value) => value.trim()))
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-example-sample-'))
Object.assign(process.env, {
  NODE_ENV: 'test',
  PAYMENT_MODE: 'test',
  ENABLE_MAINNET_PAYMENTS: 'false',
  ENABLE_SOLANA_PAYMENTS: 'false',
  DATA_DIR: scratch,
  DB_PATH: path.join(scratch, 'test.db'),
  SCREENSHOTS_DIR: path.join(scratch, 'screenshots'),
})
for (const name of [
  'CDP_API_KEY_ID',
  'CDP_API_KEY_SECRET',
  'FACILITATOR_URL',
  'CUSTOMER_HASH_SECRET',
])
  delete process.env[name]
const { config } = await import('../dist/config.js')
const { JobStore } = await import('../dist/db.js')
const { WorkerRunner } = await import('../dist/worker/runner.js')
const { createApp } = await import('../dist/api/index.js')
await fs.mkdir(config.SCREENSHOTS_DIR, { recursive: true })
const store = new JobStore(config.DB_PATH)
store.init()
const runner = new WorkerRunner(store, config.SCREENSHOTS_DIR, 120000, 'test')
let server
try {
  await runner.start()
  server = http.createServer(createApp(store, runner, config))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const response = await fetch(`${base}/v1/checks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com' }),
  })
  if (response.status !== 202)
    throw new Error(`Sample request rejected: ${response.status} ${await response.text()}`)
  const job = await response.json()
  const deadline = Date.now() + 130000
  let report
  while (Date.now() < deadline) {
    const poll = await fetch(`${base}${job.pollUrl}`)
    const body = await poll.json()
    if (['PASS', 'FAIL', 'INCONCLUSIVE'].includes(body.status)) {
      report = body
      break
    }
    if (['failed', 'retryable'].includes(body.status)) throw new Error(`Sample job ${body.status}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!report) throw new Error('Sample generation timed out')
  const files = new Map()
  for (const viewport of ['phonePortrait', 'phoneLandscape', 'desktop']) {
    const image = await fetch(`${base}/v1/checks/${job.id}/screenshots/${viewport}`)
    if (!image.ok || !image.headers.get('content-type')?.includes('image/png'))
      throw new Error(`Missing ${viewport} screenshot`)
    files.set(`${viewport}.png`, Buffer.from(await image.arrayBuffer()))
  }
  // Export links to the saved screenshots rather than an expiring local job endpoint.
  for (const viewport of ['phonePortrait', 'phoneLandscape', 'desktop']) {
    report.viewports[viewport].screenshotUrl = `/samples/example/${viewport}.png`
  }
  files.set('report.json', JSON.stringify(report, null, 2) + '\n')
  const escape = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (character) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
    )
  const dimensions = { phonePortrait: [375, 812], phoneLandscape: [812, 375], desktop: [1440, 900] }
  files.set(
    'index.html',
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#0b1120" media="(prefers-color-scheme: dark)" />
    <title>Sample deployment report | ViewportWitness</title>
    <style>
      :root{color-scheme:light dark;--bg:#f8fafc;--surface:#ffffff;--ink:#0f172a;--muted:#475569;--border:#cbd5e1;--accent:#0f766e;--accent-soft:#ccfbf1;--accent-ink:#115e59;--pass-bg:#dcfce7;--pass-ink:#166534;--warn-bg:#fef3c7;--warn-ink:#92400e;--focus:#0d9488}
      @media (prefers-color-scheme:dark){:root{--bg:#0b1120;--surface:#111827;--ink:#f1f5f9;--muted:#94a3b8;--border:#334155;--accent:#2dd4bf;--accent-soft:#134e4a;--accent-ink:#99f6e4;--pass-bg:#14532d;--pass-ink:#bbf7d0;--warn-bg:#451a03;--warn-ink:#fde68a;--focus:#2dd4bf}}
      *{box-sizing:border-box}
      body{margin:0;background:var(--bg);color:var(--ink);font:400 1rem/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-rendering:optimizeLegibility}
      ::selection{background:var(--accent-soft);color:var(--accent-ink)}
      .skip-link{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
      .skip-link:focus{position:fixed;left:1rem;top:1rem;width:auto;height:auto;padding:.55rem .9rem;background:var(--surface);color:var(--ink);border:2px solid var(--focus);border-radius:8px;z-index:100;font-weight:600;text-decoration:none}
      a{color:var(--accent);text-underline-offset:3px}
      a:hover{opacity:.85}
      a:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
      .wrap{max-width:58rem;margin:0 auto;padding:1.25rem 1.25rem 3.5rem}
      .site-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem 1.5rem;padding-bottom:1.25rem;margin-bottom:2rem;border-bottom:1px solid var(--border)}
      .brand{font-weight:700;font-size:1.05rem;letter-spacing:-.01em;color:var(--ink);text-decoration:none}
      .nav{display:flex;flex-wrap:wrap;gap:1rem;font-size:.92rem}
      .nav a{color:var(--muted);text-decoration:none;font-weight:500}
      .nav a:hover{color:var(--ink);text-decoration:underline}
      .label{display:inline-block;padding:.25rem .65rem;border-radius:999px;border:1px solid var(--border);background:var(--surface);font-size:.78rem;font-weight:600;letter-spacing:.04em;color:var(--muted);margin:0 0 .75rem}
      h1,h2,h3{line-height:1.22;letter-spacing:-.02em;text-wrap:balance;scroll-margin-top:1.5rem}
      h1{font-size:clamp(1.7rem,3.4vw,2.3rem);margin:0 0 .75rem}
      h2{font-size:1.3rem;margin:0 0 .75rem}
      h3{font-size:1.02rem;margin:0 0 .35rem;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
      p{margin:0 0 1rem;max-width:68ch}
      .notice{padding:.95rem 1.1rem;border:1px solid var(--border);border-radius:12px;background:var(--warn-bg);color:var(--warn-ink);margin:1rem 0 1.75rem;max-width:68ch}
      .summary{padding:1.25rem;border:1px solid var(--border);border-radius:14px;background:var(--surface);margin-bottom:2.25rem}
      .status-pill{display:inline-block;padding:.2rem .6rem;border-radius:999px;background:var(--pass-bg);color:var(--pass-ink);font-size:.85rem;font-weight:700;vertical-align:middle;margin-left:.35rem}
      dl.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr));gap:.75rem;margin:1.25rem 0;font-variant-numeric:tabular-nums}
      .metric{padding:.85rem;border:1px solid var(--border);border-radius:10px;background:var(--bg)}
      .metric dt{font-size:.85rem;font-weight:600;color:var(--muted);margin-bottom:.25rem}
      .metric dd{margin:0;font-size:.95rem}
      .finding{padding:.95rem 1rem;border:1px solid var(--border);border-radius:10px;background:var(--bg);margin-bottom:.75rem}
      .finding p:last-child{margin-bottom:0}
      .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:1rem;margin:1rem 0 2.25rem}
      figure{margin:0;padding:.85rem;border:1px solid var(--border);border-radius:12px;background:var(--surface);display:flex;flex-direction:column;gap:.65rem}
      figure img{width:100%;height:12rem;object-fit:cover;object-position:top center;border-radius:8px;border:1px solid var(--border);display:block}
      figcaption{font-size:.92rem;font-variant-numeric:tabular-nums}
      footer{margin-top:2.5rem;padding-top:1.25rem;border-top:1px solid var(--border);color:var(--muted);font-size:.94rem}
    </style>
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to main content</a>
    <div class="wrap">
      <header class="site-header">
        <a class="brand" href="/agents">ViewportWitness</a>
        <nav class="nav" aria-label="Primary">
          <a href="/agents">Overview</a>
          <a href="/quickstart">Quickstart</a>
          <a href="/samples/release-demo/">Before/After Demo</a>
          <a href="report.json">JSON Report</a>
        </nav>
      </header>
      <main id="main">
        <p class="label">SAVED DEMONSTRATION · NO PAYMENT</p>
        <h1>See what a deployment check returns</h1>
        <p>Actual browser evidence from <a href="https://example.com">Example Domain</a>, generated locally in test mode on ${escape(report.createdAt)}.</p>
        <p class="notice">This is a static example, not a fresh production check or customer result. No wallet or payment was used. The original test job has an expiry date; these demonstration files remain available independently.</p>
        <section class="summary" aria-labelledby="summary-heading">
          <h2 id="summary-heading">Observed result: <span class="status-pill">${escape(report.status)}</span></h2>
          <p>${escape(report.diagnosis.overview)}</p>
          <p>PASS means the required blocking checks passed; it does not mean there are no findings. This report records ${escape(report.verdict.blockingIssues)} blocking issues and ${escape(report.verdict.warnings)} warnings. Review the evidence before sign-off.</p>
          <dl class="metrics">
            <div class="metric"><dt>Accessibility violations across viewports</dt><dd>${escape(report.summary.totalViolations)} observations; the same rule can appear in multiple views.</dd></div>
            <div class="metric"><dt>Browser errors</dt><dd>${escape(report.summary.totalErrors)}</dd></div>
            <div class="metric"><dt>Evidence limits</dt><dd>One public page at one point in time. Automated checks do not replace manual review or authorize deployment.</dd></div>
          </dl>
          ${report.diagnosis.findings.map((finding) => `<div class="finding"><h3>${escape(finding.code)}</h3><p>${escape(finding.diagnosis)}</p><p><strong>Suggested action:</strong> ${escape(finding.fix)}</p></div>`).join('')}
          <p><a href="report.json">Download the complete JSON report</a> · <a href="provenance.json">Generation details</a></p>
        </section>
        <h2>Three real screenshots</h2>
        <div class="grid">${['phonePortrait', 'phoneLandscape', 'desktop']
          .map((viewport) => {
            const view = report.viewports[viewport]
            const [w, h] = dimensions[viewport]
            return `<figure><img src="${viewport}.png" alt="Example Domain rendered at ${w} by ${h} ${escape(viewport)} viewport" width="${w}" height="${h}" loading="lazy" /><figcaption><strong>${escape(viewport)}</strong><br />${view.dimensions.width} × ${view.dimensions.height} viewport · ${escape(view.loadStatus)} load</figcaption><a href="${viewport}.png">Open full ${escape(viewport)} screenshot</a></figure>`
          })
          .join('')}</div>
      </main>
      <footer>
        <p>Check your own deployed public HTTPS page from $0.08 USDC. <a href="https://github.com/Baffles78/viewport-witness/blob/main/docs/QUICKSTART.md">Start with a no-payment budget preview</a>.</p>
        <p>Regular API reports expire after seven days. This saved sample is not a live report ID.</p>
      </footer>
    </div>
  </body>
</html>
`,
  )
  files.set(
    'provenance.json',
    JSON.stringify(
      {
        sample: true,
        generatedAt: new Date().toISOString(),
        target: 'https://example.com',
        paymentMode: 'test',
        paymentSettled: false,
        method: 'Local isolated ViewportWitness API and browser worker; public Example Domain.',
        exportChanges:
          'Viewport screenshotUrl fields point to durable sample copies; test job timestamps and measured evidence are preserved.',
        retention: 'Static demonstration; original test job expiry does not remove these copies.',
        limitation:
          'One page at one point in time; not customer evidence or a live health guarantee.',
      },
      null,
      2,
    ) + '\n',
  )
  const output = path.join(root, 'samples/example')
  await fs.mkdir(output, { recursive: true })
  for (const [name, content] of files) await fs.writeFile(path.join(output, name), content)
  console.log(`Sample generated (${report.status}); no payment. Scratch recovery: ${scratch}`)
} finally {
  await runner.stop()
  if (server) await new Promise((resolve) => server.close(resolve))
  store.close()
}
