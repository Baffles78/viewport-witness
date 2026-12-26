// Google Analytics 4 tag for the public human HTML pages only (/agents, /quickstart and the
// fixed samples). Never use it on API, JSON, text, Markdown, MCP, x402 or report responses.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Request, Response } from 'express'
import { GA4_MEASUREMENT_ID, PUBLIC_BASE_URL } from './public.js'

const ID_PATTERN = /^G-[A-Z0-9]{4,16}$/

// Fixed inline bootstrap. The ID comes from the data attribute, so this text and its CSP hash
// never change. Ads storage is denied everywhere; analytics storage is denied by default in the
// EEA, UK, Switzerland and their outlying regions, with Global Privacy Control, and with the
// first-party ?tracking opt-out.
// Same-site referrers are reduced to the origin, so internal paths never reach Google.
// page_location and page_referrer drop query strings and fragments, so ?tracking=off, tokens
// or emails in URLs are never sent.
// Studio visits are marked traffic_type=internal (GA4's "Internal Traffic" data filter): any
// automated browser (navigator.webdriver), or a browser that opened a page with
// ?apex_internal=1, which sets localStorage apex_internal=1 until ?apex_internal=0 removes it.
// The set must come before gtag('js'): set later, gtag.js leaves tt off the automatic page_view.
export const GA4_INLINE_SCRIPT =
  'window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}' +
  "gtag('consent','default',{analytics_storage:'granted',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});" +
  "gtag('consent','default',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied',region:['AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE','IT','LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE','IS','LI','NO','GB','CH','RE','GP','MQ','GF','YT','MF','AX','GI','JE','GG','IM']});" +
  "if(navigator.globalPrivacyControl||new URLSearchParams(location.search).has('tracking')){gtag('consent','update',{analytics_storage:'denied'});}" +
  "gtag('set','ads_data_redaction',true);" +
  'var _i=navigator.webdriver===true;' +
  "try{var _a=new URLSearchParams(location.search).get('apex_internal');if(_a==='1')localStorage.setItem('apex_internal','1');if(_a==='0')localStorage.removeItem('apex_internal');_i=_i||localStorage.getItem('apex_internal')==='1';}catch(e){}" +
  "if(_i){gtag('set',{traffic_type:'internal'});}" +
  "gtag('js',new Date());" +
  'var _r=document.referrer.split(/[?#]/)[0];' +
  "if(_r.indexOf(location.origin+'/')===0||_r===location.origin){_r=location.origin+'/';}" +
  "gtag('config',document.currentScript.dataset.ga4Id,{allow_google_signals:false,allow_ad_personalization_signals:false,page_location:location.origin+location.pathname,page_referrer:_r});"

// Must match the script-src hash in deploy/nginx/qa.honeygate.app.conf.
export const GA4_INLINE_SCRIPT_HASH = `'sha256-${createHash('sha256').update(GA4_INLINE_SCRIPT).digest('base64')}'`

export function validGa4Id(id: string = GA4_MEASUREMENT_ID): string | undefined {
  return ID_PATTERN.test(id) ? id : undefined
}

export function ga4Tag(id: string = GA4_MEASUREMENT_ID): string {
  const valid = validGa4Id(id)
  if (!valid) return ''
  return (
    `<script data-ga4-id="${valid}">${GA4_INLINE_SCRIPT}</script>\n` +
    `<script async src="https://www.googletagmanager.com/gtag/js?id=${valid}"></script>\n`
  )
}

export function withGa4(html: string, id: string = GA4_MEASUREMENT_ID): string {
  const tag = ga4Tag(id)
  const end = html.lastIndexOf('</body>')
  return tag && end >= 0 ? html.slice(0, end) + tag + html.slice(end) : html
}

// The first-party ?tracking opt-out (any value, as /quickstart uses it) serves the page with
// no Google Analytics tag at all, so nothing is sent to Google for that page view.
export function ga4OptedOut(req: Pick<Request, 'query'>): boolean {
  return req.query.tracking !== undefined
}

// The tag reports to the live property, so it only runs on the live host. Local, Docker and
// self-hosted copies get no tag and no Google CSP sources. This reads the raw Host header
// (nginx forwards the original $host), not req.hostname: the app trusts loopback proxies
// (src/api/trust-proxy.ts), so req.hostname would honour a client-supplied X-Forwarded-Host.
const GA4_HOST = new URL(PUBLIC_BASE_URL).hostname

export function requestHost(req: Pick<Request, 'get'>): string {
  return (req.get('host') ?? '').trim().toLowerCase().replace(/:\d+$/, '')
}

export function ga4Allowed(req: Pick<Request, 'query' | 'get'>): boolean {
  return requestHost(req) === GA4_HOST && !ga4OptedOut(req)
}

// Serve a fixed public HTML file unchanged, or with the tag before </body> when the ID is set,
// the request is for the live host and the visitor has not used the ?tracking opt-out.
// An optional transform rewrites the page text first (the /agents headline experiment).
export function sendPublicHtml(
  req: Pick<Request, 'query' | 'get'>,
  res: Response,
  file: string,
  id: string = GA4_MEASUREMENT_ID,
  transform?: (html: string) => string,
): void {
  const tagged = Boolean(validGa4Id(id)) && ga4Allowed(req)
  if (!tagged && !transform) return res.sendFile(file)
  let html: string
  try {
    html = readFileSync(file, 'utf8')
  } catch {
    // Match res.sendFile: a missing page is a 404, not a server error.
    res.status(404).type('text/plain').send('Not Found')
    return
  }
  if (transform) html = transform(html)
  res.type('html').send(tagged ? withGa4(html, id) : html)
}
