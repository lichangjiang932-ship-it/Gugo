import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'

const entry = fileURLToPath(new URL('../scripts/eval-document-workflows.mjs', import.meta.url))
const workflow = new URL('../.github/workflows/document-workflows.yml', import.meta.url)
const { on, jobs } = load(fs.readFileSync(workflow, 'utf8'))
const job = jobs['eval-docs']
const gate = job.steps.find(step => step.id === 'document-eval')

test('the daily document workflow propagates the eval:docs exit code', () => {
  assert.ok(on.schedule.some(({ cron }) => /^\d+ \d+ \* \* \*$/u.test(cron)))
  assert.equal(job['runs-on'], 'ubuntu-latest')
  assert.ok(!job.if && !job['continue-on-error'])
  assert.ok(gate && !gate.if && !gate['continue-on-error'])
  const install = job.steps.find(step => step.run?.includes('libreoffice-impress'))
  assert.ok(install && !install.if)
  assert.match(install.run, /fonts-noto-cjk/u)
  assert.equal(gate.env?.GUGO_DOCS_MAX_VISUAL_SKIPS, '0')
  assert.equal(gate.shell, 'bash')
  assert.match(gate.run, /set -o pipefail\s+npm run eval:docs 2>&1 \| tee /u)
  const summary = job.steps.find(step => step.name === 'Summarize document results')
  assert.equal(summary?.if, 'always()')
  assert.match(summary.run, /GITHUB_STEP_SUMMARY/u)

  // Simulate a failed evaluation: only always() steps can still run.
  let ready = false
  let failed = false
  let summarizedFailure = false
  for (const step of job.steps) {
    if (failed && step.if !== 'always()') continue
    if (step === install) ready = true
    if (step === gate) {
      assert.ok(ready, 'renderer must be ready for evaluation')
      failed = true
    }
    if (step === summary) summarizedFailure = failed
  }
  assert.ok(summarizedFailure)
})

test('nightly runs record setup, dependency and evaluation time even on early failure', () => {
  assert.ok(Number(job['timeout-minutes']) >= 30, 'cold LibreOffice/font installation needs more than 15 minutes of job budget')
  const steps = job.steps.filter(step => step.run && step.if !== 'always()')
  for (const command of ['sudo apt-get update', 'npm ci', 'npm run eval:docs']) {
    const step = steps.find(item => item.run.includes(command))
    assert.equal(step?.shell, 'bash', command)
    const timing = step.run.match(/trap '[^'\n]*\$SECONDS[^'\n]*GITHUB_STEP_SUMMARY[^'\n]*' EXIT/u)
    assert.ok(timing && timing.index < step.run.indexOf(command), command)
    if (command === 'sudo apt-get update') {
      assert.match(step.run, /Acquire::Retries=4/u)
      assert.ok(Number(step['timeout-minutes']) >= 20, 'installation must have its own bounded timeout')
    }
  }
})

// Keep PDF.js and the PNG checks real. Simulate optional renderers independently
// of the host's Office installation and browser.
function rendererLoader(capabilities) {
  const source = `
    export * from './windowsVisualRenderer.js?real'
    import { createCanvas } from '@napi-rs/canvas'
    export const detectVisualRenderers = async () => (${JSON.stringify(capabilities)})
    const render = async () => ({ buffer: createCanvas(32, 32).toBuffer('image/png'), renderer: 'fixture' })
    export { render as renderHtmlFileToPng, render as renderPptxPageToPng }
  `
  return `
    export function load(url, context, nextLoad) {
      if (url.endsWith('/server/services/windowsVisualRenderer.js')) {
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(source)} }
      }
      return nextLoad(url, context)
    }
  `
}

