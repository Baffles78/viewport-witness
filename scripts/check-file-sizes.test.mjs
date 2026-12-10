import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCeilingRatchet, checkSizes, countLines, updatedCeilings } from './check-file-sizes.mjs'

test('counts lines with and without a trailing newline', () => {
  assert.equal(countLines(''), 0)
  assert.equal(countLines('a\nb\n'), 2)
  assert.equal(countLines('a\nb'), 2)
})

test('passes small files and files exactly at their ceiling', () => {
  const { problems } = checkSizes({ 'src/a.ts': 120, 'src/big.ts': 900 }, { 'src/big.ts': 900 })
  assert.deepEqual(problems, [])
})

test('fails a new file over the hard limit', () => {
  const { problems } = checkSizes({ 'src/new.ts': 501 }, {})
  assert.equal(problems.length, 1)
  assert.match(problems[0], /over the 500-line limit/)
})

test('fails a listed file that grows past its ceiling', () => {
  const { problems } = checkSizes({ 'src/big.ts': 901 }, { 'src/big.ts': 900 })
  assert.match(problems[0], /grew to 901/)
})

test('asks for the ceiling to be lowered when a file shrinks', () => {
  const { problems } = checkSizes({ 'src/big.ts': 850 }, { 'src/big.ts': 900 })
  assert.match(problems[0], /lower its ceiling/)
})

test('flags ceilings for files that no longer exist', () => {
  const { problems } = checkSizes({}, { 'src/gone.ts': 900 })
  assert.match(problems[0], /no longer exists/)
})

test('update only lowers ceilings and drops files back under the limit', () => {
  const next = updatedCeilings(
    { 'src/a.ts': 850, 'src/b.ts': 950, 'src/c.ts': 400 },
    { 'src/a.ts': 900, 'src/b.ts': 900, 'src/c.ts': 600, 'src/gone.ts': 700 },
  )
  assert.deepEqual(next, { 'src/a.ts': 850, 'src/b.ts': 900 })
})

test('ratchets only against the trusted ceiling map', () => {
  assert.deepEqual(checkCeilingRatchet({ a: 800, b: 600 }, { a: 900, b: 600, gone: 850 }), [])
  assert.match(checkCeilingRatchet({ a: 901 }, { a: 900 })[0], /raised the trusted ceiling/)
  assert.match(checkCeilingRatchet({ constructor: 501 }, {})[0], /added an unapproved ceiling/)
})

test('the CLI rejects ceiling laundering and oversized growth, accepts reductions and fails closed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'witness-size-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts')
  mkdirSync(scripts)
  const checker = join(scripts, 'check-file-sizes.mjs')
  const limits = join(scripts, 'file-size-ceilings.json')
  copyFileSync(new URL('./check-file-sizes.mjs', import.meta.url), checker)
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const run = (...args) => spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: 'utf8' })
  const size = (name, lines) => writeFileSync(join(root, name), 'const x = 1;\n'.repeat(lines))
  const ceil = (ceilings) => writeFileSync(limits, JSON.stringify({ ceilings }))
  git('init', '-q')
  size('large.js', 550)
  ceil({ 'large.js': 560 })
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
  const base = git('rev-parse', 'HEAD')
  size('large.js', 551)
  ceil({ 'large.js': 551 }) // An older stale ceiling must not permit actual growth.
  assert.equal(run('--base', base).status, 1)
  assert.match(run('--base', base).stderr, /grew from 550 to 551/)
  size('large.js', 561)
  size('new.js', 501)
  git('add', 'new.js')
  ceil({ 'large.js': 561, 'new.js': 501 })
  const raised = run('--base', base)
  assert.equal(raised.status, 1)
  assert.match(raised.stderr, /raised the trusted ceiling/)
  assert.match(raised.stderr, /added an unapproved ceiling/)
  size('large.js', 530)
  size('new.js', 12)
  ceil({ 'large.js': 530 })
  assert.equal(run('--base', base).status, 0)
  const before = readFileSync(limits, 'utf8')
  assert.equal(run('--base', 'HEAD').status, 1)
  assert.equal(run('--base', '0'.repeat(40)).status, 1)
  assert.equal(run('--base', base, '--update').status, 1)
  assert.equal(readFileSync(limits, 'utf8'), before)
  ceil({ 'large.js': '530' })
  assert.match(run('--base', base).stderr, /invalid ceiling/)
})
