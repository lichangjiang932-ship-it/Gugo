// @ts-check
import { assertBuiltinToolDispatch } from '../../utils/toolDispatchContract.js'
import { withLogContext } from '../../utils/logger.js'
import { currentExistingFileEditBinding, existingFileEditPolicyActive } from '../../core/existingFileEditPolicy.js'
import { assertLoopHostServices, createExternalToolLoopContext, createLoopContext, createLoopEvents, LOOP_EVENT_NAMES } from './context.js'
import { installToolHookBridge } from './executeToolCalls.js'
import {
  TOOL_LOOP_ADAPTER_BROKER_VERSION,
  TOOL_LOOP_ADAPTER_CONTRACT_VERSION_V3,
  acquireToolLoopAdapterForRun,
  isBuiltinToolLoopAdapter,
  normalizeToolLoopModelResponse,
  sanitizeExternalToolLoopResult,
} from '../../core/toolLoopAdapter.js'
import { createLoopHarnessSession } from '../../core/loopHarnessSession.js'

let canonicalHarnessModulesPromise = null

/** @typedef {ReturnType<typeof acquireToolLoopAdapterForRun>} LoopLease */
/** @typedef {ReturnType<typeof createLoopEvents>} LoopEvents */
/** @typedef {Record<string, unknown>} LoopOverrides */
/** @typedef {{userId: string, sessionId: string}} DisclosureScope */
/**
 * @typedef {{
 *   read: (scope: DisclosureScope) => string[],
 *   write: (input: DisclosureScope & {names: string[]}) => string[],
 * }} SessionToolDisclosures
 */
/**
 * @typedef {Readonly<{
 *   input: { job?: { id?: string, userId?: string, sessionId?: string }, step?: { id?: string } },
 *   model: { run?: (request: unknown) => unknown },
 *   tools: {
 *     execute?: unknown,
 *     sideEffectLedger?: unknown,
 *     dispatch?: Partial<Record<import('../../utils/toolDispatchContract.js').DispatchName, unknown>> | null,
 *     enableHooks?: boolean,
 *     config?: { editExistingPaths?: string[] },
 *   },
 *   approvals: { origin?: string, sessionId?: string },
 *   runtime: {
 *     services?: object,
 *     getDefaultLedger?: () => unknown,
 *     sessionToolDisclosures?: SessionToolDisclosures | false | null,
 *     writeToolAudit?: unknown,
 *     bindPlugins?: false | ((events: LoopEvents) => () => void),
 *     dispatchHooks?: false | ((input: unknown) => unknown),
 *   },
 *   events: LoopEvents,
 *   withOverrides: (overrides?: LoopOverrides) => LoopContext,
 * }>} LoopContext
 */
/** @typedef {LoopContext | LoopOverrides} LoopEntryOptions */

/** @param {LoopLease['binding']} binding */
function createHarnessMetadata(binding) {
  return {
    adapterId: binding.adapterId,
    owner: binding.owner,
    version: binding.version,
    revision: binding.revision,
    releaseDigest: binding.releaseDigest,
    contractVersion: binding.contractVersion,
    brokerVersion: binding.brokerVersion,
    source: binding.source,
    generation: binding.generation,
  }
}

/** @param {LoopLease} loopLease @returns {boolean} */
function supportsHarnessBroker(loopLease) {
  const binding = loopLease.binding
  return binding.contractVersion === TOOL_LOOP_ADAPTER_CONTRACT_VERSION_V3
    && binding.brokerVersion === TOOL_LOOP_ADAPTER_BROKER_VERSION
}

/** @param {LoopLease} loopLease @param {{modelRequest?: (request: unknown) => unknown}} [brokers] */
function createHarnessForLease(loopLease, brokers = {}) {
  if (!supportsHarnessBroker(loopLease)) return undefined
  const binding = loopLease.binding
  return createLoopHarnessSession({
    lease: loopLease,
    metadata: createHarnessMetadata(binding),
    brokers,
  })
}

async function loadCanonicalHarnessModules() {
  canonicalHarnessModulesPromise ||= Promise.all([
    import('./runtime.js'),
    import('./canonicalHarnessModelBroker.js'),
  ])
  return canonicalHarnessModulesPromise
}

