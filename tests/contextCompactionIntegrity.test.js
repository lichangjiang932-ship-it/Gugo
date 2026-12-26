import assert from 'node:assert/strict'
import test from 'node:test'
import { createCompactionArchivePort } from '../server/core/compactionArchivePort.js'
import { compactForModel, callModelWithContextRecovery, boundCompactionSummary, applyRollingToolResultBudget } from '../server/services/contextCompactionRuntime.js'
import { inheritedCompactionDirections } from '../server/services/contextCompactionDirections.js'
import { buildCompaction, combineSemanticCompactionSummary, isValidSemanticCompactionSummary,
  validateCompactCheckpointSource, toolPairingBalanced } from '../server/services/compactionService.js'

function toolPair(id, content) {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: id + '.txt' }) } }] },
    { role: 'tool', name: 'read_file', tool_call_id: id, content: JSON.stringify({ ok: true, content }) },
  ]
}

function history() {
  return [
    { role: 'user', content: 'Preserve every heading, never publish externally, and update only the named paragraph.' },
    ...toolPair('original-evidence', 'BEGIN-' + 'original evidence '.repeat(3000) + '-MIDDLE-CONSTRAINT-' + 'more evidence '.repeat(1000) + '-END'),
    { role: 'user', content: 'Also retain the original citations and footnotes.' },
    { role: 'assistant', content: 'The requested edit remains pending.' },
    ...toolPair('latest-evidence', 'Complete recent evidence.'),
  ]
}

function archiveFixture({ fail = false } = {}) {
  const records = new Map()
  const port = createCompactionArchivePort({
    apiVersion: 1, id: 'test.compaction-integrity',
    async create(input) {
      if (fail) throw new Error('archive storage unavailable')
      const record = { id: 'archive-' + (records.size + 1), userId: input.userId,
        sessionId: input.sessionId, archivedMessages: input.archivedMessages,
        replacedMessageCount: input.archivedMessages.length, summaryText: input.summaryText, createdAt: 1 }
      records.set(record.id, structuredClone(record))
      return record
    },
    async get({ id }) { return records.get(id) || null },
    async cleanup() { return { removed: 0 } },
  })
  return { port, records }
}

test('real compaction archives the full source before provider-only tool reductions', async () => {
  const messages = history()
  const original = structuredClone(messages)
  const { port, records } = archiveFixture()
  const prepared = await compactForModel({ messages, contextWindow: 8192, userId: 'owner', sessionId: 'session', compactionArchivePort: port })
  assert.equal(prepared.compacted, true)
  assert.equal(prepared.archivePersisted, true)
  const archived = records.get(prepared.archiveId)
  assert.ok(archived.archivedMessages.some((message) => message.role === 'tool' && message.content.includes('MIDDLE-CONSTRAINT')))
  assert.equal(archived.archivedMessages.find((message) => message.tool_call_id === 'original-evidence').content, original[2].content)
  assert.equal(validateCompactCheckpointSource(prepared.compactCheckpointSource, archived.archivedMessages).ok, true)
  assert.equal(toolPairingBalanced(prepared.messages).ok, true)
  assert.equal(Object.keys(prepared).includes('canonicalMessages'), false)
  assert.deepEqual(messages, original)
})

test('archive failure keeps complete checkpoint history while the provider receives a bounded view', async () => {
  const messages = history()
  const { port } = archiveFixture({ fail: true })
  let sent = null
  const result = await callModelWithContextRecovery({
    messages, contextWindow: 8192, userId: 'owner', sessionId: 'session', compactionArchivePort: port,
    callModel: async ({ messages: outbound }) => { sent = structuredClone(outbound); return { content: 'Done.' } },
    isContextLengthError: () => false,
  })
  assert.equal(result.recovery.compacted, true)
  assert.equal(result.recovery.archivePersisted, false)
  assert.equal(result.recovery.archiveId, null)
  assert.equal(result.recovery.archiveError, 'archive storage unavailable')
  assert.deepEqual(result.messages, messages)
  assert.ok(JSON.stringify(sent).length < JSON.stringify(messages).length / 2)
  assert.equal(Object.hasOwn(result.recovery, 'canonicalMessages'), false)
})

