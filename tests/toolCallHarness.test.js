import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_TOOL_OUTPUT_CHARS,
  buildAssistantToolCallsMessage,
  buildToolResultMessageBundle,
  buildToolResultMessages,
  createToolLoopGuard,
  executeToolWithRetry,
  isSubstantiveToolCall,
  mapWithConcurrency,
  normalizeToolCalls,
  normalizeToolError,
  normalizeToolResult,
  parseToolArguments,
  repairTruncatedJsonObject,
  resolveToolResultMaxChars,
  serializeToolResult,
  stripEphemeralToolMediaMessages,
  validateToolCall,
} from '../server/utils/toolCallHarness.js'

test('browser screenshot tool results become compact protocol output plus a real image message', () => {
  const messages = buildToolResultMessages(
    { id: 'shot-1', name: 'browser_screenshot' },
    { ok: true, image: { mimeType: 'image/png', data: 'iVBORw0KGgo=', bytes: 8 } },
  )

  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'tool')
  assert.equal(messages[0].tool_call_id, 'shot-1')
  assert.equal(messages[0].content.includes('iVBORw0KGgo='), false)
  assert.deepEqual(JSON.parse(messages[0].content).image, {
    captured: true,
    mimeType: 'image/png',
    bytes: 8,
  })
  assert.equal(messages[1].role, 'user')
  assert.equal(messages[1].content[1].type, 'image_url')
  assert.equal(messages[1].content[1].image_url.url, 'data:image/png;base64,iVBORw0KGgo=')
})

test('non-screenshot image results use the same multimodal feedback channel', () => {
  const messages = buildToolResultMessages(
    { id: 'img-1', name: 'image_transform' },
    { ok: true, image: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg=', bytes: 12 } },
  )

  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'tool')
  assert.equal(JSON.parse(messages[0].content).image.captured, true)
  assert.equal(messages[1].role, 'user')
  assert.equal(messages[1].content[0].text.includes('image_transform'), true)
  assert.equal(messages[1].content[1].image_url.url, 'data:image/jpeg;base64,/9j/4AAQSkZJRg=')
})

test('results without a usable image payload stay a single tool message', () => {
  const messages = buildToolResultMessages(
    { id: 'm-1', name: 'media_transform' },
    { ok: true, output_path: 'clip.mp4', bytes: 100 },
  )
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, 'tool')
})

test('tool media bundles separate durable receipts from one-request image context', () => {
  const bundle = buildToolResultMessageBundle(
    { id: 'shot-durable', name: 'browser_screenshot' },
    { ok: true, image: { mimeType: 'image/png', data: 'SECRET_SCREENSHOT_BYTES', bytes: 17 } },
  )

  assert.equal(bundle.durableMessages.length, 1)
  assert.equal(bundle.ephemeralMessages.length, 1)
  assert.doesNotMatch(JSON.stringify(bundle.durableMessages), /SECRET_SCREENSHOT_BYTES|data:image/u)
  assert.match(JSON.stringify(bundle.ephemeralMessages), /data:image\/png;base64,SECRET_SCREENSHOT_BYTES/u)
  assert.deepEqual(stripEphemeralToolMediaMessages([
    ...bundle.durableMessages,
    ...bundle.ephemeralMessages,
  ]), bundle.durableMessages)
})

test('legacy unmarked screenshot messages are removed when restoring durable context', () => {
  const legacyScreenshot = {
    role: 'user',
    content: [
      { type: 'text', text: 'Browser screenshot captured by browser_screenshot. Inspect this image before continuing.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,LEGACY_BYTES' } },
    ],
  }
  const ordinaryUserImage = {
    role: 'user',
    content: [
      { type: 'text', text: 'Please inspect my attached image.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,USER_BYTES' } },
    ],
  }

  assert.deepEqual(stripEphemeralToolMediaMessages([
    legacyScreenshot,
    ordinaryUserImage,
  ]), [ordinaryUserImage])
})

const SPECS = [{
  type: 'function',
  function: {
    name: 'read_file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, limit: { type: 'integer' } },
      required: ['path'],
    },
  },
}]

test('normalizeToolError preserves only safe directory-authorization metadata', () => {
  const normalized = normalizeToolError(Object.assign(new Error('directory grant required'), {
    code: 'PATH_NOT_AUTHORIZED',
    statusCode: 403,
    path: 'D:\\private\\note.txt',
    suggestGrantPath: 'D:\\private',
    requiredAccessMode: 'read_write',
  }))

  assert.equal(normalized.path, 'D:\\private\\note.txt')
  assert.equal(normalized.suggestGrantPath, 'D:\\private')
  assert.equal(normalized.requiredAccessMode, 'read_write')

  const invalidMode = normalizeToolError({
    message: 'invalid mode',
    requiredAccessMode: 'full_control',
  })
  assert.equal('requiredAccessMode' in invalidMode, false)
})

