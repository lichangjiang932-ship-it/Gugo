import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runToolLoop } from '../server/services/loop/index.js'
import { executeServerTool } from '../server/services/loop/heuristics/toolExecutor.js'
import { BUILTIN_TOOL_SCHEMA_CATALOG } from '../server/utils/toolSchemaCatalog.js'
import { runSubagent } from '../server/services/subagentRuntime.js'
import { configureSubagentBatchRunner, runSubagentBatch } from '../server/services/subagentBatchRuntime.js'
import { toolStopBoundary } from '../server/services/loop/runtimeToolStop.js'
import { normalizeToolResult } from '../server/utils/toolCallErrors.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { applyRollingToolResultBudget, compactToolResultContent } from '../server/services/contextCompactionMetrics.js'
import { callModelWithContextRecovery } from '../server/services/contextCompactionRuntime.js'
import { structuredMechanicalSummary } from '../server/services/compactionStateSummary.js'
import { parseSubagentVisualization } from '../src/lib/subagentProgress.js'

const done = { id: 'reader', status: 'completed', resultText: 'PRIVATE_TEXT' }
const blocked = Object.assign(new Error('PRIVATE_ERROR'), {
  requiresUserVerification: true, recoveryKind: 'side_effect_outcome_unknown',
  code: 'SUBAGENT_SIDE_EFFECT_NEEDS_VERIFICATION', unsafeToReplay: true,
  runId: 'blocked-child', toolCallId: 'write-1',
})
const args = { tasks: ['explore', 'general', 'general'].map((type, index) =>
  ({ subagent_type: type, prompt: 'PRIVATE_PROMPT', description: 'part ' + index })) }

async function batch(t, execute, signal) {
  const events = []
  configureSubagentBatchRunner(execute)
  t.after(() => configureSubagentBatchRunner(runSubagent))
  const result = await runSubagentBatch({ userId: 'continuity-test', request: args, signal,
    onProgress: event => events.push(event) })
  return { events, result: normalizeToolResult(result) }
}

test('a partial batch preserves useful results but is neither successful nor automatically replayable', async t => {
  const { result } = await batch(t, async ({ team }) => {
    if (team.memberIndex === 1) throw new Error('example failure')
    return team.memberIndex === 0 ? done : { status: 'paused', resultText: 'Need input' }
  })
  assert.equal(result.ok, false)
  assert.equal(result.retryable, false)
  assert.equal(result.code, 'subagent_batch_incomplete')
  assert.equal(result.runs[0].result, 'PRIVATE_TEXT')
  assert.deepEqual(result.batchOutcome.states, ['completed', 'failed', 'paused'])
  assert.equal(result.batchOutcome.completed, 1)
  assert.equal(toolStopBoundary(result), null)
})

test('a child needing manual verification stops queued shared writers and crosses the parent stop boundary', async t => {
  const started = []
  const { events, result } = await batch(t, async ({ team }) => {
    started.push(team.memberIndex)
    if (team.memberIndex === 1) throw blocked
    return done
  })
  assert.deepEqual(started, [0, 1])
  assert.equal(result.requiresUserVerification, true)
  assert.equal(result.ok, false)
  assert.equal(result.retryable, false)
  assert.equal(result.runs[1].toolCallId, 'write-1')
  assert.equal(result.runs[1].id, 'blocked-child')
  assert.equal(result.runs[2].status, 'skipped')
  assert.equal(toolStopBoundary(result, 'group')?.kind, 'unknown')
  assert.equal(events.some(event => event.kind === 'member_start' && event.index === 2), false)
  const terminal = events.filter(event => event.kind === 'member_done').sort((a, b) => a.index - b.index)
  assert.deepEqual(terminal.map(event => event.status), result.runs.map(run => run.status))
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ERROR/)
})

test('Agent dispatcher stops the parent before the next call and retains the stop across restart', async t => {
  let modelCalls = 0
  const started = [], calls = [], checkpoints = []
  configureSubagentBatchRunner(async ({ team }) => {
    started.push(team.memberIndex)
    if (team.memberIndex === 1) throw blocked
    return done
  })
  t.after(() => configureSubagentBatchRunner(runSubagent))
  const run = restored => runToolLoop({
    job: { id: 'delegation', userId: 'delegation-test', origin: 'chat', prompt: 'Delegate the review.' },
    step: { id: 'review-group', kind: 'chat' }, messages: [{ role: 'user', content: 'Delegate the review.' }],
    toolSpecs: [BUILTIN_TOOL_SCHEMA_CATALOG.Agent], maxIters: 3, enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'approved' }),
    runModel: async () => {
      if (modelCalls++) return { content: 'Should not be needed', toolCalls: [] }
      return { content: '', toolCalls: [args, { subagent_type: 'general', prompt: 'do not dispatch' }].map((request, index) => ({
        id: 'group-' + index, type: 'function', function: { name: 'Agent', arguments: JSON.stringify(request) },
      })) }
    },
    loadCheckpoint: async () => restored,
    saveCheckpoint: async state => { checkpoints.push(structuredClone(state?.state || state)) },
    executeTool: async context => {
      calls.push(context.name)
      return executeServerTool(context)
    },
  })
  const unknown = error => error?.code === 'SIDE_EFFECT_OUTCOME_UNKNOWN' && error.requiresUserVerification === true
  await assert.rejects(run(null), unknown)
  const snapshot = checkpoints.at(-1)
  assert.ok(snapshot.toolCalls.some(call => call.checkpointResult?.requiresUserVerification))
  await assert.rejects(run({ state: snapshot }), unknown)
  assert.equal(modelCalls, 1)
  assert.deepEqual(calls, ['Agent'])
  assert.deepEqual(started, [0, 1])
})

