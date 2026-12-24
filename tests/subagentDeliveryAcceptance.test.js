import test from 'node:test'
import assert from 'node:assert/strict'

import { configureSubagentBatchRunner, runSubagentBatch } from '../server/services/subagentBatchRuntime.js'
import { compactToolResultContent } from '../server/services/contextCompactionMetrics.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { serializeToolResult } from '../server/utils/toolCallResults.js'
import { extractTurnToolTrace } from '../server/services/turnMessageHistoryTrace.js'
import { toolCallsFromContext } from '../src/lib/turnClient/sessionSnapshotToolTrace.js'
import { parseSubagentVisualization } from '../src/lib/subagentProgress.js'

const expectedPending = { version: 1, status: 'pending_review', reason: 'verified_receipt_missing' }
const blocked = reason => ({ version: 1, status: 'blocked', reason })
const request = { workflow: 'delivery_cycle', subagent_type: 'general', prompt: 'Check the fixture.' }
const texts = ['PLAN_FINDING_MEANINGFUL', 'EDIT_NOT_INDEPENDENTLY_VERIFIED', 'REVIEW_REQUESTED_CHANGES']
const finished = texts.map((resultText, i) => ({
  id: 'stage-' + i, status: 'completed', resultText, verified: true,
  deliveryAcceptance: { version: 1, status: 'accepted', reason: 'model_claim' },
}))

async function runFixture(memberResults = finished, options = {}) {
  const key = 'GUGO_SUBAGENT_ROLE_MODELS'
  const old = process.env[key]
  process.env[key] = JSON.stringify({
    userId: 'acceptance-fixture', providerId: 'mock-provider', configRevision: 1,
    plan: 'mock-plan', general: 'mock-implementation', explore: 'mock-review',
  })
  const seen = []
  try {
    configureSubagentBatchRunner(async ({ prompt, team }) => {
      const index = team.memberIndex
      seen.push({ index, prompt })
      return memberResults[index]
    })
    const result = await runSubagentBatch({
      userId: 'acceptance-fixture', request, resolveModelBinding: binding => binding, ...options,
    })
    return { result, seen }
  } finally {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  }
}

test('all stages run but the delivery stays pending even when model fields claim acceptance', async () => {
  const { result, seen } = await runFixture()
  assert.equal(result.ok, true)
  assert.equal(result.parallel, false)
  assert.deepEqual(result.batchOutcome, {
    total: 3, completed: 3, states: ['completed', 'completed', 'completed'],
  })
  assert.deepEqual(result.deliveryAcceptance, expectedPending)
  assert.match(result.deliveryAcceptanceHint, /not independently verified.*Do not replay/u)
  assert.deepEqual(seen.map(item => item.index), [0, 1, 2])
  assert.ok(seen.every(({ prompt }) => texts.every(text => !prompt.includes(text))))
  assert.deepEqual(result.runs.map(run => run.result), texts)
  assert.ok(result.runs.every(run => !run.deliveryAcceptance && !run.verified))
})

test('failed prerequisites, unknown effects and cancellation block acceptance without another stage', async () => {
  const failed = await runFixture([{ status: 'failed', resultText: 'blocked' }])
  assert.equal(failed.result.ok, false)
  assert.deepEqual(failed.result.deliveryAcceptance, blocked('stage_incomplete'))
  assert.deepEqual(failed.result.batchOutcome.states, ['failed', 'skipped', 'skipped'])
  assert.equal(failed.seen.length, 1)

  const unknown = await runFixture([{ status: 'needs_verification', requiresUserVerification: true }])
  assert.equal(unknown.result.requiresUserVerification, true)
  assert.equal(unknown.result.retryable, false)
  assert.deepEqual(unknown.result.deliveryAcceptance, blocked('side_effect_outcome_unknown'))
  assert.equal(unknown.seen.length, 1)

  const failedReview = await runFixture([...finished.slice(0, 2), { status: 'failed', resultText: 'review not completed' }])
  assert.equal(failedReview.result.ok, false)
  assert.equal(failedReview.result.batchOutcome.completed, 2)
  assert.deepEqual(failedReview.result.deliveryAcceptance, blocked('stage_incomplete'))
  assert.equal(failedReview.seen.length, 3)

  const signal = AbortSignal.abort()
  const cancelled = await runFixture(finished, { signal })
  assert.equal(cancelled.result.cancelled, true)
  assert.deepEqual(cancelled.result.deliveryAcceptance, blocked('cancelled'))
  assert.equal(cancelled.seen.length, 0)
})

