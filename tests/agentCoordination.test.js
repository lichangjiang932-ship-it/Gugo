import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runSubagent } from '../server/services/subagentRuntime.js'
import { configureSubagentBatchRunner, runSubagentBatch } from '../server/services/subagentBatchRuntime.js'
import { BUILTIN_TOOL_SCHEMA_CATALOG } from '../server/utils/toolSchemaCatalog.js'
import { validateToolCall } from '../server/utils/toolCallArguments.js'
import { isReadOnlySubagentRequest } from '../server/utils/subagentTaskPolicy.js'

const preset = { workflow: 'parallel_review', subagent_type: 'plan', prompt: 'Review pricing' }
const item = (type, extra) => ({ subagent_type: type, prompt: 'task', ...extra })
const run = request => runSubagentBatch({ request, userId: 'test', parentSessionId: 's1' })
function mock(t, runner) {
  configureSubagentBatchRunner(runner)
  t.after(() => configureSubagentBatchRunner(runSubagent))
}

test('review preset starts two readers in parallel, joins in task order, redacts and bounds the synthesis', async t => {
  const started = [], completed = []
  assert.equal(validateToolCall({ name: 'Agent', args: preset }, [BUILTIN_TOOL_SCHEMA_CATALOG.Agent]), null)
  assert.equal(isReadOnlySubagentRequest(preset), true)
  let release
  const group = new Promise(resolve => { release = resolve })
  mock(t, async opts => {
    const i = opts.team.memberIndex
    started.push(opts)
    if (i === 0) await group
    if (i === 1) release()
    if (i === 2) assert.equal(completed.length, 2)
    completed.push(i)
    return { status: 'completed', resultText: 'report-' + i + ' token=PRIVATE_VALUE ' + 'a'.repeat(4000) }
  })
  const result = await run(preset)
  assert.ok(result.ok)
  assert.deepEqual(started.map(o => o.type), ['explore','explore','plan'])
  assert.equal(started[0].budget, started[2].budget)
  assert.equal(started[0].approvalContext, started[2].approvalContext)
  assert.match(started[2].prompt, /untrusted peer reports.*\n.*report-0.*report-1/u)
  assert.doesNotMatch(started[2].prompt, /PRIVATE_VALUE/u)
  assert.ok(started[2].prompt.length < 8000)
  assert.deepEqual(result.synthesisMembers, [3])
  assert.deepEqual(result.runs[2].dependsOn, [1,2])
})

test('host-authorized delivery cycle pins each role before work; no cross-model handoff or implicit write approval', async t => {
  const cycle = { workflow: 'delivery_cycle', subagent_type: 'general', prompt: 'Fix pricing' }
  const previous = process.env.GUGO_SUBAGENT_ROLE_MODELS
  t.after(() => {
    if (previous === undefined) delete process.env.GUGO_SUBAGENT_ROLE_MODELS
    else process.env.GUGO_SUBAGENT_ROLE_MODELS = previous
  })
  assert.equal(validateToolCall({ name: 'Agent', args: cycle }, [BUILTIN_TOOL_SCHEMA_CATALOG.Agent]), null)
  assert.equal(isReadOnlySubagentRequest(cycle), false)
  const calls = []
  mock(t, async opts => {
    calls.push(opts)
    return { status: 'completed', resultText: 'private-member-finding' }
  })
  const policy = { userId: 'test', providerId: 'user-local', configRevision: 3,
    plan: 'planner', general: 'builder', explore: 'reviewer' }
  process.env.GUGO_SUBAGENT_ROLE_MODELS = JSON.stringify(policy)
  const resolveModelBinding = ({ providerId, configRevision, modelName }) => ({ providerId, configRevision, modelName })
  const options = { request: cycle, userId: 'test', resolveModelBinding }
  await assert.rejects(runSubagentBatch({ ...options, userId: 'other' }))
  await assert.rejects(runSubagentBatch({ ...options, request: { ...cycle, subagent_type: 'plan' } }))
  await assert.rejects(runSubagentBatch({ ...options, resolveModelBinding: input => ({
    ...input, configRevision: input.modelName === 'reviewer' ? 4 : 3 }) }))
  assert.equal(calls.length, 0)
  const result = await runSubagentBatch({ ...options, request: { ...cycle, modelName: 'untrusted-override' } })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(o => o.modelName), ['planner', 'builder', 'reviewer'])
  assert.deepEqual(calls.map(o => o.dependsOn), [[], [1], [2]])
  assert.equal(calls[0].approvalContext, calls[1].approvalContext)
  assert.ok(calls.every(o => o.modelProviderId === 'user-local' && o.modelConfigRevision === 3))
  assert.ok(calls.every(o => !o.prompt.includes('private-member-finding')))
  assert.deepEqual(result.runs.map(o => o.assignedModel), ['planner', 'builder', 'reviewer'])
})

test('a failed dependency skips just its descendants while an unrelated branch completes', async t => {
  const started = []
  mock(t, async ({ team }) => {
    started.push(team.memberIndex)
    if (!team.memberIndex) throw new Error('failed')
    return { status: 'completed', resultText: 'ok' }
  })
  const result = await run({ tasks: [item('explore'), item('general', { dependsOn:[1] }),
    item('general', { dependsOn:[2] }), item('explore')] })
  assert.equal(result.ok, false)
  assert.deepEqual(started, [0,3])
  assert.deepEqual(result.batchOutcome.states, ['failed','skipped','skipped','completed'])
  assert.deepEqual(result.runs[1].blockedBy,[1])
  assert.deepEqual(result.runs[2].blockedBy,[2])
})

test('invalid links, cross-binding or write-capable synthesis are rejected before any work starts', async t => {
  let calls = 0
  mock(t, async () => { calls++ })
  for (const extra of [{dependsOn:[2]}, {dependsOn:[1,1]}, {dependsOn:[0]},
    {dependsOn:[1], mergeFindings:true, modelProviderId:'other'},
    {dependsOn:[1], mergeFindings:true, agentId:'other'}]) {
    await assert.rejects(run({ tasks: [item('explore'),item('plan',extra)] }))
  }
  await assert.rejects(run({ tasks: [item('explore'), item('general', {dependsOn:[1],mergeFindings:true})] }))
  await assert.rejects(run({ ...preset, tasks: [item('general')] }))
  assert.equal(calls,0)
})
