/**
 * Runtime dependency-bag contract for the bundled loop kernel.
 *
 * The loop hands every phase one shared dependency bag (`s.d`). This module is
 * the fail-closed boundary: before a phase can run, every symbol the phases
 * consume must be present with the expected kind. The required-name list is
 * generated from the real source (see
 * `scripts/generate-loop-dependency-manifest.mjs`); the kind map below is
 * verified against the real bag by `tests/loopDependencyBag.test.js`.
 *
 * Non-function kinds matter: a boolean, number, Set, RegExp, symbol or array
 * dependency that resolves to `undefined` must fail here, not surface as a
 * confusing runtime error in the middle of a turn.
 */
import { LOOP_RUNTIME_DEPENDENCY_MANIFEST } from './dependencyBagManifest.js'

export const LOOP_RUNTIME_DEPENDENCY_MANIFEST_VERSION = LOOP_RUNTIME_DEPENDENCY_MANIFEST.schemaVersion

/** Expected kind for every required dependency. */
export const RUNTIME_DEPENDENCY_KINDS = Object.freeze({
  ARTIFACT_RECOVERY_DIAGNOSIS_MARKER: 'string',
  ARTIFACT_RECOVERY_FORCE_MARKER: 'string',
  ARTIFACT_RECOVERY_PHASE_DIAGNOSE: 'string',
  ARTIFACT_RECOVERY_PHASE_FORCE: 'string',
  budgetExceededCopy: 'function',
  CAPABILITY_CONTROL_TOOL_NAMES: 'set',
  createCheckpointBarrier: 'function',
  DELIVERABLE_SELECTION_FALLBACK_MARKER: 'string',
  DELIVERABLE_SELECTION_GUARD_MARKER: 'string',
  DIRECTORY_AUTHORIZATION_WAIT_CLAIM: 'regexp',
  DIRECTORY_REVIEW_GUARD_MARKER: 'string',
  DYNAMIC_EXECUTION_TARGET_MARKER: 'string',
  DYNAMIC_EXECUTION_TOOL_NAMES: 'set',
  DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER: 'string',
  DYNAMIC_MUTATION_TOOL_NAMES: 'set',
  extractMutationTargets: 'function',
  extractTextToolCalls: 'function',
  filterCurrentDynamicToolSpecs: 'function',
  formatIncompleteTerminalText: 'function',
  getToolMetadata: 'function',
  goalToolContextForTurn: 'function',
  isCommandExecutionTool: 'function',
  isMutationExecutionCall: 'function',
  isProbeLikeCall: 'function',
  LIVE_ARTIFACT_CONTRACT_MARKER: 'string',
  LOCAL_HTML_DELIVERY_GUARD_MARKER: 'string',
  MAX_ARTIFACT_DELIVERY_RETRIES: 'number',
  MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS: 'number',
  MAX_CAPABILITY_TOOL_NAMES: 'number',
  MAX_DELIVERABLE_SELECTION_RETRIES: 'number',
  MAX_ITERS: 'number',
  mergeCompactionRecovery: 'function',
  observeToolCalls: 'function',
  PATCH_WRITE_TOOL_NAMES: 'set',
  path: 'object',
  salvageBareJsonToolCall: 'function',
  snapshotDynamicToolSpecRegistrations: 'function',
  SOURCE_HANDOFF_GUARD_MARKER: 'string',
  sourceHandoffViolation: 'function',
  toolNameFromSpec: 'function',
  writeToolAudit: 'function',
})

export const REQUIRED_RUNTIME_DEPENDENCIES = LOOP_RUNTIME_DEPENDENCY_MANIFEST.required
export const DECLARED_RUNTIME_DEPENDENCIES = LOOP_RUNTIME_DEPENDENCY_MANIFEST.declared

export function runtimeDependencyKind(value) {
  if (value instanceof RegExp) return 'regexp'
  if (value instanceof Set) return 'set'
  if (value instanceof Map) return 'map'
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

/**
 * Validate the complete bag at the loop boundary.
 *
 * @returns {{ ok: true } | { ok: false, stage: string, missingFields: string[], invalidFields: string[], unexpectedFields: string[], expectedKinds: Record<string,string> }}
 */
export function inspectRuntimeDependencies(dependencies) {
  const bag = dependencies && typeof dependencies === 'object' ? dependencies : {}
  const declared = new Set(DECLARED_RUNTIME_DEPENDENCIES)
  const missingFields = []
  const invalidFields = []
  const unexpectedFields = []
  for (const name of REQUIRED_RUNTIME_DEPENDENCIES) {
    if (!Object.hasOwn(bag, name) || bag[name] === undefined || bag[name] === null) {
      missingFields.push(name)
      continue
    }
    const expected = RUNTIME_DEPENDENCY_KINDS[name]
    if (expected && runtimeDependencyKind(bag[name]) !== expected) invalidFields.push(name)
  }
  for (const name of Object.keys(bag)) {
    if (!declared.has(name)) unexpectedFields.push(name)
    else if (bag[name] === undefined || bag[name] === null) {
      if (!missingFields.includes(name)) invalidFields.push(name)
    }
  }
  if (missingFields.length === 0 && invalidFields.length === 0 && unexpectedFields.length === 0) {
    return { ok: true }
  }
  return {
    ok: false,
    stage: 'runtime-dependencies',
    missingFields,
    invalidFields,
    unexpectedFields,
    expectedKinds: Object.fromEntries(
      [...missingFields, ...invalidFields]
        .filter((name) => RUNTIME_DEPENDENCY_KINDS[name])
        .map((name) => [name, RUNTIME_DEPENDENCY_KINDS[name]]),
    ),
  }
}
