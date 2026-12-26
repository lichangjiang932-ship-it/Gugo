// @ts-check
import { isArgumentsObject, isModuleNamespaceObject, isProxy } from 'node:util/types'
import {
  attachRuntimePluginBeginRevoke,
  createRuntimePluginRevokeReceipt,
} from '../../utils/runtimePluginContributionLifecycle.js'

/** @typedef {ReturnType<typeof createLoopEvents>} LoopEvents */
/** @typedef {Record<string, unknown> & {approvals?: Record<string, unknown>}} HostServices */
/**
 * @typedef {Record<string, unknown> & {
 *   job?: LoopContext['input']['job'], step?: LoopContext['input']['step'], signal?: AbortSignal,
 *   runModel?: LoopContext['model']['run'], toolDispatch?: LoopContext['tools']['dispatch'],
 *   toolsConfig?: LoopContext['tools']['config'], enableToolHooks?: boolean,
 *   approvalOrigin?: string, approvalSessionId?: string,
 *   getDefaultLedger?: LoopContext['runtime']['getDefaultLedger'], hostServices?: HostServices,
 *   bindRuntimePlugins?: LoopContext['runtime']['bindPlugins'], dispatchHooks?: LoopContext['runtime']['dispatchHooks'],
 *   sessionToolDisclosures?: SessionToolDisclosures | false | null, loopEvents?: LoopEvents, events?: LoopEvents,
 * }} LoopOptions
 */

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
 *     dispatch?: import('../../utils/toolDispatchContract.js').ToolDispatch | null,
 *     enableHooks?: boolean,
 *     config?: { editExistingPaths?: string[] },
 *   },
 *   approvals: { origin?: string, sessionId?: string },
 *   runtime: {
 *     services?: HostServices,
 *     getDefaultLedger?: () => unknown,
 *     sessionToolDisclosures?: SessionToolDisclosures | false | null,
 *     writeToolAudit?: unknown,
 *     bindPlugins?: false | ((events: LoopEvents) => () => void),
 *     dispatchHooks?: false | ((input: unknown) => unknown),
 *   },
 *   events: LoopEvents,
 *   withOverrides: (overrides?: LoopOptions) => LoopContext,
 * }>} LoopContext
 */
/** @typedef {(value: unknown, context: unknown) => unknown} LoopListener */

const LOOP_CONTEXT = Symbol('gugo.loopContext')
/** @type {WeakMap<object, LoopOptions>} */
const loopContextSources = new WeakMap()
const externalAbortSignals = new WeakSet()

const EXTERNAL_TOOL_EXECUTION_DENIAL = Object.freeze({
  ok: false,
  denied: true,
  policyDenied: true,
  code: 'tool_execution_broker_required',
  error: 'This tool loop adapter cannot execute tools because no host-enforced execution broker is available.',
  retryable: false,
  recoverable: false,
})

async function denyExternalToolExecution() {
  return EXTERNAL_TOOL_EXECUTION_DENIAL
}

async function denyExternalModelRequest() {
  const error = new Error(
    'This tool loop adapter cannot call a model because no host-enforced model broker is available.',
  )
  throw Object.assign(error, { code: 'model_execution_broker_required', retryable: false })
}

/** @param {unknown} value @returns {unknown} */
function deepFreezeSnapshot(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || seen.has(value)) {
    return value
  }
  seen.add(value)
  for (const nested of Object.values(value)) deepFreezeSnapshot(nested, seen)
  return Object.freeze(value)
}

