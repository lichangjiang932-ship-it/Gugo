#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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

function moduleTokens(file) {
  const rel = toPosix(file)
  const ext = path.posix.extname(rel)
  const stem = path.posix.basename(rel, ext)
  const tokens = new Set()
  if (stem.length >= 4 && !['index', 'utils', 'types', 'helpers', 'styles'].includes(stem.toLowerCase())) {
    tokens.add(stem)
  }
  const withoutExt = ext ? rel.slice(0, -ext.length) : rel
  if (withoutExt.includes('/')) tokens.add(withoutExt)
  return [...tokens]
}

/**
 * Deterministically map changed source/test files to directly affected fast
 * behavioral tests so pre-commit exercises behavior, not only static gates.
 */
export function selectAffectedTests(changedFiles, {
  root = process.cwd(),
  maxTests = MAX_DEFAULT_TESTS,
} = {}) {
  const normalized = [...new Set((changedFiles || []).map(toPosix).filter(Boolean))]
  const selected = new Set()
  const sourceTargets = []

  for (const file of normalized) {
    if (file.startsWith('docs/') || file.endsWith('.md')) continue
    if (isTestFile(file) && fs.existsSync(path.join(root, file))) {
      if (!SLOW_OR_META_TESTS.has(file)) selected.add(file)
      continue
    }
    if (/^(?:server|src|shared|scripts|desktop|bin|benchmarks)\//u.test(file) && /\.(?:[cm]?js|jsx|css)$/u.test(file)) {
      sourceTargets.push(file)
    }
  }

  if (sourceTargets.length > 0 && selected.size < maxTests) {
    const candidates = listFastTests(root)
    const tokenGroups = sourceTargets.map((file) => ({
      file,
      tokens: moduleTokens(file),
      lowerStem: path.posix.basename(file, path.posix.extname(file)).toLowerCase(),
    }))

    // Pass 1: direct filename match (e.g. contextCompactionExecution -> contextCompactionIntegrity)
    for (const testFile of candidates) {
      if (selected.size >= maxTests) break
      const lowerTest = path.posix.basename(testFile).replace(/\.test\.jsx?$/u, '').toLowerCase()
      for (const group of tokenGroups) {
        if (group.lowerStem.length >= 5 && (lowerTest.includes(group.lowerStem) || group.lowerStem.includes(lowerTest))) {
          selected.add(testFile)
          break
        }
      }
    }

    // Pass 2: explicit import/source reference inside fast tests
    if (selected.size < maxTests) {
      const allTokens = [...new Set(tokenGroups.flatMap((g) => g.tokens))]
      for (const testFile of candidates) {
        if (selected.size >= maxTests) break
        if (selected.has(testFile)) continue
        const body = fs.readFileSync(path.join(root, testFile), 'utf8')
        if (allTokens.some((tok) => body.includes(tok))) {
          selected.add(testFile)
        }
      }
    }
  }

  return [...selected].sort().slice(0, maxTests)
}

function readStagedFiles(root) {
  const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
    cwd: root,
    encoding: 'utf8',
  })
  return out.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
}



function main(argv) {
  const root = process.cwd()
  const run = argv.includes('--run')
  const filesIdx = argv.indexOf('--files')
  const files = filesIdx >= 0 && argv[filesIdx + 1]
    ? argv[filesIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
    : readStagedFiles(root)
  const selected = selectAffectedTests(files, { root })
  if (selected.length === 0) {
    console.log('[affected-tests] no directly affected fast behavioral tests for staged changes')
    return 0
  }
  console.log(`[affected-tests] selected ${selected.length} test file(s): ${selected.join(', ')}`)
  if (!run) return 0
  const runner = fs.existsSync(path.join(root, 'scripts/run-tests.js'))
    ? ['scripts/run-tests.js'] : ['--import', './scripts/testEnvironment.mjs', '--test']
  const res = spawnSync(process.execPath, [...runner, ...selected], {
    cwd: root,
    env: gitChildEnvironment(root),
    stdio: 'inherit',
  })
  return res.status ?? 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