test('truncated tool JSON repair only appends safe structural closers', () => {
  assert.deepEqual(repairTruncatedJsonObject('{"path":"a.txt"'), {
    args: { path: 'a.txt' },
    argumentsText: '{"path":"a.txt"}',
    addedClosers: 1,
  })
  assert.deepEqual(repairTruncatedJsonObject('{"items":[{"path":"a.txt"}]'), {
    args: { items: [{ path: 'a.txt' }] },
    argumentsText: '{"items":[{"path":"a.txt"}]}',
    addedClosers: 1,
  })

  for (const unsafe of [
    '{"path":"unfinished',
    '{"path":',
    '{"path":"a.txt",',
    '{"path":tru',
    '[{"path":"a.txt"}',
  ]) {
    assert.equal(repairTruncatedJsonObject(unsafe), null, unsafe)
  }

  const parsed = parseToolArguments('{"path":"a.txt"')
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.args, { path: 'a.txt' })
  assert.deepEqual(parsed.repair, { kind: 'closed_truncated_json', addedClosers: 1 })

  const [call] = normalizeToolCalls([{ name: 'read_file', arguments: '{"path":"a.txt"' }])
  assert.deepEqual(call.argumentRepair, { kind: 'closed_truncated_json', addedClosers: 1 })
  assert.equal(call.parseError, null)
})

test('normalizeToolCalls 兼容 wire/简写形状并修复缺失、重复 id', () => {
  let id = 0
  const calls = normalizeToolCalls([
    { id: 'same', function: { name: 'read_file', arguments: '{"path":"a"}' } },
    { id: 'same', name: 'read_file', arguments: { path: 'b' } },
    { name: 'read_file', arguments: '{}' },
  ], { idFactory: () => `generated-${++id}` })

  assert.deepEqual(calls.map((call) => call.id), ['same', 'generated-1', 'generated-2'])
  assert.deepEqual(calls.map((call) => call.args), [{ path: 'a' }, { path: 'b' }, {}])
  const message = buildAssistantToolCallsMessage(calls)
  assert.equal(message.tool_calls[1].id, 'generated-1')
  assert.deepEqual(JSON.parse(message.tool_calls[1].function.arguments), { path: 'b' })
})

test('损坏 JSON 不再静默降级成空参数', () => {
  const parsed = parseToolArguments('{"path":')
  assert.equal(parsed.ok, false)
  assert.equal(parsed.args, null)
  assert.equal(parsed.error.code, 'invalid_tool_arguments')
  assert.match(parsed.error.error, /有效 JSON/)
})

test('validateToolCall 在执行前拦截未知工具、缺参和类型错误', () => {
  const [unknown] = normalizeToolCalls([{ name: 'delete_everything', arguments: '{}' }])
  assert.equal(validateToolCall(unknown, SPECS).code, 'unknown_tool')

  const [missing] = normalizeToolCalls([{ name: 'read_file', arguments: '{}' }])
  assert.equal(validateToolCall(missing, SPECS).code, 'tool_arguments_validation_failed')

  const [badType] = normalizeToolCalls([{ name: 'read_file', arguments: '{"path":3}' }])
  assert.match(validateToolCall(badType, SPECS).error, /应为 string/)

  const [valid] = normalizeToolCalls([{ name: 'read_file', arguments: '{"path":"a","limit":10}' }])
  assert.equal(validateToolCall(valid, SPECS), null)
})

test('normalizeToolCalls applies only explicit JSON Schema defaults', () => {
  const specs = [{
    type: 'function',
    function: {
      name: 'run_check',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_ms: { type: 'integer', default: 60_000 },
          options: {
            type: 'object',
            properties: { quiet: { type: 'boolean', default: false } },
          },
        },
        required: ['command'],
      },
    },
  }]

  const [missingBusinessValue] = normalizeToolCalls([
    { name: 'run_check', arguments: '{}' },
  ], { toolSpecs: specs })
  assert.deepEqual(missingBusinessValue.args, { timeout_ms: 60_000 })
  assert.deepEqual(missingBusinessValue.argumentDefaults, ['$.timeout_ms'])
  assert.equal(Object.hasOwn(missingBusinessValue.args, 'command'), false)
  assert.equal(Object.hasOwn(missingBusinessValue.args, 'options'), false)
  assert.equal(validateToolCall(missingBusinessValue, specs).code, 'tool_arguments_validation_failed')

  const [nested] = normalizeToolCalls([
    { name: 'run_check', arguments: '{"command":"npm test","options":{}}' },
  ], { toolSpecs: specs })
  assert.deepEqual(nested.args, {
    command: 'npm test',
    timeout_ms: 60_000,
    options: { quiet: false },
  })
  assert.deepEqual(nested.argumentDefaults, ['$.timeout_ms', '$.options.quiet'])
  assert.deepEqual(JSON.parse(nested.argumentsText), nested.args)
  assert.equal(validateToolCall(nested, specs), null)
})

