import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { callModelWithContextRecovery, estimateContextTokens } from '../server/services/contextCompactionRuntime.js'
import { compactToolResultContent } from '../server/services/contextCompactionMetrics.js'
import { validateToolCallChain } from '../server/services/compactionService.js'
import {
  compactionRequestFingerprint, createCompactionRecoveryCheckpoint, createSummaryReuse,
  restoreCompactionCheckpoint, snapshotCompactionCheckpoint,
} from '../server/services/loop/compactionCheckpoint.js'
import {
  createModelInvocation, fingerprintModelRequest, reconcileRecoveredModelInvocation,
} from '../server/services/loop/modelInvocationCheckpoint.js'
import { projectDrafts, storeDraft } from '../server/services/loop/textDraft.js'

const binding = { jobId: 'projection-test', stepId: 'step', iteration: 1 }
const user = { role: 'user', content: 'Review the files and draft the result.' }

function pair(id, name, args, result) {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', name, tool_call_id: id, content: JSON.stringify(result) },
  ]
}

function read(id, path, size = 1600) {
  return pair(id, 'read_file', { path }, { ok: true, path, content: 'x'.repeat(size) })
}

function draft() {
  const args = { key: 'intro', text: 'draft '.repeat(1000) }
  return pair('part', 'draft_text', args, storeDraft(args, binding.jobId))
}

async function prepare(messages, { checkpoint, invocation, overflow = false, draftTurn = binding.jobId, contextWindow = 32768 } = {}) {
  const state = {
    job: { id: binding.jobId }, step: { id: binding.stepId }, iter: binding.iteration,
    compactionCheckpoint: restoreCompactionCheckpoint(checkpoint),
    modelInvocation: invocation, restoredModelInvocation: invocation, persistTurn: async () => {},
  }
  const result = await callModelWithContextRecovery({
    messages, draftTurn, contextWindow, semanticSummary: false,
    recoveryCheckpoint: createCompactionRecoveryCheckpoint(state),
    isContextLengthError: (error) => error.message === 'overflow',
    async callModel(request) {
      if (overflow && !state.compactionCheckpoint.attempt) throw new Error('overflow')
      const fingerprint = fingerprintModelRequest(request, binding)
      if (invocation) return reconcileRecoveredModelInvocation(invocation, { ...binding, fingerprint })
      return createModelInvocation({ ...binding, fingerprint })
    },
  })
  return { ...result, checkpoint: snapshotCompactionCheckpoint(state.compactionCheckpoint), invocation: result.response }
}

async function assertUnknown(messages, saved) {
  await assert.rejects(() => prepare(messages, saved), {
    code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', modelRequestId: saved.invocation.id, unsafeToReplay: true,
  })
}

