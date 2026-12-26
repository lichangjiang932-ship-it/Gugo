import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolLoopGuard } from '../server/utils/toolLoopGuard.js'
import { failedRetryCheckpointState } from '../server/services/turnFailedRetryCheckpoint.js'
import { failureSupportsFailedRetry } from '../server/services/turnFailedRetryPolicy.js'

const READ = { name: 'read_file', args: { path: 'src/result.js' } }
const READ_RESULT = { ok: true, path: 'src/result.js', content: 'export const result = 42' }
const NEXT_VERIFICATION = 'run_project_check'

function checkpoint(loopGuard) {
  return {
    loopGuard: loopGuard.snapshot(),
    artifactIds: ['completed-artifact'],
    messages: [{ role: 'user', content: 'Fix verification and check the result.' }],
    iterations: 19,
    budget: { used: 17, modelTokens: 1_024 },
    completionGuards: {
      pendingMutationTargets: ['src/result.js'],
      taskVerificationRepair: { consecutiveFailures: 2, pending: [{ kind: 'test', failures: 2 }] },
    },
    final: { incomplete: true },
  }
}

test('explicit manual retry starts a fresh repeat window, automatic retry retains it', () => {
  const guard = createToolLoopGuard()
  for (let index = 0; index < 6; index += 1) {
    assert.equal(guard.before(READ).ok, true)
    assert.equal(guard.before({ name: 'grep_code', args: { query: 'target-' + index } }).ok, true)
  }
  const original = checkpoint(guard)
  const manual = failedRetryCheckpointState(original, { manualRetry: true }, {})
  const automatic = failedRetryCheckpointState(original, { manualRetry: false }, {})

  assert.equal(createToolLoopGuard({ initialState: manual.loopGuard }).before(READ).ok, true)
  assert.equal(createToolLoopGuard({ initialState: automatic.loopGuard }).before(READ).result.code, 'repeated_tool_call_window')
  assert.equal(original.loopGuard.recentSignatures.length, 12)
  assert.equal(manual.final, null)
  assert.equal(manual.iterationWindowStart, 19)
  assert.equal(manual.budget.used, 0)
  assert.equal(manual.budget.priorUsage.used, 17)
  assert.equal(manual.budget.priorUsage.modelTokens, 1024)
  assert.deepEqual(manual.artifactIds, original.artifactIds)
  assert.deepEqual(manual.messages, original.messages)
  assert.deepEqual(manual.completionGuards.pendingMutationTargets, ['src/result.js'])
  assert.deepEqual(manual.completionGuards.taskVerificationRepair.pending, [
    { kind: 'test', failures: 0, lastFailureBatchId: '' },
  ])
})

test('same observation and authoring budgets also reset, without authorizing deterministic hard failures', () => {
  const guard = createToolLoopGuard()
  for (let index = 0; index < 6; index += 1) assert.equal(guard.afterCall(READ, READ_RESULT).ok, true)
  for (let index = 0; index < 4; index += 1) {
    assert.equal(guard.afterCall({ name: NEXT_VERIFICATION }, { ok: false, error: 'verification failure' }).ok, true)
  }
  for (let index = 0; index < 19; index += 1) {
    assert.equal(guard.after({ ok: false, code: 'invalid_tool_arguments' }).ok, true)
  }
  const original = checkpoint(guard)
  assert.equal(original.loopGuard.consecutiveAuthoringErrors, 19)
  assert.equal(original.loopGuard.pendingToolAdvisoryThresholds[NEXT_VERIFICATION], 4)
  assert.ok(original.loopGuard.scopedFailureEpisodes.length > 0)
  const restored = failedRetryCheckpointState(original, { manualRetry: true }, {})
  const fresh = createToolLoopGuard({ initialState: restored.loopGuard })
  assert.deepEqual(fresh.pendingAdvisories(), [])
  assert.deepEqual(fresh.snapshot().scopedFailureEpisodes, [])
  assert.equal(fresh.afterCall(READ, READ_RESULT).ok, true)
  assert.equal(fresh.after({ ok: false, code: 'invalid_tool_arguments' }).ok, true)
  assert.equal(failureSupportsFailedRetry({ error: {
    code: 'TOOL_NO_PROGRESS_HARD_LIMIT', retryable: false, manualRetryable: false,
  } }), false)
})

test('a later verification retry keeps its prior reasoning recovery but regains a bounded audit attempt', () => {
  const original = checkpoint(createToolLoopGuard())
  Object.assign(original.completionGuards, { reasoningRunawayRetries: 1, finalAnswerClaimAuditRetries: 1 })
  const retry = failedRetryCheckpointState(original, { manualRetry: true }, {})
  assert.equal(retry.completionGuards.reasoningRunawayRetries, 1)
  assert.equal(retry.completionGuards.finalAnswerClaimAuditRetries, 0)
  assert.equal(retry.completionGuards.taskVerificationRepair.consecutiveFailures, 0)
  assert.equal(original.completionGuards.finalAnswerClaimAuditRetries, 1)
})
