import assert from 'node:assert/strict'
import test from 'node:test'
import { toolPairingBalanced } from '../server/services/compactionService.js'
import {
  buildAssistantModelContext,
  expandStoredMessages,
  extractTurnToolTrace,
  storedMessageSourceId,
  TURN_TOOL_CONTEXT_LIMITS,
} from '../server/services/turnMessageContext.js'
import { buildAssistantToolCallsMessage } from '../server/utils/toolCallArguments.js'
import { buildToolResultMessage } from '../server/utils/toolCallResults.js'

function group(...calls) {
  return [
    buildAssistantToolCallsMessage(calls.map(call => ({ ...call, argumentsText: JSON.stringify(call.args) }))),
    ...calls.map(call => buildToolResultMessage(call, call.result)),
  ]
}

function read(index, extra = {}) {
  const path = `src/file-${index}.js`
  return {
    id: 'host_verify_' + index.toString(16).padStart(32, '0'),
    name: 'read_file',
    args: { path },
    result: { ok: true, path, content: 'checked', ...extra },
  }
}

function resultIds(messages) {
  assert.equal(toolPairingBalanced(messages).ok, true)
  return messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)
}

test('persisted history keeps writes, commands and failed checks ahead of successful host readbacks', () => {
  const failed = read(0, { ok: false, code: 'PATH_NOT_FOUND' })
  const checkpointMessages = [
    ...group({ ...read(1), id: 'prior' }),
    ...group({ id: 'write', name: 'write_file', args: { path: 'a.js', content: 'a' }, result: { ok: true } }),
    ...group(failed),
    ...group({ id: 'test', name: 'run_command', args: { command: 'npm test' }, result: { ok: true, exitCode: 0 } }),
    ...Array.from({ length: 20 }, (_, i) => group(read(i + 1))).flat(),
  ]
  const original = structuredClone(checkpointMessages)
  const modelContext = buildAssistantModelContext({
    checkpointMessages, baselineToolCallIds: new Set(['prior']), verifiedLocalFiles: [], referencedLocalFiles: [],
  })
  assert.deepEqual(resultIds(modelContext.toolTrace), ['write', failed.id, 'test', read(19).id, read(20).id])
  const savedFailure = JSON.parse(modelContext.toolTrace[3].content)
  assert.match(savedFailure.hint, /offset.*limit/u)
  assert.deepEqual(savedFailure, { ...failed.result, hint: savedFailure.hint })
  assert.equal(modelContext.toolTrace[3].content, original.find(message => message.tool_call_id === failed.id).content)
  assert.deepEqual(checkpointMessages, original)
  const replay = expandStoredMessages([{ id: 'saved', role: 'assistant', content: 'done', modelContext }])
  assert.deepEqual(replay.slice(0, -1), modelContext.toolTrace)
  assert.ok(replay.every(message => storedMessageSourceId(message) === 'saved'))
})

test('host readbacks are classified before history clipping and retained in complete batches within budget', () => {
  const largeRead = index => read(index, { content: 'x'.repeat(10_000) })
  const commands = Array.from({ length: 6 }, (_, i) => group({
    id: `command-${i}`, name: 'bash_exec', args: { command: 'build' }, result: { ok: true, stdout: 'y'.repeat(7_800) },
  })).flat()
  const batches = Array.from({ length: 4 }, (_, i) => group(
    largeRead(4 * i), largeRead(4 * i + 1), largeRead(4 * i + 2), largeRead(4 * i + 3),
  ))
  const trace = extractTurnToolTrace([...commands, ...batches.flat()])
  assert.deepEqual(resultIds(trace), [...resultIds(commands), ...resultIds(batches.at(-1))])
  assert.ok(JSON.stringify(trace).length <= TURN_TOOL_CONTEXT_LIMITS.maxTurnChars)
})

