import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { stageWebRelease, WEB_RELEASE_ENTRIES } from '../scripts/release/package-web.mjs'
import { collectStaticModuleGraph } from './helpers/staticModuleGraph.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), 'utf8')

function createReleaseFixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-release-fixture-'))
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const directories = new Set(['bin', 'dist', 'server', 'shared', 'sdk', 'seed', 'plugins', 'resources/licenses'])
  for (const entry of WEB_RELEASE_ENTRIES) {
    const target = path.join(rootDir, entry)
    if (directories.has(entry)) {
      fs.mkdirSync(target, { recursive: true })
      fs.writeFileSync(path.join(target, '.release-fixture'), entry)
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, entry)
    }
  }
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({
    name: 'gugo',
    version: '1.2.3',
    type: 'module',
    bin: { gugo: './bin/yma-cli.js' },
  }))
  fs.writeFileSync(path.join(rootDir, 'bin', 'yma-cli.js'), `#!/usr/bin/env node
import fs from 'node:fs'
const metadata = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
if (process.argv.includes('--version')) process.stdout.write(\`\${metadata.version}\\n\`)
else if (process.argv.includes('--help')) process.stdout.write('Usage: gugo fixture\\n  gugo run\\n')
else process.exitCode = 2
`)
  fs.writeFileSync(path.join(rootDir, 'dist', 'index.html'), '<!doctype html>')
  fs.writeFileSync(path.join(rootDir, 'server', 'start.js'), '')
  fs.writeFileSync(path.join(rootDir, 'resources', 'licenses', 'LGPL-3.0.txt'), 'LGPL fixture')
  return rootDir
}

test('Web release staging contains a complete runnable distribution and is repeatable', (t) => {
  const rootDir = createReleaseFixture(t)
  const outputDir = path.join(rootDir, 'output')
  const first = stageWebRelease({ rootDir, outputDir })

  assert.equal(first.packageDirectoryName, 'gugo-1.2.3-web')
  const prepare = JSON.parse(read('package.json')).scripts.prepare
  assert.equal(prepare, 'node scripts/install-git-hooks.mjs')
  const hookScript = prepare.slice('node '.length)
  assert.equal(fs.existsSync(path.join(first.stageDir, hookScript)), true, 'npm ci needs the prepare script')
  for (const entry of WEB_RELEASE_ENTRIES) {
    assert.equal(fs.existsSync(path.join(first.stageDir, entry)), true, `missing ${entry}`)
  }
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /npm ci --omit=dev/)
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /npm run serve/)
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /node bin\/yma-cli\.js --version/)
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /node bin\/yma-cli\.js --help/)
  assert.equal(fs.existsSync(path.join(first.stageDir, 'bin', 'yma-cli.js')), true)
  assert.equal(fs.existsSync(path.join(first.stageDir, 'docs', 'CLI.md')), true)
  assert.equal(fs.existsSync(path.join(first.stageDir, 'docs', 'CONTEXT_COMPACTION.md')), true)
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /docs\/CONTEXT_COMPACTION\.md/)
  assert.match(readFrom(first.stageDir, 'README-WEB.md'), /lossy continuation aids/)
  assert.equal(execFileSync(process.execPath, [path.join(first.stageDir, 'bin', 'yma-cli.js'), '--version'], {
    encoding: 'utf8',
  }).trim(), '1.2.3')
  assert.match(execFileSync(process.execPath, [path.join(first.stageDir, 'bin', 'yma-cli.js'), '--help'], {
    encoding: 'utf8',
  }), /^Usage:.*gugo run/ms)
  assert.equal(fs.existsSync(path.join(first.stageDir, 'resources', 'licenses', 'LGPL-3.0.txt')), true)

  fs.writeFileSync(path.join(first.stageDir, 'stale.txt'), 'stale')
  const second = stageWebRelease({ rootDir, outputDir })
  assert.equal(fs.existsSync(path.join(second.stageDir, 'stale.txt')), false)
})

