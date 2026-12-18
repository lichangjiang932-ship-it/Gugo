import test from 'node:test'
import assert from 'node:assert/strict'
import { collapseSupersededToolResults, estimateContextTokens } from '../server/services/contextCompactionMetrics.js'
import { validateToolCallChain } from '../server/services/compactionService.js'

function call(id, name, args, result) {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', name, tool_call_id: id, content: JSON.stringify(result) },
  ]
}
const read = (id, offset, length, extra = {}, path = '/repo/a.js') => call(id, 'read_file', { path, offset, limit: 500 },
  { ok: true, path, offset, returnedLines: length, content: Array.from({ length }, (_, i) => 'x'.repeat(100) + (i + offset)).join('\n'),
    sha256: 'a'.repeat(64), ...extra })

test('a union of later windows covers a full earlier read; latest calls and canonical history remain intact', () => {
  const messages = [...read('initial', 0, 100), ...read('mid', 29, 40), ...read('end', 69, 31), ...read('first', 0, 30)]
  const original = JSON.stringify(messages)
  const result = collapseSupersededToolResults(messages)
  assert.deepEqual(result.supersededIndexes, [1])
  assert.equal(JSON.parse(result.messages[1].content).supersededBy, 'later_read_file')
  assert.equal(result.messages.at(-1), messages.at(-1))
  assert.ok(estimateContextTokens(result.messages) < estimateContextTokens(messages))
  assert.equal(validateToolCallChain(result.messages).ok, true)
  assert.equal(JSON.stringify(messages), original)
  assert.equal(collapseSupersededToolResults(result.messages).compactedCount, 0)
})

test('a hole, zero-based offset, different content version, POSIX case or invalid receipt never proves read coverage', () => {
  for (const later of [read('next', 1, 100), read('next', 0, 10), read('next', 0, 100, { sha256: 'b'.repeat(64) }),
    read('next', 0, 100, {}, '/repo/A.js'), read('next', 0, 100, { content: 'short' }),
    ...['truncated','_truncated','dryRun','cancelled','contextCompacted'].map(key => read('next', 0, 100, { [key]: true })),
    read('next', 0, 100, { executed: false })]) {
    assert.equal(collapseSupersededToolResults([...read('a', 0, 100), ...later]).compactedCount, 0)
  }
  assert.equal(collapseSupersededToolResults([...read('a', 0, 100), ...read('b', 0, 49), ...read('c', 50, 50)]).compactedCount, 0)
  const dry = call('fake', 'write_file', { path: '/repo/a.js' }, { ok: true, dry_run: true })
  assert.equal(collapseSupersededToolResults([...read('a', 0, 100), ...dry]).compactedCount, 0)
})

test('only equivalent successful discovery receipts collapse, never distinct findings for identical arguments', () => {
  for (const name of ['find_files', 'find_symbol', 'list_imports', 'grep_code']) {
    const make = (id, value) => call(id, name, { path: '/repo' }, { ok: true, output: value.repeat(800) })
    assert.equal(collapseSupersededToolResults([...make('a', 'x'), ...make('b', 'y')]).compactedCount, 0)
    assert.equal(collapseSupersededToolResults([...make('a', 'x'), ...make('b', 'x')]).compactedCount, 1)
  }
})
