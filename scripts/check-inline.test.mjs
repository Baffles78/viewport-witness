// Contract test for the advisory planner. Identical in every repo; runs the real script on this checkout
// with one temporary untracked file, so no fixtures are checked in.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-inline.mjs', import.meta.url));
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dirname(script), encoding: 'utf8' }).trim();
const temp = join(root, `.inline-contract-${process.pid}.mjs`);
const run = (...args) => {
  const result = spawnSync(process.execPath, [script, '--base', 'HEAD', ...args], { cwd: root, encoding: 'utf8' });
  return { ...result, report: JSON.parse(result.stdout) };
};
const OUTCOMES = ['planned', 'focused-passed', 'failed', 'stale', 'blocked'];

test('report is advisory, names official jobs and never grants status', t => {
  writeFileSync(temp, 'export const ok = 1;\n');
  t.after(() => rmSync(temp, { force: true }));
  const { report, stderr, status } = run('--run');
  assert.equal(report.version, 1);
  assert.equal(report.diagnosticOnly, true);
  for (const field of ['mergeApproval', 'trustedStatus', 'releaseEvidence']) assert.equal(report[field], false, field);
  assert.ok(OUTCOMES.includes(report.outcome));
  assert.match(report.policy, /Full current policy/);
  assert.ok(report.official.length > 0 && report.official.every(j => j.evidence === 'fresh official' && j.runner));
  assert.ok(report.input.files.includes(relName(temp)) && report.input.dirty);
  assert.match(stderr, /ADVISORY ONLY/);
  assert.equal(report.officialRequired, true);
  // Any reason means the full official policy applies, so exit is non-zero.
  assert.equal(status, report.outcome === 'focused-passed' && !report.reasons.length ? 0 : 1);
  for (const c of report.checks) {
    assert.equal(c.command, process.execPath, 'checks run only repo scripts under Node');
    assert.doesNotMatch(c.name, /deploy|rollback|promot|publish|approv/i);
  }
});

test('identity follows the exact bytes; a failing check or bad base never reads as pass', t => {
  t.after(() => rmSync(temp, { force: true }));
  writeFileSync(temp, 'export const a = 1;\n');
  const first = run().report.identity;
  assert.equal(run().report.identity, first);
  writeFileSync(temp, 'export const a = 2;\n');
  assert.notEqual(run().report.identity, first);
  writeFileSync(temp, 'export const = ;\n');
  const broken = run('--run');
  assert.equal(broken.report.outcome, 'failed');
  assert.notEqual(broken.status, 0);
  const bad = spawnSync(process.execPath, [script, '--base', 'no-such-ref'], { cwd: root, encoding: 'utf8' });
  assert.equal(JSON.parse(bad.stdout).outcome, 'blocked');
  assert.notEqual(bad.status, 0);
});

function relName(file) { return relative(root, file).replaceAll('\\', '/'); }
