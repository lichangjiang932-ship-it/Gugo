export type LoopPhaseName =
  | 'initializeInputs'
  | 'initializeArtifacts'
  | 'initializeConversation'
  | 'initializeCompletion'
  | 'initializeExecution'
  | 'initializeSteering'
  | 'prepareIteration'
  | 'runModelRequest'
  | 'processModelResult'
  | 'executeToolCalls'
  | 'createOutcomeRecorder'
  | 'completeToolBatch'
  | 'completeIteration'
  | 'finalizeRuntime'

export type LoopRuntimeDependencyName =
  | 'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER'
  | 'ARTIFACT_RECOVERY_FORCE_MARKER'
  | 'createCheckpointBarrier'
  | 'DELIVERABLE_SELECTION_FALLBACK_MARKER'
  | 'DELIVERABLE_SELECTION_GUARD_MARKER'
  | 'DYNAMIC_EXECUTION_TARGET_MARKER'
  | 'DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER'
  | 'extractTextToolCalls'
  | 'filterCurrentDynamicToolSpecs'
  | 'getToolMetadata'
  | 'goalToolContextForTurn'
  | 'LIVE_ARTIFACT_CONTRACT_MARKER'
  | 'LOCAL_HTML_DELIVERY_GUARD_MARKER'
  | 'MAX_ITERS'
  | 'observeToolCalls'
  | 'salvageBareJsonToolCall'
  | 'snapshotDynamicToolSpecRegistrations'
  | 'SOURCE_HANDOFF_GUARD_MARKER'
  | 'writeToolAudit'

export type PhaseDependencyPortKeyMap = {
  initializeInputs: 'MAX_ITERS' | 'getToolMetadata'
  initializeArtifacts: 'getToolMetadata' | 'goalToolContextForTurn'
  initializeConversation: 'DYNAMIC_EXECUTION_TARGET_MARKER'
  initializeCompletion: 'LOCAL_HTML_DELIVERY_GUARD_MARKER' | 'observeToolCalls'
  initializeExecution:
    | 'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER'
    | 'ARTIFACT_RECOVERY_FORCE_MARKER'
    | 'MAX_ITERS'
    | 'createCheckpointBarrier'
    | 'getToolMetadata'
    | 'goalToolContextForTurn'
  initializeSteering:
    | 'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER'
    | 'ARTIFACT_RECOVERY_FORCE_MARKER'
    | 'LIVE_ARTIFACT_CONTRACT_MARKER'
  prepareIteration: never
  runModelRequest:
    | 'extractTextToolCalls'
    | 'filterCurrentDynamicToolSpecs'
    | 'getToolMetadata'
    | 'salvageBareJsonToolCall'
    | 'snapshotDynamicToolSpecRegistrations'
  processModelResult:
    | 'DELIVERABLE_SELECTION_FALLBACK_MARKER'
    | 'DELIVERABLE_SELECTION_GUARD_MARKER'
    | 'SOURCE_HANDOFF_GUARD_MARKER'
    | 'observeToolCalls'
  executeToolCalls: 'getToolMetadata' | 'writeToolAudit'
  createOutcomeRecorder: 'DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER'
  completeToolBatch: 'getToolMetadata'
  completeIteration:
    | 'DELIVERABLE_SELECTION_FALLBACK_MARKER'
    | 'observeToolCalls'
    | 'writeToolAudit'
  finalizeRuntime: 'observeToolCalls' | 'writeToolAudit'
}

export type PhaseDependencyPort<P extends LoopPhaseName> = Readonly<
  Record<PhaseDependencyPortKeyMap[P], unknown>
>

export type PhaseStateWithDependencies = {
  d: Readonly<Record<string, unknown>>
  [key: string]: unknown
}

export type LoopPhaseSurfaceError = Error & {
  code: 'LOOP_RUNTIME_CONTRACT_VIOLATION'
  stage: 'phase-dependency-port' | 'phase-writable-surface'
  phase: string
  missingFields: string[]
  invalidFields: string[]
  unexpectedFields: string[]
}
