/** Advisory inline checks for trusted local edits. Never approves a merge, consumes receipts or posts statuses.
 *  Shared contract (same report shape in every repo): version 1, diagnosticOnly, mergeApproval false,
 *  reasons, checks, input, runner, identity, official, outcome planned | focused-passed | failed | stale | blocked.
 *  Only the ADAPTER block below is repo-specific. Usage: node scripts/check-inline.mjs [--run] [--base origin/main] */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { arch, hostname, platform, release, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// ---- ADAPTER (Viewport Witness) ----
const ADAPTER = {
  repo: 'Viewport Witness',
  os: 'linux', // official runner: ubuntu-latest (GitHub-hosted)
  node: 'v22.',
  docs: p => /^(docs\/|[^/]*\.md$|\.gitignore$)/.test(p),
  plan(files, ctx) {
    const { add, reasons, base, live, bytes } = ctx;
    const ts = live.filter(p => /^(src|tests)\/.+\.ts$/.test(p));
    const eslint = 'node_modules/eslint/bin/eslint.js';
    if (ts.length) {
      if (!lstatSync(eslint, { throwIfNoEntry: false })) reasons.push('Missing runtime: run npm ci for ' + eslint);
      else add('ESLint', process.execPath, [eslint, ...ts], 'eslint.config.js', 'changed TypeScript', { runsRepoCode: true });
      reasons.push('TypeScript changed: official typecheck, tests and build required');
    }
    if (files.some(p => /^(src|scripts)\//.test(p)))
      add('File sizes vs base', process.execPath, ['scripts/check-file-sizes.mjs', '--base', base], 'scripts/check-file-sizes.mjs', 'size ceilings', { committedOnly: true });
    for (const p of live.filter(p => !/check-inline/.test(p) && /^scripts\/(?:.+\/)?[^/]+\.test\.mjs$/.test(p)))
      add('Node test', process.execPath, ['--test', './' + p], p, 'changed script test', { runsRepoCode: true });
    for (const p of files.filter(p => /\.py$/.test(p))) reasons.push('Python changed: official python tests required');
  },
};
// ---- END ADAPTER ----

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const now = () => new Date().toISOString();
const hash = data => createHash('sha256').update(data).digest('hex');
const key = obj => hash(JSON.stringify(obj));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const paths = (...args) => git(...args).split('\0').filter(Boolean);
const resolve = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
const HARNESS = relative(root, fileURLToPath(import.meta.url)).replaceAll('\\', '/');
const lock = p => /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(p);
const report = {
  version: 1, repo: ADAPTER.repo, started: now(), diagnosticOnly: true, mergeApproval: false,
  trustedStatus: false, releaseEvidence: false, officialRequired: true, // never a protected check, deploy target or rollback choice
  policy: 'Full current policy. Require fresh official checks on the actual PR and base.',
  invalidation: 'Never reuse. Recompute after any base, HEAD, index, working bytes, test, harness, dependency or runner change.',
  reasons: [], checks: [], outcome: 'blocked',
};

// Actual job names and runners from this checkout's workflows. Path filters are not evaluated.
function inventory() {
  const jobs = [];
  for (const file of readdirSync('.github/workflows').filter(f => /\.ya?ml$/.test(f)).sort()) {
    const text = readFileSync('.github/workflows/' + file, 'utf8');
    const body = text.split(/^jobs:\s*$/m)[1];
    if (!body) { report.reasons.push('Inspect workflow manually: ' + file); continue; }
    let job;
    for (const line of body.split(/\r?\n/)) {
      const id = /^  ([\w-]+):\s*$/.exec(line);
      if (id) jobs.push(job = { workflow: file, job: id[1], evidence: 'fresh official' });
      const field = job && /^    (name|runs-on):\s*(.+)$/.exec(line);
      if (field) job[field[1] === 'name' ? 'name' : 'runner'] = field[2];
    }
  }
  return jobs;
}

// Tracked, unmodified files are covered by the index hash; only changed, untracked and named inputs are read.
function snapshot(baseRef) {
  const base = resolve(baseRef);
  const head = resolve('HEAD');
  const ancestor = git('merge-base', base, head).trim();
  const tracked = paths('ls-files', '-z');
  const extra = paths('ls-files', '--others', '--exclude-standard', '-z');
  const files = [...new Set([...paths('diff', '--no-renames', '--name-only', '-z', ancestor, '--'), ...extra])].sort();
  const modified = [...new Set([...paths('diff', '--no-renames', '--name-only', '-z'), ...extra])].sort();
  const cache = new Map();
  const bytes = { get(p) {
    if (!cache.has(p)) {
      if (/[\r\n\uFFFD]/.test(p) || p.trim() !== p) throw Error('Ambiguous changed-list path');
      const stat = lstatSync(p, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw Error('Unsupported link or directory: ' + p);
      cache.set(p, stat ? hash(readFileSync(p)) : null);
    }
    return cache.get(p);
  } };
  const input = {
    base, head, ancestor, files, index: hash(git('ls-files', '--stage', '-z')),
    dirty: !!git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'),
    workspace: key(modified.map(p => [p, bytes.get(p)])), harness: bytes.get(HARNESS),
    workflows: key(tracked.filter(p => p.startsWith('.github/workflows/')).map(p => [p, bytes.get(p)])),
    dependencies: Object.fromEntries(tracked.filter(lock).map(p => [p, bytes.get(p)])),
  };
  for (const p of files) bytes.get(p);
  return { input, bytes };
}

const runner = () => ({ host: hostname(), os: platform(), release: release(), arch: arch(), node: process.version,
  executable: process.execPath, git: git('--version').trim() });

function select({ files, ancestor, base, head }, bytes, env) {
  const { reasons } = report;
  if (!files.length) reasons.push('No changed paths');
  if (base !== ancestor) reasons.push('Base advanced beyond common ancestor');
  if (files.length >= 300) reasons.push('Large diff, confirm path filters on GitHub');
  if (env.os !== ADAPTER.os) reasons.push('Local OS ' + env.os + ' differs from official runner OS ' + ADAPTER.os);
  if (!env.node.startsWith(ADAPTER.node)) reasons.push('Local Node ' + env.node + ' differs from official ' + ADAPTER.node + 'x');
  const add = (name, command, args, test, why, flags = {}) => {
    const missing = !bytes.get(test);
    if (missing) reasons.push('Missing test or runtime: ' + test);
    report.checks.push({ name, command, args, test, sha256: bytes.get(test), why, ...flags, outcome: missing ? 'blocked' : 'ready' });
  };
  const live = files.filter(p => bytes.get(p));
  for (const p of files) {
    if (!bytes.get(p)) reasons.push('Deleted input: ' + p);
    if (lock(p)) reasons.push('Shared dependency: ' + p);
    else if (!ADAPTER.docs(p) && !/\.(m|c)?js$/.test(p) && !p.startsWith('.github/workflows/'))
      reasons.push('Unmapped input: ' + p);
    if (p.startsWith('.github/workflows/')) reasons.push('Workflow changed: official run is the only evidence');
  }
  for (const p of live.filter(p => /\.(m|c)?js$/.test(p))) add('JS syntax', process.execPath, ['--check', './' + p], p, 'changed JS');
  ADAPTER.plan(files, { add, reasons, base, head, live, bytes });
  for (const job of report.official) job.expected = 'fresh official run required';
}

function execute(check, ctx) {
  if (check.outcome !== 'ready') return;
  // A committed-only check cannot vouch for dirty bytes; repo test code only runs with explicit opt-in.
  if (check.committedOnly && ctx.dirty) { check.outcome = 'blocked'; report.reasons.push('Committed-only check on dirty tree: ' + check.name); return; }
  if (check.runsRepoCode && !ctx.allowTests) { check.outcome = 'blocked'; report.reasons.push('Runs repo code, needs --allow-tests: ' + check.name); return; }
  check.started = now();
  // Allowlisted env and a throwaway HOME: no tokens, agent sockets or profile config reach repo code.
  const home = ctx.home;
  const env = { ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'PATHEXT', 'COMSPEC', 'LANG'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
    HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, CI: '1' };
  const result = spawnSync(check.command, check.args, { timeout: 90000, windowsHide: true, encoding: 'utf8', env, cwd: process.cwd() });
  check.finished = now();
  check.exit = result.status;
  check.outcome = result.status === 0 && !result.error ? 'passed' : 'failed';
  if (check.outcome === 'failed') {
    check.error = result.error?.code || result.signal || 'nonzero exit';
    console.error(check.name, check.args.join(' '), '\n' + (result.stderr || result.stdout || check.error));
  }
}

try {
  report.official = inventory();
  const { values } = parseArgs({ options: { run: { type: 'boolean' }, 'allow-tests': { type: 'boolean' }, base: { type: 'string', default: 'origin/main' } } });
  const before = snapshot(values.base);
  report.input = before.input;
  report.runner = runner();
  select(report.input, before.bytes, report.runner);
  const identity = state => key([state.input, report.runner, report.checks.map(c => [c.command, c.args, c.sha256])]);
  report.identity = identity(before);
  report.outcome = 'planned';
  if (values.run) {
    report.outcome = 'blocked';
    const home = mkdtempSync(join(tmpdir(), 'inline-home-'));
    try {
      for (const check of report.checks) execute(check, { dirty: before.input.dirty, allowTests: values['allow-tests'], home });
    } finally { rmSync(home, { recursive: true, force: true }); }
    if (identity(snapshot(values.base)) !== report.identity || key(runner()) !== key(report.runner)) {
      report.reasons.push('Inputs changed during verification');
      report.outcome = 'stale';
    } else if (report.checks.some(c => c.outcome === 'failed')) report.outcome = 'failed';
    else if (report.checks.some(c => c.outcome === 'blocked')) report.outcome = 'blocked';
    else if (report.checks.length && report.checks.every(c => c.outcome === 'passed')) report.outcome = 'focused-passed';
  }
} catch (error) {
  report.outcome = 'blocked';
  report.reasons.push(error.message);
}
report.finished = now();
console.log(JSON.stringify(report, null, 2));
console.error('ADVISORY ONLY: exit status is not a merge, CI or release approval. Required official checks still decide.');
if (!['planned', 'focused-passed'].includes(report.outcome) || report.reasons.length) process.exitCode = 1; // reasons mean full official policy; never a pass signal
