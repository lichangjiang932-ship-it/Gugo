import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildToolResultMessageBundle,
  executeToolWithRetry,
  normalizeToolError,
  normalizeToolResult,
  validateToolCall,
} from '../server/utils/toolCallHarness.js'

function modelReceipt(result, name = 'read_file', maxChars = 500) {
  const call = { id: 'read-1', name, args: { path: 'private-argument' } }
  const { durableMessages } = buildToolResultMessageBundle(call, result, { maxChars })
  assert.equal(durableMessages.length, 1)
  assert.equal(durableMessages[0].tool_call_id, call.id)
  assert.ok(durableMessages[0].content.length <= maxChars)
  assert.doesNotMatch(durableMessages[0].content, /private-argument/u)
  return JSON.parse(durableMessages[0].content)
}

test('read_file reassembles every line from 400-line requests through the 24k model boundary', () => {
  const lines = Array.from({ length: 500 }, (_, index) => ('row-' + (index + 1) + '|').padEnd(100, 'x'))
  const file = { ok: true, path: 'sample.txt', absolutePath: 'D:/fixture/sample.txt', size: 50499,
    scope: 'workspace', sha256: 'a'.repeat(64), totalLines: lines.length }
  const rebuilt = []
  let offset = 0
  do {
    const slice = lines.slice(offset, offset + 400)
    const end = offset + slice.length
    const source = Object.freeze({ ...file, offset, returnedLines: slice.length,
      ...(end < lines.length ? { hasMore: true, nextOffset: end } : {}), content: slice.join('\n') })
    const page = modelReceipt(source, 'read_file', 24000)
    assert.equal(page.sha256, file.sha256)
    assert.equal(page.absolutePath, file.absolutePath)
    assert.equal(page.offset, offset)
    assert.ok(page.returnedLines > 0)
    assert.equal(page.content, slice.slice(0, page.returnedLines).join('\n'))
    if (!offset) assert.ok(page.content.includes('row-201|'))
    rebuilt.push(page.content)
    if (page.returnedLines < slice.length) {
      assert.equal(page._truncated, true)
      assert.equal(page.truncated, true)
      assert.equal(page._originalChars, JSON.stringify(source).length)
      assert.equal(page._gugoResultMetadata.returnedLines, page.returnedLines)
      assert.equal(page._gugoResultMetadata.sourceTruncated, false)
      assert.ok(page.hint.includes('offset=' + page.nextOffset))
    } else assert.deepEqual(page, source)
    if (!page.hasMore) break
    assert.equal(page.nextOffset, offset + page.returnedLines)
    offset = page.nextOffset
  } while (offset < lines.length)
  assert.equal(rebuilt.join('\n'), lines.join('\n'))
})

test('read_file budgets escaped lines and blank lines without a known total', () => {
  const rows = Array.from({ length: 120 }, (_, index) => index % 3 ? '"\\\t汉字😀\r' : '')
  const source = { ok: true, path: 'sample', largeFileSlice: true, offset: 90, returnedLines: rows.length,
    content: rows.join('\n'), truncated: true }
  const page = modelReceipt(source, 'read_file', 800)
  assert.ok(page.returnedLines > 0 && page.returnedLines < rows.length)
  assert.equal(page.content, rows.slice(0, page.returnedLines).join('\n'))
  assert.equal(page.hasMore, true)
  assert.equal(page.nextOffset, 90 + page.returnedLines)
  assert.equal(page._gugoResultMetadata.sourceTruncated, true)
  assert.equal(page.largeFileSlice, true)
})

test('read_file stops at an oversized line without skipping it or issuing a self-loop cursor', () => {
  const giant = 'x'.repeat(30000)
  const file = { ok: true, path: 'sample', sha256: 'b'.repeat(64), totalLines: 3, hasMore: true, nextOffset: 2 }
  const first = modelReceipt({ ...file, offset: 0, returnedLines: 2, content: 'head\n' + giant }, 'read_file', 24000)
  assert.equal(first.content, 'head')
  assert.equal(first.nextOffset, 1)
  const blocked = modelReceipt({ ...file, offset: 1, returnedLines: 1, content: giant })
  assert.equal(blocked.sha256, file.sha256)
  assert.equal(blocked.returnedLines, 0)
  assert.equal(blocked._truncated, true)
  assert.equal(blocked.nextOffset, undefined)
  assert.equal(blocked.hasMore, false)
  assert.doesNotMatch(blocked.hint, /offset=/u)
  assert.ok(!blocked._gugoResultMetadata?.contentPresent)
})

test('read_file reports unavailable paths without treating paging as a fix, even when clipped', () => {
  for (const code of ['PATH_NOT_FOUND', 'ENOENT', 'ENOTDIR']) {
    const failure = Object.freeze({ ok: false, code, error: 'unavailable', retryable: false })
    const response = modelReceipt(failure)
    assert.equal(response.ok, false)
    assert.equal(response.retryable, false)
    assert.match(response.hint, /offset.*limit/u)
    assert.match(response.hint, /授权/u)
    const clipped = modelReceipt({ ...failure, error: 'x'.repeat(8000) })
    assert.equal(clipped.code, code)
    assert.equal(clipped.hint, response.hint)
    assert.equal(clipped.ok, false)
    assert.equal(clipped.truncated, true)
    const longPath = modelReceipt({ ...failure, path: 'a'.repeat(750) })
    assert.equal(longPath.ok, false)
    assert.equal(longPath.code, code)
    assert.equal(longPath.retryable, false)
    assert.equal(longPath.hint, response.hint)
  }
})

