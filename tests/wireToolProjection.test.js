import assert from 'node:assert/strict'
import test from 'node:test'

import { BUILTIN_ARTIFACT_TOOL_SPECS } from '../server/services/builtinArtifactToolSpecs.js'
import { buildModelProviderRequest } from '../server/adapters/modelRequestBuilder.js'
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

test('projectToolsForWire returns exact reference unchanged for normal within-budget tool sets', () => {
  const tools = [READ_SPEC]
  const result = projectToolsForWire(tools, [{ role: 'user', content: 'Inspect README.md' }])
  assert.equal(result, tools)
  assert.equal(resolveWireToolMaxBytes({}), DEFAULT_WIRE_TOOL_MAX_BYTES)
  assert.equal(resolveWireToolMaxBytes({ MODEL_WIRE_TOOL_MAX_BYTES: '0' }), 0)
  assert.equal(resolveWireToolMaxBytes({ MODEL_WIRE_TOOL_MAX_BYTES: '2048' }), 2048)
})

test('projectToolsForWire enforces per-tool wire budget on create_pptx without mutating canonical spec', () => {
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

test('projectToolsForWire restores create_pptx repair schema on-demand once pptx_preflight receipt appears', () => {
  const canonicalSpec = BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx
  const tools = [READ_SPEC, canonicalSpec]
  const preflightMessages = [
    { role: 'user', content: 'Create a deck.' },
    {
      role: 'tool',
      name: 'create_pptx',
      tool_call_id: 'call-pptx-1',
      content: JSON.stringify({
        ok: false,
        pptx_preflight: {
          kind: 'native_pptx_preflight_v1',
          no_output: true,
          source_complete: true,
          geometry_repairable: true,
          base_digest: 'a'.repeat(64),
          repair_from_tool_call_id: 'call-pptx-1',
        },
      }),
    },
  ]

  assert.equal(hasPptxRepairReceipt(preflightMessages), true)
  const projected = projectToolsForWire(tools, preflightMessages)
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

test('buildModelProviderRequest projects create_pptx on OpenAI-compatible wire and restores repair branch on demand', () => {
  const config = {
    baseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4o',
    apiKey: 'test-key',
  }
  const tools = [READ_SPEC, BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx]

  const firstReq = buildModelProviderRequest({
    config,
    messages: [{ role: 'user', content: 'Make a 3-slide PPTX.' }],
    tools,
    stream: true,
  })
  const firstBody = JSON.parse(firstReq.init.body)
  const firstPptx = firstBody.tools.find((item) => item.function.name === 'create_pptx')
  assert.equal(Object.hasOwn(firstPptx.function.parameters.properties, 'repair_from_tool_call_id'), false)
  assert.ok(Buffer.byteLength(JSON.stringify(firstPptx), 'utf8') <= 6400)
  assert.equal(firstPptx.function.parameters.additionalProperties, false)

  const repairReq = buildModelProviderRequest({
    config,
    messages: [
      { role: 'user', content: 'Make a 3-slide PPTX.' },
      {
        role: 'tool',
        name: 'create_pptx',
        tool_call_id: 'call-1',
        content: JSON.stringify({
          ok: false,
          pptx_preflight: { kind: 'native_pptx_preflight_v1', geometry_repairable: true },
        }),
      },
    ],
    tools,
    stream: true,
  })
  const repairBody = JSON.parse(repairReq.init.body)
  const repairPptx = repairBody.tools.find((item) => item.function.name === 'create_pptx')
  assert.equal(Object.hasOwn(repairPptx.function.parameters.properties, 'repair_from_tool_call_id'), true)
  assert.equal(Object.hasOwn(repairPptx.function.parameters.properties, 'edits'), true)
})
