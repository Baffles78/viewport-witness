// File size guard. Every tracked code file must stay at or under 500 lines.
// Files that were already larger are listed in file-size-ceilings.json at their
// size when the rule started: they may shrink but never grow.
//
//   npm run check:size            check, exit 1 on any problem
//   npm run check:size -- --update  lower ceilings to current sizes (never raises)
//   npm run check:size -- --base <commit>  reject new or raised ceilings as well
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const HARD_LIMIT = 500
export const TARGET = 300
const CODE_FILE = /\.(ts|mts|cts|js|mjs|cjs|py|sh|ps1)$/
// Build output and generated evidence are never hand-edited, so they are not size-checked.
const SKIP = [/^dist\//, /^node_modules\//, /^coverage\//, /^samples\//]

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ceilingsPath = resolve(root, 'scripts/file-size-ceilings.json')

function parseCeilings(text, label) {
  const value = JSON.parse(text)?.ceilings
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}: expected a ceilings object.`)
  }
  for (const [file, limit] of Object.entries(value)) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new Error(`${label}: invalid ceiling for ${JSON.stringify(file)}.`)
    }
  }
  return Object.assign(Object.create(null), value)
}

function readTrustedState(reference, sizes, ceilings) {
  if (!/^[0-9a-f]{40}$/.test(reference)) throw new Error('Trusted base must be a full Git commit SHA.')
  const git = (args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    if (git(['rev-parse', '--verify', `${reference}^{commit}`]).trim() !== reference) {
      throw new Error('Reference is not the exact commit.')
    }
    const limits = parseCeilings(git(['show', `${reference}:scripts/file-size-ceilings.json`]), 'Trusted base')
    const oversized = Object.entries(sizes).filter(([file, lines]) =>
      lines > HARD_LIMIT && Object.hasOwn(ceilings, file) && Object.hasOwn(limits, file),
    )
    const baseSizes = Object.fromEntries(oversized.map(([file]) => [
      file, countLines(git(['show', `${reference}:${file}`])),
    ]))
    return { limits, baseSizes }
  } catch (error) {
    throw new Error('Cannot read trusted-base files and ceilings: ' + error.message.split('\n')[0])
  }
}

export function checkCeilingRatchet(ceilings, trusted) {
  return Object.entries(ceilings).flatMap(([file, limit]) => {
    if (!Object.hasOwn(trusted, file)) return [`${file}: added an unapproved ceiling (${limit}).`]
    if (limit > trusted[file]) return [`${file}: raised the trusted ceiling from ${trusted[file]} to ${limit}.`]
    return []
  })
}

export function countLines(text) {
  if (text.length === 0) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

export function checkSizes(sizes, ceilings) {
  const problems = []
  const lowered = {}
  for (const [file, lines] of Object.entries(sizes)) {
    const ceiling = Object.hasOwn(ceilings, file) ? ceilings[file] : undefined
    if (ceiling === undefined) {
      if (lines > HARD_LIMIT) {
        problems.push(`${file}: ${lines} lines is over the ${HARD_LIMIT}-line limit. Split it into smaller files.`)
      }
    } else if (lines > ceiling) {
      problems.push(`${file}: grew to ${lines} lines, its ceiling is ${ceiling}. Move new code into its own file.`)
    } else if (lines < ceiling) {
      lowered[file] = lines
      problems.push(`${file}: shrank to ${lines} lines, lower its ceiling from ${ceiling} (run npm run check:size -- --update).`)
    }
  }
  for (const file of Object.keys(ceilings)) {
    if (!Object.hasOwn(sizes, file)) {
      problems.push(`${file}: listed in ceilings but no longer exists. Remove the entry (run npm run check:size -- --update).`)
    }
  }
  return { problems, lowered }
}

export function updatedCeilings(sizes, ceilings) {
  const next = {}
  for (const [file, ceiling] of Object.entries(ceilings)) {
    if (!Object.hasOwn(sizes, file)) continue
    const lines = Math.min(sizes[file], ceiling)
    if (lines > HARD_LIMIT) next[file] = lines
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)))
}

function trackedCodeFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  return out
    .split('\0')
    .filter((file) => file && CODE_FILE.test(file) && !SKIP.some((rule) => rule.test(file)))
    .filter((file) => existsSync(resolve(root, file)))
}

function main() {
  const args = process.argv.slice(2)
  const update = args.length === 1 && args[0] === '--update'
  const base = args.length === 2 && args[0] === '--base' ? args[1] : undefined
  if (args.length && !update && !base) throw new Error('Use check:size, --update, or --base <commit>.')
  const ceilings = parseCeilings(readFileSync(ceilingsPath, 'utf8'), 'Working copy')
  const sizes = Object.fromEntries(
    trackedCodeFiles().map((file) => [file, countLines(readFileSync(resolve(root, file), 'utf8'))]),
  )

  if (update) {
    const next = updatedCeilings(sizes, ceilings)
    const doc = JSON.parse(readFileSync(ceilingsPath, 'utf8'))
    doc.ceilings = next
    writeFileSync(ceilingsPath, JSON.stringify(doc, null, 2) + '\n')
    console.info(`Ceilings updated: ${Object.keys(next).length} files above ${HARD_LIMIT} lines.`)
    return
  }

  const { problems } = checkSizes(sizes, ceilings)
  if (base) {
    const trusted = readTrustedState(base, sizes, ceilings)
    problems.push(...checkCeilingRatchet(ceilings, trusted.limits))
    for (const [file, previous] of Object.entries(trusted.baseSizes)) {
      if (sizes[file] > previous) {
        problems.push(`${file}: grew from ${previous} to ${sizes[file]} lines against the trusted base.`)
      }
    }
  }
  if (problems.length > 0) {
    console.error('File size check failed:')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  console.info(
    `File size check passed: ${Object.keys(sizes).length} code files, ` +
      `${Object.keys(ceilings).length} on the ceilings list (target ${TARGET}, limit ${HARD_LIMIT}).`,
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main() } catch (error) {
    console.error(`File size check failed: ${error.message}`)
    process.exitCode = 1
  }
}
