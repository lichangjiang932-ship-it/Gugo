import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildCompaction,
  buildCompactionEvidenceMessages,
  buildCompactionSummaryBatches,
  createCompactCheckpointSource,
  extractCompactionState,
  MAX_OUTBOUND_MESSAGES,
  toolPairingBalanced,
  validateCompactCheckpointSource,
  validateToolCallChain,
} from '../server/services/compactionService.js'
import { estimateContextTokens } from '../server/services/contextCompactionMetrics.js'

// Measured with the estimator the production path uses, not a copy of it: a
// private rule here would score a batch differently from the budget that built
// it, and the check would pass or fail on the difference.
function estimatedTokens(messages) {
  return estimateContextTokens(messages, [])
}

test('compaction keeps canonical history untouched and preserves archived user text verbatim', () => {
  const messages = []
  for (let index = 0; index < 30; index += 1) {
    messages.push({ role: 'user', content: `用户原文 ${index}：保留标点，A/B & C。` })
    messages.push({ role: 'assistant', content: `progress ${index}` })
  }
  const snapshot = structuredClone(messages)
  const result = buildCompaction({ messages, keepMessages: 4 })

  assert.equal(result.ok, true)
  assert.equal(result.canonicalMessages, messages)
  assert.deepEqual(messages, snapshot)
  assert.notEqual(result.outboundMessages, messages)
  assert.match(result.summaryText, /用户原文 0：保留标点，A\/B & C。/)
  assert.match(result.summaryText, /## 8\. Open work/)
})

test('compaction extracts files, commands, exit codes, and unresolved tool calls', () => {
  const state = extractCompactionState([
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'shell-1', type: 'function', function: { name: 'bash_exec', arguments: '{"command":"npm test"}' } },
        { id: 'command-1', type: 'function', function: { name: 'run_command', arguments: '{"cmd":"python -V"}' } },
        { id: 'write-1', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/a.js"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'shell-1', name: 'bash_exec', content: '{"ok":false,"exitCode":1}' },
    { role: 'tool', tool_call_id: 'command-1', name: 'run_command', content: '{"ok":true,"exitCode":0}' },
  ])
  assert.deepEqual(state.files, ['src/a.js'])
  assert.deepEqual(state.commands, [
    { command: 'npm test', exitCode: 1 },
    { command: 'python -V', exitCode: 0 },
  ])
  assert.equal(state.pendingToolCalls.length, 1)
  assert.equal(state.pendingToolCalls[0].id, 'write-1')
})

test('overflow fallback keeps outbound view under its hard message limit with a valid tool chain', () => {
  const messages = []
  for (let index = 0; index < MAX_OUTBOUND_MESSAGES + 500; index += 1) {
    messages.push({ role: index % 2 ? 'assistant' : 'user', content: `message ${index}` })
  }
  const result = buildCompaction({ messages, keepMessages: MAX_OUTBOUND_MESSAGES })
  assert.equal(result.ok, true)
  assert.equal(result.forced, true)
  assert.ok(result.outboundMessages.length <= MAX_OUTBOUND_MESSAGES)
  assert.equal(validateToolCallChain(result.outboundMessages).ok, true)
})

test('compaction keeps the latest parallel tool-call batch and every matching result atomic', () => {
  const calls = ['one', 'two', 'three', 'four'].map((name) => ({
    id: `parallel-${name}`,
    type: 'function',
    function: { name: 'read_file', arguments: JSON.stringify({ path: `${name}.txt` }) },
  }))
  const assistantCall = { role: 'assistant', content: '', tool_calls: calls }
  const toolResults = calls.map((call) => ({
    role: 'tool',
    tool_call_id: call.id,
    name: 'read_file',
    content: JSON.stringify({ ok: true, path: `${call.id}.txt` }),
  }))
  const result = buildCompaction({
    messages: [
      { role: 'user', content: 'Earlier objective.' },
      { role: 'assistant', content: 'Earlier progress.' },
      { role: 'user', content: 'Read all four files.' },
      assistantCall,
      ...toolResults,
    ],
    keepMessages: 1,
    force: true,
  })

  const retainedCall = result.outboundMessages.find((message) => message?.tool_calls?.length)
  const retainedResults = result.outboundMessages.filter((message) => message?.role === 'tool')
  assert.equal(result.ok, true)
  assert.deepEqual(retainedCall.tool_calls.map((call) => call.id), calls.map((call) => call.id))
  assert.deepEqual(retainedResults.map((message) => message.tool_call_id), calls.map((call) => call.id))
  assert.equal(result.archivedMessages.includes(assistantCall), false)
  assert.equal(toolResults.some((message) => result.archivedMessages.includes(message)), false)
  assert.equal(validateToolCallChain(result.outboundMessages).ok, true)
})

test('compaction refuses an unresolved tool call instead of archiving an orphan boundary', () => {
  const result = buildCompaction({
    messages: [
      { role: 'user', content: 'Run the pending operation.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'pending-write',
          type: 'function',
          function: { name: 'write_file', arguments: '{"path":"pending.txt"}' },
        }],
      },
    ],
    keepMessages: 1,
    force: true,
  })

  assert.equal(result.ok, false)
  assert.match(result.error, /without matching tool result/u)
})

