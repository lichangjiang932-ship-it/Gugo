import assert from 'node:assert/strict'
import test from 'node:test'

import { BUILTIN_ARTIFACT_TOOL_SPECS } from '../server/services/builtinArtifactToolSpecs.js'
import { buildModelProviderRequest } from '../server/adapters/modelRequestBuilder.js'
import { buildPptxArtifactBuffer } from '../server/services/pptxArtifactFormat.js'
import { buildCompaction } from '../server/services/compactionService.js'
import { nativePptxPreflightResult } from '../server/services/pptxPreflightResult.js'
import { markSideEffectOutcomeKnownFailed } from '../server/services/loop/sideEffectExecution.js'
import { withNativePptxPreflightReceipt } from '../server/services/loop/runtimeToolStop.js'
import { normalizeToolError } from '../server/utils/toolCallErrors.js'
import { LIVE_STEERING_GUARD_MARKER } from '../server/services/loop/heuristics/directoryReview.js'
import { expandStoredMessages, extractTurnToolTrace, materializeManagedAttachmentMessages } from '../server/services/turnMessageContext.js'
import { buildAssistantToolCallsMessage } from '../server/utils/toolCallArguments.js'
import { getBuiltinSpec } from '../server/utils/toolSchemaCatalog.js'
import { buildToolResultMessage, buildToolResultMessageBundle } from '../server/utils/toolCallResults.js'
import {
  DEFAULT_WIRE_TOOL_MAX_BYTES,
  hasPptxRepairReceipt,
  projectToolsForWire,
  resolveWireToolMaxBytes,
} from '../server/adapters/wireToolProjection.js'

const READ_SPEC = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read a workspace file.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
}

const PPTX_SPEC = BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx
const PPTX_TOOLS = [READ_SPEC, PPTX_SPEC]
const PPTX_PROMPT = { role: 'user', content: 'Make a 3-slide PPTX.' }
const PPTX_CALL = { id: 'call-pptx-1', name: 'create_pptx' }
const AUTHORS_INPUT = {
  title: 'Geometry fixture',
  slides: [{ elements: [{ type: 'text', text: '123', font_size: 30, x: 0.1, y: 0.6, w: 0.15, h: 0.06 }] }],
}

function assistantCall(call, args) {
  return buildAssistantToolCallsMessage([{ ...call, argumentsText: JSON.stringify(args) }])
}

async function preflightFixture(args = AUTHORS_INPUT, call = PPTX_CALL, modelArgs = args) {
  let receipt
  await assert.rejects(() => buildPptxArtifactBuffer(args), (error) => {
    const preflight = nativePptxPreflightResult(error, args, call.id)
    assert.ok(preflight?.pptx_preflight)
    markSideEffectOutcomeKnownFailed(error, {
      code: preflight.code, retryable: true, message: preflight.error, hint: preflight.hint,
      metadata: { pptx_preflight: preflight.pptx_preflight },
    })
    receipt = withNativePptxPreflightReceipt(error, normalizeToolError(error))
    return true
  })
  return { receipt, group: [assistantCall(call, modelArgs), buildToolResultMessage(call, receipt)] }
}

function wireRequest(messages) {
  const request = buildModelProviderRequest({
    config: { baseUrl: 'https://api.openai.com/v1', modelName: 'gpt-4o' },
    messages, tools: PPTX_TOOLS, stream: true, env: {},
  })
  const body = JSON.parse(request.init.body)
  const spec = body.tools.find((item) => item.function.name === PPTX_CALL.name)
  return { body, spec, bodyBytes: Buffer.byteLength(request.init.body), specBytes: Buffer.byteLength(JSON.stringify(spec)) }
}

test('projectToolsForWire returns exact reference unchanged for normal within-budget tool sets', () => {
  const tools = [READ_SPEC]
  const result = projectToolsForWire(tools, [{ role: 'user', content: 'Inspect README.md' }])
  assert.equal(result, tools)
  assert.equal(resolveWireToolMaxBytes({}), DEFAULT_WIRE_TOOL_MAX_BYTES)
  assert.equal(resolveWireToolMaxBytes({ MODEL_WIRE_TOOL_MAX_BYTES: '0' }), 0)
  assert.equal(resolveWireToolMaxBytes({ MODEL_WIRE_TOOL_MAX_BYTES: '2048' }), 2048)
})

