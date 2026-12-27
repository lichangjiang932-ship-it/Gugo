import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  DSH_ADAPTER_ORIGIN, DSH_ADAPTER_TOOL_NAME, DSH_ADAPTER_SOURCE,
  DSH_ADAPTER_TOOL_SPEC, DSH_ADAPTER_TOOL_METADATA,
} from './dshAdapterToolContract.js'

import {
  attachRuntimePluginBeginRevoke,
  createRuntimePluginRevokeReceipt,
} from './runtimePluginContributionLifecycle.js'
import { normalizeToolRiskMetadata } from './toolRiskMetadata.js'
import { validateToolSchemaDefinition } from './toolJsonSchema.js'

// 动态注册的工具表：name → { origin, source, spec, exec? }
// origin: 'mcp' | 'skill' | 'subagent'
const globalDynamicTools = new Map()
const userDynamicTools = new Map()
const DYNAMIC_REGISTRATION_STATE = Symbol('gugo.dynamicToolRegistrationState')
const dynamicToolSpecRegistrationIds = new WeakMap()
const DSH_REGISTRATION_AUTHORITY = Symbol('host.dsh.adapter.registration')
const dshAdapterRegistrations = new WeakSet()
const dshRevocationObservers = new Set()

function newDynamicRegistrationId() {
  return `dynamic-tool:${randomUUID()}`
}

function bindToolSpecRegistration(spec, registrationId) {
  if (spec && typeof spec === 'object' && registrationId) {
    dynamicToolSpecRegistrationIds.set(spec, registrationId)
  }
  return spec
}

/** Preserve host-only registration identity when a schema is cloned. */
export function inheritDynamicToolSpecRegistration(target, source) {
  return bindToolSpecRegistration(target, dynamicToolSpecRegistrationIds.get(source) || null)
}

export function getDynamicToolSpecRegistrationId(spec) {
  return spec && typeof spec === 'object'
    ? dynamicToolSpecRegistrationIds.get(spec) || null
    : null
}

export function snapshotDynamicToolSpecRegistrations(specs = []) {
  const snapshot = Object.create(null)
  for (const spec of Array.isArray(specs) ? specs : []) {
    const name = String(spec?.function?.name || '').trim()
    const registrationId = getDynamicToolSpecRegistrationId(spec)
    if (name && registrationId) snapshot[name] = registrationId
  }
  return snapshot
}

/** Remove dynamic schemas revoked or replaced after an active loop started. */
export function filterCurrentDynamicToolSpecs(specs = [], { userId = null } = {}) {
  return (Array.isArray(specs) ? specs : []).filter((spec) => {
    const registrationId = getDynamicToolSpecRegistrationId(spec)
    if (!registrationId) return true
    const name = String(spec?.function?.name || '').trim()
    return Boolean(name) && matchesDynamicToolRegistration(name, registrationId, { userId })
  })
}

function registrationState(registration) {
  return registration?.[DYNAMIC_REGISTRATION_STATE] || null
}

function nearestActiveRegistration(registration) {
  let current = registration
  while (current) {
    const state = registrationState(current)
    if (!state || state.active) return current
    current = state.previous
  }
  return null
}

function deactivateRegistration(registration) {
  const state = registrationState(registration)
  if (state) state.active = false
  if (dshAdapterRegistrations.has(registration)) {
    for (const observer of dshRevocationObservers) observer(registration)
  }
}

function normalizeUserScope(userId) {
  const normalized = String(userId || '').trim()
  return normalized || null
}

function getDynamicToolMap(userId, { create = false } = {}) {
  const scope = normalizeUserScope(userId)
  if (!scope) return globalDynamicTools
  let scoped = userDynamicTools.get(scope)
  if (!scoped && create) {
    scoped = new Map()
    userDynamicTools.set(scope, scoped)
  }
  return scoped || null
}

function snapshotToolParameters(parameters) {
  const snapshot = structuredClone(parameters)
  const pending = [snapshot]
  // Validation already bounded this JSON tree. Freeze only the host-owned copy:
  // structuredClone detaches caller mutation but does not retain frozen flags.
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) continue
    Object.freeze(value)
    pending.push(...Object.values(value))
  }
  return snapshot
}

export function registerDynamicTool({
  name,
  origin,
  source = null,
  spec,
  exec = null,
  metadata = null,
  userId = null,
  authority = null,
}) {
  if ((origin === DSH_ADAPTER_ORIGIN || name === DSH_ADAPTER_TOOL_NAME
    || spec?.function?.name === DSH_ADAPTER_TOOL_NAME) && authority !== DSH_REGISTRATION_AUTHORITY) {
    throw Object.assign(new Error('The reserved DSH adapter can only be registered by its host capability'), { code: 'DSH_ADAPTER_REGISTRATION_FORBIDDEN' })
  }
  if (!name || !spec) throw new Error('registerDynamicTool 缺少 name/spec')
  const schemaError = validateToolSchemaDefinition(spec.function?.parameters)
  if (schemaError) throw Object.assign(new Error(schemaError.error), schemaError)
  const map = getDynamicToolMap(userId, { create: true })
  const previous = map.get(name)
  const registrationId = newDynamicRegistrationId()
  // Every registration receives its own outer identity. This lets unloading a
  // shadow registration restore the exact previous registration.
  const registeredSpec = bindToolSpecRegistration(Object.freeze({
    ...spec,
    ...(spec?.function && typeof spec.function === 'object'
      ? { function: Object.freeze({ ...spec.function,
          ...(spec.function.parameters === undefined ? {} : { parameters: snapshotToolParameters(spec.function.parameters) }),
        }) }
      : {}),
  }), registrationId)
  const registration = {
    registrationId,
    origin,
    source,
    spec: registeredSpec,
    exec,
    metadata: normalizeToolRiskMetadata(metadata, { origin }),
  }
  Object.defineProperty(registration, DYNAMIC_REGISTRATION_STATE, {
    value: { active: true, previous },
  })
  if (authority === DSH_REGISTRATION_AUTHORITY) {
    Object.defineProperty(registration, 'userId', { value: normalizeUserScope(userId) })
    dshAdapterRegistrations.add(registration)
    Object.freeze(registration)
  }
  map.set(name, registration)

  let disposed = false
  const dispose = () => {
    if (disposed) return false
    disposed = true
    deactivateRegistration(registration)
    if (map.get(name) !== registration) return false
    const restore = nearestActiveRegistration(previous)
    if (restore) map.set(name, restore)
    else map.delete(name)
    const scope = normalizeUserScope(userId)
    if (scope && map.size === 0 && userDynamicTools.get(scope) === map) userDynamicTools.delete(scope)
    return true
  }
  return attachRuntimePluginBeginRevoke(dispose, () => {
    dispose()
    return createRuntimePluginRevokeReceipt('revoked')
  })
}