test('compaction checkpoint source proves the archived range is balanced and unchanged', () => {
  const archivedPair = [
    { role: 'user', content: 'Read the file.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'checkpoint-read',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"proof.txt"}' },
      }],
    },
    { role: 'tool', tool_call_id: 'checkpoint-read', name: 'read_file', content: '{"ok":true}' },
  ]
  const result = buildCompaction({
    messages: [...archivedPair, { role: 'user', content: 'Continue with the proof.' }],
    keepMessages: 1,
    force: true,
  })
  const marker = result.summaryMessage.meta.compactCheckpointSource

  assert.equal(result.ok, true)
  assert.equal(toolPairingBalanced(result.outboundMessages).ok, true)
  assert.deepEqual(result.archivedMessages, archivedPair)
  assert.equal(validateCompactCheckpointSource(marker, result.archivedMessages).ok, true)
  assert.equal(createCompactCheckpointSource(result.archivedMessages).value.sha256, marker.sha256)
  assert.equal(validateCompactCheckpointSource(marker, [
    ...result.archivedMessages.slice(0, -1),
    { ...result.archivedMessages.at(-1), content: '{"ok":false}' },
  ]).ok, false)
})

test('semantic summary input is split into bounded batches instead of serializing the whole archive', () => {
  // Each message is deliberately several times the batch budget, so the property
  // under test is the split itself: an archive that already fits says nothing
  // about whether a bigger one would be bounded. (Chinese is charged at the
  // tokenizer's real rate — see shared/textTokenEstimate.js — so one message
  // needs a few thousand characters to overflow a 4096-token budget.)
  const archivedMessages = Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}:${'中'.repeat(9000)}`,
  }))
  const plan = buildCompactionSummaryBatches({ archivedMessages, inputTokenBudget: 4096 })

  assert.ok(plan.batches.length > 1)
  assert.equal(plan.truncatedMessageCount, 0)
  assert.equal(plan.splitMessageCount, 24)
  for (const [index, message] of archivedMessages.entries()) {
    assert.equal(plan.batches.flat().filter((part) => part.index === index).map((part) => part.content || '').join(''), message.content)
  }
  for (const batch of plan.batches) {
    const request = buildCompactionEvidenceMessages({ serializedMessages: batch })
    assert.ok(estimatedTokens(request) <= 4096, `batch exceeded budget: ${estimatedTokens(request)}`)
  }
})

test('compaction preserves leading system prefix purity, drops superseded transient guards, and keeps mid-turn durable system blocks ordered', () => {
  const messages = [
    { role: 'system', content: 'STATIC_PREFIX_A' },
    { role: 'system', content: 'STATIC_PREFIX_B' },
    { role: 'user', content: 'turn 1 question' },
    { role: 'assistant', content: 'turn 1 answer' },
    { role: 'system', content: '[EXECUTION CONVERGENCE REQUIRED] superseded retry nudge from archived turn' },
    { role: 'system', content: '[DURABLE USER INSTRUCTION] keep output concise' },
    ...Array.from({ length: 12 }, (_, index) => ([
      { role: 'user', content: `archived user ${index}` },
      { role: 'assistant', content: `archived assistant ${index}` },
    ])).flat(),
    { role: 'user', content: 'recent user 1' },
    { role: 'system', content: '[RUNTIME MEMORY] injected before latest turn' },
    { role: 'user', content: 'recent user 2' },
    { role: 'assistant', content: 'recent assistant 2' },
  ]
  const compacted = buildCompaction({ messages, keepMessages: 4 })
  assert.equal(compacted.ok, true)
  const out = compacted.outboundMessages
  // Leading static prefix stays untouched at index 0..1 (no hoisted mid-conversation guards)
  assert.equal(out[0].content, 'STATIC_PREFIX_A')
  assert.equal(out[1].content, 'STATIC_PREFIX_B')
  assert.match(out[2].content, /会话压缩摘要|Context Compaction|compaction|## 1\./i)
  // Superseded transient guard is dropped from archived head
  assert.equal(
    out.some((m) => String(m.content || '').includes('[EXECUTION CONVERGENCE REQUIRED]')),
    false,
  )
  // Durable mid-conversation system block is retained AFTER the compaction summary
  const durableIdx = out.findIndex((m) => String(m.content || '').includes('[DURABLE USER INSTRUCTION]'))
  assert.ok(durableIdx > 2, 'durable mid-turn system block should remain after compaction summary, not hoisted to index 0')
  // Tail runtime system block stays in its chronological tail position right before recent user 2
  const tailMemIdx = out.findIndex((m) => String(m.content || '').includes('[RUNTIME MEMORY]'))
  const recentUser2Idx = out.findIndex((m) => m.content === 'recent user 2')
  assert.ok(tailMemIdx > durableIdx && tailMemIdx === recentUser2Idx - 1)
})
