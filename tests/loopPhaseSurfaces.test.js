import { RUNTIME_CONTROLS } from '../server/services/loop/controlMarkers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  LOOP_PHASE_NAMES,
  LOOP_PHASE_SURFACE_ERROR_CODE,
  PHASE_DEPENDENCY_PORTS,
  PHASE_WRITABLE_KEYS,
  createPhaseStateSurface,
  scopePhaseDependencies,
} from '../server/services/loop/runtimePhaseSurface.js'
import {
  DECLARED_RUNTIME_DEPENDENCIES,
  RUNTIME_DEPENDENCY_KINDS,
} from '../server/services/loop/runtimeContract.js'
import { prepareIteration } from '../server/services/loop/runtime-prepareIteration.js'
import { completeToolBatch } from '../server/services/loop/runtime-completeToolBatch.js'
import { finalizeRuntime } from '../server/services/loop/runtime-finalizeRuntime.js'
import { buildManifest, validatePhaseDependencyPorts } from '../scripts/generate-loop-dependency-manifest.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const SAMPLE_VALUES = Object.freeze({
  function: () => null,
  string: '[SAMPLE]',
  number: 2000,
  boolean: true,
  set: new Set(),
  object: {},
})

function fullSyntheticBag() {
  const bag = {}
  for (const [name, kind] of Object.entries(RUNTIME_DEPENDENCY_KINDS)) {
    bag[name] = RUNTIME_CONTROLS[name] ?? SAMPLE_VALUES[kind] ?? (() => null)
  }
  return bag
}

test('phase dependency ports match AST consumption and cover every declared dependency', () => {
  const manifest = buildManifest()
  assert.deepEqual(validatePhaseDependencyPorts(manifest), [])
})

