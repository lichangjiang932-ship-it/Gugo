#!/usr/bin/env node
/**
 * Executable ratchets for the host-layer import boundary of the bundled loop.
 *
 * 1. Direct boundary (loop-kernel-boundary-baseline.json)
 *    Scans static imports, literal dynamic import(), and literal require()
 *    from server/services/loop/** to concrete host layers
 *    (db.js, routes/, adapters/, plugins/, mcp/, llm/, hub/, managers/,
 *    migrations/, src/, desktop/). New edges fail; stale entries fail.
 *
 * 2. Transitive sensitive closure (loop-kernel-boundary-transitive-baseline.json)
 *    Follows relative imports from the loop entrypoints runtime.js and index.js
 *    through host services and utilities, and freezes every concrete sensitive
 *    layer reachable that way. This catches `loop -> host service -> adapter/db`
 *    paths that the direct rule cannot see. Migrations are excluded because
 *    they are reached only through server/db.js, which is already tracked.
 *
 * 3. Fail-closed unresolved loads
 *    Non-literal import(x)/require(x) under server/services/loop/** and
 *    relative imports that cannot be resolved fail instead of being skipped.
 *
 *   node scripts/check-loop-kernel-boundary.mjs [--check | --write-baseline]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOOP_ROOT = path.join(REPO_ROOT, 'server', 'services', 'loop')
const BASELINE_FILE = path.join(REPO_ROOT, 'scripts', 'loop-kernel-boundary-baseline.json')
const TRANSITIVE_BASELINE_FILE = path.join(REPO_ROOT, 'scripts', 'loop-kernel-boundary-transitive-baseline.json')
const TRANSITIVE_ENTRIES = Object.freeze([
  'server/services/loop/runtime.js',
  'server/services/loop/index.js',
])
const TRANSITIVE_EXCLUDED_CATEGORIES = new Set(['migrations'])

const FORBIDDEN_TARGETS = Object.freeze([
  { category: 'database', matches: (rel) => rel === 'server/db.js' || rel.startsWith('server/db/') },
  { category: 'routes', matches: (rel) => rel.startsWith('server/routes/') },
  { category: 'adapters', matches: (rel) => rel.startsWith('server/adapters/') },
  { category: 'plugins', matches: (rel) => rel.startsWith('server/plugins/') },
  { category: 'mcp', matches: (rel) => rel.startsWith('server/mcp/') },
  { category: 'llm', matches: (rel) => rel.startsWith('server/llm/') },
  { category: 'hub', matches: (rel) => rel.startsWith('server/hub/') },
  { category: 'managers', matches: (rel) => rel.startsWith('server/managers/') },
  { category: 'migrations', matches: (rel) => rel.startsWith('server/migrations/') },
  { category: 'host-facade', matches: (rel) => [
    'server/services/toolLoopHeuristics.js',
    'server/services/toolLoopRuntime.js',
    'server/services/loopHostServices.js',
    'server/services/toolDispatchCapabilities.js',
    'server/services/localToolDispatch.js',
    'server/services/artifactToolDispatch.js',
  ].includes(rel) },
  { category: 'ui', matches: (rel) => rel.startsWith('src/') || rel.startsWith('desktop/') },
])

function toPosix(value) {
  return String(value).replaceAll('\\', '/')
}

function walkLoopFiles(directory, acc = []) {
  if (!fs.existsSync(directory)) return acc
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() && !/\.(?:[cm]?js)$/u.test(entry.name)) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) walkLoopFiles(full, acc)
    else acc.push(full)
  }
  return acc.sort()
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return
  if (typeof node.type === 'string') visitor(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) walkAst(child, visitor)
    } else if (value && typeof value === 'object') {
      walkAst(value, visitor)
    }
  }
}

function literalString(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null
}

function parseModule(source) {
  return parse(source, {
    allowHashBang: true,
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
  })
}

/** Collect relative module specifiers from static imports, literal import(), and literal require(). */
export function collectRelativeImports(source, { file = '<source>' } = {}) {
  const ast = parseModule(source)
  const imports = []
  walkAst(ast, (node) => {
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && literalString(node.source)?.startsWith('.')
    ) {
      imports.push({ specifier: node.source.value, line: node.loc?.start?.line ?? null })
      return
    }
    if (node.type === 'ImportExpression') {
      const specifier = literalString(node.source)
      if (specifier?.startsWith('.')) imports.push({ specifier, line: node.loc?.start?.line ?? null })
      return
    }
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments.length === 1
      && literalString(node.arguments[0])?.startsWith('.')
    ) {
      imports.push({ specifier: node.arguments[0].value, line: node.loc?.start?.line ?? null })
    }
  })
  return imports
}