test('a positive status cannot advance a delivery cycle after an explicit stop signal', async () => {
  for (const [flag, expected] of [
    ['cancelled', 'cancelled'], ['interrupted', 'interrupted'], ['deniedByUser', 'interrupted'],
    ['paused', 'paused'], ['incomplete', 'interrupted'], ['requiresUserVerification', 'needs_verification'],
    ['timedOut', 'interrupted'], ['noProgress', 'interrupted'], ['budgetExceeded', 'interrupted'],
  ]) {
    const { result, seen } = await runFixture([{ status: 'completed', ok: true, [flag]: true }, ...finished.slice(1)])
    assert.equal(result.ok, false, flag)
    assert.deepEqual(seen.map(item => item.index), [0], flag)
    assert.deepEqual(result.batchOutcome.states, [expected, 'skipped', 'skipped'])
    assert.equal(result.batchOutcome.completed, 0)
    assert.equal(result.deliveryAcceptance.status, 'blocked')
    const compact = JSON.parse(compactToolResultContent(result))
    assert.deepEqual(compact.batchOutcome, result.batchOutcome)
    assert.equal(compact.ok, false)
    if (flag === 'requiresUserVerification') {
      const stale = JSON.parse(compactToolResultContent({ ...result, requiresUserVerification: false }))
      assert.equal(stale.requiresUserVerification, true)
    }
  }
})

test('ordinary one-off and parallel reviews do not inherit delivery cycle acceptance', async () => {
  const ordinary = await runFixture(finished, {
    request: { subagent_type: 'explore', prompt: 'Inspect only.' },
  })
  assert.equal(ordinary.result.ok, true)
  assert.equal(ordinary.result.deliveryAcceptance, undefined)
  const parallel = await runFixture(finished, {
    request: { workflow: 'parallel_review', subagent_type: 'plan', prompt: 'Inspect only.' },
  })
  assert.equal(parallel.result.ok, true)
  assert.equal(parallel.result.parallel, true)
  assert.equal(parallel.result.deliveryAcceptance, undefined)
})

test('wire truncation and history compaction retain bounded acceptance, never infer it from preview JSON', async () => {
  const { result } = await runFixture(finished.map(run => ({ ...run, resultText: run.resultText.repeat(2000) })))
  const wireText = serializeToolResult(result, { maxChars: 500 })
  const wire = JSON.parse(wireText)
  assert.equal(wire.truncated, true)
  assert.ok(wireText.length <= 500)
  assert.deepEqual(wire.deliveryAcceptance, expectedPending)
  assert.match(wire.hint, /not independently verified/u)

  for (const raw of [result, wire]) {
    const compact = JSON.parse(compactToolResultContent(raw))
    assert.deepEqual(compact.deliveryAcceptance, expectedPending)
    assert.match(compact.note, /not independently verified/u)
    assert.doesNotMatch(JSON.stringify(compact), /PLAN_FINDING|REVIEW_REQUESTED/u)
    assert.deepEqual(JSON.parse(compactToolResultContent(compact)).deliveryAcceptance, expectedPending)
  }
  const untrusted = {
    ...result, deliveryAcceptance: { version: 1, status: 'accepted', reason: 'model_claim' },
  }
  const poisoned = JSON.parse(serializeToolResult(untrusted, { maxChars: 500 }))
  assert.equal(poisoned.deliveryAcceptance, undefined)
  assert.equal(JSON.parse(compactToolResultContent(poisoned)).deliveryAcceptance, undefined)
})

