/**
 * Request-time wire projection and per-tool schema budget enforcement.
 *
 * Keeps canonical tool specs (such as `BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx`)
 * untouched for strict host-side Ajv validation while:
 *   1. Omitting `create_pptx` repair-only branches until a `pptx_preflight`
 *      receipt actually appears in the conversation.
 *   2. Enforcing an explicit per-tool wire schema budget (`DEFAULT_WIRE_TOOL_MAX_BYTES`)
 *      by stripping non-semantic Ajv-only constraints and deep leaf boilerplate
 *      from oversized specs on the wire (preserving every property, type, enum,
 *      const, required, and union branch).
 *
 * Non-oversized tool lists return the original array reference untouched, and
 * projections are deterministic + WeakMap-cached so KV prompt-cache prefixes
 * remain completely stable across iterations.
 */
import { Buffer } from 'node:buffer'

export const DEFAULT_WIRE_TOOL_MAX_BYTES = 4_096

const PPTX_REPAIR_ONLY_KEYS = Object.freeze([
  'repair_from_tool_call_id',
  'base_digest',
  'edits',
])

const STRIPPABLE_WIRE_SCHEMA_KEYS = new Set([
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'format',
  'default',
])

const PPTX_REPAIR_RECEIPT_PATTERN = /"(?:pptx_preflight|repair_from_tool_call_id)"|"geometry_repairable"\s*:\s*true|\bnative_pptx_preflight_v1\b/u
const PPTX_REPAIR_DESCRIPTION_SUFFIX = /\s*After a repairable preflight error,[\s\S]*$/u

const compactCache = new WeakMap()

export function resolveWireToolMaxBytes(env = process.env) {
  const raw = env?.MODEL_WIRE_TOOL_MAX_BYTES
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_WIRE_TOOL_MAX_BYTES
  }
  const parsed = Number(raw)
  if (Number.isFinite(parsed) && parsed === 0) return 0
  if (Number.isFinite(parsed) && parsed >= 512) return Math.floor(parsed)
  return DEFAULT_WIRE_TOOL_MAX_BYTES
}

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let combined = ''
  for (const part of content) {
    if (typeof part === 'string') combined += part
    else if (typeof part?.text === 'string') combined += part.text
  }
  return combined
}

export function hasPptxRepairReceipt(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'tool') {
      const text = contentText(message.content)
      if (text && PPTX_REPAIR_RECEIPT_PATTERN.test(text)) return true
      continue
    }
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call?.function?.name !== 'create_pptx') continue
        const rawArgs = String(call?.function?.arguments || '')
        if (rawArgs.includes('repair_from_tool_call_id')) return true
      }
    }
  }
  return false
}

function compactSchemaNode(node, depth = 0, stripDescriptionsAt = 2) {
  if (Array.isArray(node)) {
    return node.map((item) => compactSchemaNode(item, depth + 1, stripDescriptionsAt))
  }
  if (!node || typeof node !== 'object') return node
  const next = {}
  for (const [key, value] of Object.entries(node)) {
    if (STRIPPABLE_WIRE_SCHEMA_KEYS.has(key)) continue
    if (key === 'description' && depth >= stripDescriptionsAt) continue
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const nextProps = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        nextProps[propName] = compactSchemaNode(propSchema, depth + 1, stripDescriptionsAt)
      }
      next.properties = nextProps
      continue
    }
    next[key] = compactSchemaNode(value, depth + 1, stripDescriptionsAt)
  }
  return next
}

function compactOversizedToolSpec(spec, maxBytes) {
  if (!maxBytes || !spec?.function?.parameters) return spec
  if (serializedBytes(spec) <= maxBytes) return spec

  const cached = compactCache.get(spec)
  if (cached && cached.maxBytes === maxBytes) return cached.spec

  let candidate = {
    ...spec,
    function: {
      ...spec.function,
      parameters: compactSchemaNode(spec.function.parameters, 0, 2),
    },
  }
  if (serializedBytes(candidate) > maxBytes) {
    candidate = {
      ...spec,
      function: {
        ...spec.function,
        parameters: compactSchemaNode(spec.function.parameters, 0, 1),
      },
    }
  }
  compactCache.set(spec, { maxBytes, spec: candidate })
  return candidate
}

function stripPptxRepairBranch(spec) {
  const fn = spec?.function
  const params = fn?.parameters
  const props = params?.properties
  if (!fn || !params || !props || typeof props !== 'object') return spec

  const hasRepairKeys = PPTX_REPAIR_ONLY_KEYS.some((key) => Object.hasOwn(props, key))
  if (!hasRepairKeys && !Array.isArray(params.oneOf)) return spec

  const nextProperties = {}
  for (const [key, value] of Object.entries(props)) {
    if (PPTX_REPAIR_ONLY_KEYS.includes(key)) continue
    nextProperties[key] = value
  }
  const nextParameters = {
    ...params,
    properties: nextProperties,
    required: Array.isArray(params.required) && params.required.length > 0
      ? params.required
      : ['title', 'slides'],
  }
  delete nextParameters.oneOf

  const rawDescription = typeof fn.description === 'string' ? fn.description : ''
  const nextDescription = rawDescription.replace(PPTX_REPAIR_DESCRIPTION_SUFFIX, '').trim()

  return {
    ...spec,
    function: {
      ...fn,
      ...(rawDescription ? { description: nextDescription || rawDescription } : {}),
      parameters: nextParameters,
    },
  }
}

export function projectToolsForWire(tools, messages = [], { env = process.env, maxToolBytes = null } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return tools
  const budget = maxToolBytes === null ? resolveWireToolMaxBytes(env) : Number(maxToolBytes)
  const repairActive = hasPptxRepairReceipt(messages)

  let nextTools = null
  for (let index = 0; index < tools.length; index += 1) {
    const original = tools[index]
    let projected = original
    if (original?.function?.name === 'create_pptx' && !repairActive) {
      projected = stripPptxRepairBranch(original)
    }
    if (budget > 0) {
      projected = compactOversizedToolSpec(projected, budget)
    }
    if (projected !== original) {
      if (!nextTools) nextTools = tools.slice()
      nextTools[index] = projected
    }
  }
  return nextTools || tools
}