test('validateToolCall enforces composed, range, length, pattern, and closed-object schemas', () => {
  const specs = [{
    type: 'function',
    function: {
      name: 'strict_tool',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', pattern: '^[a-z]+$', minLength: 2, maxLength: 5 },
          count: { type: 'integer', minimum: 1, maximum: 3 },
          ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
          items: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } },
        },
        required: ['mode'],
        anyOf: [
          { required: ['count'] },
          { required: ['items'] },
        ],
        additionalProperties: false,
      },
    },
  }]

  const [missingBranch] = normalizeToolCalls([{
    name: 'strict_tool',
    arguments: '{"mode":"ok"}',
  }])
  const missingBranchError = validateToolCall(missingBranch, specs)
  assert.equal(missingBranchError.code, 'tool_arguments_validation_failed')
  assert.match(missingBranchError.error, /任一允许的参数形状/)

  const [invalid] = normalizeToolCalls([{
    name: 'strict_tool',
    arguments: '{"mode":"TOOLONG","count":4,"items":[],"extra":true}',
  }])
  const invalidError = validateToolCall(invalid, specs)
  assert.equal(invalidError.code, 'tool_arguments_validation_failed')
  assert.ok(Array.isArray(invalidError.issues))
  assert.match(invalidError.issues.join('\n'), /长度不能大于 5/)
  assert.match(invalidError.issues.join('\n'), /不符合要求的格式/)
  assert.match(invalidError.issues.join('\n'), /不能大于 3/)
  assert.match(invalidError.issues.join('\n'), /至少需要 1 项/)
  assert.match(invalidError.issues.join('\n'), /未允许的额外参数/)

  const [invalidLowerBounds] = normalizeToolCalls([{
    name: 'strict_tool',
    arguments: '{"mode":"x","count":0,"items":["a","b","c"]}',
  }])
  const lowerBoundsError = validateToolCall(invalidLowerBounds, specs)
  assert.equal(lowerBoundsError.code, 'tool_arguments_validation_failed')
  assert.match(lowerBoundsError.issues.join('\n'), /长度不能小于 2/)
  assert.match(lowerBoundsError.issues.join('\n'), /不能小于 1/)
  assert.match(lowerBoundsError.issues.join('\n'), /最多允许 2 项/)

  for (const [ratio, expected] of [[0, /必须大于 0/], [1, /必须小于 1/]]) {
    const [exclusiveBound] = normalizeToolCalls([{
      name: 'strict_tool',
      arguments: JSON.stringify({ mode: 'okay', count: 1, ratio }),
    }])
    const exclusiveBoundError = validateToolCall(exclusiveBound, specs)
    assert.equal(exclusiveBoundError.code, 'tool_arguments_validation_failed')
    assert.match(exclusiveBoundError.issues.join('\n'), expected)
  }

  const formatSpecs = [{
    type: 'function',
    function: {
      name: 'format_tool',
      parameters: {
        type: 'object',
        properties: {
          endpoint: { type: 'string', format: 'uri' },
          scheduled_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  }]
  const [badFormat] = normalizeToolCalls([{
    name: 'format_tool',
    arguments: JSON.stringify({ endpoint: 'not-a-uri', scheduled_at: 'yesterday' }),
  }])
  const badFormatError = validateToolCall(badFormat, formatSpecs)
  assert.equal(badFormatError.code, 'tool_arguments_validation_failed')
  assert.match(badFormatError.issues.join('\n'), /不符合要求的格式 \(uri\)/)
  assert.match(badFormatError.issues.join('\n'), /不符合要求的格式 \(date-time\)/)

  const [prototypeKey] = normalizeToolCalls([{
    name: 'strict_tool',
    arguments: '{"mode":"okay","count":1,"constructor":true}',
  }])
  assert.match(
    validateToolCall(prototypeKey, specs).issues.join('\n'),
    /constructor.*未允许的额外参数/,
  )

  const [valid] = normalizeToolCalls([{
    name: 'strict_tool',
    arguments: '{"mode":"okay","ratio":0.5,"items":["a"]}',
  }])
  assert.equal(validateToolCall(valid, specs), null)
})

test('validateToolCall requires exactly one matching oneOf branch and preserves anyOf semantics', () => {
  const validate = (keyword, value) => {
    const specs = [{
      type: 'function',
      function: {
        name: 'numeric_choice',
        parameters: {
          type: 'object',
          properties: {
            value: { [keyword]: [{ type: 'number' }, { type: 'integer' }] },
          },
          required: ['value'],
        },
      },
    }]
    const [call] = normalizeToolCalls([{ name: 'numeric_choice', arguments: JSON.stringify({ value }) }])
    return validateToolCall(call, specs)
  }

  assert.equal(validate('oneOf', 1.5), null)
  assert.equal(validate('oneOf', 'text')?.code, 'tool_arguments_validation_failed')
  assert.equal(validate('oneOf', 1)?.code, 'tool_arguments_validation_failed')
  assert.equal(validate('anyOf', 1), null)
  assert.equal(validate('anyOf', 'text')?.code, 'tool_arguments_validation_failed')
})

test('validateToolCall applies item schemas without requiring a redundant array type', () => {
  const specs = [{
    type: 'function',
    function: {
      name: 'array_tool',
      parameters: {
        type: 'object',
        properties: {
          values: { items: { type: 'integer', minimum: 1 } },
        },
        required: ['values'],
      },
    },
  }]
  const [call] = normalizeToolCalls([{
    name: 'array_tool',
    arguments: '{"values":[0]}',
  }])
  assert.match(validateToolCall(call, specs).issues.join('\n'), /不能小于 1/)
})

test('serializeToolResult 对循环引用和超长结果始终输出合法 JSON', () => {
  const circular = { ok: true }
  circular.self = circular
  const circularJson = serializeToolResult(circular)
  assert.doesNotThrow(() => JSON.parse(circularJson))
  assert.match(circularJson, /Circular/)

  const clipped = serializeToolResult({ ok: true, content: 'x'.repeat(10_000) }, { maxChars: 800 })
  const parsed = JSON.parse(clipped)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.originalChars > 800, true)
  assert.equal(clipped.length <= 800, true)
})