test('a large isolated patch retains typed member outcomes through both wire and history limits', () => {
  const args = { tasks: [{ subagent_type: 'general', isolation: 'worktree' }, { subagent_type: 'explore' }] }
  const call = { id: 'large', function: { name: 'Agent', arguments: JSON.stringify(args) } }
  const worktree = {
    isolated: true, repoRoot: 'PRIVATE_REPO', patch: 'PRIVATE_PATCH'.repeat(850),
    base: { kind: 'committed_head', parentDirty: true, commit: 'PRIVATE_COMMIT' },
    delivery: { status: 'retained_patch', applied: false, recoveryId: 'PRIVATE_ID', patch: { relativePath: 'PRIVATE_PATH' } },
  }
  const result = {
    ok: false, code: 'subagent_batch_incomplete', parallel: true, retryable: false,
    batchOutcome: { total: 2, completed: 1, states: ['completed', 'failed'] },
    runs: [{ status: 'completed', type: 'general', worktree }, { status: 'failed', type: 'explore' }],
  }
  for (const maxChars of [24000, 6144, 500]) {
    const content = serializeToolResult(result, { maxChars })
    assert.ok(content.length <= maxChars)
    const toolTrace = extractTurnToolTrace([
      { role: 'assistant', tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, name: 'Agent', content },
    ])
    const [saved] = toolCallsFromContext({ toolTrace })
    assert.equal(saved.status, 'error')
    assert.ok(saved.result.length <= 8000)
    assert.doesNotMatch(saved.result, /PRIVATE_/u)
    const receipt = JSON.parse(saved.result)
    assert.equal(receipt.code, result.code)
    assert.equal(receipt.retryable, false)
    assert.deepEqual(receipt.batchOutcome, result.batchOutcome)
    assert.deepEqual(receipt.runs[0].worktree.delivery, { status: 'retained_patch', applied: false })
    assert.deepEqual(receipt.runs[0].worktree.base, { kind: 'committed_head', parentDirty: true })
    const viz = parseSubagentVisualization({ args, result: receipt, callStatus: saved.status })
    assert.deepEqual(viz.members.map(member => member.status), result.batchOutcome.states)
  }
})

test('compact delivery receipts retain the stop reason and safely bound escaped member reports', async () => {
  const report = 'line "quoted"\n'.repeat(3000)
  const { result } = await runFixture([
    { status: 'completed', resultText: report },
    { status: 'interrupted', deniedByUser: true, resultText: 'Declined' },
  ])
  assert.equal(result.code, 'approval_denied')
  for (const maxChars of [500, 8000]) {
    const text = serializeToolResult(result, { maxChars })
    assert.ok(text.length <= maxChars)
    const receipt = JSON.parse(text)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.deniedByUser, true)
    assert.equal(receipt.code, 'approval_denied')
    assert.deepEqual(receipt.deliveryAcceptance, blocked('stage_incomplete'))
    assert.deepEqual(receipt.batchOutcome.states, ['completed', 'interrupted', 'skipped'])
    if (maxChars === 8000) assert.match(receipt.runs[0].result, /line "quoted"/u)
  }
})

test('the loop checkpoint restores pending acceptance separately from completed delegation', async () => {
  const { result } = await runFixture()
  const work = createTaskWork()
  work.observe({ name: 'Agent', args: request }, result, { executed: true, iteration: 0 })
  const summary = work.project().delegation
  assert.equal(summary.completed, 3)
  assert.deepEqual(summary.deliveryAcceptance, expectedPending)
  const restored = createTaskWork({ guards: JSON.parse(JSON.stringify(work.snapshot())) })
  assert.deepEqual(restored.project().delegation, summary)
  const old = createTaskWork({ guards: { taskProgress: { version: 1, delegation: result.batchOutcome } } })
  assert.equal(old.project().delegation.deliveryAcceptance, undefined)
})

test('failed isolated members preserve only the real worktree disposition', async () => {
  const raw = {
    isolated: true, repoRoot: 'PRIVATE_LOCAL_PATH', patch: 'PRIVATE_PATCH',
    base: { kind: 'committed_head', commit: 'PRIVATE_COMMIT', parentDirty: true },
    delivery: { status: 'retained_patch', applied: false, recoveryId: 'PRIVATE_RECOVERY_ID',
      patch: { path: 'PRIVATE_ARTIFACT_PATH' } },
  }
  configureSubagentBatchRunner(async ({ team }) => {
    const worktree = [
      raw,
      { ...raw, delivery: { status: 'unavailable', applied: false } },
      { ...raw, delivery: { status: 'retained_patch', applied: true } },
      raw,
    ][team.memberIndex]
    const error = Object.assign(new Error('Synthetic worker failure'), { worktree })
    throw team.memberIndex === 0
      ? Object.assign(new AggregateError([error], 'Persistence failed', { cause: error }), { code: 'SUBAGENT_TERMINAL_PERSISTENCE_FAILED' })
      : error
  })
  const result = await runSubagentBatch({
    userId: 'acceptance-fixture',
    request: { tasks: Array.from({ length: 4 }, (_, i) => ({
      subagent_type: 'general', prompt: 'Isolated fixture.', isolation: i === 3 ? 'inherit' : 'worktree',
    })) },
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.runs.map(run => run.status), ['failed', 'failed', 'failed', 'failed'])
  assert.deepEqual(result.runs.map(run => run.worktree), [
    { isolated: true, delivery: { status: 'retained_patch', applied: false } },
    { isolated: true, delivery: { status: 'unavailable', applied: false } },
    undefined, undefined,
  ])
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/u)
})