test('Web release staging refuses a build without dist/index.html', (t) => {
  const rootDir = createReleaseFixture(t)
  fs.rmSync(path.join(rootDir, 'dist', 'index.html'))
  assert.throws(
    () => stageWebRelease({ rootDir, outputDir: path.join(rootDir, 'output') }),
    /dist\/index\.html/,
  )
})

test('Windows startup diagnostics are opt-in and cannot publish or replace release gates', () => {
  const diagnostics = read('.github/workflows/windows-process-guard.yml')
  assert.match(diagnostics, /^on:\s*\r?\n\s+workflow_dispatch:/m)
  assert.doesNotMatch(diagnostics, /^\s+(?:push|pull_request|schedule|workflow_run|workflow_call):/m)
  assert.match(diagnostics, /permissions:\s*\r?\n\s+contents: read/)
  assert.match(diagnostics, /persist-credentials: false/)
  assert.doesNotMatch(diagnostics, /(?:contents|id-token|attestations): write/)
  assert.doesNotMatch(diagnostics, /publish-github-release|desktop:publish|git push/)
  assert.match(read('.github/workflows/release.yml'), /needs:\s*\[target, ci\]/)
})

test('Release workflow is gated by reusable CI and never overwrites a published release', () => {
  const ci = read('.github/workflows/ci.yml')
  const release = read('.github/workflows/release.yml')
  const publisher = read('scripts/release/publish-github-release.mjs')
  const releaseDocs = read('docs/DESKTOP_RELEASES.md')
  const packageMetadata = JSON.parse(read('package.json'))
  const offlineGate = ci.match(
    /- name: Offline agent capability gate[\s\S]*?(?=\n\s+- name:)/,
  )?.[0] || ''
  assert.match(ci, /workflow_call:/)
  assert.match(ci, /checkout_ref:/)
  const qualityJob = ci.match(/\n {2}quality-gates:[\s\S]*?(?=\n {2}[a-z][a-z-]+:|$)/)?.[0] || ''
  assert.match(qualityJob, /run:\s*npm run lint\s*$/m)
  assert.match(qualityJob, /run:\s*npm run typecheck\s*$/m)
  assert.match(qualityJob, /run:\s*npm run audit:functions -- --check\s*$/m)
  assert.match(qualityJob, /run:\s*npm run debt:check\s*$/m)
  assert.match(qualityJob, /run:\s*npm run deps:check\s*$/m)
  assert.match(qualityJob, /run:\s*npm run i18n:keys\s*$/m)
  assert.match(qualityJob, /run:\s*npm run i18n:check\s*$/m)
  assert.match(qualityJob, /run:\s*npm run verify:receipt:check\s*$/m)
  assert.match(offlineGate, /run:\s*npm run eval:offline\s*$/m)
  assert.doesNotMatch(offlineGate, /--eval-suite/)
  assert.equal(packageMetadata.scripts['eval:offline'], 'node scripts/run-tests.js offline-eval')
  assert.match(ci, /npm run test:coverage/)
  const coverageJob = ci.match(/\n {2}coverage:[\s\S]*?(?=\n {2}[a-z][a-z-]+:|$)/)?.[0] || ''
  assert.match(coverageJob, /timeout-minutes: 50/)
  assert.match(coverageJob, /TEST_COVERAGE_TIMEOUT_MS: 2400000/)
  assert.match(coverageJob, /TEST_CONCURRENCY: 1/)
  assert.doesNotMatch(coverageJob, /continue-on-error|COVERAGE_(?:LINES|FUNCTIONS|BRANCHES):\s*0\b/)
  assert.match(ci, /npm run audit:prod/)
  assert.match(ci, /gitleaks\/gitleaks-action/)
  assert.match(ci, /docker build --tag gugo:ci/)
  assert.match(release, /Windows differential update blockmap was not generated/)
  assert.match(release, /uses:\s*\.\/\.github\/workflows\/ci\.yml/)
  assert.match(release, /needs:\s*\[target, ci\]/)
  assert.match(release, /npm run desktop:check/)
  assert.match(release, /scripts\/release\/package-web\.mjs/)
  assert.match(release, /scripts\/release\/verify-web-release\.ps1/)
  assert.match(release, /GITHUB_TOKEN:\s*\$\{\{ github\.token \}\}/)
  assert.match(release, /node scripts\/release\/publish-github-release\.mjs/)
  assert.match(release, /--commit \$releaseCommit/)
  assert.doesNotMatch(release, /\bgh(?:\.exe)?\s+release\b/)
  assert.doesNotMatch(releaseDocs, /\bgh(?:\.exe)?\s+release\b/)
  assert.match(publisher, /generate_release_notes:\s*true/)
  assert.match(publisher, /git\/ref\/tags\/\$\{encodeURIComponent\(tag\)\}/)
  assert.match(publisher, /target_commitish:\s*commit/)
  assert.match(publisher, /Published GitHub Release[^\n]*already exists and is immutable/)
  assert.match(publisher, /releases\/assets\/\$\{asset\.id\}/)
  assert.match(publisher, /uploadsBaseUrl[^\n]*\/assets\?name=/)
  assert.match(publisher, /Draft GitHub Release contains unexpected assets/)
  assert.ok(
    publisher.indexOf('verifyRemoteAssets(uploadedAssets, assets)')
      < publisher.indexOf('await publishDraft('),
    'remote asset verification must complete before the draft is published',
  )
  const verification = read('scripts/release/verify-web-release.ps1')
  assert.match(verification, /THIRD_PARTY_NOTICES\.md/)
  assert.match(verification, /bin\/yma-cli\.js/)
  assert.match(verification, /docs\/CLI\.md/)
  assert.match(verification, /'--version'/)
  assert.match(verification, /'--help'/)
  assert.match(verification, /CLI reported version/)
  assert.match(verification, /CLI --help output is incomplete/)
  assert.match(verification, /resources\/licenses\/LGPL-3\.0\.txt/)
  assert.match(verification, /RedirectStandardOutput/)
  assert.match(verification, /RedirectStandardError/)
  assert.match(verification, /Read-ServerDiagnostics/)
})