function runFixture(t, fault = '', { capabilities, maxSkips } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs isolation '))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  const sentinel = path.join(outside, 'existing.db')
  fs.writeFileSync(sentinel, 'untouched')
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
    TMPDIR: root, TMP: root, TEMP: root,
    GUGO_SQLITE_DRIVER: process.env.GUGO_SQLITE_DRIVER === 'node' ? 'node' : 'better-sqlite3',
    MODEL_PROVIDERS: 'fixture-provider', MODEL_API_KEY: 'dummy-fixture-key',
    APP_DB_PATH: sentinel, APP_DATA_DIR: outside, ARTIFACT_DIR: outside, GUGO_HOME: outside,
    GUGO_USER_DATA_DIR: outside, WORKSPACE_ROOT: outside, GUGO_CLI_WORKSPACE_ROOT: outside,
    YMA_TEST_DATA_ROOT: outside, YMA_TEST_DEFAULT_OUTPUT_DIR: outside, GUGO_LOAD_DOTENV: '1',
  }
  if (maxSkips !== undefined) env.GUGO_DOCS_MAX_VISUAL_SKIPS = maxSkips
  // Observe the real connection, including failures before the first scored case.
  const probe = `
    import { createRequire, register } from 'node:module'
    const loader = ${JSON.stringify(capabilities ? rendererLoader(capabilities) : '')}
    if (loader) register('data:text/javascript,' + encodeURIComponent(loader))
    const { default: Database } = await import(${JSON.stringify(new URL('../server/adapters/sqliteDriver.js', import.meta.url).href)})
    import path from 'node:path'
    import fs from 'node:fs'
    import assert from 'node:assert/strict'
    const { close, prepare } = Database.prototype
    Database.prototype.close = function () {
      close.call(this)
      console.log('fixture-db-closed')
    }
    Database.prototype.prepare = function (sql) {
      if (sql.startsWith('INSERT OR IGNORE INTO users (id, email, created_at, updated_at)')) {
        assert.equal(process.env.YMA_TEST_DATA_ROOT, process.cwd())
        for (const key of ['APP_DATA_DIR', 'APP_DB_PATH', 'ARTIFACT_DIR', 'GUGO_HOME', 'GUGO_USER_DATA_DIR',
          'WORKSPACE_ROOT', 'YMA_TEST_DEFAULT_OUTPUT_DIR', 'USERPROFILE', 'HOME', 'TEMP', 'APPDATA', 'LOCALAPPDATA']) {
          assert.ok(process.env[key].startsWith(process.cwd() + path.sep), key)
        }
        assert.equal(process.env.MODEL_PROVIDERS, undefined)
        assert.equal(process.env.MODEL_API_KEY, undefined)
        assert.equal(process.env.GUGO_DOCS_MAX_VISUAL_SKIPS, undefined)
        assert.equal(process.env.GUGO_LOAD_DOTENV, '0')
        assert.equal(process.env.GUGO_CLI_WORKSPACE_ROOT, undefined)
        if ('${fault}' === 'setup') throw new Error('fixture setup interrupted')
        if ('${fault}' === 'render') {
          const { CanvasElement } = createRequire(${JSON.stringify(import.meta.url)})('@napi-rs/canvas')
          CanvasElement.prototype.toBuffer = () => Buffer.from('invalid PNG')
        }
      }
      const statement = prepare.call(this, sql)
      // Simulate disk regressions at reconciliation, after real tool dispatch.
      if (['unexpected', 'corrupt'].includes('${fault}') && sql.includes('FROM turn_artifacts') && sql.includes('turn_id = ?')) {
        return {
          all(userId, sessionId, turnId) {
            const rows = statement.all(userId, sessionId, turnId)
            const output = process.env.YMA_TEST_DEFAULT_OUTPUT_DIR
            if ('${fault}' === 'unexpected' && turnId === 'eval-negative') {
              fs.writeFileSync(path.join(output, 'unexpected.pptx'), 'unexpected')
            }
            if ('${fault}' === 'corrupt' && turnId === 'eval-multiple') {
              const doc = rows.find(row => row.type === 'docx')
              fs.appendFileSync(path.join(output, doc.filename), 'corrupt')
            }
            return rows
          },
        }
      }
      return statement
    }
  `
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(probe), entry], {
    cwd: root, env, encoding: 'utf8', timeout: 120_000, windowsHide: true,
  })
  assert.ifError(result.error)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched')
  assert.deepEqual(fs.readdirSync(outside), ['existing.db'])
  assert.deepEqual(fs.readdirSync(root), ['outside'])
  assert.match(result.stdout, /fixture-db-closed/u, result.stderr)
  return result
}