/** @param {LoopContext} context @param {LoopLease} loopLease */
async function prepareHarnessRuntime(context, loopLease) {
  if (!supportsHarnessBroker(loopLease)) {
    return Object.freeze({ harness: undefined, lifecycle: null, terminal: null })
  }
  // Keep the historical fail-closed surface when the caller has not installed
  // a model execution bridge. A Session still exists, but it has no broker.
  if (typeof context.model.run !== 'function') {
    return Object.freeze({
      harness: createHarnessForLease(loopLease),
      lifecycle: null,
      terminal: null,
    })
  }

  const [runtimeModule, brokerModule] = await loadCanonicalHarnessModules()
  const prepared = await runtimeModule.prepareToolsLoopRuntime(context)
  const terminal = runtimeModule.consumePreparedToolsLoopTerminalOutcome(prepared)
  if (terminal.terminal) {
    return Object.freeze({ harness: undefined, lifecycle: null, terminal: terminal.value })
  }
  const lifecycle = brokerModule.createCanonicalHarnessModelBroker(prepared)
  return Object.freeze({
    harness: createHarnessForLease(loopLease, { modelRequest: lifecycle.modelRequest }),
    lifecycle,
    terminal: null,
  })
}

/** @param {LoopContext} context @returns {LoopContext} */
function guardModelBoundary(context) {
  if (typeof context.model.run !== 'function') return context
  const runModel = context.model.run
  return context.withOverrides({
    /** @param {unknown} request */
    runModel: async (request) => normalizeToolLoopModelResponse(await runModel(request)),
  })
}

/** @param {LoopContext} context */
function assertToolDispatchForBuiltinLoop(context) {
  if (context.tools.execute === undefined && !context.tools.dispatch) {
    throw Object.assign(
      new TypeError('The built-in tool loop requires a host-injected tool dispatch table'),
      { code: 'TOOL_DISPATCH_UNAVAILABLE', retryable: false },
    )
  }
}

/** @param {string} binding @returns {Error & {code: string, binding: string, retryable: boolean}} */
function hostBindingUnavailableError(binding) {
  return Object.assign(
    new TypeError(`The built-in tool loop requires a host-injected ${binding} capability`),
    { code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding, retryable: false },
  )
}

/**
 * The built-in loop accepts security-relevant host bindings only by explicit
 * injection. `false` is the explicit opt-out; an absent or null binding is a
 * host wiring error rather than a silent skip.
 * @param {LoopContext} context
 * @param {{ restricted?: boolean }} [options]
 */
function assertHostBindingsForBuiltinLoop(context, { restricted = false } = {}) {
  if (typeof context.runtime?.writeToolAudit !== 'function') {
    throw hostBindingUnavailableError('writeToolAudit')
  }
  if (restricted && typeof context.tools.dispatch?.dispatchHooks !== 'function') {
    throw hostBindingUnavailableError('toolDispatch.dispatchHooks')
  }
  if (!restricted && context.runtime?.bindPlugins !== false
    && typeof context.runtime?.bindPlugins !== 'function') {
    throw hostBindingUnavailableError('bindPlugins')
  }
  if (context.tools.enableHooks !== false && context.runtime?.dispatchHooks !== false
    && typeof context.runtime?.dispatchHooks !== 'function') {
    throw hostBindingUnavailableError('dispatchHooks')
  }
  if (context.runtime?.sessionToolDisclosures == null) {
    throw hostBindingUnavailableError('sessionToolDisclosures')
  }
  if (restricted || context.tools.execute === undefined) {
    if (context.tools.sideEffectLedger === undefined && typeof context.runtime?.getDefaultLedger !== 'function') {
      throw hostBindingUnavailableError('getDefaultLedger')
    }
    const publish = context.tools.dispatch?.publishTurnActivity
    if (publish !== false && typeof publish !== 'function') {
      throw hostBindingUnavailableError('toolDispatch.publishTurnActivity')
    }
    assertBuiltinToolDispatch(context.tools.dispatch)
  }
  assertLoopHostServices(context.runtime.services)
}