/** Collect non-literal import(x) and require(x) calls that cannot be verified statically. */
export function collectUnresolvedModuleLoads(source) {
  const ast = parseModule(source)
  const unresolved = []
  walkAst(ast, (node) => {
    if (node.type === 'ImportExpression' && literalString(node.source) === null) {
      unresolved.push({ kind: 'dynamic-import', line: node.loc?.start?.line ?? null })
      return
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') {
      if (node.arguments.length !== 1 || literalString(node.arguments[0]) === null) {
        unresolved.push({ kind: 'require', line: node.loc?.start?.line ?? null })
      }
    }
  })
  return unresolved
}

/** Collect local-looking alias specifiers (for example `@/...`, `~/...`, `#...`) that bypass the relative-path resolver. */
export function collectAliasLikeImports(source) {
  const ast = parseModule(source)
  const imports = []
  const isAlias = (specifier) => /^(?:@\/|~\/|#)/u.test(specifier)
  walkAst(ast, (node) => {
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && isAlias(literalString(node.source) ?? '')
    ) {
      imports.push({ specifier: node.source.value, line: node.loc?.start?.line ?? null })
      return
    }
    if (node.type === 'ImportExpression' && isAlias(literalString(node.source) ?? '')) {
      imports.push({ specifier: node.source.value, line: node.loc?.start?.line ?? null })
    }
  })
  return imports
}

function resolveRelativeModule(fromFile, specifier) {
  const target = path.resolve(path.dirname(fromFile), specifier)
  const candidates = path.extname(target)
    ? [target]
    : [target, `${target}.js`, `${target}.mjs`, `${target}.cjs`, path.join(target, 'index.js')]
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null
}

export function forbiddenCategory(relativePath) {
  const rel = toPosix(relativePath)
  return FORBIDDEN_TARGETS.find((rule) => rule.matches(rel))?.category ?? null
}

export function collectLoopKernelBoundaryScan({ root = REPO_ROOT, loopRoot = null } = {}) {
  const resolvedLoopRoot = loopRoot ?? path.join(root, 'server', 'services', 'loop')
  const byKey = new Map()
  const unresolved = []
  for (const file of walkLoopFiles(resolvedLoopRoot)) {
    const source = fs.readFileSync(file, 'utf8')
    const from = toPosix(path.relative(root, file))
    for (const { specifier, line } of collectRelativeImports(source, { file })) {
      const resolved = resolveRelativeModule(file, specifier)
      if (!resolved) {
        unresolved.push({ file: from, specifier, line, reason: 'unresolved-relative-import' })
        continue
      }
      const target = toPosix(path.relative(root, resolved))
      if (target.startsWith('..')) continue
      const category = forbiddenCategory(target)
      if (!category) continue
      const key = `${from} -> ${target}`
      if (!byKey.has(key)) byKey.set(key, { from, target, category, line })
    }
    for (const load of collectUnresolvedModuleLoads(source)) {
      unresolved.push({ file: from, reason: `non-literal-${load.kind}`, line: load.line })
    }
    for (const alias of collectAliasLikeImports(source)) {
      unresolved.push({ file: from, specifier: alias.specifier, line: alias.line, reason: 'local-alias-import' })
    }
  }
  return {
    violations: [...byKey.values()].sort((left, right) => (
      left.from.localeCompare(right.from) || left.target.localeCompare(right.target)
    )),
    unresolved,
  }
}

