import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { readStartupCoreBuildInputs, selectAffectedTests } from '../scripts/select-affected-tests.mjs'
import { STARTUP_CORE_BUILD_INPUTS } from '../server/services/backendBuildIdentity.js'

function fixture(t, files) {
  const root = path.resolve('fixture')
  const relative = (file) => path.relative(root, file).replaceAll('\\', '/')
  t.mock.method(fs, 'existsSync', (file) => relative(file) === 'tests' || Object.hasOwn(files, relative(file)))
  t.mock.method(fs, 'readdirSync', () => Object.keys(files).map((file) => ({
    parentPath: path.join(root, path.dirname(file)), name: path.basename(file), isFile: () => true,
  })))
  t.mock.method(fs, 'readFileSync', (file) => files[relative(file)])
  return { root, maxTests: Infinity }
}

test('JSX changes prioritize the host boundary scan even without a direct import', (t) => {
  const boundary = 'tests/hostUiBoundary.test.js'
  const options = fixture(t, { [boundary]: '', 'tests/Widget.test.js': '' })
  assert.deepEqual(selectAffectedTests(['src/components/Widget.jsx'], { ...options, maxTests: 1 }), [boundary])
  assert.deepEqual(selectAffectedTests(['src/components/Widget.jsx'], options), ['tests/Widget.test.js', boundary])
  assert.deepEqual(selectAffectedTests(['server/Widget.jsx'], options), ['tests/Widget.test.js'])
})

test('generic words, partial filenames and other directories do not imply dependencies', (t) => {
  const options = fixture(t, {
    'tests/runtime.test.js': 'const context = "runtime"',
    'tests/runtimeState.test.js': "import '../server/other/runtime.js'",
    'tests/events.test.js': "import '../server/eventsExtra.js'",
    'tests/unit/consumer.test.jsx': "await import('../../server/loop/runtime.js')",
    'tests/source.test.js': "readFileSync('server/events.js')",
  })
  assert.deepEqual(selectAffectedTests(['server/loop/runtime.js', 'server/events.js'], options),
    ['tests/source.test.js', 'tests/unit/consumer.test.jsx'])
})

test('broad changes cover distinct dependencies, core smoke and every changed test before applying limits', (t) => {
  const sources = Array.from({ length: 12 }, (_, i) => 'server/module' + i + '.js')
  const smoke = ['tests/serverWiring.test.js', 'tests/loopRuntime.test.js', 'tests/turnEvents.test.js']
  const explicit = ['tests/pluginLifecycle.test.js', 'tests/unit/z.test.jsx']
  const files = Object.fromEntries([...smoke, ...explicit].map((file) => [file, '']))
  for (let i = 0; i < 50; i++) files['tests/a' + i + '.test.js'] = "import '../server/module0.js'"
  files['tests/zConsumer.test.js'] = "require('../server/module11')"
  const options = fixture(t, files)
  const changes = [...sources, ...explicit, 'tests/removed.test.js']
  const result = selectAffectedTests(changes, options)
  assert.equal(result.length, 24 + smoke.length + explicit.length)
  for (const file of [...explicit, ...smoke, 'tests/zConsumer.test.js']) assert.ok(result.includes(file), file)
  assert.deepEqual(selectAffectedTests(changes.reverse(), options), result)
  assert.deepEqual(selectAffectedTests(explicit, { ...options, maxTests: 1 }), explicit)
})

const golden = 'tests/artifactIntentGolden.test.js'
const identity = 'tests/backendBuildIdentity.test.js'
const documents = 'tests/documentWorkflowEval.test.js'
const soak = 'tests/desktopSoak.test.js'

test('the selector reads exactly the startup inputs used by the running backend', () => {
  assert.deepEqual(readStartupCoreBuildInputs(process.cwd()), STARTUP_CORE_BUILD_INPUTS)
})

test('unsupported startup input expressions cannot silently produce a partial selection', (t) => {
  const options = fixture(t, {
    [identity]: '',
    'server/services/backendBuildIdentity.js': `
      export const STARTUP_CORE_BUILD_INPUTS = Object.freeze(['package.json', ...otherInputs])
    `,
  })
  assert.throws(() => selectAffectedTests(['config/models.capabilities.json'], options), /STARTUP_CORE_BUILD_INPUTS/)
})

