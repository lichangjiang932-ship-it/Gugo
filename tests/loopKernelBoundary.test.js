import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  collectAliasLikeImports,
  collectLoopKernelBoundaryScan,
  collectLoopKernelBoundaryViolations,
  collectLoopKernelTransitiveViolations,
  collectRelativeImports,
  collectUnresolvedModuleLoads,
  compareTransitiveWithBaseline,
  compareWithBaseline,
  forbiddenCategory,
  readBaseline,
  readTransitiveBaseline,
  renderBaseline,
  renderTransitiveBaseline,
} from '../scripts/check-loop-kernel-boundary.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-loop-kernel-boundary.mjs')
const BASELINE = path.join(REPO_ROOT, 'scripts', 'loop-kernel-boundary-baseline.json')
const TRANSITIVE_BASELINE = path.join(REPO_ROOT, 'scripts', 'loop-kernel-boundary-transitive-baseline.json')

function writeFile(root, relative, content = 'export const value = 1\n') {
  const full = path.join(root, relative)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}

test('loop direct and transitive host-layer reachability match the exact frozen baselines', () => {
  const scan = collectLoopKernelBoundaryScan({ root: REPO_ROOT })
  const violations = scan.violations
  const baseline = readBaseline()
  assert.deepEqual(baseline, [], 'the direct kernel boundary must stay empty')
  assert.deepEqual(scan.unresolved, [])
  assert.deepEqual(compareWithBaseline(violations, baseline), { ok: true, added: [], stale: [] })
  const onDisk = fs.readFileSync(BASELINE, 'utf8').replaceAll('\r\n', '\n')
  assert.equal(onDisk, renderBaseline(violations), 'run `npm run boundary:baseline` to ratchet the exact baseline')

  const transitive = collectLoopKernelTransitiveViolations({ root: REPO_ROOT })
  const transitiveBaseline = readTransitiveBaseline()
  assert.deepEqual(transitiveBaseline, [], 'the transitive kernel boundary must stay empty')
  assert.deepEqual(compareTransitiveWithBaseline(transitive, transitiveBaseline), { ok: true, added: [], stale: [] })
  const transitiveOnDisk = fs.readFileSync(TRANSITIVE_BASELINE, 'utf8').replaceAll('\r\n', '\n')
  assert.equal(
    transitiveOnDisk,
    renderTransitiveBaseline(transitive),
    'run `npm run boundary:baseline` to ratchet the exact transitive baseline',
  )
})

test('collectRelativeImports covers static, re-export, literal dynamic import, and literal require forms', () => {
  const source = [
    "import { a } from './a.js'",
    "export { b } from './b.js'",
    "export * from './c.js'",
    "const dynamicModule = import('./d.js')",
    "const required = require('./e.js')",
    "import external from 'node:fs'",
    "const dynamicVariable = import(target)",
  ].join('\n')
  assert.deepEqual(
    collectRelativeImports(source, { file: 'fixture.js' }).map((entry) => entry.specifier),
    ['./a.js', './b.js', './c.js', './d.js', './e.js'],
  )
})

test('forbidden target categories cover every concrete host layer named by KERNEL_BOUNDARY.md', () => {
  assert.equal(forbiddenCategory('server/db.js'), 'database')
  assert.equal(forbiddenCategory('server/routes/turns.js'), 'routes')
  assert.equal(forbiddenCategory('server/adapters/fsShellTools.js'), 'adapters')
  assert.equal(forbiddenCategory('server/plugins/pluginRegistry.js'), 'plugins')
  assert.equal(forbiddenCategory('server/mcp/mcpManager.js'), 'mcp')
  assert.equal(forbiddenCategory('server/llm/adapters/openai.js'), 'llm')
  assert.equal(forbiddenCategory('server/migrations/v93TurnExecutionFencing.js'), 'migrations')
  assert.equal(forbiddenCategory('server/services/toolLoopHeuristics.js'), 'host-facade')
  assert.equal(forbiddenCategory('server/services/toolLoopRuntime.js'), 'host-facade')
  assert.equal(forbiddenCategory('server/services/loopHostServices.js'), 'host-facade')
  assert.equal(forbiddenCategory('server/services/toolDispatchCapabilities.js'), 'host-facade')
  assert.equal(forbiddenCategory('server/services/localToolDispatch.js'), 'host-facade')
  assert.equal(forbiddenCategory('server/services/artifactToolDispatch.js'), 'host-facade')
  assert.equal(forbiddenCategory('src/lib/officeExport/documentExport.js'), 'ui')
  assert.equal(forbiddenCategory('desktop/main.js'), 'ui')
  assert.equal(forbiddenCategory('shared/turnEvents.js'), null)
  assert.equal(forbiddenCategory('server/services/loop/runtimeState.js'), null)
  assert.equal(forbiddenCategory('server/utils/logger.js'), null)
})

