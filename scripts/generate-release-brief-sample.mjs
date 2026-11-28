/** Real local synthetic browser captures; no wallets, signing, payment or production API calls. */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { installDemoFixtureTransport } from './lib/demo-fixture-transport.mjs'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.resolve(process.argv[2] ?? path.join(root, 'samples/release-brief'))
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vw-brief-sample-'))
Object.assign(process.env, {
  NODE_ENV: 'test',
  PAYMENT_MODE: 'test',
  ENABLE_MAINNET_PAYMENTS: 'false',
  ENABLE_SOLANA_PAYMENTS: 'false',
  DATA_DIR: scratch,
  DB_PATH: path.join(scratch, 'sample.db'),
  SCREENSHOTS_DIR: path.join(scratch, 'screenshots'),
})
for (const key of [
  'CDP_API_KEY_ID',
  'CDP_API_KEY_SECRET',
  'CUSTOMER_HASH_SECRET',
  'FACILITATOR_URL',
])
  delete process.env[key]
const { JobStore } = await import('../dist/db.js')
const { WorkerRunner } = await import('../dist/worker/runner.js')
const { growthContext } = await import('../dist/growth.js')
const { buildReleaseCheck } = await import('../dist/release-brief.js')
const store = new JobStore(process.env.DB_PATH)
store.init()
const runner = new WorkerRunner(store, process.env.SCREENSHOTS_DIR, 45000, 'test')
const reports = {}
let fixture = 'broken'
try {
  await runner.start()
  installDemoFixtureTransport(runner.browser, () =>
    fs.readFile(path.join(root, `examples/release-demo/${fixture}.html`), 'utf8'),
  )
  for (const version of ['broken', 'fixed']) {
    fixture = version
    const id = randomUUID()
    growthContext.run({ source: 'test-client', mode: 'test' }, () =>
      store.createJob({
        id,
        url: 'https://example.com',
        idempotencyKey: null,
        expiresAt: Date.now() + 7 * 86400000,
      }),
    )
    await runner.enqueue(id)
    const until = Date.now() + 65000
    while (Date.now() < until && !['complete', 'failed'].includes(store.getJob(id).status))
      await new Promise((r) => setTimeout(r, 200))
    const job = store.getJob(id)
    if (job.status !== 'complete' || !job.reportPath)
      throw Error('Synthetic sample did not complete')
    const report = JSON.parse(await fs.readFile(job.reportPath, 'utf8'))
    reports[version] = report
    if (
      !['phonePortrait', 'phoneLandscape', 'desktop'].every(
        (v) =>
          report.viewports[v]?.loadStatus === 'success' && report.viewports[v].screenshotSha256,
      )
    )
      throw Error('Incomplete sample screenshots')
    const folder = path.join(output, version)
    await fs.mkdir(folder, { recursive: true })
    for (const viewport of ['phonePortrait', 'phoneLandscape', 'desktop']) {
      const image = store.getScreenshot(id, viewport)
      if (!image) throw Error('Sample image missing')
      await fs.copyFile(image.path, path.join(folder, viewport + '.png'))
      report.viewports[viewport].screenshotUrl = `/samples/release-brief/${version}/${viewport}.png`
      const annotation = report.viewports[viewport].annotations
      if (annotation) {
        await fs.copyFile(
          path.join(path.dirname(job.reportPath), `annotations-${viewport}.png`),
          path.join(folder, `annotations-${viewport}.png`),
        )
        annotation.url = `/samples/release-brief/${version}/annotations-${viewport}.png`
      }
    }
    report.demonstration = {
      synthetic: true,
      responseIntercepted: true,
      paymentSettled: false,
      fixture: `examples/release-demo/${version}.html`,
    }
    await fs.writeFile(path.join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  }
  const at = new Date().toISOString()
  const before = buildReleaseCheck(reports.broken, at),
    after = buildReleaseCheck(reports.fixed, at, reports.broken)
  for (const [version, brief] of [
    ['broken', before],
    ['fixed', after],
  ])
    for (const action of brief.actions)
      for (const evidence of action.evidence) {
        evidence.screenshot = `/samples/release-brief/${version}/${evidence.viewport}.png`
        evidence.annotatedScreenshot = reports[version].viewports[evidence.viewport].annotations
          ?.boxes.length
          ? `/samples/release-brief/${version}/annotations-${evidence.viewport}.png`
          : null
      }
  if (
    before.decision !== 'failed' ||
    after.decision !== 'no_blockers_observed' ||
    !after.repairReview?.resolved.length
  )
    throw Error('Unexpected synthetic before/after results')
  const sample = {
    schema: 'viewport-witness-release-brief-sample/v1',
    synthetic: true,
    liveAssessment: false,
    evaluatedAt: at,
    onChainPayments: 0,
    walletsCreated: 0,
    signaturesCreated: 0,
    productionCalls: 0,
    notice:
      'Saved demonstration of synthetic local HTML at the recorded time. Not customer evidence, not current health, and not an actual scan of Example Domain. Normal public-target validation ran before the response was substituted.',
    before,
    after,
  }
  await fs.writeFile(path.join(output, 'preview.json'), JSON.stringify(sample, null, 2) + '\n')
  const md = [
    '# Release Check — free saved example',
    '',
    sample.notice,
    '',
    'No wallet, signing, payment or production API call was used.',
    '',
    `Evidence recorded: ${at}`,
    '',
    '## Before: findings',
    '',
    ...before.actions.map((a) => `- ${a.code}: ${a.suggestedFix}`),
    '',
    '## After: measured changes',
    '',
    ...after.repairReview.resolved.map(
      (f) => `- ${f.viewport}: ${f.check} resolved at check/rule level.`,
    ),
    '',
    'This does not identify the same individual DOM node or prove release safety.',
    '',
    ...['broken', 'fixed'].flatMap((v) => [
      `## ${v} screenshots`,
      '',
      ...['phonePortrait', 'phoneLandscape', 'desktop'].map(
        (p) => `- https://qa.honeygate.app/samples/release-brief/${v}/${p}.png`,
      ),
      '',
    ]),
    '## Try a real public deployment',
    '',
    'Start with the unpaid preview: https://qa.honeygate.app/quickstart',
    'A standard report is $0.08 USDC only with explicit caller spending approval. The brief adds no fee. Comparison scans use the existing separate comparison price.',
    '',
    'Machine-readable saved example: https://qa.honeygate.app/samples/release-brief/preview.json',
    '',
  ]
  await fs.writeFile(path.join(output, 'preview.md'), md.join('\n'))
  console.log(
    JSON.stringify({
      generated: output,
      before: before.decision,
      after: after.decision,
      resolvedChecks: after.repairReview.resolved.length,
      onChainPayments: 0,
      walletsCreated: 0,
    }),
  )
} finally {
  await runner.stop()
  store.close()
  const resolved = path.resolve(scratch)
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith('vw-brief-sample-')
  )
    throw Error('Unsafe scratch cleanup path')
  await fs.rm(resolved, { recursive: true, force: true })
}
