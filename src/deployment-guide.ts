import { CLIENT_PREVIEW_COMMAND } from './client-distribution.js'
import { quickstartRunHash } from './quickstart-attribution.js'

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
      'No cookies, third-party assets, raw referrer URLs or IPs in the measurement store. Issued setup IDs are hashed; allowlisted directory labels are optional and unverified. Guide/events retain up to 30 days; a matched purchase ledger retains the hash and existing pseudonymous payer label up to 90 days. Use /quickstart?tracking=off before requesting a guide to avoid issuing an ID; set VW_DISABLE_USAGE_TRACKING=1 locally to stop sending it. Direct API use does not require tracking. Aggregate request counts still apply when optional linkage is disabled.',
  }
}

export function deploymentGuideHtml(guide: ReturnType<typeof deploymentGuide>): string {
  // Only server constants and a validated UUID are interpolated; no target or referrer text.
  const escape = (s: string) =>
    s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Check, fix and compare | ViewportWitness</title></head><body>
<main><h1>Check your deployment. Fix what matters. Compare the next version.</h1>
<p>Three-viewport browser evidence and a prioritized fix list. Standard check: $0.08 USDC. A later comparison: $0.12 USDC, purchased separately.</p>
<p><a href="${guide.sample}">See the free synthetic before/after sample</a></p>
<h2>Start with an unpaid preview</h2>
<p><a href="${guide.clientRelease}">Download client 0.4.0 and checksums</a></p>
<ol>${guide.steps.map((s) => `<li><p>${escape(s)}</p></li>`).join('')}</ol>
<p><code>${escape(guide.previewCommand)}</code></p>
<p>This command does not sign or pay. Use the <a href="${guide.fullGuide}">full setup and payment guide on GitHub</a> for execution and recovery.</p>
<h2>Optional measurement</h2><p>${escape(guide.privacy)}</p>
<p><a href="/quickstart?tracking=off">Open a guide without an anonymous setup ID</a></p>
</main><footer><p><a href="/openapi.json">HTTP API</a></p><p><a href="/privacy">Privacy policy</a></p></footer></body></html>`
}
