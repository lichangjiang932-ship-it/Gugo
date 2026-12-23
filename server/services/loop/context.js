import { isArgumentsObject, isModuleNamespaceObject, isProxy } from 'node:util/types'
import {
  attachRuntimePluginBeginRevoke,
  createRuntimePluginRevokeReceipt,
} from '../../utils/runtimePluginContributionLifecycle.js'

const LOOP_CONTEXT = Symbol('gugo.loopContext')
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
  error.code = 'model_execution_broker_required'
  error.retryable = false
  throw error
}

function deepFreezeSnapshot(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || seen.has(value)) {
    return value
  }
  seen.add(value)
  for (const nested of Object.values(value)) deepFreezeSnapshot(nested, seen)
  return Object.freeze(value)
}

function rejectSharedMemory(value, label, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  const sharedMemoryAvailable = typeof SharedArrayBuffer === 'function'
  if (sharedMemoryAvailable && value instanceof SharedArrayBuffer) {
    const error = new TypeError(`External tool loop adapter ${label} cannot contain shared memory`)
    error.code = 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN'
    throw error
  }
  if (ArrayBuffer.isView(value)
    && sharedMemoryAvailable
    && value.buffer instanceof SharedArrayBuffer) {
    const error = new TypeError(`External tool loop adapter ${label} cannot contain shared memory`)
    error.code = 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN'
    throw error
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return
  for (const nested of Object.values(value)) rejectSharedMemory(nested, label, seen)
}

function snapshotExternalData(value, label) {
  if (value === undefined || value === null) return value
  try {
    rejectSharedMemory(value, label)
    return deepFreezeSnapshot(structuredClone(value))
  } catch (cause) {
    if (cause?.code === 'LOOP_ADAPTER_SHARED_MEMORY_FORBIDDEN') throw cause
    const error = new TypeError(`External tool loop adapter ${label} must be cloneable data`, { cause })
    error.code = 'LOOP_ADAPTER_CONTEXT_UNCLONEABLE'
    throw error
  }
}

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

function assertOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Loop options must be an object')
  }
}

function isEventBus(value) {
  return value
    && typeof value.on === 'function'
    && typeof value.off === 'function'
    && typeof value.waterfall === 'function'
    && typeof value.serial === 'function'
}

function resolveEvents(options) {
  const supplied = options.loopEvents || options.events
  if (supplied != null && !isEventBus(supplied)) {
    throw new TypeError('loopEvents must be a loop event bus')
  }
  return supplied || createLoopEvents()
}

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

export function isLoopContext(value) {
  return Boolean(value?.[LOOP_CONTEXT])
}

/**
 * Group the loop's injected dependencies by responsibility. The runtime core
 * receives this one contract instead of a forty-property function signature.
 */
function buildLoopContext(inputOptions = {}, {
  externalAdapter = false,
  harness = undefined,
} = {}) {
  if (isLoopContext(inputOptions)) return inputOptions
  assertOptions(inputOptions)
  const events = resolveEvents(inputOptions)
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

export function createLoopContext(options = {}) {
  return buildLoopContext(options)
}

/**
 * Remove every host authority that would let a third-party Loop adapter skip
 * the canonical approval/checkpoint/side-effect pipeline. The public execute
 * method stays shape-compatible with contract v1 but fails closed until the
 * host can supply a complete execution broker.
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

const LOOP_EVENT_NAME_SET = new Set(LOOP_EVENT_NAMES)

function assertEventName(event) {
  if (!LOOP_EVENT_NAME_SET.has(event)) {
    throw new TypeError(`Unknown loop event: ${String(event)}`)
  }
}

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
  const listeners = new Map(LOOP_EVENT_NAMES.map((event) => [event, new Set()]))

  const snapshot = (event) => {
    assertEventName(event)
    return [...listeners.get(event)]
  }

  const has = (event) => {
    assertEventName(event)
    return listeners.get(event).size > 0
  }

  const on = (event, listener) => {
    assertEventName(event)
    assertListener(listener)
    listeners.get(event).add(listener)
    const dispose = () => off(event, listener)
    return attachRuntimePluginBeginRevoke(dispose, () => {
      dispose()
      return createRuntimePluginRevokeReceipt('revoked')
    })
  }

  const off = (event, listener) => {
    assertEventName(event)
    assertListener(listener)
    return listeners.get(event).delete(listener)
  }

  const emit = async (event, value, context) => Promise.all(
    snapshot(event).map((listener) => listener(value, context)),
  )

  const serial = async (event, value, context) => {
    const results = []
    for (const listener of snapshot(event)) {
      results.push(await listener(value, context))
    }
    return results
  }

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

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

const nativeCloneRequired = Symbol('nativeCloneRequired')

// Copy containers once, sharing immutable strings even for long conversation histories.
// Check for getters without allocating a descriptor per field or invoking a getter twice.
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

  const copy = array ? new Array(value.length) : {}
  copies.set(value, copy)
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (Object.prototype.__lookupGetter__.call(value, key)) throw nativeCloneRequired
    const child = frozenLoopData(value[key], copies)
    if (key === '__proto__') {
      Object.defineProperty(copy, key, { value: child, enumerable: true })
    } else {
      copy[key] = child
    }
  }
  return Object.freeze(copy)
}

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

export async function observeLoopEvent({
  loopEvents,
  event,
  value,
  context = {},
} = {}) {
  if (!loopEvents) return immutableEventSnapshot(value, event)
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

/** Observe one model/tool-loop iteration without granting prompt or tool mutation authority. */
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