test('synthetic loop violations detect new edges, allow pure imports, and reject stale baseline entries', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-loop-boundary-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeFile(root, 'shared/pure.js')
  writeFile(root, 'server/utils/helper.js')
  writeFile(root, 'server/db.js')
  writeFile(root, 'server/routes/turns.js')
  writeFile(root, 'server/adapters/fsShellTools.js')
  writeFile(root, 'server/plugins/pluginRegistry.js')
  writeFile(root, 'server/mcp/mcpManager.js')
  writeFile(root, 'src/lib/officeExport/documentExport.js')
  writeFile(root, 'server/services/loop/runtimeState.js')
  writeFile(root, 'server/services/loop/fixture.js', [
    "import { pure } from '../../../shared/pure.js'",
    "import { helper } from '../../utils/helper.js'",
    "import { state } from './runtimeState.js'",
    "import { db } from '../../db.js'",
    "import { route } from '../../routes/turns.js'",
    "import { shell } from '../../adapters/fsShellTools.js'",
    "import { registry } from '../../plugins/pluginRegistry.js'",
    "import { mcp } from '../../mcp/mcpManager.js'",
    "import { exporter } from '../../../src/lib/officeExport/documentExport.js'",
    "const lazy = import('../../adapters/fsShellTools.js')",
    "const dynamic = import(computedSpecifier)",
  ].join('\n'))

  const violations = collectLoopKernelBoundaryViolations({ root })
  assert.deepEqual(
    violations.map((entry) => [entry.from, entry.target, entry.category]),
    [
      ['server/services/loop/fixture.js', 'server/adapters/fsShellTools.js', 'adapters'],
      ['server/services/loop/fixture.js', 'server/db.js', 'database'],
      ['server/services/loop/fixture.js', 'server/mcp/mcpManager.js', 'mcp'],
      ['server/services/loop/fixture.js', 'server/plugins/pluginRegistry.js', 'plugins'],
      ['server/services/loop/fixture.js', 'server/routes/turns.js', 'routes'],
      ['server/services/loop/fixture.js', 'src/lib/officeExport/documentExport.js', 'ui'],
    ],
  )

  const newEdge = compareWithBaseline(violations, [])
  assert.equal(newEdge.ok, false)
  assert.equal(newEdge.added.length, 6)
  assert.equal(newEdge.stale.length, 0)

  const staleEdge = compareWithBaseline(violations, [
    ...violations.map(({ from, target, category }) => ({ from, target, category })),
    { from: 'server/services/loop/old.js', target: 'server/db.js', category: 'database' },
  ])
  assert.equal(staleEdge.ok, false)
  assert.equal(staleEdge.stale.length, 1)
})

test('collectUnresolvedModuleLoads flags non-literal dynamic import and require calls', () => {
  const source = [
    "const a = import('./literal.js')",
    "const b = import(computed)",
    "const c = require('./literal.cjs')",
    'const d = require(computed)',
  ].join('\n')
  assert.deepEqual(collectUnresolvedModuleLoads(source), [
    { kind: 'dynamic-import', line: 2 },
    { kind: 'require', line: 4 },
  ])
})

test('unresolved relative imports and non-literal loads fail closed in the loop scanner', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-loop-unresolved-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeFile(root, 'server/services/loop/broken.js', [
    "import { missing } from './does-not-exist.js'",
    'const dynamic = import(target)',
  ].join('\n'))
  const scan = collectLoopKernelBoundaryScan({ root })
  assert.deepEqual(scan.unresolved.map((entry) => [entry.file, entry.reason]), [
    ['server/services/loop/broken.js', 'unresolved-relative-import'],
    ['server/services/loop/broken.js', 'non-literal-dynamic-import'],
  ])
})

test('transitive scan catches sensitive host layers reached through an allowed host service', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-loop-transitive-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeFile(root, 'server/adapters/fsShellTools.js')
  writeFile(root, 'server/services/hostFacade.js', "export { shell } from '../adapters/fsShellTools.js'\n")
  writeFile(root, 'server/services/loop/runtime.js', "export { facade } from '../hostFacade.js'\n")
  const direct = collectLoopKernelBoundaryViolations({ root })
  assert.deepEqual(direct, [], 'the direct edge points to an allowed host service')
  const transitive = collectLoopKernelTransitiveViolations({ root, entries: ['server/services/loop/runtime.js'] })
  assert.deepEqual(transitive, [{
    entry: 'server/services/loop/runtime.js',
    target: 'server/adapters/fsShellTools.js',
    category: 'adapters',
  }])
  const added = compareTransitiveWithBaseline(transitive, [])
  assert.equal(added.ok, false)
  assert.equal(added.added.length, 1)
  const stale = compareTransitiveWithBaseline(transitive, [
    ...transitive,
    { entry: 'server/services/loop/runtime.js', target: 'server/db.js', category: 'database' },
  ])
  assert.equal(stale.ok, false)
  assert.equal(stale.stale.length, 1)
})

test('alias-like local specifiers are reported instead of bypassing the relative resolver', () => {
  const source = [
    "import { db } from '@/server/db.js'",
    "export { x } from '~/server/adapters/fsShellTools.js'",
    "const lazy = import('#server/services/hidden.js')",
    "import external from 'node:fs'",
  ].join('\n')
  assert.deepEqual(collectAliasLikeImports(source), [
    { specifier: '@/server/db.js', line: 1 },
    { specifier: '~/server/adapters/fsShellTools.js', line: 2 },
    { specifier: '#server/services/hidden.js', line: 3 },
  ])
})

test('boundary CLI passes on the repository and is wired into deps:check', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, NODE_TEST_CONTEXT: '' },
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const summary = result.stdout.match(
    /direct forbidden=(\d+) baseline=(\d+) new=0 stale=0; transitive sensitive=(\d+) baseline=(\d+) new=0 stale=0; unresolved=0/u,
  )
  assert.ok(summary, result.stdout)
  assert.equal(Number(summary[1]), readBaseline().length)
  assert.equal(Number(summary[3]), readTransitiveBaseline().length)

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['boundary:check'], 'node scripts/check-loop-kernel-boundary.mjs --check')
  assert.equal(pkg.scripts['boundary:baseline'], 'node scripts/check-loop-kernel-boundary.mjs --write-baseline')
  assert.match(pkg.scripts['deps:check'], /generate-loop-dependency-manifest\.mjs --check && node scripts\/check-loop-kernel-boundary\.mjs --check/u)
})
