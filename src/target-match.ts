import { isIP } from 'node:net'

export type TargetMismatchReason =
  | 'http_error'
  | 'cross_site_redirect'
  | 'unexpected_redirect'
  | 'challenge_page'

export interface TargetMismatch {
  reason: TargetMismatchReason
  httpStatus?: number | null
  detail: string
}

// Common multi-label public suffixes and shared PaaS hosting domains where
// different subdomains belong to different tenants/sites.
const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'net.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.mx', 'org.mx', 'gob.mx',
  'co.in', 'net.in', 'org.in', 'gov.in',
  'co.za', 'org.za', 'co.kr', 'or.kr',
  'com.sg', 'com.hk', 'com.tw', 'com.cn', 'co.id', 'com.tr',
  'com.ar', 'com.co', 'com.pl', 'com.ua', 'com.vn', 'com.my',
  'com.ph', 'co.il', 'co.th', 'com.es', 'com.fr', 'com.de',
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev',
  'workers.dev', 'web.app', 'firebaseapp.com', 'herokuapp.com',
  'onrender.com', 'fly.dev', 'railway.app', 'cloudfront.net',
  'amazonaws.com', 'azurewebsites.net', 'appspot.com', 'blogspot.com',
  'wordpress.com', 'wixsite.com', 'squarespace.com', 'myshopify.com',
  'replit.app', 'supabase.co', 'ts.net',
])

const GATE_SUBDOMAIN = /^(?:login|signin|sign-in|auth|oauth|sso|accounts|id|challenge)\./i

const AUTH_OR_ERROR_SEGMENTS = new Set([
  'login', 'signin', 'sign-in', 'log-in', 'auth', 'oauth', 'sso', 'authorize',
  'challenge', '401', '403', '404', '500', '502', '503', 'error', 'not-found',
  'notfound', 'maintenance', 'unavailable', 'blocked', 'suspended', 'access-denied',
])

const CHALLENGE_TITLES = new Set([
  'just a moment...',
  'attention required! | cloudflare',
  'checking your browser...',
  'vercel security checkpoint',
  'ddos-guard',
])

export function siteKey(rawHostname: string): string {
  const host = rawHostname.toLowerCase().replace(/\.$/, '')
  const bare = host.replace(/^\[|\]$/g, '')
  if (!bare || isIP(bare)) return host
  const parts = host.split('.').filter(Boolean)
  if (parts.length < 2) return host
  const withoutWww = parts[0] === 'www' && parts.length >= 3 ? parts.slice(1) : parts
  if (withoutWww.length <= 2) return withoutWww.join('.')
  const lastTwo = withoutWww.slice(-2).join('.')
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return withoutWww.slice(-3).join('.')
  return lastTwo
}

function normalizePath(pathname: string): string {
  const collapsed = pathname.toLowerCase().replace(/\/{2,}/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : '/'
}

function isAuthOrErrorPath(pathname: string): boolean {
  const normalized = normalizePath(pathname)
  if (normalized.startsWith('/cdn-cgi/challenge-platform') || normalized.startsWith('/cdn-cgi/l/chk_')) {
    return true
  }
  const segments = normalized.split('/').filter(Boolean)
  return segments.some((segment) => AUTH_OR_ERROR_SEGMENTS.has(segment))
}

function isRootPath(pathname: string): boolean {
  const normalized = normalizePath(pathname)
  if (normalized === '/' || normalized === '/index.html' || normalized === '/index.htm') return true
  const withoutLocale = normalized.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/|$)/, '') || '/'
  return withoutLocale === '/' || withoutLocale === '/index.html' || withoutLocale === '/index.htm'
}

export function classifyNavigationRedirect(
  requestedUrl: string,
  finalUrl: string,
): TargetMismatch | null {
  let req: URL
  let fin: URL
  try {
    req = new URL(requestedUrl)
    fin = new URL(finalUrl)
  } catch {
    return {
      reason: 'unexpected_redirect',
      detail: 'Navigation did not land on a valid public HTTPS page.',
    }
  }
  if (fin.protocol !== 'https:') {
    return {
      reason: 'unexpected_redirect',
      detail: 'Navigation did not land on an HTTPS page.',
    }
  }
  if (siteKey(req.hostname) !== siteKey(fin.hostname)) {
    return {
      reason: 'cross_site_redirect',
      detail: 'Target redirected to a different site than requested.',
    }
  }
  if (GATE_SUBDOMAIN.test(fin.hostname) && !GATE_SUBDOMAIN.test(req.hostname)) {
    return {
      reason: 'unexpected_redirect',
      detail: 'Target redirected to a login, challenge, or account subdomain instead of the requested page.',
    }
  }
  if (isAuthOrErrorPath(fin.pathname) && !isAuthOrErrorPath(req.pathname)) {
    return {
      reason: 'unexpected_redirect',
      detail: 'Target redirected to a login, challenge, or error page instead of the requested page.',
    }
  }
  if (!isRootPath(req.pathname) && isRootPath(fin.pathname)) {
    return {
      reason: 'unexpected_redirect',
      detail: 'Target redirected from the requested path to the site root.',
    }
  }
  return null
}

export function detectChallengePage(input: {
  title: string
  hasChallengeMarker: boolean
  finalUrl: string
}): TargetMismatch | null {
  const title = input.title.trim().toLowerCase()
  const lowerUrl = input.finalUrl.toLowerCase()
  if (
    input.hasChallengeMarker ||
    CHALLENGE_TITLES.has(title) ||
    lowerUrl.includes('/cdn-cgi/challenge-platform') ||
    lowerUrl.includes('__cf_chl_')
  ) {
    return {
      reason: 'challenge_page',
      detail: 'Target returned a bot-protection or security challenge page instead of the requested page.',
    }
  }
  return null
}

export function classifyTargetMismatch(input: {
  requestedUrl: string
  finalUrl: string
  httpStatus: number | null
  title: string
  hasChallengeMarker: boolean
}): TargetMismatch | null {
  const redirectMismatch = classifyNavigationRedirect(input.requestedUrl, input.finalUrl)
  if (redirectMismatch) {
    return input.httpStatus !== null
      ? { ...redirectMismatch, httpStatus: input.httpStatus }
      : redirectMismatch
  }
  if (input.httpStatus !== null && (input.httpStatus < 200 || input.httpStatus >= 300)) {
    return {
      reason: 'http_error',
      httpStatus: input.httpStatus,
      detail: `Main document returned HTTP ${input.httpStatus}; the target page was refused or unavailable.`,
    }
  }
  const challenge = detectChallengePage(input)
  if (challenge) {
    return input.httpStatus !== null
      ? { ...challenge, httpStatus: input.httpStatus }
      : challenge
  }
  return null
}

export function hasTargetMismatch(
  result: { targetMismatch?: TargetMismatch } | undefined,
): boolean {
  return Boolean(result?.targetMismatch)
}