/** Only the compiled, fixed DSH fixture uses this entry point. No user-defined
 * names, scopes, metadata, or schemas can turn a plugin into a host adapter. */
export function registerDshAdapterTool({ userId, spec, exec } = {}) {
  if (typeof userId !== 'string' || !userId || userId.trim() !== userId
    || !isDeepStrictEqual(spec, DSH_ADAPTER_TOOL_SPEC) || typeof exec !== 'function') {
    throw Object.assign(new Error('Invalid scoped DSH adapter registration'), { code: 'DSH_ADAPTER_REGISTRATION_INVALID' })
  }
  if (getDynamicTool(DSH_ADAPTER_TOOL_NAME, { userId })) {
    throw Object.assign(new Error('The reserved DSH adapter name is already registered'), { code: 'DSH_ADAPTER_REGISTRATION_CONFLICT' })
  }
  return registerDynamicTool({
    name: DSH_ADAPTER_TOOL_NAME, origin: DSH_ADAPTER_ORIGIN, source: DSH_ADAPTER_SOURCE,
    userId, spec: DSH_ADAPTER_TOOL_SPEC, exec, metadata: DSH_ADAPTER_TOOL_METADATA,
    authority: DSH_REGISTRATION_AUTHORITY,
  })
}

export function observeDshAdapterRevocation(observer) {
  if (typeof observer !== 'function') throw new TypeError('DSH revocation observer must be a function')
  dshRevocationObservers.add(observer)
  return () => dshRevocationObservers.delete(observer)
}

export function isCurrentDshAdapterTool(name, { userId = null, registrationId = null } = {}) {
  if (name !== DSH_ADAPTER_TOOL_NAME || !userId) return false
  const current = getDynamicTool(name, { userId })
  return Boolean(current && dshAdapterRegistrations.has(current) && current.userId === userId
    && current.origin === DSH_ADAPTER_ORIGIN && current.source === DSH_ADAPTER_SOURCE
    && (!registrationId || current.registrationId === registrationId))
}

export function unregisterDynamicTool(name, { userId = null } = {}) {
  const map = getDynamicToolMap(userId)
  if (!map) return false
  deactivateRegistration(map.get(name))
  const removed = map.delete(name)
  const scope = normalizeUserScope(userId)
  if (scope && map.size === 0) userDynamicTools.delete(scope)
  return removed
}

export function unregisterByOrigin(origin, sourceMatch = null, { userId = null } = {}) {
  const map = getDynamicToolMap(userId)
  if (!map) return 0
  const toRemove = []
  for (const [name, info] of map) {
    if (info.origin !== origin) continue
    if (sourceMatch && info.source !== sourceMatch) continue
    toRemove.push(name)
  }
  toRemove.forEach((name) => {
    deactivateRegistration(map.get(name))
    map.delete(name)
  })
  const scope = normalizeUserScope(userId)
  if (scope && map.size === 0) userDynamicTools.delete(scope)
  return toRemove.length
}

export function unregisterUserDynamicTools(userId) {
  const scope = normalizeUserScope(userId)
  if (!scope) return 0
  const map = userDynamicTools.get(scope)
  if (!map) return 0
  const removed = map.size
  for (const registration of map.values()) deactivateRegistration(registration)
  map.clear()
  userDynamicTools.delete(scope)
  return removed
}

export function getDynamicTool(name, { userId = null } = {}) {
  const scoped = getDynamicToolMap(userId)
  return scoped?.get(name) || globalDynamicTools.get(name) || null
}

export function getDynamicToolRegistrationId(name, { userId = null } = {}) {
  return getDynamicTool(name, { userId })?.registrationId || null
}

export function matchesDynamicToolRegistration(name, expectedRegistrationId, { userId = null } = {}) {
  const expected = String(expectedRegistrationId || '').trim()
  if (!expected) return false
  return getDynamicToolRegistrationId(name, { userId }) === expected
}

/** Merge global tools with user-scoped shadows without exposing mutable maps. */
export function listVisibleDynamicTools({ userId = null } = {}) {
  const visible = new Map(globalDynamicTools)
  const scoped = getDynamicToolMap(userId)
  if (scoped && scoped !== globalDynamicTools) {
    for (const [name, info] of scoped) visible.set(name, info)
  }
  return visible
}