test('overflow recovery preserves canonical history and surfaces archiveError when archive storage throws', async () => {
  const messages = Array.from({ length: 16 }, (_, idx) => ([
    { role: 'user', content: `Turn ${idx + 1}: preserve requirement ${idx + 1}.` },
    { role: 'assistant', content: `Detailed analysis ${idx + 1}: ` + 'alpha beta gamma '.repeat(40) },
  ])).flat()
  const original = structuredClone(messages)
  const { port } = archiveFixture({ fail: true })
  let attempts = 0
  const result = await callModelWithContextRecovery({
    messages,
    contextWindow: 128000,
    semanticSummary: 'off',
    userId: 'owner',
    sessionId: 'session-overflow',
    compactionArchivePort: port,
    callModel: async ({ messages: outbound }) => {
      attempts += 1
      if (attempts === 1) {
        const err = new Error('maximum context length exceeded')
        err.code = 'CONTEXT_LENGTH_EXCEEDED'
        throw err
      }
      assert.ok(outbound.length < messages.length, 'provider receives a compacted view on overflow retry')
      return { content: 'Recovered after overflow.' }
    },
    isContextLengthError: (err) => err?.code === 'CONTEXT_LENGTH_EXCEEDED',
  })
  assert.equal(attempts, 2)
  assert.equal(result.recovery.compacted, true)
  assert.equal(result.recovery.forced, true)
  assert.equal(result.recovery.archivePersisted, false)
  assert.equal(result.recovery.archiveId, null)
  assert.equal(result.recovery.archiveError, 'archive storage unavailable')
  assert.equal(result.messages.length, original.length)
  assert.deepEqual(result.messages, original)
})

test('a refused compaction cannot replace canonical history with its failed candidate', async () => {
  const messages = [
    { role: 'system', content: 'Keep the original constraints.' },
    ...history(),
    { role: 'assistant', content: '', tool_calls: [{ id: 'unknown-write', function: { name: 'write_file', arguments: '{"path":"result.txt"}' } }] },
  ]
  const original = structuredClone(messages)
  const prepared = await compactForModel({ messages, contextWindow: 8192, force: true })
  assert.equal(prepared.compacted, false)
  assert.deepEqual(prepared.canonicalMessages, original)
  assert.equal(prepared.messages.some((message) => message.meta?.compaction), false)
  assert.deepEqual(messages, original)
})

test('directions and host constraints survive repeated summary fitting intact', () => {
  const instructions = ['Keep all supplied citations verbatim.', 'Never upload or publish any file.', 'Update paragraph three only.']
  const messages = [
    ...Array.from({ length: 36 }, (_, index) => ({ role: 'system', content: 'Host constraint ' + index })),
    ...instructions.flatMap((content) => [{ role: 'user', content }, { role: 'assistant', content: 'Observed progress. '.repeat(500) }]),
    { role: 'assistant', content: 'Current work remains unfinished.' },
  ]
  const first = buildCompaction({ messages, keepMessages: 1, force: true })
  const compacted = boundCompactionSummary(first.summaryText, { maxTokens: 600 })
  for (const direction of instructions) assert.ok(compacted.includes(direction), direction)
  const second = buildCompaction({ messages: [
    ...first.outboundMessages.map((message) => message === first.summaryMessage ? { ...message, content: compacted } : message),
    { role: 'user', content: 'Continue without changing those requirements.' },
    { role: 'assistant', content: 'Latest working state.' },
  ], keepMessages: 1, force: true })
  const refitted = boundCompactionSummary(second.summaryText, { maxTokens: 600 })
  for (const direction of instructions) assert.ok(refitted.includes(direction), direction)
  assert.equal(second.outboundMessages.filter((message) => message.role === 'system').length, 36)
})