export function collectLoopKernelBoundaryViolations(options = {}) {
  return collectLoopKernelBoundaryScan(options).violations
}

/** Follow relative imports from loop entrypoints and freeze every transitively reachable sensitive layer. */
export function collectLoopKernelTransitiveScan({
  root = REPO_ROOT,
  entries = TRANSITIVE_ENTRIES,
  baseDirectory = null,
} = {}) {
  const byKey = new Map()
  const unresolved = []
  const entryBase = baseDirectory ?? root
  for (const entry of entries) {
    const start = path.resolve(entryBase, entry)
    if (!fs.existsSync(start)) continue
    const seen = new Set([start])
    const queue = [start]
    while (queue.length > 0) {
      const file = queue.shift()
      const source = fs.readFileSync(file, 'utf8')
      const from = toPosix(path.relative(root, file))
      for (const { specifier, line } of collectRelativeImports(source, { file })) {
        const resolved = resolveRelativeModule(file, specifier)
        if (!resolved) {
          unresolved.push({ file: from, specifier, line, reason: 'unresolved-relative-import' })
          continue
        }
        const target = toPosix(path.relative(root, resolved))
        if (target.startsWith('..')) continue
        const category = forbiddenCategory(target)
        if (category && !TRANSITIVE_EXCLUDED_CATEGORIES.has(category)) {
          const key = `${entry} -> ${target}`
          if (!byKey.has(key)) byKey.set(key, { entry, target, category })
        }
        if (!seen.has(resolved)) {
          seen.add(resolved)
          queue.push(resolved)
        }
      }
    }
  }
  return {
    violations: [...byKey.values()].sort((left, right) => (
      left.entry.localeCompare(right.entry) || left.target.localeCompare(right.target)
    )),
    unresolved,
  }
}

export function collectLoopKernelTransitiveViolations(options = {}) {
  return collectLoopKernelTransitiveScan(options).violations
}

export function readBaseline(file = BASELINE_FILE) {
  if (!fs.existsSync(file)) return []
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error('loop-kernel-boundary-baseline.json must be schemaVersion 1 with an entries array')
  }
  return parsed.entries
}

export function readTransitiveBaseline(file = TRANSITIVE_BASELINE_FILE) {
  return readBaseline(file)
}

export function renderBaseline(entries) {
  const rows = [...entries]
    .map(({ from, target, category }) => ({ from, target, category }))
    .sort((left, right) => left.from.localeCompare(right.from) || left.target.localeCompare(right.target))
  return JSON.stringify({
    schemaVersion: 1,
    description: 'Frozen direct host-layer imports from server/services/loop/**. See docs/DEBT.md DEBT-KERNEL-001. New edges fail; remove an edge and lower this baseline in the same change.',
    entries: rows,
  }, null, 2) + '\n'
}

export function renderTransitiveBaseline(entries) {
  const rows = [...entries]
    .map(({ entry, target, category }) => ({ entry, target, category }))
    .sort((left, right) => left.entry.localeCompare(right.entry) || left.target.localeCompare(right.target))
  return JSON.stringify({
    schemaVersion: 1,
    description: 'Frozen sensitive host layers transitively reachable from server/services/loop/runtime.js and index.js through relative imports. See docs/DEBT.md DEBT-KERNEL-001. New reachable layers fail; removal must lower this baseline.',
    entries: rows,
  }, null, 2) + '\n'
}

export function compareWithBaseline(violations, baselineEntries, keyOf = (entry) => `${entry.from} -> ${entry.target}`) {
  const current = new Map(violations.map((entry) => [keyOf(entry), entry]))
  const baseline = new Map(baselineEntries.map((entry) => [keyOf(entry), entry]))
  const added = [...current.values()].filter((entry) => !baseline.has(keyOf(entry)))
  const stale = [...baseline.values()].filter((entry) => !current.has(keyOf(entry)))
  return { ok: added.length === 0 && stale.length === 0, added, stale }
}