test('edit_file wire schema teaches how to carry a fresh version lock without requiring one', () => {
  const edit = getBuiltinSpec('edit_file')
  const request = buildModelProviderRequest({
    config: { baseUrl: 'https://api.openai.com/v1', modelName: 'gpt-4o' },
    messages: [{ role: 'user', content: 'Update the limit in the existing source file.' }],
    tools: [edit], stream: true, env: {},
  })
  const [tool] = JSON.parse(request.init.body).tools
  assert.equal(tool.function.name, 'edit_file')
  const params = tool.function.parameters
  assert.deepEqual(params.required, ['path', 'old_string', 'new_string'])
  assert.equal(params.properties.expected_sha256.type, 'string')
  const guidance = params.properties.expected_sha256.description
  assert.match(guidance, /copy the full 64-hex sha256 unchanged/iu)
  assert.match(guidance, /do not reuse a version_ref after editing that file/iu)
  assert.match(guidance, /reread it or use the new full sha256/iu)
})

test('projectToolsForWire compacts create_pptx toward the soft budget without mutating canonical spec', () => {
  const canonicalSpec = BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx
  const fullBytes = Buffer.byteLength(JSON.stringify(canonicalSpec), 'utf8')
  const tools = [READ_SPEC, canonicalSpec]
  const messages = [{ role: 'user', content: 'Create a 4-slide architecture presentation.' }]

  const projected = projectToolsForWire(tools, messages)
  assert.notEqual(projected, tools)
  const wirePptx = projected.find((item) => item.function.name === 'create_pptx')
  const projectedBytes = Buffer.byteLength(JSON.stringify(wirePptx), 'utf8')

  assert.ok(projectedBytes < fullBytes - 3500, `expected >3.5KB wire reduction, got ${fullBytes} -> ${projectedBytes}`)
  assert.ok(projectedBytes <= 6400, `expected compacted authoring create_pptx <= 6400B, got ${projectedBytes}B`)
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'repair_from_tool_call_id'), false)
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'base_digest'), false)
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'edits'), false)
  assert.equal(Object.hasOwn(wirePptx.function.parameters, 'oneOf'), false)
  assert.deepEqual(wirePptx.function.parameters.required, ['title', 'slides'])
  // Preserves essential semantic schema structure AND strict Ajv rejection boundaries (additionalProperties, pattern).
  assert.equal(wirePptx.function.parameters.additionalProperties, false)
  assert.equal(wirePptx.function.parameters.properties.slides.items.properties.elements.items.oneOf.length, 6)

  // Deterministic across repeated projections (KV cache prefix stability).
  assert.equal(
    JSON.stringify(projectToolsForWire(tools, messages)),
    JSON.stringify(projected),
  )

  // Canonical spec must remain unmutated for host Ajv validation and repair rounds.
  assert.equal(Object.hasOwn(canonicalSpec.function.parameters.properties, 'repair_from_tool_call_id'), true)
  assert.equal(Array.isArray(canonicalSpec.function.parameters.oneOf), true)
  assert.equal(canonicalSpec.function.parameters.additionalProperties, false)
})

test('projectToolsForWire restores create_pptx repair schema on-demand once pptx_preflight receipt appears', async () => {
  const { group } = await preflightFixture()
  const preflightMessages = [PPTX_PROMPT, ...group]

  assert.equal(hasPptxRepairReceipt(preflightMessages), true)
  const projected = projectToolsForWire(PPTX_TOOLS, preflightMessages)
  const wirePptx = projected.find((item) => item.function.name === 'create_pptx')
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'repair_from_tool_call_id'), true)
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'base_digest'), true)
  assert.equal(Object.hasOwn(wirePptx.function.parameters.properties, 'edits'), true)
  assert.equal(Array.isArray(wirePptx.function.parameters.oneOf), true)
  // Even with repair fields active, Ajv-only wire boilerplate stays compacted while strict constraints stay intact.
  assert.ok(Buffer.byteLength(JSON.stringify(wirePptx), 'utf8') < 7600)
  assert.equal(wirePptx.function.parameters.additionalProperties, false)
})

test('projectToolsForWire compacts any oversized non-PPTX tool exceeding the per-tool wire budget', () => {
  const verboseProps = {}
  for (let i = 0; i < 20; i += 1) {
    verboseProps[`field_${i}`] = {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      pattern: '^[a-zA-Z0-9_-]+$',
      description: `Detailed Ajv constraint documentation for field_${i} that repeats verbose guidance.`,
    }
  }
  const oversizedTool = {
    type: 'function',
    function: {
      name: 'custom_large_mcp_tool',
      description: 'Large external MCP tool.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: verboseProps,
        required: ['field_0'],
      },
    },
  }
  const rawBytes = Buffer.byteLength(JSON.stringify(oversizedTool), 'utf8')
  assert.ok(rawBytes > 2500)

  const projected = projectToolsForWire([oversizedTool], [], { maxToolBytes: 1200 })
  const compactBytes = Buffer.byteLength(JSON.stringify(projected[0]), 'utf8')
  assert.ok(compactBytes < rawBytes / 2, `expected >50% compaction, got ${rawBytes} -> ${compactBytes}`)
  assert.deepEqual(projected[0].function.parameters.required, ['field_0'])
  assert.equal(Object.keys(projected[0].function.parameters.properties).length, 20)
  // Wire schema preserves strict Ajv rejection constraints so the model does not drift from host validation.
  assert.equal(projected[0].function.parameters.additionalProperties, false)
  assert.equal(projected[0].function.parameters.properties.field_0.pattern, '^[a-zA-Z0-9_-]+$')
  // Original schema unmutated.
  assert.equal(oversizedTool.function.parameters.additionalProperties, false)
})

