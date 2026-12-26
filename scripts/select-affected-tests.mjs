#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'
import { gitChildEnvironment } from './gitChildEnvironment.mjs'

const SLOW_OR_META_TESTS = new Set([
  'tests/offlineCapabilityEval.test.js',
  'tests/toolLoopExecutionRegression.test.js',
  'tests/pluginLifecycle.test.js',
])

const MAX_DEFAULT_TESTS = 6

function toPosix(file) {
  return String(file || '').replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
}

function isTestFile(file) {
  return file.startsWith('tests/') && !file.split('/').includes('..') && /\.test\.jsx?$/u.test(file)
}

function listFastTests(root) {
  const dir = path.join(root, 'tests')
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const rel = toPosix(path.relative(root, path.join(entry.parentPath, entry.name)))
    if (isTestFile(rel) && !SLOW_OR_META_TESTS.has(rel)) out.push(rel)
  }
  return out.sort()
}

const LARGE_CHANGE = 12
const RELATED_LIMIT = 24
const CORE_SMOKE = ['tests/serverWiring.test.js', 'tests/loopRuntime.test.js', 'tests/turnEvents.test.js']
const GENERIC_NAMES = new Set(['index', 'utils', 'types', 'helpers', 'styles', 'runtime', 'context', 'events', 'step', 'chat'])

// These checks also cover entry points and data that their tests don't import directly.
const PRIORITY_INPUTS = {
  'tests/artifactIntentGolden.test.js': [
    'shared/artifactIntentRules.js', 'shared/artifactIntent.js', 'shared/artifactIntentSupport.js',
    'shared/artifactRedoIntent.js', 'shared/artifactRevisionMode.js', 'shared/singleFileHtmlIntent.js',
    'shared/toolFreeResponseIntent.js', 'server/services/artifactIntent.js', 'server/services/loop/artifactIntent.js',
  ],
  'tests/documentWorkflowEval.test.js': [
    'scripts/eval-document-workflows.mjs', '.github/workflows/document-workflows.yml',
    'server/services/windowsVisualRenderer.js',
  ],
  'tests/desktopSoak.test.js': [
    'scripts/desktop-soak.mjs', 'scripts/desktop-soak-probe.cjs', 'scripts/desktop-soak-stream.mjs',
    'desktop/memory.js',
  ],
}

const IDENTITY_MODULE = 'server/services/backendBuildIdentity.js'

// Importing the backend here would fingerprint the running checkout instead of the supplied root.
export function readStartupCoreBuildInputs(root) {
  const source = fs.readFileSync(path.join(root, IDENTITY_MODULE), 'utf8')
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const init = body.flatMap(node => node.declaration?.declarations || [])
    .find(node => node.id.name === 'STARTUP_CORE_BUILD_INPUTS')?.init
  const frozen = init?.type === 'CallExpression' && !init.callee.computed
    && init.callee.object?.name === 'Object' && init.callee.property.name === 'freeze'
  const list = frozen ? init.arguments[0] : init
  if (list?.type !== 'ArrayExpression' || !list.elements.length
    || list.elements.some(item => typeof item?.value !== 'string')) {
    throw new Error('Expected a static list of paths in ' + IDENTITY_MODULE + ' STARTUP_CORE_BUILD_INPUTS')
  }
  return list.elements.map(item => item.value)
}

function priorityTests(root, changes) {
  const priority = new Set()
  if ([...changes].some(file => file.startsWith('src/') && file.endsWith('.jsx'))) {
    priority.add('tests/hostUiBoundary.test.js')
  }
  for (const [test, inputs] of Object.entries(PRIORITY_INPUTS)) {
    if (inputs.some(file => changes.has(file))) priority.add(test)
  }
  if (changes.has(IDENTITY_MODULE) || (fs.existsSync(path.join(root, IDENTITY_MODULE))
    && readStartupCoreBuildInputs(root).some(file => changes.has(file)))) {
    priority.add('tests/backendBuildIdentity.test.js')
  }
  return priority
}

function moduleKey(file) {
  return file.replace(/\.(?:[cm]?js|jsx|css)$/u, '')
}

