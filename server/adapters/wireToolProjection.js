/**
 * Request-time wire projection and per-tool schema budget enforcement.
 *
 * Keeps canonical tool specs (such as `BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx`)
 * untouched for strict host-side Ajv validation while:
 *   1. Omitting `create_pptx` repair-only branches until the active turn has
 *      a paired, actionable native preflight receipt.
 *   2. Applying a soft per-tool wire schema budget (`DEFAULT_WIRE_TOOL_MAX_BYTES`)
 *      by stripping non-semantic Ajv-only constraints and deep leaf boilerplate
 *      from oversized specs on the wire (preserving every property, type, enum,
 *      const, required, and union branch).
 *
 * Non-oversized tool lists return the original array reference untouched, and
 * projections are deterministic + WeakMap-cached so KV prompt-cache prefixes
 * remain completely stable across iterations.
 */
import { Buffer } from 'node:buffer'
import { LIVE_STEERING_GUARD_MARKER } from '../services/loop/heuristics/directoryReview.js'
import { PPTX_PREFLIGHT_KIND } from '../services/pptxPreflightDiagnostics.js'
import { isEphemeralToolMediaMessage } from '../utils/toolCallResults.js'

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

const PPTX_PREFLIGHT_CODES = new Set(['PPTX_CONTENT_OVERFLOW', 'PPTX_CONTENT_INVALID'])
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

function parseJson(text) {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

function preflightResult(content) {
  const result = parseJson(contentText(content))
  if (!result?.truncated && !result?._truncated) return result
  if (result.ok !== false || result.truncated !== true || result._truncated !== true || typeof result.preview !== 'string') return null

  // serializeToolResult clips large diagnostics, not the durable failure. Only
  // use the preview if its uninterrupted JSON head still has the entire proof
  // before the issuer's diagnostic list. Never treat a substring as a receipt.
  const head = result.preview.split('\n', 1)[0]
  const end = head.indexOf(',"issue_count":')
  return end < 0 ? null : parseJson(`${head.slice(0, end)}}}`)
}

function isActionablePreflight(message) {
  const result = preflightResult(message.content)
  const receipt = result?.pptx_preflight
  return result?.ok === false && result.retryable === true && PPTX_PREFLIGHT_CODES.has(result.code)
    && !result.unsafeToReplay && !result.requiresUserVerification
    && receipt?.kind === PPTX_PREFLIGHT_KIND && receipt.no_output === true
    && receipt.source_complete === true && receipt.geometry_repairable === true
    && typeof receipt.base_digest === 'string' && /^[a-f0-9]{64}$/u.test(receipt.base_digest)
    && receipt.repair_from_tool_call_id === message.tool_call_id
}

function activeTurnStart(messages) {
  // Stored turns replay their tool groups before the current user request.
  // Runtime steering and tool images use user-role messages within that turn.
  const steering = messages.findIndex((message) => message?.role === 'system'
    && typeof message.content === 'string' && message.content.startsWith(`${LIVE_STEERING_GUARD_MARKER} `))
  const boundary = steering < 0 ? messages.length : steering
  for (let index = boundary - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'user' && !isEphemeralToolMediaMessage(message)) return index + 1
  }
  // A compacted recovery tail may contain the paired call without a user row.
  return 0
}

export function hasPptxRepairReceipt(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  const callIds = new Set()
  for (let index = activeTurnStart(messages); index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'assistant') {
      callIds.clear()
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        // Match the native and flat call shapes accepted by the outbound sanitizer.
        const name = String(call?.function?.name || call?.name || '').trim()
        const id = String(call?.id || '').trim()
        if (name === 'create_pptx' && id) callIds.add(id)
      }
    } else if (message?.role === 'tool' && callIds.has(message.tool_call_id)
      && (!message.name || message.name === 'create_pptx') && isActionablePreflight(message)) {
      // Disclosure only. The dispatcher still validates ledger scope, input
      // digest, side-effect status, edit schema and permissions independently.
      return true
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
  let repairActive
  let nextTools = null
  for (let index = 0; index < tools.length; index += 1) {
    const original = tools[index]
    let projected = original
    if (original?.function?.name === 'create_pptx') {
      repairActive ??= hasPptxRepairReceipt(messages)
      if (!repairActive) projected = stripPptxRepairBranch(original)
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