test('only complete, successful host-only read groups are expendable', () => {
  const missing = group(read(8))[0]
  const invalid = group(read(12))
  invalid[1].content = '{"ok":true,'
  const history = [
    ...group({ ...read(0), id: 'model-read' }),
    ...group({ ...read(1), name: 'write_file' }),
    ...group(read(2), { ...read(3), id: 'model-other' }),
    ...group(read(4), read(5, { formatValidated: false })),
    ...group(read(6, { requiresUserVerification: true })),
    ...group(read(7, { denied: true })),
    missing,
    ...invalid,
    ...group(read(13, { exitCode: 1 })),
    ...group(read(14, { dry_run: true })),
    ...group(read(9)),
    ...group(read(10)),
    ...group(read(11)),
  ]
  const trace = extractTurnToolTrace(history)
  assert.deepEqual(resultIds(trace), [
    'model-read', read(1).id, read(2).id, 'model-other', read(4).id, read(5).id,
    read(6).id, read(7).id, read(8).id, read(12).id, read(13).id, read(14).id, read(10).id, read(11).id,
  ])
  const unavailable = trace.find(message => message.tool_call_id === read(8).id)
  assert.equal(JSON.parse(unavailable.content).code, 'tool_result_unavailable')
})

test('out-of-order receipts use call IDs and optional batches retain their positions across replay', () => {
  const [batch, first, second] = group(read(1), read(2))
  const history = [
    batch, second, first,
    ...group({ ...read(3), name: 'git_status', args: { cwd: '.' }, result: { ok: true, files: [] } }),
    ...group({ ...read(4), id: 'manual' }),
    ...group({ ...read(5), name: 'list_directory', result: { ok: true, entries: [], truncated: false } }),
  ]
  const trace = extractTurnToolTrace(history)
  assert.deepEqual(resultIds(trace), [read(3).id, 'manual', read(5).id])
  const replay = expandStoredMessages([{ role: 'assistant', id: 'a', modelContext: { toolTrace: trace } }])
  assert.deepEqual(replay.slice(0, -1), trace)
})

test('ordinary history keeps the 16 latest groups and never splits an oversized batch', () => {
  const regular = Array.from({ length: 18 }, (_, i) => group({ ...read(i), id: 'manual-' + i })).flat()
  const oversized = group(...Array.from({ length: 8 }, (_, i) => ({
    id: 'large-' + i, name: 'run_command', args: { command: 'x'.repeat(11_000) },
    result: { ok: true, stdout: 'y'.repeat(7_000) },
  })))
  const trace = extractTurnToolTrace([...regular, ...oversized, ...group(read(25))])
  assert.deepEqual(resultIds(trace), resultIds(regular).slice(-16))
  assert.ok(JSON.stringify(trace).length <= TURN_TOOL_CONTEXT_LIMITS.maxTurnChars)
})

test('replay frees session space from older-format host reads without rewriting stored receipts or sources', () => {
  const commandTrace = prefix => Array.from({ length: 8 }, (_, i) => group({
    id: prefix + i, name: 'run_command', args: { command: 'check' }, result: { ok: true, stdout: 'x'.repeat(7_450) },
  })).flat()
  const earlier = commandTrace('early')
  const later = commandTrace('late')
  const failed = group(read(0, { ok: false, code: 'permission_denied' }))
  const reads = Array.from({ length: 4 }, (_, i) => group(read(i + 1, { content: 'x'.repeat(7_000) }))).flat()
  const stored = [
    { id: 'a', role: 'assistant', content: 'first', modelContext: { toolTrace: earlier } },
    { id: 'b', role: 'assistant', content: 'second', modelContext: { toolTrace: [...later, ...failed, ...reads] } },
  ]
  const original = structuredClone(stored)
  const replay = expandStoredMessages(stored)
  assert.deepEqual(resultIds(replay), [...resultIds(earlier), ...resultIds(later), ...resultIds(failed)])
  assert.ok(replay.slice(0, earlier.length + 1).every(message => storedMessageSourceId(message) === 'a'))
  assert.ok(replay.slice(earlier.length + 1).every(message => storedMessageSourceId(message) === 'b'))
  assert.ok(JSON.stringify(replay).length <= TURN_TOOL_CONTEXT_LIMITS.maxSessionChars)
  assert.deepEqual(stored, original)
})