/** @param {LoopEntryOptions} [options] @returns {Promise<unknown>} */
export async function runToolsLoop(options = {}) {
  const inputContext = /** @type {LoopContext} */ (createLoopContext(options))
  const restricted = existingFileEditPolicyActive() || Boolean(inputContext.tools.config?.editExistingPaths)
  if (restricted && !currentExistingFileEditBinding()) {
    throw Object.assign(new Error('The restricted edit turn has no verified host file binding.'), { code: 'TURN_EDIT_SCOPE_UNAVAILABLE', retryable: false, unsafeToReplay: true })
  }
  const context = guardModelBoundary(restricted ? inputContext.withOverrides({
    loopEvents: createLoopEvents(), executeTool: undefined,
  }) : inputContext)
  const loopLease = acquireToolLoopAdapterForRun()
  let disposeRuntimePlugins = () => {}
  let disposeHookBridge = () => {}
  try {
    const builtinAdapter = isBuiltinToolLoopAdapter(loopLease.adapter)
    if (restricted && !builtinAdapter) {
      throw Object.assign(new Error('The restricted edit turn requires the built-in loop adapter.'), { code: 'TURN_EDIT_SCOPE_ADAPTER_UNSUPPORTED', retryable: false, unsafeToReplay: true })
    }
    if (builtinAdapter) {
      assertToolDispatchForBuiltinLoop(context)
      assertHostBindingsForBuiltinLoop(context, { restricted })
    }
    const bindRuntimePlugins = context.runtime?.bindPlugins
    const dispatchHooks = context.runtime?.dispatchHooks
    if (!restricted && typeof bindRuntimePlugins === 'function') disposeRuntimePlugins = bindRuntimePlugins(context.events)
    if (typeof dispatchHooks === 'function') {
      disposeHookBridge = installToolHookBridge({
        loopEvents: context.events,
        dispatchHooks,
        enabled: context.tools.enableHooks !== false,
        job: context.input.job,
        step: context.input.step,
        approvalOrigin: context.approvals.origin === undefined ? 'job' : context.approvals.origin,
        approvalSessionId: context.approvals.sessionId || null,
      })
    }
    const harnessRuntime = builtinAdapter
      ? Object.freeze({ harness: undefined, lifecycle: null, terminal: null })
      : await prepareHarnessRuntime(context, loopLease)
    if (harnessRuntime.terminal) return harnessRuntime.terminal
    const adapterContext = builtinAdapter
      ? context
      : createExternalToolLoopContext(context, { harness: harnessRuntime.harness })
    try {
      const result = await loopLease.adapter.run(adapterContext)
      if (builtinAdapter) return result
      const sanitized = sanitizeExternalToolLoopResult(result)
      return harnessRuntime.lifecycle
        ? await harnessRuntime.lifecycle.finalize(sanitized)
        : sanitized
    } catch (error) {
      if (harnessRuntime.lifecycle) {
        try {
          await harnessRuntime.lifecycle.abort()
        } catch {
          // Preserve the primary adapter/model/finalization failure. The tracked
          // model path has already persisted its authoritative replay fence.
        }
      }
      throw error
    }
  } finally {
    try {
      disposeHookBridge()
    } finally {
      try {
        disposeRuntimePlugins()
      } finally {
        loopLease.release()
      }
    }
  }
}

/** Public shared entry for job, turn, CLI, subagent, and embedded runtimes. */
/** @param {LoopEntryOptions} [options] @returns {Promise<unknown>} */
export function runToolLoop(options = {}) {
  const context = /** @type {LoopContext} */ (createLoopContext(options))
  const job = context.input.job
  return withLogContext(
    { jobId: job?.id, userId: job?.userId, sessionId: job?.sessionId },
    () => runToolsLoop(context),
  )
}

/** @param {LoopEntryOptions} [options] */
export function createToolLoop(options = {}) {
  const context = /** @type {LoopContext} */ (createLoopContext(options))
  assertToolDispatchForBuiltinLoop(context)
  const restricted = existingFileEditPolicyActive() || Boolean(context.tools.config?.editExistingPaths)
  assertHostBindingsForBuiltinLoop(context, { restricted })
  const controller = {
    context,
    on: context.events.on,
    off: context.events.off,
    /** @param {LoopOverrides} [overrides] */
    run(overrides = {}) {
      return runToolLoop(context.withOverrides({ ...overrides, hostServices: context.runtime.services }))
    },
  }
  return Object.freeze(controller)
}

export { createLoopEvents, LOOP_EVENT_NAMES }
export { createLoopContext } from './context.js'
export { runPreStep } from './context.js'
export { runModelStep } from './step.js'
export { runPostTool, runPreTool } from './executeToolCalls.js'
