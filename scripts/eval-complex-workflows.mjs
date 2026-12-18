// Deterministic host evaluation. No provider selection, credentials or user
// workspace. A passing scripted run is NOT a success rate for a live model.
import './testEnvironment.mjs'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { collapseSupersededToolResults, estimateContextTokens } from '../server/services/contextCompactionMetrics.js'
import { readIndexedWindow } from '../server/adapters/indexedTextWindow.js'
import { createScanFlights } from '../server/utils/scanFlights.js'

export function repeatedEvidence() {
  const messages = [{role:'user',content:'Inspect the pricing rules and compare the callers.'}]
  const add = (name, args, result) => {
    const id = 'call-' + messages.length
    messages.push({role:'assistant',content:'',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
      {role:'tool',name,tool_call_id:id,content:JSON.stringify(result)})
  }
  const path = 'src/price.js'
  const lines = Array.from({ length: 720 }, (_, i) => 'export const rate' + i + ' = ' + (i / 100).toFixed(2))
  const read = (offset, limit) => add('read_file', { path, offset, limit }, {
    ok: true, path, offset, returnedLines: limit, totalLines: lines.length, sha256: 'a'.repeat(64),
    content: lines.slice(offset, offset + limit).join('\n'),
  })
  const search = () => add('find_symbol', { name:'price' }, {
    ok: true, total: 20, symbols: Array.from({length:20}, (_, i) => ({ file: 'src/file-' + i + '.js', line: 5, definition: 'export function price(value) {' })),
  })
  read(0,720)
  search()
  read(0,240)
  read(240,240)
  read(480,240)
  search()
  return messages
}

function measureContext() {
  const input = repeatedEvidence()
  const original = JSON.stringify(input)
  const result = collapseSupersededToolResults(input)
  const before = estimateContextTokens(input)
  const after = estimateContextTokens(result.messages)
  const pairing = result.messages.length === input.length && input.every((m, i) =>
    result.messages[i].role === m.role && result.messages[i].tool_call_id === m.tool_call_id)
  const intact = JSON.stringify(input) === original && result.messages.at(-1) === input.at(-1)
  return { id: 'context', before, after, saved: before - after, savedPercent: Math.round(10000 * (1 - after / before)) / 100,
    collapsed: result.compactedCount, pairing, intact,
    pass: pairing && intact && result.compactedCount === 2 && after < before * 0.65 }
}

async function measureWindows() {
  const file = path.join(process.env.APP_DATA_DIR, 'navigation.txt')
  const lines = Array.from({ length: 40000 }, (_, i) => `record-${i} 价格 ${'x'.repeat(160)}`)
  writeFileSync(file, lines.join('\n'))
  const cold = await readIndexedWindow(file, { offset: 35000, limit: 40, userId: 'fixture' })
  const warm = await readIndexedWindow(file, { offset: 35040, limit: 40, userId: 'fixture' })
  const exact = warm.lines.join('\n') === lines.slice(35040, 35080).join('\n')
  return { id:'sequential-navigation', coldBytes:cold.bytesRead, nextBytes:warm.bytesRead, exact,
    pass: exact && warm.bytesRead < cold.bytesRead / 10 }
}

async function measureFlight() {
  let launches = 0
  const scan = createScanFlights(async () => { launches++; return 'directory fixture' })
  const run = () => scan(['--files', '.'], { userId:'owner', cwd:process.env.APP_DATA_DIR })
  const reports = await Promise.all(Array.from({ length: 8 }, run))
  const concurrentLaunches = launches
  await run()
  return { id:'concurrent-scan-simulation', readers:reports.length, concurrentLaunches, nextCallFresh:launches === 2,
    pass: concurrentLaunches === 1 && launches === 2 && reports.every(value => value === 'directory fixture') }
}

const root = fileURLToPath(new URL('../', import.meta.url))
function exercise(id, files) {
  const began = Date.now()
  const run = spawnSync(process.execPath, ['scripts/run-tests.js', ...files], {
    cwd:root, env:{ ...process.env, GUGO_LOAD_DOTENV:'0', MODEL_API_KEY:'', MODEL_PROVIDERS:'' },
    encoding:'utf8', timeout:180000, maxBuffer:4 * 1024 * 1024, windowsHide:true,
  })
  const text = run.stdout || ''
  const sum = metric => [...text.matchAll(new RegExp('^# ' + metric + ' ([0-9]+)', 'gm'))]
    .reduce((total, match) => total + Number(match[1]), 0)
  const passed = sum('pass'), failed = sum('fail'), skipped = sum('skipped')
  const pass = run.status === 0 && passed > 0 && failed === 0 && skipped === 0 && sum('cancelled') === 0
  return { id, files, passed, failed, skipped, durationMs: Date.now() - began, pass,
    ...(!pass ? { exitCode: run.status, retry: 'node scripts/run-tests.js ' + files.join(' ') } : {}) }
}

const cases = [
  measureContext(), await measureWindows(), await measureFlight(),
  exercise('multi-file-repair-after-restart', ['tests/longTaskContinuity.test.js']),
  exercise('scope-and-context-fidelity', ['tests/efficientContext.test.js', 'tests/indexedNavigation.test.js']),
  exercise('dependency-and-evidence', ['tests/goalDependencies.test.js', 'tests/repairProgression.test.js']),
  exercise('collaboration-and-stop', ['tests/agentCoordination.test.js', 'tests/agentContinuity.test.js']),
  exercise('review-and-feedback', ['tests/unit/ReviewWorkflow.test.jsx']),
]
const failed = cases.filter(item => !item.pass).length
process.stdout.write(JSON.stringify({ version:1, mode:'offline-scripted', liveModel:false,
  passed: cases.length - failed, failed, cases }, null, 2) + '\n')
if (failed) process.exitCode = 1