/** @param {unknown} value @param {string} label */
function rejectSharedMemory(value, label, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  const sharedMemoryAvailable = typeof SharedArrayBuffer === 'function'
  if (sharedMemoryAvailable && value instanceof SharedArrayBuffer) {
    const error = new TypeError(`External tool loop adapter ${label} cannot contain shared memory`)
    throw Object.assign(error, { code: 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN' })
  }
  if (ArrayBuffer.isView(value)
    && sharedMemoryAvailable
    && value.buffer instanceof SharedArrayBuffer) {
    const error = new TypeError(`External tool loop adapter ${label} cannot contain shared memory`)
    throw Object.assign(error, { code: 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN' })
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return
  for (const nested of Object.values(value)) rejectSharedMemory(nested, label, seen)
}

/** @template T @param {T} value @param {string} label @returns {T} */
function snapshotExternalData(value, label) {
  if (value === undefined || value === null) return value
  try {
    rejectSharedMemory(value, label)
    const copy = structuredClone(value)
    deepFreezeSnapshot(copy)
    return copy
  } catch (cause) {
    if (cause instanceof TypeError && 'code' in cause && cause.code === 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN') throw cause
    const error = new TypeError(`External tool loop adapter ${label} must be cloneable data`, { cause })
    throw Object.assign(error, { code: 'LOOP_ADAPTER_CONTEXT_UNCLONEABLE' })
  }
}

/** @param {AbortSignal | undefined} signal */
function deriveExternalAbortSignal(signal) {
  if (!signal || typeof signal.addEventListener !== 'function') return signal
  if (externalAbortSignals.has(signal)) return signal
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal.reason)
  if (signal.aborted) forwardAbort()
  else signal.addEventListener('abort', forwardAbort, { once: true })
  externalAbortSignals.add(controller.signal)
  return controller.signal
}

/** @param {unknown} options */
function assertOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Loop options must be an object')
  }
}

/** @param {Partial<LoopEvents>} value */
function isEventBus(value) {
  return value
    && typeof value.on === 'function'
    && typeof value.off === 'function'
    && typeof value.waterfall === 'function'
    && typeof value.serial === 'function'
}

/** @param {LoopOptions} options */
function resolveEvents(options) {
  const supplied = options.loopEvents || options.events
  if (supplied != null && !isEventBus(supplied)) {
    throw new TypeError('loopEvents must be a loop event bus')
  }
  return supplied || createLoopEvents()
}

/** @param {HostServices | undefined} services */
export function assertLoopHostServices(services) {
  const missing = ['callModelWithContextRecovery', 'resolveForFileTool', 'goalToolContextForTurn', 'resolvePptxRepairToolCall']
    .find(name => typeof services?.[name] !== 'function')
  const approval = ['requestApproval', 'resumePersistedApproval', 'revalidateToolPermission', 'revalidateHookAuthorization', 'formatDeniedToolResult']
    .find(name => typeof services?.approvals?.[name] !== 'function')
  if (missing || approval) {
    const binding = missing ? 'hostServices.' + missing : 'hostServices.approvals.' + approval
    throw Object.assign(new TypeError('The loop requires ' + binding), {
      code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding, retryable: false,
    })
  }
}

/** @param {LoopOptions} options */
function resolveRuntimeBindings(options) {
  const store = options.sessionToolDisclosures
  if (store != null && store !== false && (typeof store.read !== 'function' || typeof store.write !== 'function')) {
    throw new TypeError('sessionToolDisclosures requires read and write functions')
  }
  return Object.freeze({
    bindPlugins: options.bindRuntimePlugins,
    dispatchHooks: options.dispatchHooks,
    services: options.hostServices,
    getDefaultLedger: options.getDefaultLedger,
    sessionToolDisclosures: store,
    writeToolAudit: options.writeToolAudit,
  })
}

/** @param {unknown} value @returns {value is LoopContext} */
export function isLoopContext(value) {
  return Boolean(value && typeof value === 'object' && LOOP_CONTEXT in value && value[LOOP_CONTEXT])
}

/**
 * Group the loop's injected dependencies by responsibility. The runtime core
 * receives this one contract instead of a forty-property function signature.
 * @param {LoopOptions | LoopContext} [inputOptions]
 * @param {{externalAdapter?: boolean, harness?: unknown}} [scope]
 * @returns {LoopContext}
 */
function buildLoopContext(inputOptions = {}, {
  externalAdapter = false,
  harness = undefined,
} = {}) {
  if (isLoopContext(inputOptions)) return inputOptions
  assertOptions(inputOptions)
  const events = resolveEvents(inputOptions)
  /** @type {LoopOptions} */
  const options = externalAdapter
    ? {
        ...inputOptions,
        job: snapshotExternalData(inputOptions.job, 'job'),
        step: snapshotExternalData(inputOptions.step, 'step'),
        messages: snapshotExternalData(inputOptions.messages, 'messages'),
        signal: deriveExternalAbortSignal(inputOptions.signal),
        toolSpecs: snapshotExternalData(inputOptions.toolSpecs, 'toolSpecs'),
        fallbackToolSpecs: snapshotExternalData(inputOptions.fallbackToolSpecs, 'fallbackToolSpecs'),
        toolsConfig: snapshotExternalData(inputOptions.toolsConfig, 'toolsConfig'),
        toolResolutionDecision: snapshotExternalData(
          inputOptions.toolResolutionDecision,
          'toolResolutionDecision',
        ),
        runModel: denyExternalModelRequest,
        reconcileModelRequest: undefined,
        compactionArchivePort: undefined,
        onModelPhase: undefined,
        onModelDelta: undefined,
        onReasoningDelta: undefined,
        executeTool: denyExternalToolExecution,
        toolDispatch: undefined,
        bindRuntimePlugins: undefined,
        dispatchHooks: undefined,
        hostServices: undefined,
        getDefaultLedger: undefined,
        sessionToolDisclosures: undefined,
        writeToolAudit: undefined,
        sideEffectLedger: undefined,
        onProgress: undefined,
        onToolCall: undefined,
        onToolStarted: undefined,
        onToolCompleted: undefined,
        onApprovalPending: undefined,
        onApprovalResolved: undefined,
        requestToolApproval: undefined,
        approvalPrincipal: undefined,
        approvalContext: undefined,
        loadCheckpoint: undefined,
        saveCheckpoint: undefined,
        claimSteering: undefined,
        acknowledgeSteering: undefined,
        releaseSteering: undefined,
        beforeFinalCompletion: undefined,
        runtimeBudget: undefined,
        loopEvents: events,
      }
    : { ...inputOptions, loopEvents: events }
  const source = options
  const context = {
    [LOOP_CONTEXT]: true,
    input: Object.freeze({
      job: options.job,
      step: options.step,
      messages: options.messages,
      signal: options.signal,
    }),
    model: Object.freeze({
      run: options.runModel,
      reconcileRequest: options.reconcileModelRequest,
      compactionArchivePort: options.compactionArchivePort,
      contextWindow: options.contextWindow,
      semanticSummary: options.semanticSummary,
      heartbeatIntervalMs: options.modelHeartbeatIntervalMs,
      onPhase: options.onModelPhase,
      onDelta: options.onModelDelta,
      onReasoningDelta: options.onReasoningDelta,
    }),
    tools: Object.freeze({
      execute: options.executeTool,
      dispatch: options.toolDispatch ?? null,
      specs: options.toolSpecs,
      fallbackSpecs: options.fallbackToolSpecs,
      config: options.toolsConfig,
      resolutionDecision: options.toolResolutionDecision,
      retryMaxAttempts: options.toolRetryMaxAttempts,
      retryBaseDelayMs: options.toolRetryBaseDelayMs,
      enableHooks: options.enableToolHooks,
      onProgress: options.onProgress,
      onCall: options.onToolCall,
      onStarted: options.onToolStarted,
      onCompleted: options.onToolCompleted,
      sideEffectLedger: options.sideEffectLedger,
    }),
    approvals: Object.freeze({
      onPending: options.onApprovalPending,
      onResolved: options.onApprovalResolved,
      origin: options.approvalOrigin,
      sessionId: options.approvalSessionId,
      mode: options.approvalMode,
      context: options.approvalContext,
      request: options.requestToolApproval,
      principal: options.approvalPrincipal,
    }),
    steering: Object.freeze({
      claim: options.claimSteering,
      acknowledge: options.acknowledgeSteering,
      release: options.releaseSteering,
      beforeFinalCompletion: options.beforeFinalCompletion,
    }),
    checkpoint: Object.freeze({
      load: options.loadCheckpoint,
      save: options.saveCheckpoint,
    }),
    limits: Object.freeze({
      maxIterations: options.maxIters,
      runtimeBudget: options.runtimeBudget,
      executionGuardMode: options.executionGuardMode,
      intentMode: options.intentMode,
      loopPolicyMode: options.loopPolicyMode,
    }),
    artifact: Object.freeze({ skillId: options.skillId }),
    runtime: resolveRuntimeBindings(options),
    ...(externalAdapter && harness !== undefined ? { harness } : {}),
    events,
    /** @param {LoopOptions} [overrides] */
    withOverrides(overrides = {}) {
      assertOptions(overrides)
      return buildLoopContext({
        ...source,
        ...overrides,
        ...(externalAdapter
          ? {
              job: source.job,
              step: source.step,
              signal: source.signal,
              toolDispatch: undefined,
              bindRuntimePlugins: undefined,
              dispatchHooks: undefined,
              hostServices: undefined,
              getDefaultLedger: undefined,
              sessionToolDisclosures: undefined,
              writeToolAudit: undefined,
              loopEvents: events,
            }
          : { loopEvents: overrides.loopEvents || overrides.events || events }),
      }, { externalAdapter, harness })
    },
  }
  const frozen = Object.freeze(context)
  loopContextSources.set(frozen, source)
  return frozen
}

/** @param {LoopOptions | LoopContext} [options] */
export function createLoopContext(options = {}) {
  return buildLoopContext(options)
}

/**
 * Remove every host authority that would let a third-party Loop adapter skip
 * the canonical approval/checkpoint/side-effect pipeline. The public execute
 * method stays shape-compatible with contract v1 but fails closed until the
 * host can supply a complete execution broker.
 * @param {LoopContext} context
 * @param {{harness?: unknown}} [options]
 */
export function createExternalToolLoopContext(context, { harness } = {}) {
  if (!isLoopContext(context)) {
    throw new TypeError('Loop context is required')
  }
  const source = loopContextSources.get(context)
  if (!source) {
    throw new TypeError('Loop context source is unavailable')
  }
  return buildLoopContext({
    ...source,
    events: undefined,
    loopEvents: createLoopEvents(),
  }, { externalAdapter: true, harness })
}

export const LOOP_EVENT_NAMES = Object.freeze([
  'pre-step',
  'request',
  'request-error',
  'pre-tool',
  'post-tool',
  'compaction',
  'turn-stopping',
])

/** @param {LoopListener} listener */
function assertListener(listener) {
  if (typeof listener !== 'function') {
    throw new TypeError('Loop event listener must be a function')
  }
}

/**
 * Per-loop event bus. Dispatch always snapshots listeners so registering or
 * removing a listener during an event only affects subsequent dispatches.
 */
export function createLoopEvents() {
  /** @type {Map<string, Set<LoopListener>>} */
  const listeners = new Map(LOOP_EVENT_NAMES.map(event => [event, new Set()]))

  /** @param {string} event */
  function listenersFor(event) {
    const group = listeners.get(event)
    if (!group) throw new TypeError('Unknown loop event: ' + String(event))
    return group
  }

  /** @param {string} event */
  const snapshot = event => [...listenersFor(event)]

  /** @param {string} event */
  const has = event => listenersFor(event).size > 0

  /** @param {string} event @param {LoopListener} listener */
  const on = (event, listener) => {
    const group = listenersFor(event)
    assertListener(listener)
    group.add(listener)
    const dispose = () => off(event, listener)
    return attachRuntimePluginBeginRevoke(dispose, () => {
      dispose()
      return createRuntimePluginRevokeReceipt('revoked')
    })
  }

  /** @param {string} event @param {LoopListener} listener */
  const off = (event, listener) => {
    const group = listenersFor(event)
    assertListener(listener)
    return group.delete(listener)
  }

  /** @param {string} event @param {unknown} value @param {unknown} [context] */
  const emit = async (event, value, context) => Promise.all(
    snapshot(event).map((listener) => listener(value, context)),
  )

  /** @param {string} event @param {unknown} value @param {unknown} [context] */
  const serial = async (event, value, context) => {
    const results = []
    for (const listener of snapshot(event)) {
      results.push(await listener(value, context))
    }
    return results
  }

  /** @param {string} event @param {unknown} value @param {unknown} [context] */
  const observe = async (event, value, context) => {
    const results = []
    for (const listener of snapshot(event)) {
      try {
        results.push({ ok: true, value: await listener(value, context) })
      } catch (error) {
        results.push({ ok: false, error })
      }
    }
    return results
  }

  /** @param {string} event @param {unknown} value @param {unknown} [context] */
  const waterfall = async (event, value, context) => {
    let current = value
    for (const listener of snapshot(event)) {
      const next = await listener(current, context)
      if (next !== undefined) current = next
    }
    return current
  }

  return Object.freeze({ has, on, off, emit, observe, serial, waterfall })
}

/** @param {unknown} value @returns {unknown} */
function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

const nativeCloneRequired = Symbol('nativeCloneRequired')

// Copy containers once, sharing immutable strings even for long conversation histories.
// Check for getters without allocating a descriptor per field or invoking a getter twice.
/** @param {unknown} value @param {Map<object, unknown>} copies @returns {unknown} */
function frozenLoopData(value, copies) {
  if (typeof value === 'function' || typeof value === 'symbol') throw nativeCloneRequired
  if (value === null || typeof value !== 'object') return value
  if (copies.has(value)) return copies.get(value)
  if (isProxy(value)) throw nativeCloneRequired
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array) {
    if (prototype !== Array.prototype) throw nativeCloneRequired
  } else {
    if (prototype !== Object.prototype && prototype !== null) throw nativeCloneRequired
    if (isArgumentsObject(value) || isModuleNamespaceObject(value)) throw nativeCloneRequired
  }

  const copy = /** @type {Record<string, unknown>} */ (array ? new Array(value.length) : {})
  copies.set(value, copy)
  const lookupGetter = Reflect.get(Object.prototype, '__lookupGetter__')
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (lookupGetter.call(value, key)) throw nativeCloneRequired
    const child = frozenLoopData(/** @type {Record<string, unknown>} */ (value)[key], copies)
    if (key === '__proto__') {
      Object.defineProperty(copy, key, { value: child, enumerable: true })
    } else {
      copy[key] = child
    }
  }
  return Object.freeze(copy)
}

/** @param {unknown} value @param {string} [label] */
export function immutableEventSnapshot(value, label = 'loop event') {
  if (label === 'pre-step' || label === 'compaction' || label === 'turn-stopping') {
    try {
      return frozenLoopData(value, new Map())
    } catch (error) {
      if (error !== nativeCloneRequired && !(error instanceof RangeError)) throw error
    }
  }
  try {
    return deepFreeze(structuredClone(value))
  } catch {
    return deepFreeze({
      unavailable: true,
      reason: `${label} payload was not cloneable data`,
    })
  }
}

/** @param {{loopEvents?: Partial<LoopEvents>, event?: string, value?: unknown, context?: unknown}} [options] */
export async function observeLoopEvent({
  loopEvents,
  event,
  value,
  context = {},
} = {}) {
  if (!loopEvents) return immutableEventSnapshot(value, event)
  if (event === undefined) throw new TypeError('Unknown loop event: undefined')
  if (typeof loopEvents.has === 'function' && !loopEvents.has(event)) return null
  const payload = immutableEventSnapshot(value, event)
  const eventContext = immutableEventSnapshot(context, `${event} context`)
  if (typeof loopEvents.observe === 'function') {
    await loopEvents.observe(event, payload, eventContext)
  } else if (typeof loopEvents.serial === 'function') {
    try {
      await loopEvents.serial(event, payload, eventContext)
    } catch { /* observer errors do not own host control flow */ }
  } else if (typeof loopEvents.waterfall === 'function') {
    try {
      await loopEvents.waterfall(event, payload, eventContext)
    } catch { /* compatibility bus: preserve observer fail-open semantics */ }
  }
  return payload
}

/**
 * Observe one model/tool-loop iteration without granting prompt or tool mutation authority.
 * @param {{loopEvents?: Partial<LoopEvents>, context?: {iteration?: number}, state?: {iteration?: number}}} [options]
 */
export async function runPreStep({ loopEvents, context = {}, state = {} } = {}) {
  if (!loopEvents) return state
  await observeLoopEvent({
    loopEvents,
    event: 'pre-step',
    value: state,
    context: {
      ...(context && typeof context === 'object' ? context : {}),
      iteration: state?.iteration ?? context?.iteration ?? 0,
    },
  })
  return state
}
