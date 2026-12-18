import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { traceSymbolImpact } from '../server/utils/symbolImpact.js'

const stubNoRg = async () => ({ ok: false, stdout: '' })

test('traceSymbolImpact resolves callers, references, direct tests, and dependentTests via worker', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-symbol-impact-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })

  fs.writeFileSync(path.join(dir, 'src/math.js'), 'export function computeTotal(a, b) {\n  return a + b\n}\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'src/invoice.js'), 'import { computeTotal } from "./math.js"\nexport function renderInvoice() {\n  return computeTotal(2, 3)\n}\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'tests/math.test.js'), 'import { computeTotal } from "../src/math.js"\ncomputeTotal(1, 1)\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'tests/invoice.test.js'), 'import { renderInvoice } from "../src/invoice.js"\nrenderInvoice()\n', 'utf8')

  const impact = await traceSymbolImpact({
    target: dir,
    anchor: { cwd: dir, rgTarget: '.', displayRoot: dir },
    definitions: [{ file: 'src/math.js', line: 1 }],
    name: 'computeTotal',
    limit: 20,
    clipped: false,
    runRg: stubNoRg,
  })

  assert.equal(impact.truncated, false)
  assert.equal(impact.filesAnalyzed, 4)
  assert.equal(impact.filesSkipped, 0)
  assert.ok(impact.callers.some((hit) => hit.file === 'src/invoice.js' && hit.caller === 'renderInvoice'))
  assert.deepEqual(impact.tests, ['tests/math.test.js'])
  assert.deepEqual(impact.dependentTests, [{ file: 'tests/invoice.test.js', via: 'src/invoice.js', depth: 1 }])
})

test('project graph reuses only exact scoped snapshots and refreshes edited, added and removed dependencies', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-incremental-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const put = (file, text) => fs.writeFileSync(path.join(dir, file), text)
  put('price.ts', 'export function price() { return 3 }')
  put('consumer.ts', 'import { price } from "./price"; export function cart(){ return price() }')
  const trace = (userId = 'owner') => traceSymbolImpact({ userId, target: dir,
    anchor: { cwd: dir, rgTarget: '.', displayRoot: dir }, name: 'price',
    definitions: [{ file: 'price.ts', line: 1 }], limit: 30, runRg: stubNoRg })
  const first = await trace()
  assert.equal(first.index.parsed, 2)
  assert.equal(first.callers[0].caller, 'cart')
  first.callers.length = 0
  const repeat = await trace()
  assert.equal(repeat.index.hit, true)
  assert.equal(repeat.callers.length, 1)
  assert.equal((await trace('other')).index.reused, 0)
  put('consumer.ts', 'import { price } from "./price"; export function bill(){ return price() }')
  put('bill.test.ts', 'import { bill } from "./consumer"; bill()')
  const next = await trace()
  assert.equal(next.index.reused, 1)
  assert.equal(next.index.parsed, 2)
  assert.equal(next.callers[0].caller, 'bill')
  assert.equal(next.dependentTests[0].file, 'bill.test.ts')
  fs.unlinkSync(path.join(dir, 'consumer.ts'))
  const removed = await trace()
  assert.deepEqual(removed.callers, [])
  assert.deepEqual(removed.dependentTests, [])
  assert.equal(removed.index.hit, false)
  assert.equal((await trace(null)).index.reused, 0)
})

test('traceSymbolImpact enforces resource limits, skips oversized files, and reports truncated/filesSkipped', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-symbol-limits-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  fs.writeFileSync(path.join(dir, 'core.js'), 'export function ping() { return 1 }\n', 'utf8')
  // Exceeds MAX_FILE_BYTES (256 KiB) and must be skipped cleanly, flipping truncated=true.
  fs.writeFileSync(path.join(dir, 'huge.js'), `import { ping } from './core.js'\n// ${'x'.repeat(270 * 1024)}\nping()\n`, 'utf8')

  const impact = await traceSymbolImpact({
    target: dir,
    anchor: { cwd: dir, rgTarget: '.', displayRoot: dir },
    definitions: [{ file: 'core.js', line: 1 }],
    name: 'ping',
    limit: 10,
    clipped: false,
    runRg: stubNoRg,
  })

  assert.equal(impact.filesAnalyzed, 1)
  assert.equal(impact.filesSkipped, 1)
  assert.equal(impact.truncated, true)
})

test('traceSymbolImpact returns deterministic reasons for non-JS definitions and honors abort signal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-symbol-edge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'notes.py'), 'def calc(): return 1\n', 'utf8')

  const nonJs = await traceSymbolImpact({
    target: dir,
    anchor: { cwd: dir, rgTarget: '.', displayRoot: dir },
    definitions: [{ file: 'notes.py', line: 1 }],
    name: 'calc',
    limit: 10,
    clipped: false,
    runRg: stubNoRg,
  })
  assert.equal(nonJs.truncated, true)
  assert.equal(nonJs.reason, 'no_js_ts_definition')

  fs.writeFileSync(path.join(dir, 'ok.js'), 'export function calc() { return 1 }\n', 'utf8')
  const abortController = new AbortController()
  abortController.abort(new Error('cancelled'))
  await assert.rejects(
    traceSymbolImpact({
      target: dir,
      anchor: { cwd: dir, rgTarget: '.', displayRoot: dir },
      definitions: [{ file: 'ok.js', line: 1 }],
      name: 'calc',
      limit: 10,
      clipped: false,
      runRg: stubNoRg,
      signal: abortController.signal,
    }),
    /cancelled/,
  )
})