test('serializeToolResult retains bounded file metadata when clipping large bodies', () => {
  const clipped = serializeToolResult({
    ok: true,
    path: 'pages/large.html',
    size: 40_000,
    totalLines: 3,
    offset: 0,
    returnedLines: 3,
    content: 'private-body'.repeat(4_000),
  }, { maxChars: 800 })
  const parsed = JSON.parse(clipped)
  assert.deepEqual(parsed._gugoResultMetadata, {
    version: 1,
    path: 'pages/large.html',
    size: 40_000,
    totalLines: 3,
    offset: 0,
    returnedLines: 3,
    contentPresent: true,
    sourceTruncated: false,
  })
  assert.equal('content' in parsed._gugoResultMetadata, false)
  assert.ok(clipped.length <= 800)
})

test('serializeToolResult keeps the tail of an oversized failing test run', () => {
  const stdout = Array.from({ length: 4_000 }, (_, index) => `PASS test ${index + 1}`).join('\n')
  const failing = { ok: false, command: 'npm test', exitCode: 1, stdout, stderr: 'TypeError: boom' }
  const clipped = serializeToolResult(failing)
  const parsed = JSON.parse(clipped)

  assert.ok(clipped.length <= DEFAULT_TOOL_OUTPUT_CHARS, 'the clipped result stays inside the result budget')
  assert.equal(parsed.truncated, true)
  // Both ends must reach the model: the exit status at the head and the error
  // at the tail, not 24k characters of passing output with the cause missing.
  assert.match(parsed.preview, /"exitCode":1/u)
  assert.match(parsed.preview, /TypeError: boom/u)
  assert.match(parsed.preview, /PASS test 1\\n/u)
  assert.match(parsed.preview, /result middle omitted/u)
  assert.deepEqual(
    {
      ok: parsed._gugoResultMetadata.ok,
      exitCode: parsed._gugoResultMetadata.exitCode,
      command: parsed._gugoResultMetadata.command,
      stderrTail: parsed._gugoResultMetadata.stderrTail,
    },
    { ok: false, exitCode: 1, command: 'npm test', stderrTail: 'TypeError: boom' },
  )
  assert.equal(parsed._gugoResultMetadata.stdoutTail.endsWith('PASS test 4000'), true)
  assert.notEqual(parsed._gugoResultMetadata.stdoutTail, parsed._gugoResultMetadata.stderrTail)
})

test('serializeToolResult leaves a result inside the limit byte-for-byte unchanged', () => {
  const small = { ok: true, command: 'npm test', exitCode: 0, stdout: 'PASS test 1', stderr: '' }
  const serialized = serializeToolResult(small)
  assert.equal(serialized, JSON.stringify(small))
  assert.equal('preview' in JSON.parse(serialized), false)
  assert.equal('_gugoResultMetadata' in JSON.parse(serialized), false)
})

test('serializeToolResult keeps command diagnostics inside the metadata budget', () => {
  const stdout = Array.from({ length: 400 }, (_, index) => `PASS test ${index + 1}`).join('\n')
  const failing = {
    ok: false,
    command: 'npm test -- --runInBand',
    exitCode: 1,
    stdout,
    stderr: 'TypeError: boom\n    at suite (test/a.test.js:1:1)',
    changedPaths: Array.from({ length: 64 }, (_, index) => `src/generated/file-${index}.js`),
  }
  for (const maxChars of [500, 800, 2_000]) {
    const clipped = serializeToolResult(failing, { maxChars })
    const parsed = JSON.parse(clipped)
    const metadataChars = JSON.stringify(parsed._gugoResultMetadata).length
    const metadataBudget = Math.max(180, Math.min(8_000, Math.floor(maxChars * 0.45)))
    assert.ok(clipped.length <= maxChars, `${maxChars}: output stays within the limit`)
    assert.ok(metadataChars <= metadataBudget, `${maxChars}: receipt stays within the metadata budget`)
    assert.equal(parsed._gugoResultMetadata.ok, false)
    assert.equal(parsed._gugoResultMetadata.exitCode, 1)
    assert.equal(parsed._gugoResultMetadata.stderrTail.includes('TypeError: boom'), true)
  }

  // An identical stdout/stderr tail is one fact, not two receipt fields.
  const identical = serializeToolResult({
    ok: false,
    exitCode: 1,
    stdout: 'boom',
    stderr: 'boom',
    padding: 'x'.repeat(2_000),
  }, { maxChars: 500 })
  const metadata = JSON.parse(identical)._gugoResultMetadata
  assert.equal(metadata.stderrTail, 'boom')
  assert.equal('stdoutTail' in metadata, false)
})

