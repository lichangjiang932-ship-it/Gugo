import test from 'node:test'
import assert from 'node:assert/strict'

import { configureSubagentBatchRunner, runSubagentBatch } from '../server/services/subagentBatchRuntime.js'
import { parseSubagentVisualization } from '../src/lib/subagentProgress.js'

const read = 'read_file'
const start = (id, path, name = read) => ({ type: 'tool_start', toolCallId: id, name, args: { path } })
const result = (id, ok, name = read) => ({ type: 'tool_result', toolCallId: id, name, ok })
const progressText = events => events.map(event => JSON.stringify(event)).join('\n')
const stepStatuses = member => member.steps.map(step => [step.toolCallId, step.status])
const viewSteps = (events, receipt) => parseSubagentVisualization({ liveOutput: progressText(events), result: receipt })
const tasks = [
  { subagent_type: 'explore', description: 'first', prompt: 'Read two documents.' },
  { subagent_type: 'explore', description: 'second', prompt: 'Read another document.' },
]

async function collectBatch(scenarios, options = {}) {
  const emissions = []
  configureSubagentBatchRunner(async ({ onProgress, team }) => {
    const index = team.memberIndex
    for (const event of scenarios[index] || []) onProgress(event)
    return { status: 'completed', id: 'fake-run-' + index, resultText: 'fixture' }
  })
  const receipt = await runSubagentBatch({
    userId: 'progress-fixture', request: { tasks: tasks.slice(0, scenarios.length) },
    onProgress: item => emissions.push(item),
    ...options,
  })
  return { emissions, receipt }
}

test('concurrent same-name outcomes use exact tool IDs and are scoped to a member', async () => {
  const first = [
    start('A', 'first.txt'), start('B', 'second.txt'),
    result('A', false), result('missing', false), result('B', undefined),
    result('B', true), result('A', true), start('A', 'duplicate.txt'),
    start('retry-A', 'first.txt'), result('retry-A', true),
  ]
  const { emissions, receipt } = await collectBatch([first, [start('A', 'third.txt'), result('A', true)]])
  const expected = [['A', 'error'], ['B', 'success'], ['retry-A', 'success']]
  assert.deepEqual(stepStatuses(receipt.runs[0]), expected)
  assert.deepEqual(stepStatuses(receipt.runs[1]), [['A', 'success']])
  const live = viewSteps(emissions)
  assert.deepEqual(stepStatuses(live.members[0]), expected)
  assert.deepEqual(stepStatuses(live.members[1]), [['A', 'success']])
  assert.equal(live.isParallel, true)
  assert.equal(receipt.parallel, true)
  const bDone = emissions.findIndex(event => event.kind === 'tool_result' && event.toolCallId === 'B')
  const beforeB = viewSteps(emissions.slice(0, bDone)).members[0]
  assert.deepEqual(stepStatuses(beforeB), [['A', 'error'], ['B', 'running']])
  assert.deepEqual(beforeB.activeTool, { name: read, target: 'second.txt' })
  assert.deepEqual(stepStatuses(viewSteps(emissions, receipt).members[0]), expected)
})

test('legacy results without IDs only settle one outstanding candidate', async () => {
  const { emissions, receipt } = await collectBatch([[
    start('modern', 'one.txt'), start('', 'legacy.txt'), result('', false),
    result('modern', true), result('step-2', false), result('', true),
  ]])
  const ambiguous = emissions.findIndex(event => event.kind === 'tool_result' && !event.toolCallId)
  const before = viewSteps(emissions.slice(0, ambiguous + 1)).members[0]
  assert.deepEqual(stepStatuses(before), [['modern', 'running'], ['', 'running']])
  const expected = [['modern', 'success'], ['', 'success']]
  assert.deepEqual(stepStatuses(receipt.runs[0]), expected)
  assert.deepEqual(stepStatuses(viewSteps(emissions).members[0]), expected)
})

test('bounded backend step collection never gives an identity-less result to the wrong visible step', async () => {
  const events = [
    start('visible', 'visible.txt'),
    ...Array.from({ length: 23 }, (_, i) => start('fill-' + i, 'grep.txt', 'grep_code')),
    start('hidden-after-cap', 'hidden.txt'), result('', false), result('fill-1', true, 'grep_code'),
  ]
  const { receipt } = await collectBatch([events])
  const steps = receipt.runs[0].steps
  assert.equal(steps.length, 24)
  assert.equal(steps[0].status, 'running')
  assert.equal(steps.find(step => step.toolCallId === 'fill-1').status, 'success')
})

test('serial mode is recorded in progress and in the final receipt without hiding members', async t => {
  const key = 'GUGO_SUBAGENT_ROLE_MODELS'
  const old = process.env[key]
  t.after(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  })
  process.env[key] = JSON.stringify({
    userId: 'progress-fixture', providerId: 'mock-provider', configRevision: 1,
    plan: 'mock-plan', general: 'mock-edit', explore: 'mock-review',
  })
  const { emissions, receipt } = await collectBatch([[], [], []], {
    request: { workflow: 'delivery_cycle', subagent_type: 'general', prompt: 'Run the fixture.' },
    resolveModelBinding: binding => binding,
  })
  assert.equal(receipt.parallel, false)
  assert.equal(receipt.runs.length, 3)
  assert.ok(emissions.length > 0)
  assert.ok(emissions.every(event => event.parallel === false))
  const live = viewSteps(emissions)
  assert.equal(live.isParallel, false)
  assert.equal(live.members.length, 3)
  const terminal = viewSteps(emissions.map(event => ({ ...event, parallel: true })), receipt)
  assert.equal(terminal.isParallel, false)
  assert.equal(terminal.completedCount, 3)
  const legacy = parseSubagentVisualization({ result: { runs: receipt.runs } })
  assert.equal(legacy.isParallel, true)
})
