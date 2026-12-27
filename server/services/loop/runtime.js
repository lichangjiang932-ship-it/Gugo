import { getToolMetadata, filterCurrentDynamicToolSpecs, snapshotDynamicToolSpecRegistrations } from '../../utils/toolSchemaCatalog.js'
import { assertLoopHostServices } from './context.js'
import { observeToolCalls } from '../../utils/toolProgress.js'
import { extractTextToolCalls, salvageBareJsonToolCall } from '../../utils/textToolCalls.js'
import { createCheckpointBarrier } from './compactionCheckpoint.js'
import { MAX_ITERS } from './heuristics/constants.js'
import { initializeInputs } from './runtime-initializeInputs.js'
import { initializeArtifacts } from './runtime-initializeArtifacts.js'
import { initializeConversation } from './runtime-initializeConversation.js'
import { initializeCompletion } from './runtime-initializeCompletion.js'
import { initializeExecution } from './runtime-initializeExecution.js'
import { initializeSteering } from './runtime-initializeSteering.js'
import { prepareIteration } from './runtime-prepareIteration.js'
import { executeToolCalls } from './runtime-executeToolCalls.js'
import { createOutcomeRecorder } from './runtime-createOutcomeRecorder.js'
import { completeToolBatch } from './runtime-completeToolBatch.js'
import { completeIteration } from './runtime-completeIteration.js'
import { runModelRequest } from './runtime-runModelRequest.js'
import { processModelResult } from './runtime-processModelResult.js'
import { finalizeRuntime } from './runtime-finalizeRuntime.js'
import { assertLoopExecutionScope } from './executionScope.js'
import { assertRuntimeDependencies, assertRuntimeStage } from './runtimeContract.js'
import { createPhaseStateSurface } from './runtimePhaseSurface.js'
import { RUNTIME_CONTROLS } from './controlMarkers.js'

function unavailableWriteToolAudit() {
  throw Object.assign(
    new TypeError('The built-in loop requires a host-injected writeToolAudit capability'),
    { code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'writeToolAudit', retryable: false },
  )
}

const runtimeDependencies = {
  ARTIFACT_RECOVERY_DIAGNOSIS_MARKER: RUNTIME_CONTROLS.ARTIFACT_RECOVERY_DIAGNOSIS_MARKER,
  ARTIFACT_RECOVERY_FORCE_MARKER: RUNTIME_CONTROLS.ARTIFACT_RECOVERY_FORCE_MARKER,
  createCheckpointBarrier,
  DELIVERABLE_SELECTION_FALLBACK_MARKER: RUNTIME_CONTROLS.DELIVERABLE_SELECTION_FALLBACK_MARKER,
  DELIVERABLE_SELECTION_GUARD_MARKER: RUNTIME_CONTROLS.DELIVERABLE_SELECTION_GUARD_MARKER,
  DYNAMIC_EXECUTION_TARGET_MARKER: RUNTIME_CONTROLS.DYNAMIC_EXECUTION_TARGET_MARKER,
  DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER: RUNTIME_CONTROLS.DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER,
  extractTextToolCalls,
  filterCurrentDynamicToolSpecs,
  getToolMetadata,
  goalToolContextForTurn: undefined, // Supplied by the host per run.
  LIVE_ARTIFACT_CONTRACT_MARKER: RUNTIME_CONTROLS.LIVE_ARTIFACT_CONTRACT_MARKER,
  LOCAL_HTML_DELIVERY_GUARD_MARKER: RUNTIME_CONTROLS.LOCAL_HTML_DELIVERY_GUARD_MARKER,
  MAX_ITERS,
  observeToolCalls,
  salvageBareJsonToolCall,
  snapshotDynamicToolSpecRegistrations,
  SOURCE_HANDOFF_GUARD_MARKER: RUNTIME_CONTROLS.SOURCE_HANDOFF_GUARD_MARKER,
  writeToolAudit: unavailableWriteToolAudit,
}

function runtimeDependenciesForContext(context) {
  return {
    ...runtimeDependencies,
    goalToolContextForTurn: context.runtime.services?.goalToolContextForTurn,
    writeToolAudit: context.runtime.writeToolAudit === undefined ? unavailableWriteToolAudit : context.runtime.writeToolAudit,
  }
}

