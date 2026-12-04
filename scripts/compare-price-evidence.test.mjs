import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

test('offline comparison uses real saved reports and rejects incompatible inputs', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vw-price-comparison-'))
  const report = (markdown, fetchedAt, sourceUrl = 'https://example.com/pricing') => ({
    kind: 'extract',
    markdown,
    sourceUrl,
    warnings: [],
    provenance: { fetchedAt },
  })
  const before = path.join(scratch, 'before.json')
  const after = path.join(scratch, 'after.json')
  const run = () =>
    spawnSync(process.execPath, ['scripts/compare-price-evidence.mjs', before, after], {
      encoding: 'utf8',
    })
  try {
    fs.writeFileSync(before, JSON.stringify(report('## Pro\n\n$19/month', '2026-12-01T00:00:00Z')))
    fs.writeFileSync(after, JSON.stringify(report('## Pro\n\n$29/month', '2026-12-02T00:00:00Z')))
    const success = run()
    assert.equal(success.status, 0, success.stderr)
    const output = JSON.parse(success.stdout)
    assert.equal(output.added[0].amountText, '$29')
    assert.equal(output.removed[0].amountText, '$19')
    fs.writeFileSync(
      after,
      JSON.stringify(report('$29', '2026-12-02T00:00:00Z', 'https://other.example/pricing')),
    )
    assert.equal(run().status, 1)
    fs.writeFileSync(after, JSON.stringify(report('$29', '2026-11-01T00:00:00Z')))
    assert.equal(run().status, 1)
    fs.writeFileSync(after, 'not JSON')
    assert.equal(run().status, 1)
  } finally {
    // All synchronous child processes have exited. Only this run's owned fixture directory.
    const target = fs.realpathSync(scratch)
    const parent = fs.realpathSync(os.tmpdir())
    assert.equal(path.dirname(target), parent)
    assert.ok(path.basename(target).startsWith('vw-price-comparison-'))
    fs.rmSync(target, { recursive: true })
  }
})
