import type { PassiveOmission } from '../report-coverage.js'
import type { LaunchRefund } from './refunds.js'
import { randomUUID } from 'node:crypto'
import type { LaunchOrder, LaunchScan } from './orders.js'
import { plans } from './orders.js'
import type { LaunchEvidence } from './runtime.js'
import type { passiveCheck } from './passive.js'
import { ownershipName } from './ownership.js'

const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char] ?? char)

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex"><title>${title} · Viewport Witness</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:#e7eae8;color:#15191c;font:1rem/1.5 system-ui,sans-serif}
  header,main{max-width:68rem;margin:auto;padding:1.25rem}header{display:flex;justify-content:space-between;
  gap:1rem;border-bottom:1px solid #6b757b}a{color:#005987}h1{font-size:clamp(2rem,6vw,4rem);
  line-height:1.05;margin:.35em 0;letter-spacing:-.04em}h2{margin:.1em 0 .65em}p{max-width:68ch}
  main{padding-block:2.5rem 4rem}.panel{padding:clamp(1rem,4vw,2rem);background:#fff;
  border:1px solid #6b757b;margin-block:1.5rem}.offer-list,.shots{display:grid;
  grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:1rem}
  .offer,.shot{border:1px solid #6b757b;padding:1rem;min-width:0}figure{margin:0}
  img{display:block;width:100%;max-height:19rem;object-fit:contain;object-position:center top}
  figcaption{margin-top:.75rem}label{display:block;font-weight:650}input,button,textarea{font:inherit}
  input,textarea{width:100%;padding:.65rem;margin:.4rem 0;border:1px solid #6b757b;border-radius:.25rem}
  button{min-height:44px;background:#15191c;color:#fff;border:2px solid #15191c;padding:.5rem 1rem;
  border-radius:.3rem;cursor:pointer}.quiet{color:#41494d}.score{font:700 2.5rem ui-monospace,monospace}
  .price{font:700 1.7rem ui-monospace,monospace}.measure{font-family:ui-monospace,monospace}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#e7eae8;padding:.6rem}
  :focus-visible{outline:3px solid #005987;outline-offset:3px}
  </style></head><body><header><a href="/launch-check">Viewport Witness</a>
  <a href="/launch-check/terms">Scan terms</a></header><main>${body}</main></body></html>`
}

const urlField = (value = ''): string => `<label for="url">Public HTTPS page</label>
<input type="url" id="url" name="url" maxlength="2048" placeholder="https://your-app.com"
 value="${escape(value)}" required autocomplete="url">`

export type LaunchOffer = { available: number; soldOut: boolean } | 'closed' | 'preview'

function paidOffer(url: URL | undefined, offer: LaunchOffer, joined: boolean): string {
  if (offer === 'closed') return '<p>Card checkout is closed. For a separate pay-per-check option, <a href="/quickstart">preview x402 prices for free</a>.</p>'
  if (typeof offer === 'object' && offer.available === 0) {
    return `<h3>${offer.soldOut ? 'Sold out' : 'All remaining checks are reserved'}</h3>
    ${joined ? '<p role="status">You’re on the list.</p>' : `<form method="post" action="/launch-check/waitlist">
      <label for="waitlist-email">Email address</label>
      <input type="email" id="waitlist-email" name="email" autocomplete="email" maxlength="254" required>
      <p>Use my email to let me know if more checks open.</p>
      <button type="submit">Join the list</button></form>`}`
  }
  const packAvailable = offer === 'preview' || offer.available >= 3
  return `<form method="post" action="/launch-check/orders">
    ${urlField(url?.href).replaceAll('id="url"', 'id="order-url"').replaceAll('for="url"', 'for="order-url"')}
    <div class="offer-list">
    <div class="offer"><h3>Single report</h3><p class="price">$19</p>
    <button name="plan" value="single">Verify site for one scan</button></div>
    <div class="offer"><h3>Three scans</h3><p class="price">$39</p>
    ${packAvailable ? '<button name="plan" value="pack">Verify site for three scans</button>'
      : '<p>Fewer than three checks are available.</p>'}</div></div>
    </form>`
}

export function launchHome(
  result?: Awaited<ReturnType<typeof passiveCheck>>, url?: URL, error?: string,
  offer: LaunchOffer = 'preview', joined = false,
): string {
  const score = result && url ? `<section class="panel"><h2>Free quick score</h2>
  <p class="quiet">${escape(url.hostname)}</p><p class="score">${result.score}<small> / 100</small></p>
  <p>${result.issues.length} header and cookie checks to review.</p>
  <p class="quiet">This score covers the public page response. The owner report adds browser and bundle checks.</p></section>` : ''
  return layout('Launch Check', `<h1>Check your app before you launch</h1>
  <p>Get a free quick score for the headers and cookies on one public page.</p>
  <section class="panel"><form method="post" action="/launch-check/free">
  ${urlField(url?.href)}<button type="submit">Run free check</button></form>
  ${error ? `<p role="alert">${escape(error)}</p>` : ''}</section>${score}
  <section class="panel"><h2>Full owner report</h2>
  <p>See your page at three widths, including 375px. Get accessibility findings, release checks,
  redacted bundle findings and prompts you can paste into your coding tool. The browser skips third-party embeds, live connections and requests that could change data.</p>
  ${paidOffer(url, offer, joined)}</section>`)
}

export function launchOrderPage(
  order: LaunchOrder, scans: LaunchScan[], billing: { live: boolean; checkout: boolean },
  message?: string, refund?: LaunchRefund | null,
): string {
  const url = '/launch-check/orders/' + order.id
  const plan = plans[order.plan]
  const remaining = plan.scans - scans.filter(({ state }) => state !== 'failed').length
  const records = scans.map((scan) => scan.state === 'complete'
    ? scan.evidence ? `<li><a href="${url}/reports/${scan.id}">View report</a></li>` : '<li>Report expired</li>'
    : scan.state === 'failed' ? `<li>Scan incomplete. Its credit was returned. ${escape(scan.evidence ?? '')}</li>` : '<li>Scan in progress</li>').join('')
  let body: string
  if (refund) {
    const status = refund.status === 'succeeded'
      ? 'Your unused credits were refunded.'
      : refund.status === 'needs_review' ? 'Your refund needs follow-up.' : 'Your refund is being processed.'
    body = `<h2>Refund</h2><p>${status}</p>${order.state === 'paid' && records ? `<ul>${records}</ul>` : ''}`
  } else if (order.state === 'revoked') body = '<p>Payment was reversed. This order is closed.</p>'
  else if (order.state === 'expired') body = '<p>Checkout is closed for this order. <a href="/launch-check">Start a new order</a>.</p>'
  else if (order.state === 'pending') {
    body = `<h2>Prove site control</h2>
      <p>Add the following DNS TXT record. Keep it published until you’ve used your scans.</p>
      <dl><dt>Record name</dt><dd><pre>${escape(ownershipName(order.url))}</pre></dd>
      <dt>Value</dt><dd><pre>${escape(order.challenge)}</pre></dd></dl>
      ${billing.checkout ? `<form method="post" action="${url}/checkout">
      <button type="submit">Verify and go to ${billing.live ? 'checkout' : 'test checkout'}</button></form>
      ${order.checkout ? '<p>After checkout, refresh this page to see your scans.</p>' : ''}` : '<p>Card checkout is unavailable.</p>'}`
  } else body = `<h2>Your scans</h2><p>${remaining} available out of ${plan.scans}.</p>
    ${records ? `<ul>${records}</ul>` : ''}
    ${remaining > 0 && !scans.some(({ state }) => state === 'queued')
      ? `<form method="post" action="${url}/scans"><input type="hidden" name="key" value="${randomUUID()}">
      <button type="submit">Run ${scans.length ? 'another' : 'full'} scan</button></form>` : ''}
    ${scans.some(({ state }) => state === 'queued') ? `<p><a href="${url}">Refresh status</a></p>` : ''}
    ${remaining > 0 && !scans.some(({ state }) => state === 'queued') ? `<form method="post" action="${url}/refund">
    <p>Download any completed reports before closing this order. Refunding unused scans closes its report links.</p>
    <button type="submit">Refund unused scans</button></form>` : ''}`
  return layout('Your launch check', `<h1>Your launch check</h1><p>${escape(new URL(order.url).hostname)}</p>
    ${billing.live ? '' : '<p>Test mode. No funds are collected.</p>'}
    ${message ? `<p role="alert">${escape(message)}</p>` : ''}<section class="panel">${body}</section>`)
}

const omissionLabel: Record<PassiveOmission, string> = {
  non_get_request: 'Background requests that could change data',
  third_party_frame: 'Third-party embedded pages',
  websocket: 'Live connections',
}

export function launchReportPage(order: LaunchOrder, attempt: LaunchScan, report: LaunchEvidence, live: boolean): string {
  const url = '/launch-check/orders/' + order.id
  const images = report.viewports.map((item) => `<figure class="shot">
    <img src="${url}/reports/${attempt.id}/screenshots/${item.name}" alt="Page at ${item.width} by ${item.height}">
    <figcaption><strong class="measure">${item.width} × ${item.height}</strong><br>
    ${item.axe.length} accessibility rules flagged<br>${item.overflow ? 'Horizontal overflow found' : 'No horizontal overflow observed'}
    ${item.axe.length ? `<ul>${item.axe.map(({ id, description }) => `<li>${escape(id)} · ${escape(description)}</li>`).join('')}</ul>` : ''}
    ${item.omissions && Object.keys(item.omissions).length ? `<p>Skipped in this passive check</p><ul>
    ${Object.entries(item.omissions).map(([reason, count]) => `<li>${escape(omissionLabel[reason as PassiveOmission] ?? 'Other content')}: ${count}</li>`).join('')}</ul>` : ''}
    </figcaption></figure>`).join('')
  const issues = report.security.issues.map(({ remediation }) => `<li>${escape(remediation)}</li>`).join('')
  const warnings = report.bundle.signals.map((label) => `<li>Possible ${escape(label)} in a client script</li>`).join('')
  const fixes = [
    ...report.security.issues.map(({ remediation }) => remediation),
    ...report.bundle.signals.map((label) => `Review client build inputs for a possible ${label}. Move it server-side and rotate it if confirmed.`),
    ...report.viewports.flatMap(({ width, height, overflow, axe }) => [
      ...(overflow ? [`Find the container causing horizontal overflow at ${width} × ${height}.`] : []),
      ...axe.map(({ id, description }) => `Fix the axe ${id} finding at ${width} × ${height}. ${description}`),
    ]),
  ]
  return layout('Full launch report', `<p><a href="${url}">Back to your scans</a></p>
    <h1>Full launch report</h1><p>${escape(new URL(order.url).hostname)}${live ? '' : ' · Test mode'}</p>
    <section class="panel"><h2>Three browser views</h2><div class="shots">${images}</div></section>
    <section class="panel"><h2>Release and bundle findings</h2>${issues ? `<ul>${issues}</ul>` : '<p>No release gate findings observed.</p>'}
    <p>${report.bundle.scanned} script elements read. ${report.bundle.skipped} skipped or unavailable.</p>
    ${warnings ? `<ul>${warnings}</ul>` : '<p>No matching secret patterns in the scripts read.</p>'}</section>
    ${fixes.length ? `<section class="panel"><h2>Fix prompt</h2><label for="fix">Copy into your coding tool</label>
    <textarea id="fix" rows="8" readonly>${escape('Review these flags in my application and make targeted fixes. Verify each change locally.\n\n' + fixes.join('\n'))}</textarea></section>` : ''}`)
}

export function launchTerms(): string {
  return layout('Scan terms', `<h1>Scan terms</h1><p>Launch Check is a passive pre-launch check of one public HTTPS page.
  The free result covers response headers and cookies. The full report requires proof of site control. It covers the
  browser and bundle checks listed in the report. Use the findings alongside your own release checks.</p>
  <p>Live Checkout charges $19 for one scan or $39 for three. In test mode no money moves.
  A full scan that cannot complete returns its credit so you can try again.</p>
  <p>After any running scan finishes, you can request a refund for unused scans. The refund is $19 for an
  unused single scan or $13 per unused scan in the three-scan pack. Download completed reports before requesting
  a refund because the refund closes those report links.</p>
  <p>Reports are available for seven days by default. Keep the order cookie and use the same browser
  to access your order and reports.</p>
  <p>Joining the pilot waitlist gives us permission to contact you about future availability. We keep your
  email for up to 90 days. See our <a href="/privacy">privacy policy</a>.</p>`)
}