const PHASE_NAMES = new Map([
  [initializeInputs, 'initializeInputs'],
  [initializeArtifacts, 'initializeArtifacts'],
  [initializeConversation, 'initializeConversation'],
  [initializeCompletion, 'initializeCompletion'],
  [initializeExecution, 'initializeExecution'],
  [initializeSteering, 'initializeSteering'],
  [prepareIteration, 'prepareIteration'],
  [runModelRequest, 'runModelRequest'],
  [processModelResult, 'processModelResult'],
  [executeToolCalls, 'executeToolCalls'],
  [createOutcomeRecorder, 'createOutcomeRecorder'],
  [completeToolBatch, 'completeToolBatch'],
  [completeIteration, 'completeIteration'],
  [finalizeRuntime, 'finalizeRuntime'],
])

const phaseSurfacesByState = new WeakMap()

function surfaceForPhase(phase, state) {
  const phaseName = PHASE_NAMES.get(phase)
  if (!phaseName) {
    throw new TypeError(`Unregistered loop phase function: ${String(phase?.name || '(anonymous)')}`)
  }
  let surfaces = phaseSurfacesByState.get(state)
  if (!surfaces) {
    surfaces = new Map()
    phaseSurfacesByState.set(state, surfaces)
  }
  let surface = surfaces.get(phaseName)
  if (!surface) {
    surface = createPhaseStateSurface(phaseName, state)
    surfaces.set(phaseName, surface)
  }
  return surface
}

async function runPhase(phase, state) {
  if (state.executionScope) {
    assertRuntimeStage(state, 'execution-scope')
    assertLoopExecutionScope(state.executionScope, state)
  }
  if (phase === runModelRequest) assertRuntimeStage(state, 'model-request')
  if (phase === processModelResult) assertRuntimeStage(state, 'model-result')
  const outcome = await phase(surfaceForPhase(phase, state))
  if (outcome?.kind === 'return') {
    const value = await outcome.value
    return value?.deferredForSteering === true
      ? { kind: 'continue' }
      : { ...outcome, value }
  }
  return outcome || { kind: 'next' }
}

async function runFinalizePhase(state) {
  if (state.executionScope) {
    assertRuntimeStage(state, 'execution-scope')
    assertLoopExecutionScope(state.executionScope, state)
  }
  return finalizeRuntime(surfaceForPhase(finalizeRuntime, state))
}

const preparedToolsLoopRuntimes = new WeakMap()
const NO_PREPARED_TERMINAL_OUTCOME = Object.freeze({ terminal: false })

function preparedRuntimeError(code, message) {
  return Object.assign(new TypeError(message), {
    code,
    retryable: false,
  })
}

function getPreparedRuntimeRecord(prepared) {
  const record = preparedToolsLoopRuntimes.get(prepared)
  if (!record) {
    throw preparedRuntimeError(
      'TOOLS_LOOP_RUNTIME_PREPARED_INVALID',
      'A prepared Tools Loop runtime handle created by this module is required',
    )
  }
  if (record.status !== 'prepared') {
    throw preparedRuntimeError(
      'TOOLS_LOOP_RUNTIME_PREPARED_STALE',
      'The prepared Tools Loop runtime handle is already in use or consumed',
    )
  }
  return record
}

/**
 * Run the initialization boundary and retain its mutable state behind an
 * opaque, module-branded handle. The handle deliberately has no properties:
 * the handle itself cannot be used to inspect or replace the phase state.
 */
export async function prepareToolsLoopRuntime(context, dependencies = null) {
  // The generated phases intentionally share this dependency bag. Validate the
  // complete bag here so a missing or wrong-kind symbol fails before any
  // phase, model call or tool execution can start.
  const effectiveDependencies = dependencies ?? runtimeDependenciesForContext(context)
  assertRuntimeDependencies(effectiveDependencies)
  assertLoopHostServices(context.runtime?.services)
  const s = { context, d: effectiveDependencies, iteration: null }
  let terminalOutcome = null
  for (const phase of [
    initializeInputs,
    initializeArtifacts,
    initializeConversation,
    initializeCompletion,
    initializeExecution,
    initializeSteering,
  ]) {
    const outcome = await runPhase(phase, s)
    if (outcome.kind === 'return') {
      terminalOutcome = outcome
      break
    }
  }

  const prepared = Object.freeze(Object.create(null))
  preparedToolsLoopRuntimes.set(prepared, {
    state: s,
    terminalOutcome,
    status: 'prepared',
  })
  return prepared
}

