import path from 'node:path'
import { getToolMetadata, filterCurrentDynamicToolSpecs, snapshotDynamicToolSpecRegistrations } from '../toolRegistry.js'
import { goalToolContextForTurn } from '../goalPlanPrompt.js'
import { writeToolAudit } from '../../utils/audit.js'
import { observeToolCalls } from '../../utils/toolProgress.js'
import { extractTextToolCalls, salvageBareJsonToolCall } from '../../utils/textToolCalls.js'
import { createCheckpointBarrier } from './checkpoint.js'
import { mergeCompactionRecovery, sourceHandoffViolation } from './runtimeState.js'
import { MAX_ITERS, MAX_ARTIFACT_DELIVERY_RETRIES, DIRECTORY_AUTHORIZATION_WAIT_CLAIM, MAX_DELIVERABLE_SELECTION_RETRIES, toolNameFromSpec, isCommandExecutionTool, isProbeLikeCall, isMutationExecutionCall, extractMutationTargets, DIRECTORY_REVIEW_GUARD_MARKER } from '../toolLoopHeuristics.js'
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
import { budgetExceededCopy, formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'

const DELIVERABLE_SELECTION_GUARD_MARKER = '[FINAL DELIVERABLE SELECTION REQUIRED]'
const DELIVERABLE_SELECTION_FALLBACK_MARKER = '[FINAL DELIVERABLE SAFE FALLBACK]'
const SOURCE_HANDOFF_GUARD_MARKER = '[SOURCE HANDOFF BLOCKED]'
const LOCAL_HTML_DELIVERY_GUARD_MARKER = '[LOCAL HTML DELIVERY VALIDATION REQUIRED]'
const ARTIFACT_RECOVERY_DIAGNOSIS_MARKER = '[ARTIFACT RECOVERY DIAGNOSIS]'
const ARTIFACT_RECOVERY_FORCE_MARKER = '[ARTIFACT RECOVERY GENERATOR REQUIRED]'
const ARTIFACT_RECOVERY_PHASE_DIAGNOSE = 'diagnose'
const ARTIFACT_RECOVERY_PHASE_FORCE = 'force'
const MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS = 2
const LIVE_ARTIFACT_CONTRACT_MARKER = '[LIVE ARTIFACT CONTRACT UPDATED]'
const DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER = '[DYNAMIC EXECUTION TOOL RECOVERY]'
const DYNAMIC_EXECUTION_TARGET_MARKER = '[CANONICAL LOCAL FILE CONTINUATION]'
const DYNAMIC_EXECUTION_TOOL_NAMES = new Set([
  'list_directory',
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'patch_file',
  'bash_exec',
  'run_command',
  'run_project_check',
  'git_status',
  'git_diff',
])
const DYNAMIC_MUTATION_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'patch_file',
  'bash_exec',
  'run_command',
])
const PATCH_WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'patch_file',
  'apply_patch',
])
const CAPABILITY_CONTROL_TOOL_NAMES = new Set([
  'load_skill',
  'search_tools',
  'Agent',
  'manage_todos',
  'reflect',
  'request_clarification',
  'request_directory',
  'set_deliverables',
  'sleep_until',
])
const MAX_CAPABILITY_TOOL_NAMES = 256

