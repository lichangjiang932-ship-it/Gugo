import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { failedRetryCheckpointState } from '../server/services/turnFailedRetryCheckpoint.js'
import { createHostLoopContext } from '../server/services/toolLoopRuntime.js'
import { prepareToolsLoopRuntime, usePreparedToolsLoopRuntime as inspectRuntime } from '../server/services/loop/runtime.js'
import { createOutcomeRecorder } from '../server/services/loop/runtime-createOutcomeRecorder.js'
import { processModelResult } from '../server/services/loop/runtime-processModelResult.js'

const documentPrompt = '请创建一个可下载的 Word 文档。'
const documentId = 'verified-doc'

async function prepare(prompt, checkpoint = null) {
  const specs = ['create_docx', 'set_deliverables'].map(name => ({
    type: 'function', function: { name, parameters: { type: 'object', properties: {} } },
  }))
  const runtime = await prepareToolsLoopRuntime(createHostLoopContext({
    job: { id: 'offline-turn', origin: 'chat', userId: null, prompt, userPrompt: prompt },
    step: { id: 'offline-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    loopPolicyMode: 'light', enableToolHooks: false,
    toolSpecs: specs, fallbackToolSpecs: specs,
    loadCheckpoint: async () => checkpoint && { state: structuredClone(checkpoint) },
    runModel: async () => assert.fail('Unexpected model call'),
    executeTool: async () => assert.fail('Unexpected external tool call'),
  }))
  return inspectRuntime(runtime, state => state)
}

test('a failed turn hides a verified document but retry must select it before accepting completion', async () => {
  const state = await prepare(documentPrompt)
  state.recordArtifactIds([documentId], { toolName: 'create_docx', artifactType: 'docx', verified: true })
  assert.equal(state.requiresPersistedArtifact, true)
  const final = await state.finishIncomplete({ reason: 'iteration_limit_reached' })
  assert.deepEqual(final.deliveryArtifactIds, [])
  const checkpoint = state.buildCheckpointState({ final })
  for (const manualRetry of [false, true]) {
    const retry = failedRetryCheckpointState(checkpoint, { manualRetry }, {})
    const resumed = await prepare(documentPrompt, retry)
    assert.deepEqual(resumed.safeFallbackDeliverableIds(), [documentId])
    assert.equal(resumed.needsDeliverableSelection(), true)
    resumed.iteration = { modelResult: { content: 'Done.', toolCalls: [] } }
    assert.equal((await processModelResult(resumed)).kind, 'continue')
    assert.equal(resumed.deliverableSelectionRetries, 1)
  }
})

test('legacy suppressed delivery reopens only when the task requires a file', async () => {
  const checkpoint = {
    artifactIds: [documentId], deliveryArtifactIds: [], final: { incomplete: true },
    completionGuards: {
      activeArtifactTools: ['create_docx'], requiredArtifactTools: ['create_docx'],
      deliveryArtifactSelectionArtifactIds: [documentId],
    },
  }
  const retry = failedRetryCheckpointState(checkpoint, { manualRetry: true }, {})
  assert.equal(Object.hasOwn(retry, 'deliveryArtifactIds'), false)
  assert.deepEqual(checkpoint.deliveryArtifactIds, [])
  const legacy = await prepare(documentPrompt, { ...checkpoint, final: null })
  assert.equal(legacy.hasCurrentDeliverableSelection(), false)
  checkpoint.completionGuards.requiredArtifactTools = []
  const prompt = 'What is the status of the preview?'
  const state = await prepare(prompt, checkpoint)
  const explicit = failedRetryCheckpointState(state.buildCheckpointState({ final: checkpoint.final }), {}, {})
  const resumed = await prepare(prompt, explicit)
  assert.equal(resumed.hasCurrentDeliverableSelection(), true)
  assert.deepEqual(resumed.deliverySelectionFields(), { deliveryArtifactIds: [] })
})

test('withholding an unselected preview does not create an explicit opt-out on retry', async () => {
  const prompt = 'What is the status of the preview?'
  const state = await prepare(prompt)
  state.recordArtifactIds([documentId])
  const final = await state.finishIncomplete({ reason: 'deliverable_selection_missing' })
  assert.deepEqual(final.deliveryArtifactIds, [])
  const retry = failedRetryCheckpointState(state.buildCheckpointState({ final }), {}, {})
  const resumed = await prepare(prompt, retry)
  assert.equal(resumed.hasCurrentDeliverableSelection(), false)
  assert.equal(resumed.needsDeliverableSelection(), true)
})

async function observe(state, name, args, result) {
  const call = { id: 'receipt-' + state.convo.length, name, args }
  state.iteration = {
    toolCalls: [call], markCall: async () => {}, observeFailureRecovery: () => {},
    convergenceBatch: {}, deferredPostBatchMessages: [], deferredEphemeralToolMessages: [],
  }
  await createOutcomeRecorder(state)
  await state.iteration.recordOutcome({ call, executionArgs: args, result, toolExecutionAttempted: true })
}

for (const moved of [false, true]) {
  test((moved ? 'moving' : 'deleting') + ' a required output invalidates its receipt and the last passing check once', async () => {
    const prompt = 'Update src/a.js and src/b.js. Run npm test.'
    const state = await prepare(prompt)
    const cwd = state.executionScope.projectDirectory
    const source = path.resolve(cwd, 'src/a.js')
    const destination = path.resolve(cwd, 'src/c.js')
    for (const file of ['src/a.js', 'src/b.js']) {
      await observe(state, 'write_file', { path: file, content: 'v1' }, { ok: true, path: file, changedPaths: [file] })
    }
    const check = () => observe(state, 'bash_exec', { command: 'npm test', cwd }, { ok: true, exitCode: 0, cwd })
    await check()
    const before = state.taskWork.snapshot().taskVerificationRepair
    assert.equal(before.verified.length, 1)
    assert.equal(state.requestedMutationContract.satisfied(), true)
    const changes = moved
      ? [{ op: 'update', path: 'src/a.js', movedTo: 'src/c.js' }]
      : [{ op: 'delete', path: 'src/a.js' }]
    const writes = moved ? [{ path: destination, sha256: 'a'.repeat(64) }] : []
    const operation = moved ? '*** Update File: src/a.js\n*** Move to: src/c.js' : '*** Delete File: src/a.js'
    const patch = ['*** Begin Patch', operation, '*** End Patch'].join('\n')
    await observe(state, 'apply_patch', { patch }, {
      ok: true, changes, changedPaths: moved ? ['src/a.js', 'src/c.js'] : ['src/a.js'],
      writtenFileDigests: writes, removedAbsolutePaths: [source], patchPathCounts: { written: writes.length, removed: 1 },
    })
    assert.equal(state.pendingDeletionTargets.size, 1)
    await observe(state, 'list_directory', { path: 'src' }, {
      ok: true, path: 'src', truncated: false, entries: [{ name: 'b.js' }, ...(moved ? [{ name: 'c.js' }] : [])],
    })
    assert.equal(state.pendingDeletionTargets.size, 0)
    const after = state.taskWork.snapshot().taskVerificationRepair
    assert.equal(after.mutationEpoch, before.mutationEpoch + 1)
    assert.equal(after.verified.length, 0)
    assert.equal(state.taskWork.verificationStop().taskVerification.checks[0].status, 'stale')
    assert.deepEqual(state.requestedMutationContract.missing(), ['src/a.js'])
    await check()
    assert.equal(state.taskWork.pending(), false)
    assert.equal(state.hasRequiredExecutionEvidence(), false)
    const restored = await prepare(prompt, state.buildCheckpointState())
    assert.deepEqual(restored.requestedMutationContract.missing(), ['src/a.js'])
    await observe(restored, 'write_file', { path: 'src/a.js', content: 'v2' }, { ok: true, path: 'src/a.js' })
    assert.equal(restored.requestedMutationContract.satisfied(), true)
    assert.equal(restored.taskWork.pending(), true)
  })
}