test('eval:docs isolates inherited storage, generates four documents and accounts for actual renders', t => {
  const result = runFixture(t)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.ok(result.stdout.includes('Score: 14/14 (100%)'))
  assert.match(result.stdout, /\[PASS\] C4 .*这个别做.*artifact_tool_not_requested/u)
  assert.match(result.stdout, /\[PASS\] C5 .*分别制作.*PPTX.*DOCX/u)
  assert.ok(result.stdout.includes('Generation: 4/4'))
  assert.match(result.stdout, /[1-9][0-9]* B PDF/u)
  assert.ok(result.stdout.includes('[PASS] visual PDF'))
  const counts = result.stdout.match(/Visual: (\d+)\/3 passed, (\d+) skipped, 0 failed/u)
  assert.ok(counts, result.stdout)
  assert.equal(Number(counts[1]) + Number(counts[2]), 3)
  assert.equal(result.stdout.split('[PASS] visual ').length - 1, Number(counts[1]))
  assert.equal(result.stdout.split('[SKIP] visual ').length - 1, Number(counts[2]))
})

test('the optional local limit allows only PPTX to skip and never invokes Office COM', t => {
  const result = runFixture(t, '', {
    maxSkips: '1',
    capabilities: { htmlAvailable: true, pptxAvailable: true, powerPointProgId: 'PowerPoint.Application' },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /\[SKIP\] visual PPTX: Office COM/u)
  assert.match(result.stdout, /Visual: 2\/3 passed, 1 skipped, 0 failed/u)
})

test('a passing PPTX render cannot replace HTML even with one skip allowed', t => {
  const result = runFixture(t, '', {
    maxSkips: '1',
    capabilities: { pptxAvailable: true, htmlAvailable: false },
  })
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stdout, /Visual: 2\/3 passed, 1 skipped, 0 failed/u)
  assert.match(result.stderr, /HTML must PASS/u)
})

test('the daily limit requires all three visual results', t => {
  const result = runFixture(t, '', {
    maxSkips: gate.env.GUGO_DOCS_MAX_VISUAL_SKIPS,
    capabilities: { pptxAvailable: true, htmlAvailable: true },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /Visual: 3\/3 passed, 0 skipped, 0 failed/u)
})

test('the daily limit rejects even a single unavailable PPTX renderer', t => {
  const result = runFixture(t, '', { maxSkips: gate.env.GUGO_DOCS_MAX_VISUAL_SKIPS, capabilities: { htmlAvailable: true } })
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stdout, /Score: 14\/14/u)
  assert.match(result.stderr, /1 skipped.*limit 0/u)
})

test('missing optional renderers are allowed locally but exceed the daily limit', t => {
  const local = runFixture(t, '', { capabilities: {} })
  assert.equal(local.status, 0, local.stderr + local.stdout)
  assert.match(local.stdout, /Visual: 1\/3 passed, 2 skipped, 0 failed/u)
  const daily = runFixture(t, '', { maxSkips: gate.env.GUGO_DOCS_MAX_VISUAL_SKIPS, capabilities: {} })
  assert.equal(daily.status, 1, daily.stderr + daily.stdout)
  assert.match(daily.stderr, /2 skipped.*limit 0/u)
})

test('invalid visual limits fail before opening the database', () => {
  for (const value of ['', '-1', '1.5', '2', '1skip']) {
    const result = spawnSync(process.execPath, [entry], {
      env: { SystemRoot: process.env.SystemRoot, GUGO_DOCS_MAX_VISUAL_SKIPS: value },
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /GUGO_DOCS_MAX_VISUAL_SKIPS must be 0 or 1/u)
  }
})

test('eval:docs closes its SQLite handle and removes its own scratch directory on setup failure', t => {
  const result = runFixture(t, 'setup')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /fixture setup interrupted/u)
})

test('a broken PDF render fails the gate while keeping the successful generation count', t => {
  const result = runFixture(t, 'render')
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.ok(result.stdout.includes('Generation: 4/4'), result.stdout)
  assert.ok(result.stdout.includes('[FAIL] visual PDF'), result.stdout)
  assert.match(result.stdout, /skipped, 1 failed/u)
})

test('a stray output after a negated request fails only the denial case', t => {
  const result = runFixture(t, 'unexpected')
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stdout, /\[FAIL\] C4 .*unexpected\.pptx/su)
  assert.match(result.stdout, /\[PASS\] C5 /u)
  assert.match(result.stdout, /Score: 13\/14/u)
})

test('a corrupted second delivery fails the multi-artifact case even when both tools succeeded', t => {
  const result = runFixture(t, 'corrupt')
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stdout, /\[PASS\] C4 /u)
  assert.match(result.stdout, /\[FAIL\] C5 .*DOCX delivery mismatch/u)
  assert.match(result.stdout, /Score: 13\/14/u)
})