/**
 * Trusted host-internal escape hatch for installing canonical brokers around a
 * prepared runtime without putting mutable state on the handle. The callback
 * receives mutable state and can retain it, so this must never be re-exported
 * as a plugin or public API boundary.
 * Operations are synchronous and cannot be nested with execution or another
 * operation on the same handle.
 */
export function usePreparedToolsLoopRuntime(prepared, operation) {
  const record = getPreparedRuntimeRecord(prepared)
  if (typeof operation !== 'function') {
    throw preparedRuntimeError(
      'TOOLS_LOOP_RUNTIME_OPERATION_INVALID',
      'Prepared Tools Loop runtime operation must be a function',
    )
  }
  record.status = 'accessing'
  try {
    return operation(record.state)
  } finally {
    if (record.status === 'accessing') record.status = 'prepared'
  }
}

/**
 * Inspect the initialization outcome without exposing its mutable record.
 * A terminal outcome consumes the handle because running its partially
 * initialized state would violate the phase contract.
 */
export function consumePreparedToolsLoopTerminalOutcome(prepared) {
  const record = getPreparedRuntimeRecord(prepared)
  if (!record.terminalOutcome) return NO_PREPARED_TERMINAL_OUTCOME

  const result = Object.freeze({
    terminal: true,
    value: record.terminalOutcome.value,
  })
  record.status = 'consumed'
  record.state = null
  record.terminalOutcome = null
  return result
}

const TOOL_PHASES = Object.freeze([executeToolCalls, createOutcomeRecorder, completeToolBatch, completeIteration])
const MODEL_AND_TOOL_PHASES = Object.freeze([runModelRequest, processModelResult, ...TOOL_PHASES])

async function runIteration(s) {
  s.iteration = {}
  const prepared = await runPhase(prepareIteration, s)
  if (prepared.kind !== 'next') return prepared
  // Preparation can schedule host reads. Resume checkpointed calls directly,
  // never request a second model proposal for the same batch.
  const resume = s.checkpointCalls?.length > 0
  if (resume) s.iteration.toolCalls = s.checkpointCalls
  for (const phase of resume ? TOOL_PHASES : MODEL_AND_TOOL_PHASES) {
    const outcome = await runPhase(phase, s)
    if (outcome.kind !== 'next') return outcome
  }
  return { kind: 'continue' }
}

async function runPreparedToolsLoopWindow(s) {
  for (; s.iter < s.maxIters; s.iter += 1) {
    const outcome = await runIteration(s)
    if (outcome.kind === 'return') return outcome.value
    if (outcome.kind === 'break') break
  }
  return runFinalizePhase(s)
}

async function runPreparedToolsLoopState(s) {
  for (;;) {
    const result = await runPreparedToolsLoopWindow(s)
    // Closing the inbox can race with a new steering message even after the
    // final allowed tool batch. The controller extends the window and clears
    // the obsolete terminal candidate; consume its control signal locally.
    if (result?.deferredForSteering !== true && result?.deferredForVerification !== true) return result
  }
}

/** Execute exactly once from a module-branded prepared runtime handle. */
export async function executePreparedToolsLoop(prepared) {
  const record = getPreparedRuntimeRecord(prepared)
  record.status = 'executing'
  const previewLifetime = new AbortController()
  try {
    if (record.terminalOutcome) return record.terminalOutcome.value
    record.state.previewLifetime = previewLifetime.signal
    return await runPreparedToolsLoopState(record.state)
  } finally {
    previewLifetime.abort()
    record.status = 'consumed'
    record.state = null
    record.terminalOutcome = null
  }
}

export async function runToolsLoopCore(context) {
  const prepared = await prepareToolsLoopRuntime(context)
  return executePreparedToolsLoop(prepared)
}