test('Release full offline gate cannot omit compaction fidelity', () => {
  const release = read('.github/workflows/release.yml')
  const ci = read('.github/workflows/ci.yml')
  const runner = read('scripts/run-tests.js')
  const fullGate = read('tests/offlineCapabilityEval.test.js')
  const suite = read('tests/offline-evals/compactionFidelity.eval.js')
  const offlineGate = ci.match(
    /- name: Offline agent capability gate[\s\S]*?(?=\n\s+- name:)/,
  )?.[0] || ''

  assert.match(release, /uses:\s*\.\/\.github\/workflows\/ci\.yml/)
  assert.match(release, /needs:\s*\[target, ci\]/)
  assert.match(offlineGate, /run:\s*npm run eval:offline\s*$/m)
  assert.doesNotMatch(offlineGate, /--eval-suite/)
  assert.match(
    runner,
    /selector === 'offline-eval'\) return \['tests\/offlineCapabilityEval\.test\.js'\]/,
  )
  assert.match(fullGate, /REQUIRED_FULL_GATE_SUITE_IDS[\s\S]*?'compaction-fidelity'/)
  assert.match(suite, /id:\s*'compaction-fidelity'/)
})

test('CI workflow pins checkout and Node setup actions to immutable commits', () => {
  const ci = read('.github/workflows/ci.yml')
  const checkoutRefs = [...ci.matchAll(/actions\/checkout@([^\s#]+)/g)].map((match) => match[1])
  const setupNodeRefs = [...ci.matchAll(/actions\/setup-node@([^\s#]+)/g)].map((match) => match[1])

  assert.ok(checkoutRefs.length > 0, 'CI must use actions/checkout')
  assert.ok(setupNodeRefs.length > 0, 'CI must use actions/setup-node')
  assert.deepEqual(new Set(checkoutRefs), new Set(['11d5960a326750d5838078e36cf38b85af677262']))
  assert.deepEqual(new Set(setupNodeRefs), new Set(['49933ea5288caeca8642d1e84afbd3f7d6820020']))
  assert.doesNotMatch(ci, /actions\/(?:checkout|setup-node)@v4\b/)
})

test('CI keeps required Node 22 tests cross-platform and gates Node 20 and 24 runtimes', () => {
  const ci = read('.github/workflows/ci.yml')
  const release = read('.github/workflows/release.yml')
  const testJob = ci.match(/^ {2}test:\r?\n([\s\S]*?)(?=^ {2}[a-z0-9-]+:\r?$)/m)?.[0] || ''
  const compatibilityJob = ci.match(
    /^ {2}node-runtime-compatibility:\r?\n([\s\S]*?)(?=^ {2}[a-z0-9-]+:\r?$)/m,
  )?.[0] || ''
  const coverageJob = ci.match(
    /^ {2}coverage:\r?\n([\s\S]*?)(?=^ {2}[a-z0-9-]+:\r?$)/m,
  )?.[0] || ''

  assert.match(testJob, /name:\s*test \(\$\{\{ matrix\.os \}\}, Node \$\{\{ matrix\.node-version \}\}, shard \$\{\{ matrix\.shard \}\}\)/)
  assert.match(testJob, /os:\s*\[ubuntu-latest, windows-latest\]/)
  assert.match(testJob, /node-version:\s*\[22\.x\]/)
  assert.match(testJob, /shard:\s*\['1\/4', '2\/4', '3\/4', '4\/4'\]/)
  assert.match(testJob, /fail-fast:\s*false/)
  assert.doesNotMatch(testJob, /continue-on-error|^\s+(?:include|exclude):/m)
  assert.match(testJob, /ref:\s*\$\{\{ inputs\.checkout_ref \|\| github\.sha \}\}/)
  assert.match(
    testJob,
    /TEST_CONCURRENCY:\s*\$\{\{ runner\.os == 'Windows' && '1' \|\| '4' \}\}/,
  )
  assert.match(testJob, /- name:\s*Test\s*\r?\n\s*timeout-minutes:\s*45/)
  assert.match(testJob, /run:\s*npm test -- --ci-shard=\$\{\{ matrix\.shard \}\}/)
  assert.doesNotMatch(coverageJob, /--ci-shard|matrix\.shard/)
  assert.match(compatibilityJob, /runs-on:\s*ubuntu-latest/)
  assert.match(compatibilityJob, /node-version:\s*\[20\.19\.x, 24\.x\]/)
  assert.match(compatibilityJob, /node-version:\s*\$\{\{ matrix\.node-version \}\}/)
  assert.match(
    compatibilityJob,
    /run:\s*node --test --test-concurrency=1 tests\/dbMigrationRegistry\.test\.js tests\/runtimeReadiness\.test\.js/,
  )
  assert.match(compatibilityJob, /run:\s*npm run lint/)
  assert.match(compatibilityJob, /run:\s*npm run build/)
  assert.match(coverageJob, /TEST_CONCURRENCY:\s*1/)
  assert.match(coverageJob, /run:\s*\|\s*\r?\n\s*set -o pipefail\s*\r?\n\s*npm run test:coverage/)
  assert.match(coverageJob, /Summarize coverage results/)
  assert.match(coverageJob, /Upload coverage report log/)
  assert.match(release, /uses:\s*\.\/\.github\/workflows\/ci\.yml/)
  assert.match(release, /node-version:\s*22\.x/)
})

test('every CI gate and the release package test the same immutable commit', () => {
  const ci = read('.github/workflows/ci.yml')
  const release = read('.github/workflows/release.yml')
  const checkoutRefs = [...ci.matchAll(/^\s+ref: (.+)$/gm)].map(([, ref]) => ref.trim())
  assert.ok(checkoutRefs.length > 1)
  assert.deepEqual(new Set(checkoutRefs), new Set(['${{ inputs.checkout_ref || github.sha }}']))
  assert.match(release, /target:\s*\r?\n[\s\S]*?commit:\s*\$\{\{ steps\.commit\.outputs\.sha \}\}/)
  assert.match(release, /ref:\s*\$\{\{ github\.event_name == 'workflow_dispatch' && format\('refs\/tags\/\{0\}', inputs\.tag\) \|\| github\.sha \}\}/)
  assert.match(release, /git rev-parse --verify 'HEAD\^\{commit\}'/)
  assert.match(release, /\n {2}ci:\r?\n[\s\S]*?needs: target[\s\S]*?checkout_ref: \$\{\{ needs\.target\.outputs\.commit \}\}/)
  assert.match(release, /\n {2}release:\r?\n\s+needs: \[target, ci\][\s\S]*?ref: \$\{\{ needs\.target\.outputs\.commit \}\}/)
  assert.match(release, /git rev-parse --verify "refs\/tags\/\$env:RELEASE_TAG\^\{commit\}"/)
})

test('scheduled debt check is read-only, lightweight, and manually runnable', () => {
  const workflow = read('.github/workflows/debt-check.yml')
  const packageMetadata = JSON.parse(read('package.json'))

  assert.match(workflow, /schedule:\s*\r?\n\s+- cron:\s*'[^']+'/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /permissions:\s*\r?\n\s+contents:\s*read/)
  assert.match(workflow, /actions\/checkout@11d5960a326750d5838078e36cf38b85af677262/)
  assert.match(workflow, /persist-credentials:\s*false/)
  assert.match(workflow, /actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020/)
  assert.match(workflow, /node-version:\s*22\.x/)
  assert.match(workflow, /run:\s*npm run debt:check/)
  assert.doesNotMatch(workflow, /npm (?:ci|install)/)
  assert.equal(packageMetadata.scripts['debt:check'], 'node --test tests/codeDebt.test.js')
})

function isFrozenSourceManifest(source) {
  const manifest = JSON.parse(source)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false
  const entries = Object.entries(manifest)
  return entries.length > 0 && entries.every(([file, digest]) => (
    file && !path.posix.isAbsolute(file) && !file.includes('\\') && !file.includes(':')
    && !file.split('/').some((part) => !part || part === '..' || part === '.')
    && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
  ))
}

test('failed verification snapshots contain only relative paths and SHA-256 digests', () => {
  const base = 'docs/failed-verification-runs'
  for (const entry of fs.readdirSync(path.join(ROOT, base), { withFileTypes: true })) {
    const file = base + '/' + entry.name + '/frozen-source.json'
    if (entry.isDirectory() && fs.existsSync(path.join(ROOT, file))) {
      assert.ok(isFrozenSourceManifest(read(file)), file)
    }
  }
  const digest = 'a'.repeat(64)
  assert.ok(isFrozenSourceManifest(JSON.stringify({ 'src/main.js': digest })))
  for (const invalid of [{}, [digest], { '../outside': digest }, { file: [digest] }, { file: 'x'.repeat(64) }]) {
    assert.equal(isFrozenSourceManifest(JSON.stringify(invalid)), false)
  }
})

test('Release secret scanning cannot pass without scanning an explicit checkout ref', () => {
  const ci = read('.github/workflows/ci.yml')
  const ignoreEntries = read('.gitleaksignore')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))

  assert.match(ci, /if:\s*\$\{\{ inputs\.checkout_ref == '' \}\}[\s\S]*gitleaks\/gitleaks-action@ff98106e4c7b2bc287b24eaf42907196329070c7/)
  assert.match(ci, /name: Install pinned Gitleaks for explicit ref scan[\s\S]*if:\s*\$\{\{ inputs\.checkout_ref != '' \}\}/)
  assert.match(ci, /GITLEAKS_VERSION:\s*'8\.24\.3'/)
  assert.match(ci, /GITLEAKS_ARCHIVE_SHA256:\s*9991e0b2903da4c8f6122b5c3186448b927a5da4deef1fe45271c3793f4ee29c/)
  assert.match(ci, /name: Scan explicit release ref history with Gitleaks[\s\S]*target_sha="\$\(git rev-parse HEAD\)"[\s\S]*--log-opts="\$target_sha"/)

  const expectedFalsePositives = [
    'bc4b8a250e3b24d584ccfaa28f29070d011afc7d:tests/runtimeReadiness.test.js:generic-api-key:86',
    'bc4b8a250e3b24d584ccfaa28f29070d011afc7d:tests/evolutionOperations.test.js:generic-api-key:1322',
    'bc4b8a250e3b24d584ccfaa28f29070d011afc7d:tests/shellSession.test.js:generic-api-key:351',
  ]
  for (const fingerprint of expectedFalsePositives) {
    assert.equal(ignoreEntries.includes(fingerprint), true, `missing exact Gitleaks fingerprint ${fingerprint}`)
  }
  for (const entry of ignoreEntries) {
    assert.match(entry, /^[0-9a-f]{40}:[^:]+:[^:]+:\d+$/, `Gitleaks ignore must remain fingerprint-only: ${entry}`)
  }
})

test('Web release includes the transitive artifact and skill runtime closure without browser barrels', async (t) => {
  const runtimeFrontendEntries = [
    'src/data.js',
    'src/data/skillCatalog.js',
    'src/i18n/domains/skillsMarket.js',
    'src/lib/officeExport/documentExport.js',
    'src/lib/officeExport/officeCommon.js',
    'src/lib/officeExport/spreadsheetExport.js',
    'src/lib/pptCore.js',
    'src/lib/presentationExport/presentationParseHelpers.js',
    'src/lib/presentationExport/presentationParser.js',
    'src/lib/presentationPlanner.js',
  ]
  for (const entry of runtimeFrontendEntries) {
    assert.equal(WEB_RELEASE_ENTRIES.includes(entry), true, `missing runtime parser dependency ${entry}`)
  }
  const roots = ['server/services/artifactGen.js', 'server/services/artifactPublishing.js', 'server/services/skillRegistry.js', 'server/adapters/modelCapabilityRegistry.js']
  const graphs = roots.map((entry) => collectStaticModuleGraph(path.join(ROOT, entry)))
  const relative = (file, root = ROOT) => path.relative(root, file).split(path.sep).join('/')
  const files = new Set(graphs.flatMap((graph) => [...graph.files].map((file) => relative(file))))
  for (const graph of graphs) assert.deepEqual(graph.unresolvedLocalModules, [])
  assert.deepEqual([...files].filter(file => file.startsWith('src/')), [])
  const sharedParsers = [
    'shared/skillCatalog.js',
    'shared/officeExport/documentExport.js',
    'shared/officeExport/officeCommon.js',
    'shared/officeExport/spreadsheetExport.js',
    'shared/pptCore.js',
    'shared/presentationExport/presentationParseHelpers.js',
    'shared/presentationExport/presentationParser.js',
  ]
  for (const file of sharedParsers) assert.ok(files.has(file), 'missing shared runtime dependency ' + file)
  // The Web archive still exposes the old entry points to existing clients.
  // Verify their dependency graphs independently of the server graph.
  for (const entry of runtimeFrontendEntries) {
    const graph = collectStaticModuleGraph(path.join(ROOT, entry))
    assert.deepEqual(graph.unresolvedLocalModules, [])
    for (const file of graph.files) files.add(relative(file))
  }
  assert.deepEqual([...files].filter(file => file.startsWith('src/')).sort(), [...runtimeFrontendEntries].sort())
  for (const module of ['pptxMarkdownCompatibility', 'pptxMarkdownSource', 'pptxMarkdownChart']) {
    assert.equal(files.has(`server/services/${module}.js`), true, `${module} must be reachable through publishing`)
  }
  for (const file of files) {
    assert.equal(WEB_RELEASE_ENTRIES.some((entry) => file === entry || file.startsWith(`${entry}/`)), true,
      `runtime dependency is not packed: ${file}`)
  }
  const forbidden = ['src', 'src/lib', 'src/i18n', 'src/i18n/domains', 'src/lib/officeExport.js', 'src/lib/presentationExport.js', 'src/i18n/translations.js']
  for (const entry of forbidden) assert.equal(WEB_RELEASE_ENTRIES.includes(entry), false, `overbroad runtime entry: ${entry}`)

  const rootDir = createReleaseFixture(t)
  for (const file of files) {
    const target = path.join(rootDir, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(ROOT, file), target)
  }
  const { stageDir } = stageWebRelease({ rootDir, outputDir: path.join(rootDir, 'output') })
  for (const [index, entry] of roots.entries()) {
    const staged = collectStaticModuleGraph(path.join(stageDir, entry))
    assert.deepEqual(staged.unresolvedLocalModules, [])
    assert.deepEqual([...staged.files].map((file) => relative(file, stageDir)).sort(),
      [...graphs[index].files].map((file) => relative(file)).sort())
  }
  for (const entry of forbidden.filter((entry) => entry.endsWith('.js'))) {
    assert.equal(fs.existsSync(path.join(stageDir, entry)), false, `browser barrel leaked into the release: ${entry}`)
  }
  const registry = await import(pathToFileURL(path.join(stageDir, 'server/adapters/modelCapabilityRegistry.js')).href)
  const capabilities = JSON.parse(read('config/models.capabilities.json'))
  assert.deepEqual(registry.snapshotCapability('group/deepseek').effortLevels, capabilities['group/deepseek'].effortLevels)
  const compatibility = await import(pathToFileURL(path.join(stageDir, 'server/services/pptxMarkdownCompatibility.js')).href)
  assert.deepEqual(compatibility.canonicalPptxMarkdownSlides('# Ordinary page\n- Complete evidence')[0].bullets, ['Complete evidence'])
  for (const file of sharedParsers) {
    const legacy = file === 'shared/skillCatalog.js' ? 'src/data/skillCatalog.js' : file.replace('shared/', 'src/lib/')
    const wrapper = collectStaticModuleGraph(path.join(stageDir, legacy))
    assert.deepEqual(wrapper.unresolvedLocalModules, [])
    assert.ok([...wrapper.files].some(entry => relative(entry, stageDir) === file), legacy + ' must load ' + file)
  }
  const skills = await import(pathToFileURL(path.join(stageDir, 'src/data/skillCatalog.js')).href)
  const sharedSkills = await import(pathToFileURL(path.join(stageDir, 'shared/skillCatalog.js')).href)
  assert.equal(skills.SKILLS, sharedSkills.SKILLS)
  const copy = (await import(pathToFileURL(path.join(stageDir, 'src/i18n/domains/skillsMarket.js')).href)).default
  assert.equal(skills.SKILLS.find((skill) => skill.id === 'ppt').desc, copy.zh.builtInPptDescription)
})

test('Web distribution retains its advertised gugo/sdk export without installing or contacting dependencies', (t) => {
  const rootDir = createReleaseFixture(t)
  fs.cpSync(path.join(ROOT, 'sdk'), path.join(rootDir, 'sdk'), { recursive: true })
  const metadata = JSON.parse(readFrom(rootDir, 'package.json'))
  metadata.exports = { './sdk': './sdk/index.js' }
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify(metadata))
  const { stageDir } = stageWebRelease({ rootDir, outputDir: path.join(rootDir, 'output') })
  assert.equal(fs.existsSync(path.join(stageDir, 'sdk/index.js')), true)
  assert.equal(fs.existsSync(path.join(stageDir, 'sdk/python/gugo_sdk.py')), true)
  const version = execFileSync(process.execPath, ['--input-type=module', '--eval',
    'import { GUGO_SDK_CONTRACT_VERSION } from "gugo/sdk"; process.stdout.write(String(GUGO_SDK_CONTRACT_VERSION))'],
  { cwd: stageDir, encoding: 'utf8', windowsHide: true })
  assert.equal(version, '1')
})

function readFrom(rootDir, relativePath) {
  return fs.readFileSync(path.join(rootDir, relativePath), 'utf8')
}
