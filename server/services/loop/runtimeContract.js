import { RUNTIME_CONTROLS } from './controlMarkers.js'
import { LOOP_RUNTIME_DEPENDENCY_MANIFEST } from './dependencyBagManifest.js'

export const LOOP_RUNTIME_CONTRACT_ERROR_CODE = 'LOOP_RUNTIME_CONTRACT_VIOLATION'

const STAGE_SCHEMAS = Object.freeze({
  'execution-scope': Object.freeze({
    executionScope: 'object',
    'executionScope.userId': 'nullable-string',
    'executionScope.projectDirectory': 'nullable-string',
    'executionScope.modelName': 'nullable-string',
    'executionScope.modelProviderId': 'nullable-string',
  }),
  'model-request': Object.freeze({
    iteration: 'object',
    convo: 'array',
    activeToolSpecs: 'array',
    callTrackedModel: 'function',
    requestedMutationContract: 'object',
    'requestedMutationContract.satisfied': 'function',
  }),
  'model-result': Object.freeze({
    iteration: 'object',
    'iteration.modelResult': 'object',
    hasRequiredExecutionEvidence: 'function',
    steeringController: 'object',
  }),
  'execute-tool-calls': Object.freeze({
    iteration: 'object',
    'iteration.toolCalls': 'array',
  }),
  'create-outcome-recorder': Object.freeze({
    iteration: 'object',
    'iteration.markCall': 'function',
    'iteration.observeFailureRecovery': 'function',
  }),
  'complete-tool-batch': Object.freeze({
    iteration: 'object',
    'iteration.toolCalls': 'array',
    'iteration.executeOne': 'function',
    'iteration.markCall': 'function',
    'iteration.observeFailureRecovery': 'function',
    'iteration.recordOutcome': 'function',
  }),
  'checkpoint-state': Object.freeze({
    budget: 'object',
    'budget.snapshot': 'function',
    loopGuard: 'object',
    'loopGuard.snapshot': 'function',
  }),
})

function valueAtPath(value, path) {
  return path.split('.').reduce(
    (current, key) => (current == null ? undefined : current[key]),
    value,
  )
}

function matchesType(value, expectedType) {
  if (expectedType === 'nullable-string') return value === null || typeof value === 'string'
  if (expectedType === 'array') return Array.isArray(value)
  if (expectedType === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
  return typeof value === expectedType
}

function contractError(stage, { missingFields = [], invalidFields = [], unexpectedFields = [], expectedKinds = {} } = {}) {
  const details = [
    missingFields.length ? `missing ${missingFields.join(', ')}` : '',
    invalidFields.length ? `invalid ${invalidFields.join(', ')}` : '',
    unexpectedFields.length ? `unexpected ${unexpectedFields.join(', ')}` : '',
  ].filter(Boolean).join('; ')
  const error = new Error(`Loop runtime contract violation in ${stage}: ${details}`)
  error.name = 'LoopRuntimeContractError'
  error.code = LOOP_RUNTIME_CONTRACT_ERROR_CODE
  error.stage = stage
  error.missingFields = missingFields
  error.invalidFields = invalidFields
  error.unexpectedFields = unexpectedFields
  error.expectedKinds = expectedKinds
  return error
}

function assertSchema(value, stage, schema) {
  const missingFields = []
  const invalidFields = []
  for (const [path, expectedType] of Object.entries(schema)) {
    const fieldValue = valueAtPath(value, path)
    if (fieldValue === undefined) missingFields.push(path)
    else if (!matchesType(fieldValue, expectedType)) invalidFields.push(path)
  }
  if (missingFields.length === 0 && invalidFields.length === 0) return
  throw contractError(stage, { missingFields, invalidFields })
}

/**
 * Validate the complete loop dependency bag, not just a bootstrap subset.
 * Every symbol the phases consume must be present with its expected kind, and
 * the bag must not carry unknown keys. Fails before any phase, model call or
 * tool execution can start.
 */
export function assertRuntimeDependencies(dependencies) {
  const inspection = inspectRuntimeDependencies(dependencies)
  if (inspection.ok) return
  throw contractError(inspection.stage, inspection)
}

export function assertRuntimeStage(state, stage) {
  const schema = STAGE_SCHEMAS[stage]
  if (!schema) throw new TypeError(`Unknown loop runtime stage contract: ${stage}`)
  assertSchema(state, stage, schema)
}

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

export const RUNTIME_DEPENDENCY_KINDS = Object.freeze({
  ...Object.fromEntries(Object.keys(RUNTIME_CONTROLS).map(name => [name, 'control'])),
  createCheckpointBarrier: 'function',
  extractTextToolCalls: 'function',
  filterCurrentDynamicToolSpecs: 'function',
  getToolMetadata: 'function',
  goalToolContextForTurn: 'function',
  MAX_ITERS: 'number',
  observeToolCalls: 'function',
  salvageBareJsonToolCall: 'function',
  snapshotDynamicToolSpecRegistrations: 'function',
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
    if (expected === 'control') {
      if (bag[name] !== RUNTIME_CONTROLS[name]) invalidFields.push(name)
    } else if (expected && runtimeDependencyKind(bag[name]) !== expected) invalidFields.push(name)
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
