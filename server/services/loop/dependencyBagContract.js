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

export const RUNTIME_DEPENDENCY_KINDS = Object.freeze({
  ARTIFACT_RECOVERY_DIAGNOSIS_MARKER: 'string',
  ARTIFACT_RECOVERY_FORCE_MARKER: 'string',
  createCheckpointBarrier: 'function',
  DELIVERABLE_SELECTION_FALLBACK_MARKER: 'string',
  DELIVERABLE_SELECTION_GUARD_MARKER: 'string',
  DYNAMIC_EXECUTION_TARGET_MARKER: 'string',
  DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER: 'string',
  extractTextToolCalls: 'function',
  filterCurrentDynamicToolSpecs: 'function',
  getToolMetadata: 'function',
  goalToolContextForTurn: 'function',
  LIVE_ARTIFACT_CONTRACT_MARKER: 'string',
  LOCAL_HTML_DELIVERY_GUARD_MARKER: 'string',
  MAX_ITERS: 'number',
  observeToolCalls: 'function',
  salvageBareJsonToolCall: 'function',
  snapshotDynamicToolSpecRegistrations: 'function',
  SOURCE_HANDOFF_GUARD_MARKER: 'string',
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
