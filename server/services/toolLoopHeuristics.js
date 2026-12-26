import { executeServerTool as executeServerToolCore } from './loop/heuristics/toolExecutor.js'
import { getDefaultToolDispatch } from './toolDispatchCapabilities.js'

export * from './loop/heuristics/htmlArtifactInput.js'
export * from './loop/heuristics/constants.js'
export * from './loop/heuristics/capabilityChecks.js'
export * from './loop/heuristics/executionRecovery.js'
export * from './loop/heuristics/mutationClassification.js'
export * from './loop/heuristics/deletionTargets.js'
export * from './loop/heuristics/mutationVerification.js'
export * from './artifactPublishing.js'
export { persistLocalToolArtifacts, persistLocalToolArtifactsAsync } from './localToolArtifacts.js'
export * from './loop/heuristics/toolSelection.js'
export * from './loop/heuristics/directoryReview.js'
export { SNAPSHOT_TOOL_NAMES } from './loop/localReadEvidenceGate.js'
export { finalizePreMutationSnapshot, recordPreMutationSnapshot } from './fileMutationSnapshots.js'
export * from './loop/taskVerificationRepair.js'

/**
 * Host-facing compatibility entry for the default built-in tool executor.
 * The loop core requires `context.toolDispatch`; direct callers that do not
 * pass one receive the host's default dispatch table here instead of the loop
 * importing concrete adapters.
 */
export function executeServerTool(context = {}) {
  if (!context || typeof context !== 'object' || context.toolDispatch) {
    return executeServerToolCore(context)
  }
  return executeServerToolCore({ ...context, toolDispatch: getDefaultToolDispatch() })
}
executeServerTool.supportsIdempotentResume = executeServerToolCore.supportsIdempotentResume