test('read_file uses the failing schema field and distinguishes empty windows from blank lines', () => {
  const properties = { path: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }
  const specs = [{ function: { name: 'read_file', parameters: { type: 'object', properties, required: ['path'] } } }]
  for (const args of [{}, { path: 1 }, { path: 'a', limit: 'bad' }, { path: 'a', offset: 1.5 }]) {
    const failure = validateToolCall({ name: 'read_file', args }, specs)
    const response = modelReceipt(failure)
    assert.equal(response.code, 'tool_arguments_validation_failed')
    assert.deepEqual(response.issues, failure.issues)
    assert.match(response.hint, 'limit' in args ? /limit.*整数/u : 'offset' in args ? /offset.*整数/u : /path.*授权/u)
  }
  assert.match(modelReceipt({ ok: false, code: 'PATH_REQUIRED' }).hint, /path.*授权/u)
  const empty = { ok: true, offset: 99, returnedLines: 0, totalLines: 4, content: '' }
  assert.match(modelReceipt(empty).hint, /0.*3/u)
  for (const receipt of [{ ...empty, totalLines: 0 }, { ...empty, offset: 1, returnedLines: 1 },
    { ...empty, totalLines: undefined }, { ...empty, offset: 1 }]) {
    assert.equal(modelReceipt(receipt).hint, undefined)
  }
})

test('read_file guidance leaves permission, interruption and unrelated failures alone', () => {
  const failure = { ok: false, code: 'PATH_NOT_FOUND', error: 'unavailable' }
  for (const fields of [{ code: 'PATH_NOT_AUTHORIZED' }, { code: 'EACCES' }, { denied: true },
    { status: 403 }, { cancelled: true }, { requiresUserVerification: true }, { hint: 'specific recovery' }]) {
    const receipt = { ...failure, ...fields }
    assert.deepEqual(modelReceipt(receipt), receipt)
  }
  assert.deepEqual(modelReceipt(failure, 'write_file'), failure)
})

test('legacy failure without a message retains failure metadata and uses a useful fallback', () => {
  const normalized = normalizeToolResult({ ok: false, exitCode: 129, path: 'file.txt' })
  assert.equal(normalized.ok, false)
  assert.equal(normalized.code, 'tool_execution_failed')
  assert.equal(normalized.error, 'Tool execution failed.')
  assert.equal(normalized.exitCode, 129)
  assert.equal(normalized.path, 'file.txt')
})

test('returned failures remove private diagnostics while preserving recovery and business fields', () => {
  const result = {
    ok: false, error: 'request failed', stack: 'private stack',
    diagnostic: { nested: 'private response' },
    requiresUserVerification: true, toolCallId: 'call-1', exitCode: 2,
    path: '/workspace/report.txt', requiredAccessMode: 'read_only',
    recovery: { state: 'unknown', receipts: [{ path: '/workspace/report.txt', sha256: 'abc' }],
      stack: 'nested private stack', apiKey: 'synthetic-private-value' },
    details: { reason: 'Bearer syntheticcredential0123456789' },
  }
  const normalized = normalizeToolResult(result)
  assert.equal(normalized.stack, undefined)
  assert.equal(normalized.diagnostic, undefined)
  assert.equal(normalized.recovery.stack, undefined)
  assert.equal(normalized.recovery.apiKey, '[REDACTED]')
  assert.equal(normalized.requiresUserVerification, true)
  assert.equal(normalized.retryable, false)
  assert.equal(normalized.toolCallId, 'call-1')
  assert.equal(normalized.exitCode, 2)
  assert.deepEqual(normalized.recovery.receipts, result.recovery.receipts)
  assert.doesNotMatch(normalized.details.reason, /syntheticcredential/)
  assert.equal(result.recovery.apiKey, 'synthetic-private-value')
})

test('returned failure cleaning handles cycles and ignores getters', () => {
  const result = { ok: false, error: 'failed', details: {} }
  result.details.self = result
  Object.defineProperty(result.details, 'privateValue', { enumerable: true, get() { throw new Error('getter must not execute') } })
  assert.doesNotThrow(() => JSON.stringify(normalizeToolResult(result)))
})

test('tool execution preserves returned failure without evaluating contract getters', async () => {
  for (const field of ['ok', 'requiresUserVerification']) {
    let reads = 0
    const result = { ok: false, error: 'original failure', code: 'original_code' }
    Object.defineProperty(result, field, { enumerable: true, get() { reads += 1; throw new Error('getter failure') } })
    const normalized = await executeToolWithRetry({ execute: async () => result, metadata: {} })
    assert.equal(reads, 0)
    assert.equal(normalized.error, 'original failure')
    assert.equal(normalized.code, 'original_code')
    assert.equal(normalized.ok, false)
  }
})

test('structured or empty thrown values are not stringified into misleading object diagnostics', () => {
  for (const error of [{}, { message: {} }, { message: ' ' }, Object.create(null), null, undefined]) {
    assert.equal(normalizeToolError(error, { fallbackMessage: 'Operation could not finish.' }).error,
      'Operation could not finish.')
  }
  assert.equal(normalizeToolError({ toString: () => { throw new Error('must not stringify arbitrary objects') } }).error,
    'Tool execution failed.')
})

test('real exception and string diagnostics still preserve redacted actionable text', () => {
  assert.equal(normalizeToolError(new Error('Choose an authorized directory.')).error, 'Choose an authorized directory.')
  assert.equal(normalizeToolError('Connection refused.').error, 'Connection refused.')
  const token = 'ghp_' + 'FixtureSecret1234567890'.repeat(2)
  assert.doesNotMatch(normalizeToolError(new Error(`Failed with token ${token}`)).error, /FixtureSecret/)
})