test('createToolLoopGuard 熔断重复调用和连续失败', () => {
  const [call] = normalizeToolCalls([{ name: 'read_file', arguments: '{"path":"a"}' }])
  const repeated = createToolLoopGuard({ maxRepeatedCalls: 2 })
  assert.equal(repeated.before(call).ok, true)
  assert.equal(repeated.before(call).ok, true)
  assert.equal(repeated.before(call).result.code, 'repeated_tool_call')

  const failures = createToolLoopGuard({ maxConsecutiveErrors: 2 })
  assert.equal(failures.after({ ok: false, error: 'a' }).ok, true)
  assert.equal(failures.after({ ok: false, error: 'b' }).ok, false)
})

test('createToolLoopGuard only resets duplicate calls after explicitly observed progress', () => {
  const guard = createToolLoopGuard({ maxRepeatedCalls: 2 })
  const first = { name: 'read_file', args: { path: 'a.txt' } }
  const second = { name: 'read_file', args: { path: 'b.txt' } }

  assert.equal(guard.before(first).ok, true)
  assert.equal(guard.before(first).ok, true)
  assert.equal(guard.before(second).ok, true, 'a different call resets the duplicate streak')
  assert.equal(guard.before(first).ok, true)
  assert.equal(guard.before(first).ok, true)
  assert.equal(guard.after({ ok: true, content: 'read' }, first).ok, true)
  assert.equal(guard.snapshot().repeatedCallStreak, 2)
  guard.markProgress()
  assert.equal(guard.snapshot().repeatedCallStreak, 0)
  assert.equal(guard.before(first).ok, true, 'substantive progress resets the duplicate streak')
})

test('createToolLoopGuard stops identical successful calls when no real state change is observed', () => {
  const guard = createToolLoopGuard({ maxRepeatedCalls: 2 })
  const call = { name: 'write_file', args: { path: 'same.txt', content: 'unchanged' } }
  assert.equal(guard.before(call).ok, true)
  assert.equal(guard.after({ ok: true, changed: false }, call).ok, true)
  assert.equal(guard.before(call).ok, true)
  assert.equal(guard.after({ ok: true, changed: false }, call).ok, true)
  assert.equal(guard.before(call).result.code, 'repeated_tool_call')
})

test('createToolLoopGuard stops alternating duplicate calls inside a rolling window', () => {
  const guard = createToolLoopGuard({
    maxRepeatedCalls: 2,
    maxWindowRepeatedCalls: 3,
    repeatWindowSize: 8,
  })
  const repeated = { name: 'read_file', args: { path: 'same.html' } }
  for (let index = 0; index < 3; index += 1) {
    assert.equal(guard.before(repeated).ok, true)
    guard.after({ ok: true, content: 'unchanged' }, repeated)
    assert.equal(guard.before({ name: 'grep_code', args: { pattern: `marker-${index}` } }).ok, true)
    guard.after({ ok: true, matches: [] })
  }
  const stopped = guard.before(repeated)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.result.code, 'repeated_tool_call_window')
})

test('createToolLoopGuard clears rolling duplicates after substantive progress', () => {
  const guard = createToolLoopGuard({ maxWindowRepeatedCalls: 2, repeatWindowSize: 8 })
  const repeated = { name: 'read_file', args: { path: 'same.html' } }
  assert.equal(guard.before(repeated).ok, true)
  guard.after({ ok: true }, repeated)
  assert.equal(guard.before({ name: 'grep_code', args: { pattern: 'same' } }).ok, true)
  guard.after({ ok: true })
  assert.equal(guard.before(repeated).ok, true)
  guard.markProgress()
  assert.equal(guard.before(repeated).ok, true)
})

