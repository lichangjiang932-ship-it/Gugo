import assert from 'node:assert/strict'
import {
  buildCompaction,
  MAX_OUTBOUND_MESSAGES,
  toolPairingBalanced,
  validateCompactCheckpointSource,
} from '../../server/services/compactionService.js'
import { createCompactionArchivePort } from '../../server/core/compactionArchivePort.js'
import { compactForModel, estimateContextTokens } from '../../server/services/contextCompactionRuntime.js'
import { canonicalContextMessages } from '../../server/services/contextCompactionState.js'
import { inheritedCompactionDirections } from '../../server/services/contextCompactionDirections.js'
import { defineOfflineEvalCase, defineOfflineEvalSuite } from '../helpers/offlineEvalHarness.js'

/**
 * Compaction-fidelity eval: when long conversations are compressed, the
 * protocol-critical structure (system prompt, tool-call/result pairing,
 * checkpoint marker) and task-relevant facts must survive. These cases are
 * the regression gate for any future semantic-compaction change.
 */

const SYSTEM_PROMPT = 'You are a careful workspace agent.'

const KEY_FACT = 'deployment window is Friday 14:00 UTC'

function user(text) {
  return { role: 'user', content: text }
}

function assistantText(text) {
  return { role: 'assistant', content: text }
}

function assistantToolCall(id, name, args) {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } }],
  }
}

function toolResult(callId, text) {
  return { role: 'tool', tool_call_id: callId, content: text }
}

function case_(id, title, run) {
  return defineOfflineEvalCase({ id, category: 'compaction-fidelity', title, run })
}

// Re-enter through the archived checkpoint on every cycle. The text budget is
// measured with the same estimator used to choose the model's outbound view.
async function measureRetention(sizeK, ctx) {
  const directions = [
    '仅修改 report.pdf。\n## 2. 修改范围\n保留原始引用。',
    'Keep the deployment window: Friday 14:00 UTC.\n~~~md\n## 3. Example\n~~~',
    'Do not publish or upload the result.',
  ]
  const rows = new Map()
  const port = createCompactionArchivePort({
    apiVersion: 1, id: 'offline.retention',
    create(input) {
      const row = { ...input, id: 'archive-' + rows.size, createdAt: 1, replacedMessageCount: input.archivedMessages.length }
      rows.set(row.id, structuredClone(row))
      return row
    },
    get: ({ id }) => rows.get(id),
    cleanup: () => ({ removed: 0 }),
  })
  const host = { role: 'system', content: SYSTEM_PROMPT }
  const padding = assistantText('ordinary project observation '.repeat(128))
  const increment = estimateContextTokens([padding]) - estimateContextTokens([])
  let history = [host]
  for (let round = 1; round <= 5; round++) {
    const pending = 'Verify report revision ' + round
    const latest = user('Continue step ' + round)
    const callId = 'read-' + round
    const tail = [assistantToolCall(callId, 'read_file', { path: 'report.txt' }),
      toolResult(callId, JSON.stringify({ ok: true, content: 'receipt ' + round })), latest]
    const gap = sizeK * 1024 - estimateContextTokens([...history, ...tail])
    const filler = Array.from({ length: Math.ceil(gap / increment) }, () => padding)
    if (round === 1) {
      directions.forEach((text, index) => filler.splice(Math.floor(index * filler.length / 4), 0, user(text)))
    }
    const messages = [...history, ...filler, ...tail]
    const input = estimateContextTokens(messages)
    const prepared = await compactForModel({
      messages, contextWindow: 32768, activeContextTokens: 24576, semanticSummary: false,
      userId: 'offline', sessionId: 'retention', compactionArchivePort: port, signal: ctx.signal,
      activeState: { todos: [{ content: pending, status: 'in_progress' }], pendingMutations: ['report.pdf'] },
    })
    const output = prepared.messages
    const summary = output.find(message => message.meta?.compaction)
    const outputTokens = estimateContextTokens(output)
    const kept = inheritedCompactionDirections(summary)
    const retained = directions.filter(text => kept.includes(text)).length
    const prefix = 'round' + round + '.'
    ctx.metric(prefix + 'inputTokens', input)
    ctx.metric(prefix + 'outputTokens', outputTokens)
    ctx.metric(prefix + 'retainedDirections', retained)
    assert.ok(input >= sizeK * 1024 && input < sizeK * 1024 + 2048)
    assert.equal(prepared.compacted, true)
    assert.ok(outputTokens < prepared.threshold)
    assert.deepEqual(kept, [...directions, ...Array.from({ length: round - 1 }, (_, i) => 'Continue step ' + (i + 1))])
    assert.ok(summary.content.includes('[in_progress] ' + pending))
    assert.ok(summary.content.includes('Verify mutated target(s) before declaring completion: report.pdf'))
    assert.deepEqual(output[0], host)
    assert.deepEqual(output.slice(-3), tail)
    assert.equal(toolPairingBalanced(output).ok, true)
    const archive = await port.get({ id: prepared.archiveId, userId: 'offline' })
    assert.equal(validateCompactCheckpointSource(prepared.compactCheckpointSource, archive.archivedMessages).ok, true)
    assert.deepEqual(archive.archivedMessages, messages.slice(1, 1 + prepared.replacedMessageCount))
    history = JSON.parse(JSON.stringify(canonicalContextMessages(prepared)))
  }
}

