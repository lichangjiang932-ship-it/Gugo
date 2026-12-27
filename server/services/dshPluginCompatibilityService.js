import { isDeepStrictEqual } from 'node:util'
import { getBoundRuntimeTool } from '../core/runtimeCapabilityState.js'
import { createDshGreetRuntime, DSH_GREET_FIXTURE } from '../plugins/dsh/greetFixture.js'
import { getBuiltinSpec } from '../utils/toolSchemaCatalog.js'
import { getDynamicTool, isCurrentDshAdapterTool, registerDshAdapterTool } from '../utils/toolSchemaDynamicRegistry.js'
import {
  DSH_ADAPTER_ORIGIN, DSH_ADAPTER_SOURCE, DSH_ADAPTER_TOOL_NAME, DSH_ADAPTER_TOOL_SPEC,
} from '../utils/dshAdapterToolContract.js'

// The documented example is not a published marketplace package. It has no
// path/URL/package loader, and its registration never persists across restart.
const IDENTITY = Object.freeze({
  name: 'greet-tool',
  version: 'dsh-v0.2.2-rc.5',
  revision: '9c2670d3bce5275e0d1610272958121af87787bb',
  toolName: DSH_ADAPTER_TOOL_NAME,
})

function ownerScope(userId) {
  if (typeof userId !== 'string' || !userId || userId.trim() !== userId) {
    throw new TypeError('A concrete owner userId is required')
  }
  return userId
}

function fixtureSpec(runtime) {
  const tools = runtime.listTools()
  const tool = tools?.[0]
  if (!isDeepStrictEqual(DSH_GREET_FIXTURE, IDENTITY) || !Array.isArray(tools) || tools.length !== 1
    || tool?.name !== 'greet' || DSH_ADAPTER_SOURCE !== 'dsh-greet-fixture:' + IDENTITY.revision) {
    throw new Error('Unexpected DSH fixture identity or tool ABI')
  }
  const spec = {
    type: 'function',
    function: {
      name: IDENTITY.toolName,
      description: tool.description,
      parameters: tool.parameters,
    },
  }
  if (!isDeepStrictEqual(spec, DSH_ADAPTER_TOOL_SPEC)) throw new Error('Unexpected DSH fixture schema')
  return spec
}

function hostToolNameConflict() {
  return Boolean(getBuiltinSpec(IDENTITY.toolName) || getBoundRuntimeTool(IDENTITY.toolName))
}

function registrationCurrent(entry) {
  const registration = getDynamicTool(IDENTITY.toolName, { userId: entry.ownerId })
  return entry.active && Boolean(entry.registrationId) && !hostToolNameConflict()
    && isCurrentDshAdapterTool(IDENTITY.toolName, { userId: entry.ownerId, registrationId: entry.registrationId })
    && registration?.exec === entry.exec
}

function staleInvocation() {
  return {
    ok: false, isError: true, code: 'runtime_tool_binding_changed', retryable: false,
    refreshToolCatalog: true, error: 'The DSH fixture registration is no longer available.',
  }
}

function invocationMatches(entry, context) {
  return context?.userId === entry.ownerId
    && context.name === IDENTITY.toolName && context.origin === DSH_ADAPTER_ORIGIN && context.source === DSH_ADAPTER_SOURCE
    && context.dynamicToolRegistrationId === entry.registrationId && registrationCurrent(entry)
}

async function invokeFixture(entry, args, context) {
  if (!invocationMatches(entry, context)) return staleInvocation()
  const signal = context.signal
    ? AbortSignal.any([entry.controller.signal, context.signal])
    : entry.controller.signal
  const result = await entry.runtime.execute('greet', args, { signal })
  // Uninstall/replacement or cancellation while awaiting a tool must not
  // produce an old successful receipt. Never execute a replacement implicitly.
  if (!invocationMatches(entry, context)) return staleInvocation()
  if (signal.aborted) return {
    ok: false, isError: true, code: 'DSH_FIXTURE_ABORTED', cancelled: true, retryable: false,
    error: 'The DSH fixture call was cancelled.',
  }
  if (result.isError) return {
    ok: false, isError: true, code: result.error?.info?.code || 'DSH_FIXTURE_FAILED',
    error: result.error?.message || 'The DSH fixture call failed.',
    retryable: false, content: result.content,
  }
  return { ok: true, isError: false, value: result.value, content: result.content }
}

function deactivateEntry(entry) {
  // Revoke first, regardless of either cleanup step's outcome. Never use
  // unregister-by-name, because a replacement registration may already exist.
  entry.active = false
  entry.controller.abort()
  entry.state = 'error'
  try {
    entry.disposeRegistration?.()
    entry.disposeRegistration = null
  } catch { /* retain disposer for explicit uninstall retry */ }
  try {
    entry.runtime?.dispose()
    entry.runtime = null
  } catch { /* retain runtime for explicit uninstall retry */ }
  return !entry.disposeRegistration && !entry.runtime
}

function snapshot(state) {
  return {
    ok: true, schemaVersion: 1,
    entries: [],
    fixture: { ...IDENTITY, stage: 'tool-verified', state, scope: 'runtime-session' },
  }
}

export function createDshPluginCompatibilityService() {
  const entries = new Map()
  function getCompatibility(userId) {
    const ownerId = ownerScope(userId)
    const entry = entries.get(ownerId)
    if (!entry) return snapshot('disabled')
    if (entry.active && !registrationCurrent(entry)) deactivateEntry(entry)
    return snapshot(entry.state)
  }

  function enableFixture(userId) {
    const ownerId = ownerScope(userId)
    const previous = entries.get(ownerId)
    if (previous && registrationCurrent(previous)) return snapshot('enabled')
    if (previous && !deactivateEntry(previous)) return snapshot('error')
    const entry = {
      ownerId, state: 'error', active: false, controller: new AbortController(),
      runtime: null, registrationId: null, disposeRegistration: null, exec: null,
    }
    entries.set(ownerId, entry)
    try {
      // All creation/registration is synchronous. No check-register await gap.
      if (hostToolNameConflict() || getDynamicTool(IDENTITY.toolName)
        || getDynamicTool(IDENTITY.toolName, { userId: ownerId })) throw new Error('DSH tool name conflict')
      entry.runtime = createDshGreetRuntime()
      const spec = fixtureSpec(entry.runtime)
      entry.exec = (args, context) => invokeFixture(entry, args, context)
      entry.disposeRegistration = registerDshAdapterTool({ userId: ownerId, spec, exec: entry.exec })
      entry.registrationId = getDynamicTool(IDENTITY.toolName, { userId: ownerId })?.registrationId
      entry.active = true
      if (!registrationCurrent(entry)) throw new Error('DSH tool registration did not bind')
      entry.state = 'enabled'
    } catch {
      deactivateEntry(entry)
    }
    return snapshot(entry.state)
  }

  function uninstallFixture(userId) {
    const ownerId = ownerScope(userId)
    const entry = entries.get(ownerId)
    if (entry && !deactivateEntry(entry)) return snapshot('error')
    entries.delete(ownerId)
    return snapshot('disabled')
  }

  return Object.freeze({ getCompatibility, enableFixture, uninstallFixture })
}

const runtimeService = createDshPluginCompatibilityService()
export const getDshPluginCompatibility = runtimeService.getCompatibility
export const enableDshFixture = runtimeService.enableFixture
export const uninstallDshFixture = runtimeService.uninstallFixture