test('createToolLoopGuard detects cross-parameter probes that return the same observed state', () => {
  const guard = createToolLoopGuard({
    maxRepeatedCalls: 20,
    maxWindowRepeatedCalls: 20,
    maxRepeatedObservations: 2,
    observationWindowSize: 8,
  })
  for (let offset = 0; offset < 3; offset += 1) {
    const call = { name: 'image_info', args: { path: 'portrait.jpg', offset } }
    assert.equal(guard.before(call).ok, true)
    const decision = guard.afterCall(call, {
      ok: true,
      path: 'portrait.jpg',
      offset,
      width: 1080,
      height: 1920,
      mimeType: 'image/jpeg',
    })
    if (offset < 2) assert.equal(decision.ok, true)
    else assert.equal(decision.result.code, 'repeated_tool_observation')
  }
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /portrait\.jpg/u)
})

test('different symbol names in the same directory are different observation targets', () => {
  const guard = createToolLoopGuard({ maxSameTargetObservations: 3 })
  for (const name of ['readBody', 'buildRequest', 'sendRequest', 'prepareHeaders']) {
    const result = guard.afterCall({ name: 'find_symbol', args: { name, path: 'src' } }, {
      ok: true, name, kind: 'all', searched_path: 'src', total: 0, truncated: false, symbols: [],
    })
    assert.equal(result.ok, true, name)
  }
  assert.doesNotMatch(JSON.stringify(guard.snapshot()), /readBody|prepareHeaders/u)
})

test('distinct case-sensitive searches are not repeats but changing only max_results is', () => {
  const options = { maxRepeatedObservations: 2 }
  const guard = createToolLoopGuard(options)
  const observe = (active, pattern, max_results) => active.afterCall({
    name: 'grep_code', args: { path: 'src', pattern, case_sensitive: true, max_results },
  }, { ok: true, searched_path: 'src', total: 0, truncated: false, matches: [] })
  for (const pattern of ['header', 'Header', 'HEADER']) assert.equal(observe(guard, pattern, 5).ok, true)
  const repeated = createToolLoopGuard(options)
  for (const max of [5, 10]) assert.equal(observe(repeated, 'HEADER', max).ok, true)
  const restored = createToolLoopGuard({ ...options, initialState: repeated.snapshot() })
  assert.equal(observe(restored, 'HEADER', 15).result.code, 'repeated_tool_observation')
})

test('a different path in an observation result entry is real new evidence', () => {
  const guard = createToolLoopGuard({ maxRepeatedObservations: 2 })
  const call = { name: 'archive_list', args: { path: 'bundle.zip' } }
  for (const file of ['first', 'second', 'third']) {
    const observation = guard.afterCall(call, { ok: true, path: 'bundle.zip', entries: [{ path: `src/${file}.mjs`, size: 10 }] })
    assert.equal(observation.ok, true, file)
  }
})

test('createToolLoopGuard restores durable repeat and failure state without persisting raw arguments', () => {
  const call = {
    name: 'bash_exec',
    args: { command: 'python secret-script.py --token private-value' },
  }
  const firstProcess = createToolLoopGuard({
    maxRepeatedCalls: 2,
    maxSameToolFailures: 20,
    sameToolFailureAdvisoryThresholds: [2, 4],
  })
  assert.equal(firstProcess.before(call).ok, true)
  assert.equal(firstProcess.afterCall(call, { ok: false, error: 'first' }).ok, true)
  assert.equal(firstProcess.before(call).ok, true)
  const firstAdvisory = firstProcess.afterCall(call, { ok: false, error: 'second' })
  assert.equal(firstAdvisory.ok, true)
  assert.equal(firstAdvisory.advisory.level, 1)

  const durableState = firstProcess.snapshot()
  assert.match(durableState.lastSignature, /^[a-f0-9]{64}$/u)
  assert.doesNotMatch(JSON.stringify(durableState), /private-value|secret-script/u)
  assert.deepEqual(durableState.firedToolAdvisoryThresholds, {})
  assert.deepEqual(durableState.pendingToolAdvisoryThresholds, { bash_exec: 2 })

  const secondProcess = createToolLoopGuard({
    maxRepeatedCalls: 2,
    maxSameToolFailures: 20,
    sameToolFailureAdvisoryThresholds: [2, 4],
    initialState: durableState,
  })
  assert.equal(secondProcess.before(call).result.code, 'repeated_tool_call')
  const thirdFailure = secondProcess.afterCall(call, { ok: false, error: 'third' })
  assert.equal(thirdFailure.ok, true)
  assert.equal(thirdFailure.advisory, undefined, 'restored pending tier must not fire twice')
  const secondAdvisory = secondProcess.afterCall(call, { ok: false, error: 'fourth' })
  assert.equal(secondAdvisory.ok, true)
  assert.equal(secondAdvisory.advisory.level, 2)
  assert.equal(secondProcess.pendingAdvisories()[0].level, 2)
  secondProcess.commitPendingAdvisories()

  const committedState = secondProcess.snapshot()
  assert.deepEqual(committedState.firedToolAdvisoryThresholds, { bash_exec: 4 })
  assert.deepEqual(committedState.pendingToolAdvisoryThresholds, {})
  const thirdProcess = createToolLoopGuard({
    maxSameToolFailures: 20,
    sameToolFailureAdvisoryThresholds: [2, 4],
    initialState: committedState,
  })
  assert.equal(thirdProcess.afterCall(call, { ok: false, error: 'fifth' }).advisory, undefined)
})