test('buildModelProviderRequest projects create_pptx on OpenAI-compatible wire and restores repair branch on demand', async () => {
  const { group } = await preflightFixture()
  const first = wireRequest([PPTX_PROMPT])
  const repair = wireRequest([PPTX_PROMPT, ...group])
  assert.equal(Object.hasOwn(first.spec.function.parameters.properties, 'repair_from_tool_call_id'), false)
  assert.ok(first.specBytes <= 6400)
  assert.equal(first.spec.function.parameters.additionalProperties, false)
  assert.equal(Object.hasOwn(repair.spec.function.parameters.properties, 'repair_from_tool_call_id'), true)
  assert.equal(Object.hasOwn(repair.spec.function.parameters.properties, 'edits'), true)
  assert.deepEqual(repair.body.messages.slice(1), group, 'preserve provider protocol history byte-for-byte')
})

test('OpenAI-compatible wire stays authoring-only for lookalike or unusable preflight evidence', async (t) => {
  const { receipt, group: [assistant, result] } = await preflightFixture()
  const unrelated = { id: 'call-read', name: 'read_file' }
  const nonRepairable = await preflightFixture({
    ...AUTHORS_INPUT,
    slides: [{ elements: [{ ...AUTHORS_INPUT.slides[0].elements[0], text: '123 '.repeat(400) }] }],
  })
  assert.equal(nonRepairable.receipt.pptx_preflight.geometry_repairable, false)
  const proposals = { repair_from_tool_call_id: PPTX_CALL.id, base_digest: receipt.pptx_preflight.base_digest,
    edits: [{ slide_index: 0, element_index: 0, set: { h: 0.08 } }] }
  const storedHistory = expandStoredMessages([
    { role: 'user', content: 'Last task' },
    { role: 'assistant', id: 'previous-answer', content: 'That deck failed.',
      modelContext: { toolTrace: extractTurnToolTrace([assistant, result]) } },
    PPTX_PROMPT,
  ])
  const scenarios = {
    'fresh authoring': [PPTX_PROMPT],
    'docs returned by read_file': [PPTX_PROMPT, assistantCall(unrelated, { path: 'example.md' }),
      buildToolResultMessage(unrelated, { ok: true, content: JSON.stringify(receipt) })],
    'misattributed result': [PPTX_PROMPT, assistantCall(unrelated, { path: 'example.md' }), { ...result, tool_call_id: unrelated.id }],
    'missing assistant call': [PPTX_PROMPT, result],
    'mismatched receipt call ID': [PPTX_PROMPT, assistant, buildToolResultMessage(PPTX_CALL, {
      ...receipt, pptx_preflight: { ...receipt.pptx_preflight, repair_from_tool_call_id: 'different-call' },
    })],
    'same-turn failed authoring without geometry repair': [PPTX_PROMPT, ...nonRepairable.group],
    'unexecuted repair proposal': [PPTX_PROMPT, assistantCall({ ...PPTX_CALL, id: 'proposed-repair' }, proposals)],
    'literal string inside authoring args': [PPTX_PROMPT, assistantCall(PPTX_CALL, { ...AUTHORS_INPUT, title: 'repair_from_tool_call_id' })],
    'new turn with retained trace': storedHistory,
  }
  const requests = Object.entries(scenarios).map(([label, messages]) => [label, wireRequest(messages)])
  const real = wireRequest([PPTX_PROMPT, assistant, result])
  t.diagnostic(JSON.stringify(Object.fromEntries([...requests, ['real preflight', real]].map(([label, request]) => [label, {
    bodyBytes: request.bodyBytes, specBytes: request.specBytes,
  }]))))
  for (const [label, request] of requests) {
    assert.equal(Object.hasOwn(request.spec.function.parameters.properties, 'edits'), false, label)
    assert.deepEqual(request.spec, requests[0][1].spec, label)
  }
  assert.ok(real.specBytes - requests[0][1].specBytes > 800, 'repair schema must not inflate authoring requests')
})