test('every phase dependency port exposes only its declared keys and fails closed on undeclared reads or writes', () => {
  const bag = fullSyntheticBag()
  for (const phaseName of LOOP_PHASE_NAMES) {
    const allowed = new Set(PHASE_DEPENDENCY_PORTS[phaseName])
    const port = scopePhaseDependencies(phaseName, bag)

    for (const key of allowed) {
      assert.equal(port[key], bag[key], `${phaseName} port must expose declared key ${key}`)
    }

    const forbidden = DECLARED_RUNTIME_DEPENDENCIES.find((name) => !allowed.has(name))
    assert.ok(forbidden, `${phaseName} must not be granted the entire unrestricted bag`)
    assert.throws(
      () => port[forbidden],
      (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
        && error?.stage === 'phase-dependency-port'
        && error?.phase === phaseName
        && error?.unexpectedFields?.includes(forbidden),
      `${phaseName} port must reject undeclared read of ${forbidden}`,
    )

    assert.throws(
      () => { port.injected = 1 },
      (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
        && error?.stage === 'phase-dependency-port',
      `${phaseName} port must reject mutations`,
    )
  }
})

test('scopePhaseDependencies fails closed on unknown phases or missing required keys', () => {
  assert.throws(
    () => scopePhaseDependencies('nonExistentPhase', fullSyntheticBag()),
    (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
      && error?.stage === 'phase-dependency-port',
  )
  assert.throws(
    () => scopePhaseDependencies('finalizeRuntime', {}),
    (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
      && error?.stage === 'phase-dependency-port'
      && error?.missingFields?.includes('writeToolAudit'),
  )
})

test('every phase writable surface blocks replacing .d and rejects writes outside its declared keys', () => {
  const bag = fullSyntheticBag()
  for (const phaseName of LOOP_PHASE_NAMES) {
    const allowedWrites = new Set(PHASE_WRITABLE_KEYS[phaseName])
    const rawState = { d: bag, iter: 0, maxIters: 4 }
    const surface = createPhaseStateSurface(phaseName, rawState)

    assert.throws(
      () => { surface.d = {} },
      (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
        && error?.stage === 'phase-writable-surface'
        && error?.invalidFields?.includes('d'),
      `${phaseName} must never replace its scoped dependency port`,
    )

    assert.throws(
      () => { surface.unauthorizedCrossPhaseMutation = true },
      (error) => error?.code === LOOP_PHASE_SURFACE_ERROR_CODE
        && error?.stage === 'phase-writable-surface'
        && error?.phase === phaseName
        && error?.unexpectedFields?.includes('unauthorizedCrossPhaseMutation'),
      `${phaseName} must reject undeclared state writes`,
    )

    const sampleKey = [...allowedWrites][0]
    surface[sampleKey] = 'allowed-write'
    assert.equal(rawState[sampleKey], 'allowed-write')
  }
})

test('production loop runtime routes all 14 phases through createPhaseStateSurface without raw bag handoff', () => {
  const source = readFileSync(path.join(REPO_ROOT, 'server', 'services', 'loop', 'runtime.js'), 'utf8')
  assert.match(source, /import\s*\{\s*createPhaseStateSurface\s*\}\s*from\s*'\.\/runtimePhaseSurface\.js'/)
  for (const phaseName of LOOP_PHASE_NAMES) {
    assert.match(source, new RegExp(`\\[${phaseName},\\s*'${phaseName}'\\]`), `runtime.js must register ${phaseName}`)
  }
  assert.doesNotMatch(source, /\breturn\s+finalizeRuntime\s*\(\s*s\s*\)/, 'finalizeRuntime must run through its checked surface')
  assert.doesNotMatch(source, /\bawait\s+phase\s*\(\s*state\s*\)/, 'runPhase must not pass raw state directly')
})

test('independent phase execution: prepareIteration runs with an empty dependency port and checked writable surface', async () => {
  const rawState = {
    d: {},
    iter: 0,
    iteration: {},
    convo: [],
    activeToolSpecs: [],
    activeLoopEvents: null,
    artifactRecoveryPhase: null,
    forcedArtifactToolName: null,
    injectRepresentativeReadsBeforeModel: false,
    checkpointCalls: [],
    artifactRecoveryActive: () => false,
    prepareFinalAnswerEvidenceReview: () => false,
    loopEventContext: (extra) => extra,
  }
  const surface = createPhaseStateSurface('prepareIteration', rawState)
  const outcome = await prepareIteration(surface)
  assert.deepEqual(outcome, { kind: 'next' })
  assert.equal(rawState.iteration.steeringLeaseId, null)
  assert.equal(rawState.iteration.modelMutationBatchScheduled, false)
})

test('independent phase execution: completeToolBatch runs with only getToolMetadata port and checked surface', async () => {
  let metadataLookups = 0
  const rawState = {
    d: {
      getToolMetadata: () => {
        metadataLookups += 1
        return { readOnly: true }
      },
    },
    iter: 0,
    maxIters: 4,
    convo: [],
    activeToolSpecs: [],
    iteration: {
      toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'README.md' } }],
      executeOne: async (call) => ({ call, result: { ok: true, content: 'hello' } }),
      markCall: () => {},
      observeFailureRecovery: () => {},
      appendFailureRecoveryPrompt: () => false,
      recordOutcome: async () => {},
      deferredPostBatchMessages: [],
      batchAllRefused: false,
      policyStoppedArtifact: null,
      policyBlockedArtifact: null,
      batchToolBudgetExceeded: false,
    },
    steeringController: { claimFresh: async () => ({ messages: [], leaseId: null }) },
    loopGuard: { pendingAdvisories: () => [], commitPendingAdvisories: () => {} },
    appliedSteeringIds: new Set(),
    pendingEphemeralToolMessages: [],
    persistTurn: async () => {},
    emitToolProgress: async () => {},
    finishIncomplete: async (payload) => ({ incomplete: true, ...payload }),
    executionConvergenceEnabled: false,
    pendingRepeatCallReminders: [],
    pendingRepeatCallReminder: null,
  }
  const surface = createPhaseStateSurface('completeToolBatch', rawState)
  const outcome = await completeToolBatch(surface)
  assert.deepEqual(outcome, { kind: 'next' })
  assert.ok(metadataLookups >= 1)
})

test('independent phase execution: finalizeRuntime runs with only observeToolCalls and writeToolAudit ports', async () => {
  let persisted = false
  let stopped = null
  const rawState = {
    d: {
      observeToolCalls: () => {},
      writeToolAudit: () => {},
    },
    iter: 0,
    maxIters: 4,
    locale: 'en',
    finalText: 'Completed cleanly.',
    finalCheckpointPersisted: false,
    artifactIds: [],
    recovery: null,
    externalAppLaunches: [],
    externalAppLaunchOverflow: false,
    requiresSourceHandoffProtection: false,
    requiresPdfLayoutVerification: false,
    pdfLayoutVerificationObserved: false,
    hasRequiredArtifacts: () => true,
    hasRequiredExecutionEvidence: () => true,
    hasPendingMutationVerification: () => false,
    validateLocalHtmlDeliveries: async () => null,
    needsDeliverableSelection: () => false,
    protectTerminalText: (text) => text,
    deliverySelectionFields: () => ({}),
    persistTurn: async () => { persisted = true },
    emitTurnStopping: async (payload) => { stopped = payload; return payload },
  }
  const surface = createPhaseStateSurface('finalizeRuntime', rawState)
  const result = await finalizeRuntime(surface)
  assert.equal(persisted, true)
  assert.equal(result, stopped)
  assert.equal(result.text, 'Completed cleanly.')
})

test('the kernel keeps the fourteen phase boundary', () => {
  assert.equal(LOOP_PHASE_NAMES.length, 14)
  assert.deepEqual(Object.keys(PHASE_DEPENDENCY_PORTS).sort(), [...LOOP_PHASE_NAMES].sort())
  assert.deepEqual(Object.keys(PHASE_WRITABLE_KEYS).sort(), [...LOOP_PHASE_NAMES].sort())
})