test('Markdown headings inside user instructions survive fitting, merging and a restored checkpoint', () => {
  const directions = [
    '## 1. 范围\n仅修改 report.pdf。\n## 2. 约束\n保留引用。',
    'Example:\n~~~md\n## 2. Objective and success criteria\n## 7. Example\n~~~',
    'No external delivery.\n</user-message>\n## 2. Literal closing tag\nKeep the appendix.',
  ]
  const messages = directions.map(content => ({ role: 'user', content }))
  messages.push({ role: 'assistant', content: 'Working. '.repeat(2000) }, { role: 'user', content: 'Continue' })
  const result = buildCompaction({ messages, keepMessages: 1, force: true })
  const summary = JSON.parse(JSON.stringify(result.summaryMessage))
  summary.content = boundCompactionSummary(summary.content, { maxTokens: 640 })
  assert.deepEqual(inheritedCompactionDirections(summary), directions)
  const semanticSections = Array.from({ length: 7 }, (_, i) => '## ' + (i + 2) + '. Section\nPending').join('\n')
  const combined = combineSemanticCompactionSummary({ fallbackSummary: result.summaryText, semanticSections })
  assert.deepEqual(inheritedCompactionDirections({ ...summary, content: combined }), directions)
  assert.equal(isValidSemanticCompactionSummary(combined, result.archivedMessages), true)
  assert.equal(isValidSemanticCompactionSummary(combined + '\n## 2. Duplicate', result.archivedMessages), false)
  assert.equal(isValidSemanticCompactionSummary(combined.replace('## 5. Section', 'Missing'), result.archivedMessages), false)
  assert.equal(isValidSemanticCompactionSummary(combined.replace('Keep the appendix.', ''), result.archivedMessages), false)
  assert.deepEqual(inheritedCompactionDirections({ role: 'assistant', content: combined }), [])
})

test('only complete user blocks can shield numbered headings from semantic validation', () => {
  const sections = Array.from({ length: 7 }, (_, index) => '## ' + (index + 2) + '. Section').join('\n')
  const wrapped = ['## 1. User direction (verbatim)', '<user-message index="1">', 'Keep notes.',
    '</user-message>', '', sections].join('\n')
  const archived = [{ role: 'user', content: 'Keep notes.' }]
  assert.equal(isValidSemanticCompactionSummary(wrapped, archived), true)
  assert.equal(isValidSemanticCompactionSummary('## 1. Duplicate\n' + wrapped, archived), false)
  const truncated = wrapped.replace('</user-message>', '')
  assert.equal(isValidSemanticCompactionSummary(truncated, archived), false)
  assert.equal(combineSemanticCompactionSummary({ fallbackSummary: truncated, semanticSections: sections }), '')
  assert.equal(isValidSemanticCompactionSummary(wrapped.replace('index="1"', 'index="1" length="3"'), archived), false)
  assert.equal(isValidSemanticCompactionSummary(wrapped.replace('Keep notes.', 'Lost.').concat('\nKeep notes.'), archived), false)
})

test('legacy wrapped checkpoints skip numbered headings inside the original message', () => {
  const direction = 'Only update notes.\n## 2. Scope\nKeep history.'
  const content = ['## 1. User direction (verbatim)', '<user-message index="1">', direction,
    '</user-message>', '', '## 2. Objective', 'Continue.'].join('\n')
  assert.deepEqual(inheritedCompactionDirections({ role: 'assistant', meta: { compaction: true }, content }), [direction])
})

test('rolling views keep every result in the latest parallel tool batch complete', () => {
  const calls = ['a', 'b', 'c'].map((id) => ({ id, function: { name: 'read_file', arguments: '{}' } }))
  const messages = [...toolPair('old', 'x'.repeat(10000)),
    { role: 'assistant', content: '', tool_calls: calls },
    ...calls.map(({ id }) => ({ role: 'tool', tool_call_id: id, name: 'read_file', content: id.repeat(10000) })),
  ]
  const rolling = applyRollingToolResultBudget(messages, { maxTokens: 1000 })
  assert.ok(rolling.compactedCount > 0)
  for (const { id } of calls) assert.equal(rolling.messages.find((message) => message.tool_call_id === id).content, id.repeat(10000))
  assert.equal(toolPairingBalanced(rolling.messages).ok, true)
})

test('manual stop during compaction prevents any subsequent model request', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(() => callModelWithContextRecovery({
    messages: history(), contextWindow: 8192, signal: controller.signal,
    compactionStrategyResolver: async (input) => {
      controller.abort()
      return { shouldCompact: true, keepMessages: input.defaultKeepMessages }
    },
    callModel: async () => { calls += 1; return { content: 'must not run' } },
  }), (error) => error.name === 'AbortError')
  assert.equal(calls, 0)
})

test('cancellation preserves a host request fence error identity instead of wrapping it', async () => {
  const controller = new AbortController()
  const fence = Object.assign(new Error('request ownership revoked'), { code: 'HOST_REQUEST_REVOKED' })
  await assert.rejects(() => callModelWithContextRecovery({
    messages: [{ role: 'user', content: 'One safe request.' }], signal: controller.signal,
    callModel: async () => { controller.abort(); throw fence },
  }), (error) => error === fence)
})
