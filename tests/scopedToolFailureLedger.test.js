import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolLoopGuard } from '../server/utils/toolLoopGuard.js'
import { recordParallelOutcomes } from '../server/services/loop/runtime-completeToolBatch.js'

const fail = (error = 'Cannot find module dependency') => ({ ok: false, code: 'EXECUTION_FAILED', error })
const command = (command, cwd = 'project') => ({ name: 'bash_exec', args: { command, cwd } })
const observe = (guard, call, result) => {
  assert.equal(guard.before(call).ok, true)
  assert.equal(guard.after(result, call).ok, true)
  return guard.afterCall(call, result)
}

test('25 variants of a scoped failure interleaved with unrelated same-tool success keep actionable advisories', () => {
  const guard = createToolLoopGuard()
  let observed
  for (let index = 0; index < 25; index++) {
    const result = observe(guard, command('failing variant ' + index), fail())
    observed = index + 1
    assert.equal(result.ok, true, 'a concrete but cross-command cause is advisory, not proof of one failed operation')
    assert.equal(observe(guard, command('unrelated diagnostic ' + index), { ok: true }).ok, true)
    if (observed === 4) {
      assert.match(guard.pendingAdvisories()[0]?.content, /same scoped failure/)
      guard.commitPendingAdvisories()
    }
  }
  assert.equal(observed, 25)
  assert.equal(guard.pendingAdvisories()[0]?.level, 3)
  assert.match(guard.pendingAdvisories()[0]?.content, /Unrelated successful operations have not resolved/)
})

test('scope and normalized root cause keep distinct hypotheses apart; exact verified success resolves only its operation', () => {
  const guard = createToolLoopGuard({ maxSameToolFailures: 5, sameToolFailureAdvisoryThresholds: [2, 4] })
  const operation = command('npm test', 'one')
  for (let index = 0; index < 4; index++) {
    assert.equal(observe(guard, operation, fail()).ok, true)
    assert.equal(observe(guard, command('unrelated ' + index, 'two'), { ok: true }).ok, true)
  }
  // New error and different target should not count as the previous episode.
  assert.equal(observe(guard, command('npm test --alternate', 'one'), fail('Missing configuration')).ok, true)
  assert.equal(observe(guard, command('npm test', 'two'), fail()).ok, true)
  assert.equal(guard.snapshot().scopedFailureEpisodes.length, 3)
  assert.equal(observe(guard, operation, { ok: true, exitCode: 0 }).ok, true)
  assert.equal(guard.snapshot().scopedFailureEpisodes.length, 2)
  assert.equal(observe(guard, operation, fail()).ok, true)
  assert.equal(guard.snapshot().scopedFailureEpisodes.length, 3)
})

test('checkpoints retain bounded hashed failure receipts, valid pagination is progress, unknown outcomes never resolve a failed operation', () => {
  const guard = createToolLoopGuard({ maxSameToolFailures: 4, sameToolFailureAdvisoryThresholds: [2] })
  const broken = command('run private command', 'private target')
  for (let index = 0; index < 3; index++) {
    assert.equal(observe(guard, command('run private command ' + index, 'private target'), fail('secret-shaped failure')).ok, true)
    assert.equal(observe(guard, command('safe diagnostic ' + index), { ok: true }).ok, true)
  }
  for (let offset = 1; offset <= 20; offset++) {
    assert.equal(observe(guard, { name: 'read_file', args: { path: 'large.txt', offset } },
      { ok: true, path: 'large.txt', content: 'unique page ' + offset, hasMore: true }).ok, true)
  }
  const unknown = { ok: false, code: 'tool_execution_outcome_unknown', requiresUserVerification: true }
  assert.equal(observe(guard, broken, unknown).ok, true)
  const snapshot = JSON.parse(JSON.stringify(guard.snapshot()))
  assert.equal(snapshot.scopedFailureEpisodes.length, 1)
  assert.doesNotMatch(JSON.stringify(snapshot.scopedFailureEpisodes), /private target|private command|secret-shaped failure/)
  const restored = createToolLoopGuard({ initialState: snapshot, maxSameToolFailures: 4, sameToolFailureAdvisoryThresholds: [2] })
  assert.equal(observe(restored, command('another variant', 'private target'), fail('secret-shaped failure')).ok, true)
  assert.equal(restored.pendingAdvisories()[0]?.count, 4)
})