test('--push infers all four checks from real project inputs without changed tests', () => {
  const changes = [
    './shared/artifactIntentSupport.js', './config/models.capabilities.json',
    './.github/workflows/document-workflows.yml', './scripts/desktop-soak.mjs',
  ]
  const output = execFileSync(process.execPath, [
    'scripts/select-affected-tests.mjs', '--push', '--files', changes.join(','),
  ], { encoding: 'utf8' })
  const selected = output.trim().split(': ').at(-1).split(', ')
  for (const file of [golden, identity, documents, soak]) assert.ok(selected.includes(file), output)
})

test('single source, startup input and workflow changes select their behavioral checks', (t) => {
  const options = fixture(t, {
    [golden]: '', [identity]: '', [documents]: '', [soak]: '',
    'server/services/backendBuildIdentity.js': `
      export const STARTUP_CORE_BUILD_INPUTS = Object.freeze( /* 'config/unrelated.json' */ [
        'package.json', 'config/models.capabilities.json', 'shared/artifactIntentRules.js',
        'server/services/previousName.js',
      ])
    `,
  })
  for (const [file, expected] of [
    ['./shared/artifactIntentRules.js', [golden, identity]],
    ['./shared/artifactIntentSupport.js', [golden]],
    ['./shared/artifactIntent.js', [golden]],
    ['./shared/artifactRevisionMode.js', [golden]],
    ['./shared/artifactRedoIntent.js', [golden]],
    ['./shared/singleFileHtmlIntent.js', [golden]],
    ['./shared/toolFreeResponseIntent.js', [golden]],
    ['./server/services/loop/artifactIntent.js', [golden]],
    ['./server/services/artifactIntent.js', [golden]],
    ['./server/services/backendBuildIdentity.js', [identity]],
    ['package.json', [identity]],
    ['.\\config\\models.capabilities.json', [identity]],
    ['./server/services/previousName.js', [identity]],
    ['./scripts/eval-document-workflows.mjs', [documents]],
    ['./server/services/windowsVisualRenderer.js', [documents]],
    ['./.github/workflows/document-workflows.yml', [documents]],
    ['./scripts/desktop-soak.mjs', [soak]],
    ['./scripts/desktop-soak-probe.cjs', [soak]],
    ['./scripts/desktop-soak-stream.mjs', [soak]],
    ['./desktop/memory.js', [soak]],
    ['./scripts/other/desktop-soak.mjs', []],
    ['./config/unrelated.json', []],
    ['./.github/workflows/ci.yml', []],
  ]) assert.deepEqual(selectAffectedTests([file], options), expected, file)

  const rename = ['./server/services/previousName.js', './server/services/newName.js']
  assert.deepEqual(selectAffectedTests(rename, options), [identity])
})

test('core checks share the inferred budget even when many higher-scoring tests compete', (t) => {
  const sources = Array.from({ length: 40 }, (_, i) => 'server/feature' + i + '.js')
  const smoke = ['tests/serverWiring.test.js', 'tests/loopRuntime.test.js', 'tests/turnEvents.test.js']
  const core = [golden, identity, documents, soak]
  const files = Object.fromEntries([...smoke, ...core].map(file => [file, '']))
  for (const source of sources) {
    files['tests/' + path.basename(source, '.js') + '.test.js'] = "import '../" + source + "'"
  }
  const options = fixture(t, files)
  const changes = [
    ...sources, './shared/artifactIntentRules.js', './server/services/backendBuildIdentity.js',
    './scripts/eval-document-workflows.mjs', './scripts/desktop-soak-probe.cjs',
  ]
  const result = selectAffectedTests(changes, options)
  assert.equal(result.length, smoke.length + 24)
  for (const file of [...smoke, ...core]) assert.ok(result.includes(file), file)
  assert.deepEqual(selectAffectedTests(changes.toReversed(), options), result)
  assert.equal(selectAffectedTests(changes, { root: options.root }).length, smoke.length + 6)
  assert.deepEqual(selectAffectedTests(changes, { ...options, maxTests: 0 }), smoke.toSorted())
  assert.equal(selectAffectedTests([...changes, golden, golden], options).length, smoke.length + 24 + 1)
})

test('a deleted core test cannot consume a slot or be passed to the runner', (t) => {
  const options = fixture(t, { 'tests/other.test.js': "import '../scripts/desktop-soak-probe.cjs'" })
  const changes = [soak, './scripts/desktop-soak-probe.cjs']
  assert.deepEqual(selectAffectedTests(changes, { ...options, maxTests: 1 }), ['tests/other.test.js'])
})