test('unknown outcome survives a child terminal persistence error; no writer restarts', async t => {
  const error = new AggregateError([blocked, new Error('disk')], 'persist failed', { cause: blocked })
  error.code = 'SUBAGENT_TERMINAL_PERSISTENCE_FAILED'
  const { result } = await batch(t, async ({ team }) => {
    if (team.memberIndex === 1) throw error
    return done
  })
  assert.equal(result.requiresUserVerification, true)
  assert.equal(result.runs[2].status, 'skipped')
})

test('abort does not start queued writes, and the parent cannot mistake the surviving reader for a successful batch', async t => {
  const controller = new AbortController()
  const started = []
  const { result } = await batch(t, async ({ team }) => {
    started.push(team.memberIndex)
    if (team.memberIndex === 1) {
      controller.abort()
      throw Object.assign(new Error('stop'), { name: 'AbortError' })
    }
    return done
  }, controller.signal)
  assert.deepEqual(started, [0, 1])
  assert.deepEqual(result.runs.map(run => run.status), ['completed', 'interrupted', 'skipped'])
  assert.equal(toolStopBoundary(result)?.kind, 'cancelled')
})

test('live, partial and incomplete agent receipts never promote missing or interrupted members to successful', () => {
  const viz = parseSubagentVisualization({ args, callStatus: 'success', result: {
    runs: [{ ok: true }, { status: 'needs_verification', ok: false }],
  } })
  assert.equal(viz.completedCount, 1)
  assert.deepEqual(viz.members.map(item => item.status), ['completed', 'needs_verification', 'unknown'])
  const live = parseSubagentVisualization({ args, liveOutput: [
    { kind: 'member_done', index: 0, status: 'failed' }, { kind: 'member_done', index: 1, status: 'interrupted' },
    { kind: 'member_done', index: 2, status: 'paused' },
  ].map(event => JSON.stringify(event)).join('\n') })
  assert.equal(live.completedCount, 0)
  assert.deepEqual(live.members.map(item => item.status), ['failed', 'interrupted', 'paused'])
})

test('delegation outcome survives rolling compression, full compaction and checkpoint restoration without raw transcripts', async t => {
  const { result } = await batch(t, async ({ team }) => team.memberIndex === 0 ? done : { status: 'paused' })
  const work = createTaskWork()
  work.observe({ id: 'team-1', name: 'Agent', args }, result)
  const saved = JSON.parse(JSON.stringify(work.snapshot()))
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_/u)
  const restored = createTaskWork({ guards: saved })
  const projection = restored.project({ count: 1 })
  assert.deepEqual(projection.delegation.states, ['completed', 'paused', 'paused'])
  const compressed = JSON.parse(compactToolResultContent(JSON.stringify(result)))
  assert.deepEqual(compressed.batchOutcome, projection.delegation)
  assert.doesNotMatch(JSON.stringify(compressed), /PRIVATE_/)
  const rolling = applyRollingToolResultBudget([
    { role: 'tool', name: 'Agent', tool_call_id: 'x', content: JSON.stringify({ ...result, padding: 'abc'.repeat(1000) }) },
    { role: 'tool', name: 'read_file', tool_call_id: 'y', content: '{"ok":true}' },
  ], { maxTokens: 1 })
  assert.deepEqual(JSON.parse(rolling.messages[0].content).batchOutcome, projection.delegation)
  const activeState = { work: projection }
  assert.match(structuredMechanicalSummary([], activeState), /delegation.*paused/u)
  const output = await callModelWithContextRecovery({
    messages: [{ role: 'user', content: 'Check results' }], contextWindow: 8192, activeState,
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    callModel: async request => {
      assert.match(request.messages.find(item => item.role === 'system')?.content, /delegation.*paused/u)
      return { content: 'done', toolCalls: [] }
    },
  })
  assert.doesNotMatch(JSON.stringify(output.messages), /delegation/u)
  restored.steer()
  assert.equal(restored.project().delegation, undefined)
})