test('createToolLoopGuard keeps a true high same-tool failure hard limit', () => {
  const guard = createToolLoopGuard({
    maxSameToolFailures: 5,
    sameToolFailureAdvisoryThresholds: [2, 4],
  })
  const call = { name: 'read_file' }
  assert.equal(guard.afterCall(call, { ok: false, error: 'first' }).ok, true)
  assert.equal(guard.afterCall(call, { ok: false, error: 'second' }).advisory.level, 1)
  assert.equal(guard.afterCall(call, { ok: false, error: 'third' }).ok, true)
  assert.equal(guard.afterCall(call, { ok: false, error: 'fourth' }).advisory.level, 2)
  const stopped = guard.afterCall(call, { ok: false, error: 'fifth' })
  assert.equal(stopped.ok, false)
  assert.equal(stopped.result.code, 'tool_no_progress_hard_limit')
})

test('createToolLoopGuard defaults to a 20-failure hard limit', () => {
  const guard = createToolLoopGuard({ sameToolFailureAdvisoryThresholds: [] })
  const call = { name: 'read_file' }
  for (let count = 1; count < 20; count += 1) {
    assert.equal(
      guard.afterCall(call, { ok: false, error: 'failure-' + count }).ok,
      true,
    )
  }
  const stopped = guard.afterCall(call, { ok: false, error: 'failure-20' })
  assert.equal(stopped.ok, false)
  assert.equal(stopped.result.code, 'tool_no_progress_hard_limit')
})

test('global error streak allows 19 mixed-tool failures and stops at 20', () => {
  const guard = createToolLoopGuard({ maxConsecutiveErrors: 20 })
  for (let count = 1; count < 20; count += 1) {
    const call = { name: count % 2 === 0 ? 'read_file' : 'git_status' }
    const result = { ok: false, error: 'mixed-failure-' + count }
    assert.equal(guard.after(result, call).ok, true)
    assert.equal(guard.afterCall(call, result).ok, true)
  }
  const twentiethCall = { name: 'read_file' }
  const twentiethResult = { ok: false, error: 'mixed-failure-20' }
  const stopped = guard.after(twentiethResult, twentiethCall)
  assert.equal(stopped.ok, false)
  assert.equal(stopped.result.code, 'tool_error_streak')
})

test('persisted advisory thresholds remain correct when configured tiers change', () => {
  const call = { name: 'read_file' }
  const oldGuard = createToolLoopGuard({
    sameToolFailureAdvisoryThresholds: [4, 8, 12],
  })
  for (let count = 1; count <= 4; count += 1) {
    oldGuard.afterCall(call, { ok: false, error: 'old-' + count })
  }
  oldGuard.commitPendingAdvisories()
  const oldState = oldGuard.snapshot()
  assert.deepEqual(oldState.firedToolAdvisoryThresholds, { read_file: 4 })

  const upgradedGuard = createToolLoopGuard({
    sameToolFailureAdvisoryThresholds: [8, 12, 16],
    initialState: oldState,
  })
  for (let count = 5; count < 8; count += 1) {
    assert.equal(
      upgradedGuard.afterCall(call, { ok: false, error: 'new-' + count }).advisory,
      undefined,
    )
  }
  const upgradedAdvisory = upgradedGuard.afterCall(call, { ok: false, error: 'new-8' })
  assert.equal(upgradedAdvisory.advisory.count, 8)
  assert.equal(upgradedAdvisory.advisory.level, 1)
})

test('mapWithConcurrency 保持结果顺序并限制并发数', async () => {
  let active = 0
  let maxActive = 0
  const result = await mapWithConcurrency([30, 5, 20, 1], async (delay, index) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, delay))
    active -= 1
    return index
  }, { concurrency: 2 })

  assert.deepEqual(result, [0, 1, 2, 3])
  assert.equal(maxActive, 2)
})

test('mapWithConcurrency stops claims and drains active workers before rejecting', async () => {
  const started = []
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const failure = new Error('mapper failed')
  let settled = false
  const run = mapWithConcurrency([0, 1, 2, 3], async (value) => {
    started.push(value)
    if (value === 0) throw failure
    await pending
    return value
  }, { concurrency: 2 })
  const rejected = assert.rejects(run, (error) => error === failure)
  run.then(() => { settled = true }, () => { settled = true })
  await new Promise((resolve) => setImmediate(resolve))
  const settledBeforeDrain = settled
  release()
  await rejected
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settledBeforeDrain, false)
  assert.deepEqual(started, [0, 1])
})