test('serialized overflow checkpoints preserve numbered constraints and never replay an unknown request', async () => {
  const instruction = '## 2. Scope\nChange report.pdf only.\n## 3. Rules\nKeep all footnotes.'
  const messages = [
    { role: 'user', content: instruction },
    { role: 'assistant', content: 'Inspecting report. '.repeat(500) },
    ...read('report', 'report.pdf'), user,
  ]
  const saved = await prepare(messages, { overflow: true })
  assert.equal(saved.recovery.compacted, true)
  const checkpoint = JSON.parse(JSON.stringify(saved.checkpoint))
  await assertUnknown(messages, { checkpoint, invocation: saved.invocation })
  const invocation = { ...saved.invocation, status: 'completed', usageApplied: true, response: { content: 'saved', toolCalls: [] } }
  const restored = await prepare(messages, { checkpoint, invocation })
  assert.equal(restored.response.kind, 'replay')
  assert.deepEqual(restored.recovery.messages, saved.recovery.messages)
  assert.ok(restored.recovery.messages.find(message => message.meta?.compaction).content.includes(instruction))
  const changed = [{ role: 'user', content: instruction + ' A new condition.' }, ...messages.slice(1)]
  await assert.rejects(prepare(changed, { checkpoint, invocation }), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
})

test('repeated reads below the waterline collapse on first send and reconcile with the same fingerprint', async () => {
  const messages = [user, ...read('old', 'a.js'), ...read('new', 'a.js')]
  const original = structuredClone(messages)
  const saved = await prepare(messages)
  await assertUnknown(messages, saved)
  assert.equal(saved.recovery.compacted, false)
  assert.equal(saved.recovery.supersededToolResultsCollapsed, 1)
  assert.equal(JSON.parse(saved.recovery.messages[2].content).supersededBy, 'later_read_file')
  assert.deepEqual(saved.messages, original)
  assert.deepEqual(messages, original)
})

test('rolling budget applies before full compaction and preserves every receipt in the latest batch', async () => {
  const [left, leftResult] = read('left', 'b.js', 8000)
  const [right, rightResult] = read('right', 'c.js', 8000)
  const latest = [{ ...left, tool_calls: [...left.tool_calls, ...right.tool_calls] }, leftResult, rightResult]
  const messages = [user, ...read('old', 'a.js', 18000), ...latest]
  const saved = await prepare(messages)
  assert.ok(estimateContextTokens(messages) < saved.recovery.threshold)
  assert.equal(saved.recovery.compacted, false)
  assert.equal(saved.recovery.rollingToolResultsCompacted, 1)
  assert.deepEqual(saved.recovery.messages.slice(-3), latest)
  assert.equal(validateToolCallChain(saved.recovery.messages).ok, true)
  assert.equal(saved.recovery.estimatedTokens, estimateContextTokens(saved.recovery.messages))
  await assertUnknown(messages, saved)
})

test('draft excerpts survive checkpoint recovery while changed inputs still fail fingerprint checks', async () => {
  const messages = [user, ...draft()]
  const saved = await prepare(messages)
  assert.match(saved.recovery.messages[1].tool_calls[0].function.arguments, /excerpt only/)
  assert.deepEqual(saved.messages, [user, ...draft()])
  await assertUnknown(messages, saved)
  await assert.rejects(() => prepare(messages, { ...saved, draftTurn: 'other' }), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
  await assert.rejects(() => prepare([...messages, user], saved), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
})

test('an older uncompressed recipe with zero reductions replays its original draft-only projection', async () => {
  const messages = [user, ...read('old', 'a.js'), ...read('new', 'a.js'), ...draft()]
  const saved = await prepare(messages)
  saved.checkpoint.recipes[0] = { meta: { compacted: false, rollingToolResultsCompacted: 0, supersededToolResultsCollapsed: 0 } }
  const fingerprint = fingerprintModelRequest({ messages: projectDrafts(messages, binding.jobId) }, binding)
  await assertUnknown(messages, { checkpoint: saved.checkpoint, invocation: createModelInvocation({ ...binding, fingerprint }) })
})

test('an unversioned rolling read reduction requires the original input and exact outbound fingerprint', async () => {
  const contextWindow = 4096
  const version = (id, content) => pair(id, 'read_file', { path: 'notes.txt' }, {
    ok: true, path: 'notes.txt', absolutePath: 'C:/workspace/notes.txt',
    sha256: createHash('sha256').update(content).digest('hex'),
    offset: 0, returnedLines: 1, totalLines: 1, content,
  })
  const messages = [user, ...version('old', 'a'.repeat(7000)), ...version('new', 'b'.repeat(7000))]
  // Before projectionVersion, a second full read superseded the first by path.
  const outbound = structuredClone(messages)
  outbound[2].content = compactToolResultContent(messages[2].content, {
    supersededBy: 'later_read_file',
    note: 'Earlier tool output was superseded (later_read_file). Use the newer result or re-read if needed.',
  })
  const fingerprint = fingerprintModelRequest({ messages: outbound }, binding)
  const invocation = createModelInvocation({ ...binding, fingerprint })
  const checkpoint = {
    version: 1, attempt: 0, responses: [],
    fingerprint: fingerprintModelRequest({ messages, parameters: { contextWindow, semanticSummary: false, activeContextTokens: undefined } }, binding),
    recipes: [{ meta: { compacted: false, rollingToolResultsCompacted: 1, supersededToolResultsCollapsed: 1 } }],
  }
  const saved = { contextWindow, checkpoint, invocation }
  await assertUnknown(messages, saved)
  const completed = { ...invocation, status: 'completed', usageApplied: true, response: { content: 'saved', toolCalls: [] } }
  const restored = await prepare(messages, { ...saved, invocation: completed })
  assert.equal(restored.response.kind, 'replay')
  assert.equal(restored.response.invocation.id, invocation.id)
  assert.deepEqual(restored.recovery.messages, outbound)
  assert.deepEqual(restored.messages, messages)
  const changed = structuredClone(messages)
  changed[2].content = changed[2].content.replace('aaaa', 'zzzz')
  await assert.rejects(prepare(changed, saved), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
  await assert.rejects(prepare(messages, { ...saved, invocation: { ...completed, fingerprint: 'f'.repeat(64) } }),
    { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
  const current = structuredClone(checkpoint)
  current.recipes[0].projectionVersion = 1
  await assert.rejects(prepare(messages, { ...saved, checkpoint: current }), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
})

test('forced compaction projects retained drafts, while older compacted recipes keep their full tail', async () => {
  const messages = [user, { role: 'assistant', content: 'Earlier analysis. '.repeat(600) }, user, ...draft()]
  const saved = await prepare(messages, { overflow: true })
  assert.equal(saved.recovery.compacted, true)
  assert.match(saved.recovery.messages.at(-2).tool_calls[0].function.arguments, /excerpt only/)
  assert.deepEqual(saved.messages, messages)
  await assertUnknown(messages, saved)
  const { meta, summary } = saved.checkpoint.recipes[1]
  saved.checkpoint.recipes[1] = { meta, summary }
  const full = [summary, ...messages.slice(meta.replacedMessageCount)]
  const fingerprint = fingerprintModelRequest({ messages: full }, binding)
  await assertUnknown(messages, { checkpoint: saved.checkpoint, invocation: createModelInvocation({ ...binding, fingerprint }) })
})

function writtenAndRead(content, change = {}) {
  const path = 'src/module.js'
  const sha256 = createHash('sha256').update(content).digest('hex')
  const file = { ok: true, scope: 'workspace', path, sha256 }
  const totalLines = content.split('\n').length
  return [user,
    ...pair('write', 'write_file', { path, content }, { ...file, changed: true, bytes: Buffer.byteLength(content) }),
    ...pair('check', 'read_file', { path }, {
      ...file, content, size: Buffer.byteLength(content), offset: 0, returnedLines: totalLines, totalLines, ...change,
    }),
  ]
}

test('an identical confirmed readback keeps one complete file and preserves the write in history', async () => {
  const content = 'export const message = "你好"\n'.repeat(320)
  const messages = writtenAndRead(content)
  const original = structuredClone(messages)
  const saved = await prepare(messages)
  const outbound = saved.recovery.messages
  assert.ok(estimateContextTokens(outbound) < estimateContextTokens(messages) * 0.65)
  assert.equal(validateToolCallChain(outbound).ok, true)
  assert.deepEqual(outbound.slice(2), original.slice(2))
  const args = JSON.parse(outbound[1].tool_calls[0].function.arguments)
  assert.equal(args.path, 'src/module.js')
  assert.match(args.content, /read_file/)
  assert.deepEqual(saved.messages, original)
  assert.deepEqual(messages, original)
  await assertUnknown(messages, saved)
  const legacy = structuredClone(saved)
  legacy.checkpoint.recipes[0].projectionVersion = 1
  legacy.invocation = createModelInvocation({ ...binding, fingerprint: fingerprintModelRequest({ messages }, binding) })
  await assertUnknown(messages, legacy)
})

test('a partial, failed, signed, mismatched or out-of-turn readback never replaces a write body', async () => {
  const content = 'x'.repeat(7200)
  for (const patch of [{ ok: false }, { denied: true }, { truncated: true }, { hasMore: true }, { dry_run: true },
    { content: content.slice(1) }, { sha256: '0'.repeat(64) }, { path: 'other.js' }, { scope: 'grant' },
    { requiresUserVerification: true }, { offset: 1 }, { contextCompacted: true }, { executed: false }]) {
    const messages = writtenAndRead(content, patch)
    assert.deepEqual((await prepare(messages)).recovery.messages, messages)
  }
  for (const change of [
    messages => { messages[1].providerReplay = { kind: 'native' } },
    messages => { messages[4].tool_call_id = 'other' },
    messages => { messages.splice(3, 0, user) },
    messages => { messages[2].content = JSON.stringify({ ...JSON.parse(messages[2].content), ok: false }) },
  ]) {
    const messages = writtenAndRead(content)
    change(messages)
    assert.deepEqual((await prepare(messages)).recovery.messages, messages)
  }
})

test('summary reuse is exact, short-lived and cannot settle outstanding provider requests', () => {
  const reuse = createSummaryReuse()
  const request = { requestPurpose: 'context_summary', messages: [user], maxTokens: 128 }
  const state = { iter: 1, job: { id: 'a', modelProviderId: 'p', modelName: 'model', modelConfigRevision: 1 } }
  const fingerprint = compactionRequestFingerprint(state, request)
  const response = { content: 'summary', usage: { promptTokens: 701 }, reasoningContent: 'private' }
  state.compactionCheckpoint = { responses: [{ fingerprint, response }] }
  const recovery = { semanticSummary: { used: true } }
  reuse.remember(state, recovery)
  const next = { ...state, iter: 2 }
  assert.deepEqual(reuse.lookup(next, request), { content: 'summary', toolCalls: [] })
  for (const patch of [{ modelName: 'other' }, { modelConfigRevision: 2 }, { modelProviderId: 'other' }, { id: 'b' }]) {
    assert.equal(reuse.lookup({ ...next, job: { ...state.job, ...patch } }, request), null)
  }
  assert.equal(reuse.lookup({ ...next, iter: 3 }, request), null)
  assert.equal(reuse.lookup(next, { ...request, messages: [user, user] }), null)
  assert.equal(reuse.lookup(next, { ...request, requestPurpose: undefined }), null)
  assert.equal(reuse.lookup({ ...next, compactionCheckpoint: { modelInvocation: { status: 'in_flight' } } }, request), null)
  reuse.remember(state, { ...recovery, archivePersisted: true })
  assert.equal(reuse.lookup(next, request), null)
})

test('older completed writes keep their identity and excerpt without forcing a summary of an 8K window', async () => {
  const source = 'const rate = 120; // 月费\n'.repeat(1000)
  const messages = writtenAndRead(source).slice(0, 3)
  const checks = [
    ...pair('lint', 'run_project_check', { check: 'lint' }, { ok: true, exitCode: 0 }),
    ...pair('test', 'run_project_check', { check: 'test' }, { ok: true, exitCode: 0 }),
  ]
  const saved = await prepare([...messages, ...checks], { contextWindow: 8192 })
  assert.equal(saved.recovery.compacted, false)
  const outbound = saved.recovery.messages
  const args = JSON.parse(outbound[1].tool_calls[0].function.arguments)
  assert.equal(args.path, 'src/module.js')
  assert.ok(args.content.length < 2000)
  assert.match(args.content, /excerpt/u)
  assert.deepEqual(outbound.slice(2), [messages[2], ...checks])
  assert.deepEqual(saved.messages, [...messages, ...checks])
  for (const change of [{ diagnostics: [{ message: 'invalid' }] }, { changed: false }, { bytes: 5 }, { sha256: 'a'.repeat(64) }]) {
    const raw = structuredClone(messages)
    raw[2].content = JSON.stringify({ ...JSON.parse(raw[2].content), ...change })
    const run = await prepare([...raw, ...checks], { contextWindow: 128000 })
    assert.deepEqual(run.recovery.messages[1], raw[1])
  }
})
