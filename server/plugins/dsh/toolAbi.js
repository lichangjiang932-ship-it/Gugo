// Narrow, trusted-source compatibility boundary for the DSH 0.2.2-rc.5
// defineTool / ctx.tools.register contract exercised by the official greet example.
// This is NOT a sandbox, arbitrary plugin loader, or implementation of Cordis.
// Only statically imported, reviewed Gugo-owned adapters may use this module.

const DEFINITIONS = new WeakSet()
const MAX_DEPTH = 16
const MAX_NODES = 10_000
const MAX_STRING = 65_536
const MAX_ARG_STRING = 32_768
const MAX_JSON_CHARS = 262_144
const MAX_RENDER_BLOCKS = 16

function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function requireRecord(value, label) {
  if (!record(value)) throw new TypeError(`${label} must be an object`)
}

function exactKeys(value, allowed, label) {
  requireRecord(value, label)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !allowed.includes(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`Unsupported DSH ${label} field`)
    }
  }
}

function nonemptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonempty string`)
  return value
}

/** The first phase implements only the string ValueSchemaSpec used by greet. */
function compileStringSchema(spec, label, parameter = false) {
  const allowed = parameter ? ['type', 'required', 'description'] : ['type', 'description']
  exactKeys(spec, allowed, label)
  if (spec.type !== 'string') throw new TypeError(`Unsupported DSH ${label} type`)
  if (Object.hasOwn(spec, 'required') && typeof spec.required !== 'boolean') {
    throw new TypeError(`DSH ${label}.required must be boolean`)
  }
  if (Object.hasOwn(spec, 'description') && typeof spec.description !== 'string') {
    throw new TypeError(`DSH ${label}.description must be string`)
  }
  return {
    type: 'string',
    ...(Object.hasOwn(spec, 'description') ? { description: spec.description } : {}),
  }
}

function compileParameters(spec) {
  requireRecord(spec, 'parameters')
  const properties = []
  const required = []
  for (const key of Reflect.ownKeys(spec)) {
    const descriptor = Object.getOwnPropertyDescriptor(spec, key)
    if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)
      || ['__proto__', 'constructor', 'prototype'].includes(key)
      || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError('Unsupported DSH parameter property')
    }
    const value = descriptor.value
    properties.push([key, compileStringSchema(value, 'parameter', true)])
    if (value.required === true) required.push(key)
  }
  // DSH uses an implicit OPEN parameter root, not additionalProperties:false.
  return {
    type: 'object',
    properties: Object.fromEntries(properties),
    ...(required.length ? { required } : {}),
  }
}

function freezeJson(value) {
  if (!value || typeof value !== 'object') return value
  for (const child of Object.values(value)) freezeJson(child)
  return Object.freeze(value)
}

/** Compile reviewed builtin definitions only. Unknown ABI fields fail closed. */
export function defineTool(options) {
  exactKeys(options, ['name', 'description', 'parameters', 'output', 'execute'], 'tool definition')
  const name = nonemptyString(options.name, 'name')
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) throw new TypeError('Invalid DSH tool name')
  exactKeys(options.output, ['schema', 'render'], 'output')
  if (typeof options.execute !== 'function' || typeof options.output.render !== 'function') {
    throw new TypeError('DSH tool requires execute and output.render functions')
  }
  const definition = Object.freeze({
    name,
    description: nonemptyString(options.description, 'description'),
    parameters: freezeJson(compileParameters(options.parameters)),
    output: Object.freeze({
      schema: freezeJson(compileStringSchema(options.output.schema, 'output schema')),
      render: options.output.render,
    }),
    execute: options.execute,
  })
  DEFINITIONS.add(definition)
  return definition
}

function inputError() {
  return new TypeError('Arguments must be bounded, lossless JSON')
}

function snapshotArray(value, depth, budget, seen) {
  // Reject holes, extra keys and getters instead of letting serialization
  // silently coerce values. This validates data, not executable code.
  if (value.length > MAX_NODES) throw inputError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(descriptors).length !== value.length + 1) throw inputError()
  return Array.from({ length: value.length }, (_, index) => {
    const entry = descriptors[index]
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) throw inputError()
    return snapshot(entry.value, depth + 1, budget, seen)
  })
}

function snapshotObject(value, depth, budget, seen) {
  if (!record(value)) throw inputError()
  const keys = Reflect.ownKeys(value)
  if (keys.length > MAX_NODES) throw inputError()
  return Object.fromEntries(keys.map((key) => {
    const entry = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !entry.enumerable || !Object.hasOwn(entry, 'value')) throw inputError()
    countChars(key, budget)
    return [key, snapshot(entry.value, depth + 1, budget, seen)]
  }))
}

function countChars(value, budget) {
  if (value.length > budget.stringLimit || (budget.chars += value.length) > MAX_JSON_CHARS) throw inputError()
}

function snapshot(value, depth, budget, seen) {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH) throw inputError()
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value
  if (typeof value === 'string') { countChars(value, budget); return value }
  if (!value || typeof value !== 'object' || seen.has(value)) throw inputError()
  seen.add(value)
  try {
    return Array.isArray(value)
      ? snapshotArray(value, depth, budget, seen)
      : snapshotObject(value, depth, budget, seen)
  } finally {
    seen.delete(value)
  }
}

function inputArguments(tool, args) {
  const detached = snapshot(args, 0, { nodes: 0, chars: 0, stringLimit: MAX_ARG_STRING }, new Set())
  if (!record(detached)) throw inputError()
  for (const key of tool.parameters.required || []) {
    if (!Object.hasOwn(detached, key)) throw new TypeError(`Missing required argument: ${key}`)
  }
  for (const key of Object.keys(tool.parameters.properties)) {
    if (Object.hasOwn(detached, key) && typeof detached[key] !== 'string') {
      throw new TypeError(`Argument must be a string: ${key}`)
    }
  }
  return freezeJson(detached)
}

function errorResult(name, code, message) {
  return freezeJson({
    isError: true,
    error: { message, info: { name, code } },
    content: [{ type: 'text', text: `Error: ${message}` }],
  })
}

function aborted(before = false) {
  return before
    ? errorResult('AbortError', 'ABORTED_BEFORE_DISPATCH', 'tool call aborted before dispatch')
    : errorResult('AbortError', 'ABORTED', 'tool call aborted')
}

function normalizeTextContent(content) {
  const copied = snapshot(content, 0, { nodes: 0, chars: 0, stringLimit: MAX_STRING }, new Set())
  if (!Array.isArray(copied) || copied.length > MAX_RENDER_BLOCKS) throw new TypeError('Invalid DSH render content')
  for (const block of copied) {
    exactKeys(block, ['type', 'text'], 'text content')
    if (block.type !== 'text' || typeof block.text !== 'string') throw new TypeError('Invalid DSH text content')
  }
  return copied
}

async function executeDefinition(tool, args, signal) {
  if (signal.aborted) return aborted(true)
  let parsed
  try {
    parsed = inputArguments(tool, args)
  } catch {
    // Error messages cannot claim secrets or reflect arbitrary argument values.
    return errorResult('ToolArgsError', 'INVALID_ARGS', 'invalid arguments for DSH tool')
  }
  if (signal.aborted) return aborted(true)
  let value
  try {
    // This is a cooperative signal. Trusted reviewed fixture code has no host
    // capability object; this does not isolate arbitrary malicious JS.
    value = await tool.execute(parsed, Object.freeze({ signal }))
  } catch {
    if (signal.aborted) return aborted()
    return errorResult('ToolExecutionError', 'TOOL_EXECUTION_FAILED', 'DSH tool execution failed')
  }
  if (signal.aborted) return aborted()
  if (typeof value !== 'string' || value.length > MAX_STRING) {
    return errorResult('ToolOutputError', 'INVALID_TOOL_OUTPUT', 'DSH tool returned invalid output')
  }
  try {
    const content = normalizeTextContent(tool.output.render(parsed, value))
    if (signal.aborted) return aborted()
    return freezeJson({ isError: false, value, content })
  } catch {
    return errorResult('ToolRenderError', 'INVALID_TOOL_OUTPUT', 'DSH tool output rendering failed')
  }
}

/**
 * Internal trusted-code harness for the fixture. There is deliberately no
 * route, manifest reader, package importer, or user-supplied entry point here.
 * It admits compile-time registrations from statically reviewed modules only.
 */
export function createTrustedDshRegistry() {
  const entries = new Map()
  let closed = false
  function register(tool) {
    if (closed || !DEFINITIONS.has(tool)) throw new TypeError('Invalid trusted DSH tool registration')
    if (entries.has(tool.name)) throw new TypeError('Duplicate DSH tool name')
    const entry = { tool, controller: new AbortController() }
    entries.set(tool.name, entry)
    return () => {
      if (entries.get(tool.name) === entry) entries.delete(tool.name)
      entry.controller.abort()
    }
  }
  const context = Object.freeze({ tools: Object.freeze({ register }) })
  const listTools = () => Array.from(entries.values(), ({ tool }) => ({
    name: tool.name, description: tool.description, parameters: structuredClone(tool.parameters),
  }))
  async function execute(name, args, options = {}) {
    const entry = entries.get(name)
    if (!entry) return errorResult('UnknownToolError', 'UNKNOWN_TOOL', 'DSH tool is not available')
    const { signal } = options || {}
    if (signal != null && !(signal instanceof AbortSignal)) {
      return errorResult('ToolArgsError', 'INVALID_ARGS', 'invalid DSH invocation signal')
    }
    const invocationSignal = signal
      ? AbortSignal.any([entry.controller.signal, signal])
      : entry.controller.signal
    return executeDefinition(entry.tool, args, invocationSignal)
  }
  function dispose() {
    if (closed) return
    closed = true
    for (const entry of entries.values()) entry.controller.abort()
    entries.clear()
  }
  return { context, listTools, execute, dispose }
}