export function compareTransitiveWithBaseline(violations, baselineEntries) {
  return compareWithBaseline(violations, baselineEntries, (entry) => `${entry.entry} -> ${entry.target}`)
}

function main(argv) {
  const root = REPO_ROOT
  const scan = collectLoopKernelBoundaryScan({ root })
  const transitive = collectLoopKernelTransitiveScan({ root })
  if (argv.includes('--write-baseline')) {
    fs.writeFileSync(BASELINE_FILE, renderBaseline(scan.violations))
    fs.writeFileSync(TRANSITIVE_BASELINE_FILE, renderTransitiveBaseline(transitive.violations))
    process.stdout.write(
      `[loop-boundary] wrote direct baseline with ${scan.violations.length} entries and transitive baseline with ${transitive.violations.length} entries\n`,
    )
    return 0
  }
  const baseline = readBaseline()
  const direct = compareWithBaseline(scan.violations, baseline)
  const transitiveBaseline = readTransitiveBaseline()
  const closure = compareTransitiveWithBaseline(transitive.violations, transitiveBaseline)
  const unresolved = [...scan.unresolved, ...transitive.unresolved]
  process.stdout.write(
    `[loop-boundary] scanned ${walkLoopFiles(path.join(root, 'server', 'services', 'loop')).length} loop files; `
    + `direct forbidden=${scan.violations.length} baseline=${baseline.length} new=${direct.added.length} stale=${direct.stale.length}; `
    + `transitive sensitive=${transitive.violations.length} baseline=${transitiveBaseline.length} new=${closure.added.length} stale=${closure.stale.length}; `
    + `unresolved=${unresolved.length}\n`,
  )
  if (direct.added.length > 0) {
    process.stderr.write('[loop-boundary] new forbidden host-layer import(s) under server/services/loop/:\n')
    for (const entry of direct.added) {
      process.stderr.write(`  - ${entry.from}:${entry.line ?? '?'} -> ${entry.target} (${entry.category})\n`)
    }
    process.stderr.write('  Move the host capability behind a port injected through the loop context, or record an explicit debt before widening the baseline.\n')
  }
  if (direct.stale.length > 0) {
    process.stderr.write('[loop-boundary] direct baseline entr(y/ies) no longer present; run `npm run boundary:baseline` to ratchet the baseline down:\n')
    for (const entry of direct.stale) {
      process.stderr.write(`  - ${entry.from} -> ${entry.target} (${entry.category})\n`)
    }
  }
  if (closure.added.length > 0) {
    process.stderr.write('[loop-boundary] newly reachable sensitive host layer(s) in the loop transitive closure:\n')
    for (const entry of closure.added) {
      process.stderr.write(`  - ${entry.entry} => ${entry.target} (${entry.category})\n`)
    }
    process.stderr.write('  Remove the host-service path or inject the capability as a port; do not widen the transitive baseline without an explicit debt update.\n')
  }
  if (closure.stale.length > 0) {
    process.stderr.write('[loop-boundary] transitive baseline entr(y/ies) no longer reachable; run `npm run boundary:baseline` to ratchet the baseline down:\n')
    for (const entry of closure.stale) {
      process.stderr.write(`  - ${entry.entry} => ${entry.target} (${entry.category})\n`)
    }
  }
  if (unresolved.length > 0) {
    process.stderr.write('[loop-boundary] unresolved or non-literal module load(s) fail closed:\n')
    for (const entry of unresolved) {
      process.stderr.write(`  - ${entry.file}:${entry.line ?? '?'} ${entry.specifier ?? ''} (${entry.reason})\n`)
    }
  }
  return direct.ok && closure.ok && unresolved.length === 0 ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
