import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { createReasoningLoopDetector } from '../server/adapters/reasoningLoopDetector.js'
import { callStreamingModelWithTools } from '../server/adapters/modelInvocationRuntime.js'

test('distinct evidence after a common long prefix is not a repeating clause', () => {
  const prefix = 'Check the following module against the agreed release criteria for data migration and ensure the resulting observable behavior is compatible with the current contract for '
  const detector = createReasoningLoopDetector()
  for (let i = 1; i <= 30; i++) {
    const details = Array.from({ length: 9 }, (_, j) => `record_${i * 31 + j}:${i + j}`).join(' ')
    assert.equal(detector.observe(prefix + details + '\n'), null)
  }
})

test('createReasoningLoopDetector catches repeated reasoning clauses early without tripping on diverse long reasoning', () => {
  const detector = createReasoningLoopDetector()
  // Diverse non-repeating reasoning (> 4,000 chars) must never trip.
  for (let i = 0; i < 60; i += 1) {
    const chunk = `Step ${i}: inspecting module_${i}.js lines ${i * 10}-${i * 10 + 9} and checking edge case alpha_${i * 7 + 3} against fixture beta_${i * 13}. `
    assert.equal(detector.observe(chunk), null)
  }

  // Synthetic single-character stress padding without natural-language structure must not trigger false aborts.
  const paddingDetector = createReasoningLoopDetector()
  for (let i = 0; i < 50; i += 1) {
    assert.equal(paddingDetector.observe('a'.repeat(500)), null)
  }

  // Degenerate repeating Chinese/English reasoning loop trips well before 24k chars.
  const loopDetector = createReasoningLoopDetector()
  let hit = null
  const phrase = 'Wait, let me double-check resolveTarget with Windows drive-relative paths again to be completely sure. '
  for (let i = 0; i < 60; i += 1) {
    hit = loopDetector.observe(phrase)
    if (hit) break
  }
  assert.ok(hit?.detected, 'must detect degenerate repetition loop')
  assert.ok(hit.totalReasoningChars < 4_000, `expected early abort < 4000 chars, got ${hit.totalReasoningChars}`)

  // Disarming after text/tool output begins disables further reasoning loop aborts.
  const disarmed = createReasoningLoopDetector()
  disarmed.disarm()
  for (let i = 0; i < 60; i += 1) {
    assert.equal(disarmed.observe(phrase), null)
  }
})

test('createReasoningLoopDetector allows healthy multi-file code design with recurring imports/guards while still catching multi-sentence spirals', () => {
  // Reproduces the exact false positive observed on a 10+ module billing refactor
  // where repeated `import { billingError } from './errors.js'` lines across
  // distinct files previously tripped `repeated_clause` at ~59k chars despite
  // 100% unique shingle entropy.
  const refactorDetector = createReasoningLoopDetector()
  const modules = [
    'money', 'errors', 'order', 'discount', 'tax', 'invoice',
    'ledger', 'balance', 'summary', 'csvExport', 'refund', 'reconcile',
  ]
  for (let i = 0; i < modules.length; i += 1) {
    const mod = modules[i]
    const draft = [
      `Now drafting ${mod}.js (step ${i + 1}/${modules.length}):`,
      '```js',
      "import { billingError } from './errors.js'",
      `import { addMoney, createMoney, normalizeCurrency, zeroMoney } from '../money.js'`,
      `export function process_${mod}_${i}(records = [], currency = 'USD') {`,
      `  if (!Array.isArray(records)) throw billingError('INVALID_${mod.toUpperCase()}', '${mod} expects array input')`,
      `  const base = zeroMoney(normalizeCurrency(currency))`,
      `  return records.reduce((acc, item, idx) => addMoney(acc, createMoney(item.amountCents + idx * ${i + 3}, item.currency ?? base.currency)), base)`,
      '}',
      '```',
      `Edge case check for ${mod}: ensure mixed EUR/USD input raises CURRENCY_MISMATCH and integer minor units avoid float drift on item_${i * 19 + 7}.\n\n`,
    ].join('\n')
    assert.equal(
      refactorDetector.observe(draft),
      null,
      `healthy multi-file reasoning must not false-trip on module ${mod}`,
    )
  }

  // Real 2-sentence Chinese/English spiral must still abort early (< 4,500 chars).
  const spiralDetector = createReasoningLoopDetector()
  let spiralHit = null
  const cycle = [
    '等等，我再确认一下根内绝对路径在 Windows 下是不是应该先统一成正斜杠。',
    '让我再检查一遍 resolveProjectPath 是否把越界路径全部拦住了。',
  ].join('\n')
  for (let i = 0; i < 80; i += 1) {
    spiralHit = spiralDetector.observe(`${cycle}\n`)
    if (spiralHit) break
  }
  assert.ok(spiralHit?.detected, 'must still catch real multi-sentence reasoning spiral')
  assert.ok(spiralHit.totalReasoningChars < 4_500, `expected early abort < 4500 chars, got ${spiralHit.totalReasoningChars}`)
})

test('streamModelWithTools aborts a live SSE degenerate reasoning spiral far before the 24k char limit', async () => {
  let chunksSent = 0
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const repeated = 'Wait, let me re-check whether drive-relative path C:foo should be rejected before resolving. '
    let timer = null
    const send = () => {
      if (res.writableEnded || res.destroyed || chunksSent >= 200) {
        clearInterval(timer)
        if (!res.writableEnded) res.end('data: [DONE]\n\n')
        return
      }
      chunksSent += 1
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: repeated }, finish_reason: null }],
      })}\n\n`)
    }
    timer = setInterval(send, 5)
    req.on('close', () => clearInterval(timer))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  try {
    let observedReasoning = 0
    await assert.rejects(
      () => callStreamingModelWithTools({
        messages: [{ role: 'user', content: 'Fix src/paths.js' }],
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }],
        onReasoningDelta: (delta) => { observedReasoning += String(delta || '').length },
        env: {
          MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          MODEL_API_KEY: 'test-key',
          MODEL_NAME: 'loop-test-model',
          MODEL_EXECUTION_REASONING_MAX_CHARS: '24000',
        },
      }),
      (err) => err?.code === 'REASONING_RUNAWAY' && err?.reasoningLoopDetected === true,
    )
    assert.ok(observedReasoning < 6_000, `expected stream early-stop < 6000 chars, saw ${observedReasoning}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