test('tool result batch budget follows the context window without penalizing large-window models', () => {
  assert.equal(resolveToolResultMaxChars({ contextWindow: 8_192, resultCount: 4 }), 1_536)
  assert.equal(resolveToolResultMaxChars({ contextWindow: 32_768, resultCount: 4 }), 6_144)
  assert.equal(resolveToolResultMaxChars({ contextWindow: 128_000, resultCount: 4 }), 24_000)
  assert.equal(resolveToolResultMaxChars({ contextWindow: undefined, resultCount: 4 }), 24_000)
})

test('normalizeToolResult rejects empty or ambiguous executor results', () => {
  for (const result of [undefined, null, {}, [], true, 'ok']) {
    const normalized = normalizeToolResult(result)
    assert.equal(normalized.ok, false)
    assert.equal(normalized.code, 'tool_result_invalid')
    assert.equal(normalized.retryable, false)
  }

  const explicitSuccess = { ok: true, content: 'done' }
  assert.equal(normalizeToolResult(explicitSuccess), explicitSuccess)

  const legacyFailure = normalizeToolResult({ error: 'legacy failure' })
  assert.equal(legacyFailure.ok, false)
  assert.equal(legacyFailure.error, 'legacy failure')
})

test('a different successful tool does not clear per-tool failure history', () => {
  const guard = createToolLoopGuard({
    maxSameToolFailures: 20,
    sameToolFailureAdvisoryThresholds: [3],
  })
  const readCall = { name: 'read_file' }

  assert.equal(guard.afterCall(readCall, { ok: false, error: 'first' }).ok, true)
  assert.equal(guard.afterCall(readCall, { ok: false, error: 'second' }).ok, true)
  assert.equal(guard.afterCall({ name: 'git_status' }, { ok: true }).ok, true)
  const third = guard.afterCall(readCall, { ok: false, error: 'third' })
  assert.equal(third.ok, true)
  assert.equal(third.advisory.level, 1)
})

test('non-substantive tools do not clear a real execution error streak', () => {
  const nonSubstantiveNames = [
    'reflect',
    'request_clarification',
    'request_directory',
    'sleep_until',
    'manage_todos',
  ]

  for (const name of nonSubstantiveNames) {
    const guard = createToolLoopGuard({ maxConsecutiveErrors: 2 })
    assert.equal(isSubstantiveToolCall({ name }), false)
    assert.equal(guard.after({ ok: false, error: 'first' }, { name: 'read_file' }).ok, true)
    assert.equal(guard.after({ ok: true }, { name }).ok, true)
    assert.equal(guard.after({ ok: false, error: 'second' }, { name: 'read_file' }).ok, false)
  }
})

test('invalid executor results count as failures instead of progress', () => {
  const guard = createToolLoopGuard({ maxConsecutiveErrors: 2 })
  assert.equal(guard.after(undefined, { name: 'read_file' }).ok, true)
  assert.equal(guard.after({}, { name: 'read_file' }).ok, false)
})

test('tool errors preserve routing fields while redacting credentials', () => {
  const normalized = normalizeToolError(Object.assign(
    new Error('request failed Authorization: Bearer secret-token-123456 api_key=sk-supersecret123456'),
    { code: 'UPSTREAM_503', statusCode: 503, retryable: true, hint: 'retry with token=private-value' },
  ))
  assert.equal(normalized.code, 'UPSTREAM_503')
  assert.equal(normalized.status, 503)
  assert.equal(normalized.retryable, true)
  assert.match(normalized.error, /\[REDACTED\]/)
  assert.doesNotMatch(JSON.stringify(normalized), /secret-token|supersecret|private-value/)
})

test('safe tool retry is bounded and never replays external writes', async () => {
  let reads = 0
  const read = await executeToolWithRetry({
    metadata: { isReadOnly: true, riskClass: 'read', isDestructive: false },
    baseDelayMs: 0,
    execute: async () => {
      reads += 1
      return reads < 3
        ? { ok: false, code: 'TEMPORARY', error: 'busy', status: 503, retryable: true }
        : { ok: true, content: 'done' }
    },
  })
  assert.equal(read.ok, true)
  assert.equal(read.attempts, 3)
  assert.equal(reads, 3)

  let writes = 0
  const write = await executeToolWithRetry({
    metadata: { isReadOnly: false, isIdempotent: true, riskClass: 'external', isDestructive: true },
    baseDelayMs: 0,
    execute: async () => {
      writes += 1
      return { ok: false, code: 'TEMPORARY', error: 'unknown outcome', retryable: true }
    },
  })
  assert.equal(write.ok, false)
  assert.equal(writes, 1)
})

test('tool retry backoff is cancellable', async () => {
  const controller = new AbortController()
  let attempts = 0
  const running = executeToolWithRetry({
    metadata: { isReadOnly: true, riskClass: 'read', isDestructive: false },
    signal: controller.signal,
    baseDelayMs: 10_000,
    execute: async () => {
      attempts += 1
      return { ok: false, code: 'TEMPORARY', error: 'busy', retryable: true }
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  controller.abort('user_stop')
  await assert.rejects(running, (error) => error.name === 'AbortError')
  assert.equal(attempts, 1)
})