const CASES = [
  ...[32, 128, 256].map(size => defineOfflineEvalCase({
    id: 'retention-' + size + 'k', category: 'compaction-fidelity',
    title: 'Preserve instructions, open work and receipts across five ' + size + 'K compressions',
    timeoutMs: 30_000,
    run: ctx => measureRetention(size, ctx),
  })),
  case_(
    'tool-round-boundary-stays-paired',
    'a keep-window that would cut a parallel tool round moves back to its assistant turn',
    async () => {
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        user('first request'),
        assistantToolCall('call_early', 'read_file', { path: 'a.txt' }),
        toolResult('call_early', 'alpha contents'),
        user('second request'),
        assistantToolCall('call_late', 'read_file', { path: 'b.txt' }),
        toolResult('call_late', 'beta contents'),
        user('third request'),
      ]
      const result = buildCompaction({ messages, keepMessages: 2 })
      assert.equal(result.ok, true)
      assert.equal(result.compacted, true)
      // The late tool round must not be split: assistant precedes its result in the outbound view.
      const outbound = result.outboundMessages
      const lateAssistantIndex = outbound.findIndex((message) =>
        message.role === 'assistant' && message.tool_calls?.some((call) => call.id === 'call_late'))
      const lateResultIndex = outbound.findIndex((message) => message.role === 'tool' && message.tool_call_id === 'call_late')
      assert.ok(lateAssistantIndex >= 0, 'late assistant turn missing from outbound')
      assert.ok(lateResultIndex >= 0, 'late tool result missing from outbound')
      assert.ok(lateAssistantIndex < lateResultIndex, 'tool round was split across the boundary')
    },
  ),
  case_(
    'summary-and-tail-carry-task-facts-forward',
    'the checkpoint summary keeps key facts visible while the raw head is archived',
    async () => {
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        user(`remember: ${KEY_FACT}`),
        assistantText('noted.'),
        user('do some work'),
        assistantToolCall('call_w', 'write_file', { path: 'x.txt' }),
        toolResult('call_w', 'written'),
        user('final question'),
      ]
      const summaryText = `Checkpoint: ${KEY_FACT}. Work completed so far: wrote x.txt.`
      const result = buildCompaction({ messages, keepMessages: 2, summaryText })
      assert.equal(result.ok, true)
      assert.ok(result.summaryMessage.content.includes(KEY_FACT), 'key fact lost from checkpoint summary')
      assert.equal(result.replacedMessageCount, result.archivedMessages.length)
      // Canonical conversation stays untouched (archive remains recoverable).
      assert.equal(result.canonicalMessages, messages)
      assert.ok(messages.some((message) => message.content === `remember: ${KEY_FACT}`))
      // The final user turn must remain in the outbound view verbatim.
      assert.deepEqual(result.outboundMessages.at(-1), user('final question'))
    },
  ),
  case_(
    'outbound-view-respects-message-budget',
    'even after compaction the outbound projection stays inside the transport budget',
    async () => {
      const messages = [{ role: 'system', content: SYSTEM_PROMPT }]
      for (let index = 0; index < 80; index += 1) {
        messages.push(user(`turn ${index}`))
        messages.push(assistantText(`ack ${index}`))
      }
      const result = buildCompaction({ messages, keepMessages: 10, force: true })
      assert.equal(result.ok, true)
      assert.ok(
        result.outboundMessages.length <= Math.max(20, MAX_OUTBOUND_MESSAGES),
        `outbound view exceeded budget: ${result.outboundMessages.length}`,
      )
    },
  ),
  case_(
    'unbalanced-tool-chain-refused',
    'compaction fails closed instead of emitting a protocol-broken history',
    async () => {
      const broken = [
        { role: 'system', content: SYSTEM_PROMPT },
        user('request'),
        // Tool result without its assistant call breaks the pairing contract.
        toolResult('orphan_call', 'no matching call'),
        user('next'),
      ]
      const result = buildCompaction({ messages: broken, keepMessages: 1, force: true })
      assert.equal(result.ok, false)
      assert.ok(String(result.error).length > 0)
    },
  ),
  case_(
    'mechanical-fallback-summary-always-present',
    'without a model summary, a structured mechanical checkpoint still replaces the head',
    async () => {
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        user('alpha task'),
        assistantToolCall('call_m', 'grep_code', { pattern: 'alpha' }),
        toolResult('call_m', 'matches in src/a.js'),
        user('beta question'),
      ]
      const result = buildCompaction({ messages, keepMessages: 2, force: true })
      assert.equal(result.ok, true)
      assert.ok(typeof result.summaryText === 'string' && result.summaryText.trim().length > 0)
      assert.equal(result.summaryMessage.meta.compaction, true)
      assert.ok(result.summaryMessage.meta.compactCheckpointSource, 'checkpoint source marker missing')
    },
  ),
]

assert.ok(CASES.length >= 8)

export default defineOfflineEvalSuite({
  id: 'compaction-fidelity',
  title: 'Context compaction preserves protocol structure and task facts under compression',
  version: 1,
  cases: CASES,
})