test('independent operations with only a generic exit status do not become a single scoped failure', () => {
  const guard = createToolLoopGuard({ maxSameToolFailures: 4, sameToolFailureAdvisoryThresholds: [2] })
  for (let index = 0; index < 25; index++) {
    assert.equal(observe(guard, command('probe ' + index), fail('Command failed with exit code 1')).ok, true)
    assert.equal(observe(guard, command('different successful probe ' + index), { ok: true }).ok, true)
  }
  assert.deepEqual(guard.pendingAdvisories(), [])
})

test('only an exact executed success may clear an exact-operation hard stop', () => {
  const guard = createToolLoopGuard({ maxRepeatedCalls: 100, maxWindowRepeatedCalls: 100,
    maxSameToolFailures: 4, sameToolFailureAdvisoryThresholds: [2] })
  const broken = command('known failing command')
  let last
  for (let index = 0; index < 4; index++) {
    last = observe(guard, broken, fail())
    assert.equal(observe(guard, command('unrelated check ' + index), { ok: true }).ok, true)
  }
  assert.equal(last.result.code, 'tool_scoped_no_progress_hard_limit')
  assert.equal(guard.hasScopedFailure(broken), true)
  guard.afterCall(broken, { ok: true }, { executed: false })
  assert.equal(guard.hasScopedFailure(broken), true)
  guard.afterCall(broken, { ok: false, requiresUserVerification: true })
  assert.equal(guard.hasScopedFailure(broken), true)
  for (const receipt of [{ ok: true, passed: false }, { ok: true, verificationVerdict: 'indeterminate' }, { ok: true, exitCode: 1 }, { ok: true, aborted: true }]) {
    guard.afterCall(broken, receipt, { executed: true })
    assert.equal(guard.hasScopedFailure(broken), true)
  }
  guard.afterCall(broken, { ok: true, exitCode: 0 }, { executed: true })
  assert.equal(guard.hasScopedFailure(broken), false)
  guard.afterCall(broken, fail(), { executed: true })
  assert.equal(guard.hasScopedFailure(broken), true, 'subsequent failure is not a resolution')
})


test('parallel hard-stop arbitration recognizes exact recovery but not a successful sibling or subsequent failure', async () => {
  const broken = { name: 'read_file', args: { path: 'blocked.js', offset: 0 } }
  const other = { name: 'read_file', args: { path: 'other.js', offset: 10 } }
  const failure = { call: broken, executionArgs: broken.args, result: fail('Permission for blocked.js remains missing') }
  const success = call => ({ call, executionArgs: call.args,
    result: { ok: true, content: 'valid read ' + call.args.path } })
  async function batch(tail) {
    const guard = createToolLoopGuard({ maxSameToolFailures: 4 })
    for (let index = 0; index < 3; index++) {
      assert.equal(guard.afterCall(broken, failure.result).ok, true)
      assert.equal(guard.afterCall(other, { ok: true, content: 'fresh ' + index }).ok, true)
    }
    const iteration = { recordOutcome: async outcome => {
      const verdict = guard.afterCall(outcome.call, outcome.result, { executed: true })
      if (!verdict.ok) {
        iteration.noProgressReason = verdict.reason
        iteration.noProgressCode = verdict.result.code
        iteration.noProgressFailure = { code: verdict.result.code, retryable: false }
      }
    } }
    await recordParallelOutcomes({ loopGuard: guard }, iteration, [failure, ...tail])
    return iteration.noProgressCode
  }
  assert.equal(await batch([success(other)]), 'tool_scoped_no_progress_hard_limit')
  assert.equal(await batch([success(broken)]), null)
  assert.equal(await batch([success(broken), failure]), 'tool_scoped_no_progress_hard_limit')
})