function relatedTests(root, sources, candidates, selected, priority) {
  const names = new Set([...sources].map((file) => path.posix.basename(file).toLowerCase()))
  const matches = []
  for (const file of candidates) {
    if (selected.has(file) || (!sources.size && !priority.has(file))) continue
    const body = fs.readFileSync(path.join(root, file), 'utf8')
    const references = new Set()
    // Resolve quoted module paths from the test's directory, including nested tests.
    for (const [, specifier] of body.matchAll(/['"\x60]([^'"\x60\s/]+\/[^'"\x60\s]+)['"\x60]/gu)) {
      const target = specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier
      const key = moduleKey(target)
      if (sources.has(key)) references.add(key)
    }
    const name = path.posix.basename(file).replace(/\.test\.jsx?$/u, '').toLowerCase()
    const sameName = !GENERIC_NAMES.has(name) && names.has(name)
    const preferred = priority.has(file)
    if (references.size || sameName || preferred) {
      matches.push({ file, references, sameName, preferred })
    }
  }
  return matches
}

// Spend the same budget on priority checks first, then favor still-uncovered modules.
function addRelated(matches, selected, limit) {
  const covered = new Set()
  while (matches.length && limit > 0) {
    let best = 0
    let bestScore = -1
    for (const [index, match] of matches.entries()) {
      if (match.preferred) {
        best = index
        break
      }
      let score = Number(match.sameName) + 2 * Number(match.references.size > 0)
      for (const source of match.references) if (!covered.has(source)) score += 4
      if (score > bestScore) {
        best = index
        bestScore = score
      }
    }
    const [match] = matches.splice(best, 1)
    selected.add(match.file)
    for (const source of match.references) covered.add(source)
    limit--
  }
}

/**
 * Deterministically map changed source/test files to directly affected fast
 * behavioral tests so pre-commit exercises behavior, not only static gates.
 */
export function selectAffectedTests(changedFiles, {
  root = process.cwd(),
  maxTests = MAX_DEFAULT_TESTS,
} = {}) {
  const selected = new Set()
  const sources = new Set()
  const inputs = new Set()

  for (const file of (changedFiles || []).map(toPosix)) {
    if (!file || file.startsWith('docs/') || file.endsWith('.md')) continue
    if (isTestFile(file)) {
      if (fs.existsSync(path.join(root, file))) selected.add(file)
      continue
    }
    inputs.add(file)
    if (/^(?:server|src|shared|scripts|desktop|bin|benchmarks)\//u.test(file) && /\.(?:[cm]?js|jsx|css)$/u.test(file)) {
      sources.add(moduleKey(file))
    }
  }

  if (!inputs.size) return [...selected].sort()
  const priority = priorityTests(root, inputs)
  if (!sources.size && !priority.size) return [...selected].sort()

  const large = sources.size >= LARGE_CHANGE
  const candidates = listFastTests(root)
  if (large) {
    for (const file of CORE_SMOKE) if (candidates.includes(file)) selected.add(file)
  }
  // Explicit tests and core smoke checks do not consume the inferred-test budget.
  const limit = Math.min(RELATED_LIMIT, maxTests)
  if (limit > 0) addRelated(relatedTests(root, sources, candidates, selected, priority), selected, limit)
  return [...selected].sort()
}

function readLocalFiles(root, worktree) {
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  const diff = worktree ? ['--no-renames', 'HEAD'] : ['--cached', '--diff-filter=ACMR']
  const names = execFileSync('git', ['diff', '--name-only', '-z', ...diff, '--'], options)
  const untracked = worktree ? execFileSync('git', ['ls-files', '-oz', '--exclude-standard'], options) : ''
  return (names + untracked).split('\0').filter(Boolean)
}

// The hook has already checked that every non-deletion points at HEAD.
// A new ref has no old object. Compare with the branch point on main, or
// include the entire tree when the repository has no common baseline.
export function readPushedFiles(root, bases, remote = 'origin') {
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  const git = (...args) => execFileSync('git', args, options)
  const files = new Set()
  for (const oid of new Set(bases)) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)) throw new Error('Invalid pre-push base')
    let base = oid
    if (/^0+$/u.test(oid)) {
      base = ''
      const refs = remote ? ['refs/remotes/' + remote + '/main'] : []
      if (git('rev-parse', '--abbrev-ref', 'HEAD').trim() !== 'main') refs.push('refs/heads/main')
      for (const ref of refs) {
        const result = spawnSync('git', ['merge-base', 'HEAD', ref], options)
        if (result.status === 0) {
          base = result.stdout.trim()
          break
        }
      }
    }
    const names = base
      ? git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD', '--')
      : git('ls-tree', '-r', '-z', '--name-only', 'HEAD')
    for (const name of names.split('\0')) if (name) files.add(name)
  }
  return [...files]
}

function main(argv) {
  const root = process.cwd()
  const run = argv.includes('--run')
  const filesIdx = argv.indexOf('--files')
  const push = argv.includes('--push')
  if (argv.includes('--worktree') && (push || filesIdx >= 0)) throw new Error('--worktree cannot be combined with --push or --files')
  // Only the Git hook supplies remote bases. Manual npm run prepush reviews local edits.
  const bases = push && process.env.GUGO_PUSH_BASES?.trim()
  const worktree = argv.includes('--worktree') || (push && !bases)
  let files
  if (filesIdx >= 0 && argv[filesIdx + 1]) {
    files = argv[filesIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
  } else if (bases) {
    files = readPushedFiles(root, bases.split(/\s+/u), process.env.GUGO_PUSH_REMOTE)
  } else {
    files = readLocalFiles(root, worktree)
  }
  const selected = selectAffectedTests(files, { root, maxTests: push || worktree ? RELATED_LIMIT : MAX_DEFAULT_TESTS })
  if (selected.length === 0) {
    console.log('[affected-tests] no directly affected fast behavioral tests for', worktree ? 'worktree changes' : push ? 'pushed changes' : 'staged changes')
    return 0
  }
  console.log(`[affected-tests] selected ${selected.length} test file(s): ${selected.join(', ')}`)
  if (!run) return 0
  const runner = fs.existsSync(path.join(root, 'scripts/run-tests.js'))
    ? ['scripts/run-tests.js'] : ['--import', './scripts/testEnvironment.mjs', '--test']
  const env = gitChildEnvironment(root)
  // Keep large first pushes inside the Windows command-line limit.
  for (let i = 0; i < selected.length; i += 100) {
    const res = spawnSync(process.execPath, [...runner, ...selected.slice(i, i + 100)], {
      cwd: root, env, stdio: 'inherit',
    })
    if (res.status !== 0) return res.status ?? 1
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