test('keeps repair if a truncated tool result retains the structured preflight header', async (t) => {
  const args = { ...AUTHORS_INPUT, slides: [{ elements: Array.from({ length: 8 }, () => AUTHORS_INPUT.slides[0].elements[0]) }] }
  const { receipt, group: [assistant] } = await preflightFixture(args)
  const result = buildToolResultMessage(PPTX_CALL, receipt, { maxChars: 2_250 })
  const clipped = JSON.parse(result.content)
  assert.equal(clipped._truncated, true)
  assert.ok(clipped.preview.includes(receipt.pptx_preflight.base_digest))
  assert.ok(clipped.preview.includes('"issue_count":'))
  const actionable = wireRequest([PPTX_PROMPT, assistant, result])
  t.diagnostic(`clipped preflight with intact header: body=${actionable.bodyBytes} schema=${actionable.specBytes}`)
  assert.ok(Object.hasOwn(actionable.spec.function.parameters.properties, 'edits'))
  assert.equal(actionable.body.messages.at(-1).content, result.content)
  const unproven = buildToolResultMessage(PPTX_CALL, receipt, { maxChars: 600 })
  assert.equal(JSON.parse(unproven.content).preview.includes(receipt.pptx_preflight.base_digest), false)
  assert.equal(Object.hasOwn(wireRequest([PPTX_PROMPT, assistant, unproven]).spec.function.parameters.properties, 'edits'), false)
})

test('compaction retains the fresh receipt from a failed geometry patch, not its prior proposal', async () => {
  const first = await preflightFixture()
  const call = { ...PPTX_CALL, id: 'call-pptx-2' }
  const patch = {
    repair_from_tool_call_id: PPTX_CALL.id,
    base_digest: first.receipt.pptx_preflight.base_digest,
    edits: [{ slide_index: 0, element_index: 0, set: { h: 0.05 } }],
  }
  const args = structuredClone(AUTHORS_INPUT)
  args.slides[0].elements[0].h = patch.edits[0].set.h
  const second = await preflightFixture(args, call, patch)
  const compacted = buildCompaction({ messages: [PPTX_PROMPT, ...first.group, ...second.group], keepMessages: 1, force: true })
  assert.ok(compacted.ok && compacted.compacted)
  assert.ok(!compacted.messages.some((message) => message.tool_call_id === PPTX_CALL.id))
  assert.equal(second.receipt.pptx_preflight.repair_from_tool_call_id, call.id)
  assert.notEqual(second.receipt.pptx_preflight.base_digest, patch.base_digest)
  const result = { ...second.group[1], name: undefined, content: [{ type: 'text', text: second.group[1].content }] }
  const legacyAssistant = { ...second.group[0], tool_calls: [{ ...call, arguments: JSON.stringify(patch) }] }
  const wire = wireRequest([...compacted.messages.slice(0, -2), legacyAssistant, result])
  assert.ok(Object.hasOwn(wire.spec.function.parameters.properties, 'edits'))
  assert.deepEqual(wire.body.messages.at(-2), second.group[0])
  assert.equal(wire.body.messages.at(-1).tool_call_id, call.id)
})

test('keeps actionable repair after checkpoint replay, tool media, or live user steering', async () => {
  const { group: [assistant, result] } = await preflightFixture()
  const screenshotCall = { id: 'call-screenshot', name: 'browser_screenshot' }
  const { durableMessages, ephemeralMessages } = buildToolResultMessageBundle(screenshotCall, {
    ok: true, image: { data: 'aGVsbG8=', mimeType: 'image/png' },
  })
  const group = [assistant, result, assistantCall(screenshotCall, {}), ...durableMessages]
  const resumed = JSON.parse(JSON.stringify([PPTX_PROMPT, ...group, {
    role: 'system', content: `${LIVE_STEERING_GUARD_MARKER} The user sent steering updates while this task was running.`,
  }, { role: 'user', content: 'Keep all the text.' }]))
  for (const messages of [[PPTX_PROMPT, ...group, ...ephemeralMessages], resumed, group]) {
    const materialized = await materializeManagedAttachmentMessages(messages, { inlineAttachmentIds: [] })
    const wire = wireRequest(materialized)
    assert.ok(Object.hasOwn(wire.spec.function.parameters.properties, 'edits'))
    assert.deepEqual(wire.body.messages.find((message) => message.tool_call_id === PPTX_CALL.id), result)
    assert.equal(wire.body.messages.find((message) => message.tool_call_id === screenshotCall.id)?.name, screenshotCall.name)
  }
})