const runtimeDependencies = {
  ARTIFACT_RECOVERY_DIAGNOSIS_MARKER,
  ARTIFACT_RECOVERY_FORCE_MARKER,
  ARTIFACT_RECOVERY_PHASE_DIAGNOSE,
  ARTIFACT_RECOVERY_PHASE_FORCE,
  budgetExceededCopy,
  CAPABILITY_CONTROL_TOOL_NAMES,
  createCheckpointBarrier,
  DELIVERABLE_SELECTION_FALLBACK_MARKER,
  DELIVERABLE_SELECTION_GUARD_MARKER,
  DIRECTORY_AUTHORIZATION_WAIT_CLAIM,
  DIRECTORY_REVIEW_GUARD_MARKER,
  DYNAMIC_EXECUTION_TARGET_MARKER,
  DYNAMIC_EXECUTION_TOOL_NAMES,
  DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER,
  DYNAMIC_MUTATION_TOOL_NAMES,
  extractMutationTargets,
  extractTextToolCalls,
  filterCurrentDynamicToolSpecs,
  formatIncompleteTerminalText,
  getToolMetadata,
  goalToolContextForTurn,
  isCommandExecutionTool,
  isMutationExecutionCall,
  isProbeLikeCall,
  LIVE_ARTIFACT_CONTRACT_MARKER,
  LOCAL_HTML_DELIVERY_GUARD_MARKER,
  MAX_ARTIFACT_DELIVERY_RETRIES,
  MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS,
  MAX_CAPABILITY_TOOL_NAMES,
  MAX_DELIVERABLE_SELECTION_RETRIES,
  MAX_ITERS,
  mergeCompactionRecovery,
  observeToolCalls,
  PATCH_WRITE_TOOL_NAMES,
  path,
  salvageBareJsonToolCall,
  snapshotDynamicToolSpecRegistrations,
  SOURCE_HANDOFF_GUARD_MARKER,
  sourceHandoffViolation,
  toolNameFromSpec,
  writeToolAudit,
}

async function runPhase(phase, state) {
  if (state.executionScope) {
    assertRuntimeStage(state, 'execution-scope')
    assertLoopExecutionScope(state.executionScope, state)
  }
  if (phase === runModelRequest) assertRuntimeStage(state, 'model-request')
  if (phase === processModelResult) assertRuntimeStage(state, 'model-result')
  const outcome = await phase(state)
  if (outcome?.kind === 'return') {
    const value = await outcome.value
    return value?.deferredForSteering === true
      ? { kind: 'continue' }
      : { ...outcome, value }
  }
  return outcome || { kind: 'next' }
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
export async function prepareToolsLoopRuntime(context, dependencies = runtimeDependencies) {
  // The generated phases intentionally share this dependency bag. Validate the
  // complete bag here so a missing or wrong-kind symbol fails before any
  // phase, model call or tool execution can start.
  assertRuntimeDependencies(dependencies)
  const s = { context, d: dependencies, iteration: null }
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

async function runPreparedToolsLoopWindow(s) {
  for (; s.iter < s.maxIters; s.iter += 1) {
    s.iteration = {}
    let outcome = await runPhase(prepareIteration, s)
    if (outcome.kind === 'return') return outcome.value
    if (outcome.kind === 'continue') continue
    if (outcome.kind === 'break') break

    if (s.checkpointCalls?.length) {
      s.iteration.toolCalls = s.checkpointCalls
    } else {
      outcome = await runPhase(runModelRequest, s)
      if (outcome.kind === 'return') return outcome.value
      if (outcome.kind === 'continue') continue
      if (outcome.kind === 'break') break
      outcome = await runPhase(processModelResult, s)
      if (outcome.kind === 'return') return outcome.value
      if (outcome.kind === 'continue') continue
      if (outcome.kind === 'break') break
    }

    for (const phase of [executeToolCalls, createOutcomeRecorder, completeToolBatch, completeIteration]) {
      outcome = await runPhase(phase, s)
      if (outcome.kind === 'return') return outcome.value
      if (outcome.kind === 'continue') break
      if (outcome.kind === 'break') return finalizeRuntime(s)
    }
    if (outcome?.kind === 'continue') continue
  }
  return finalizeRuntime(s)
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
  try {
    if (record.terminalOutcome) return record.terminalOutcome.value
    return await runPreparedToolsLoopState(record.state)
  } finally {
    record.status = 'consumed'
    record.state = null
    record.terminalOutcome = null
  }
}

export async function runToolsLoopCore(context) {
  const prepared = await prepareToolsLoopRuntime(context)
  return executePreparedToolsLoop(prepared)
}
