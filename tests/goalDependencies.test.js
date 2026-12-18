import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { closeDb, createUser, getDb } from '../server/db.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnEvent } from '../server/services/turnEventStore.js'
import { createTurnEvent } from '../shared/turnEvents.js'
import { createGoalPlan, approveGoalPlan, getGoalPlan, listGoalPlanEvents, rewriteGoalPlan, setGoalStepStatus } from '../server/services/goalPlanService.js'
import { buildGoalPlanPromptBlock } from '../server/services/goalPlanPrompt.js'
import { dispatchGoalTool } from '../server/utils/goalTools.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { goalStages } from '../shared/goalSchedule.js'
import { resolveGoalSteps } from '../bin/cli/goalCommand.js'

const userId = 'dependency-test'
createUser({ id: userId, email: 'goal-dependency@example.invalid' })
test.after(() => closeDb())
const steps = [
  { title: 'Wait for dataset' }, { title: 'Train report', dependsOn: [1] },
  { title: 'Prepare schema' }, { title: 'Validate columns', dependsOn: [3] },
  { title: 'Publish results', dependsOn: [2, 4] },
]
function fixture(sessionId, items = steps) {
  const context = { userId, sessionId }
  upsertSession({ ...context, id: sessionId, title: sessionId })
  const draft = createGoalPlan({ ...context, objective: 'Complete report', steps: items })
  const ids = draft.steps.map(step => step.id)
  const planId = draft.id
  const read = () => getGoalPlan({ userId, planId })
  const status = () => dispatchGoalTool('goal_plan_status', { plan_id: planId }, context)
  const set = (number, status, extra) => setGoalStepStatus({ userId, planId, stepId: ids[number - 1], status, ...extra })
  const approve = () => approveGoalPlan({ userId, planId, expectedVersion: 1 })
  const finish = number => {
    const turnId = sessionId + '-turn-' + number
    const toolCallId = 'call-' + number
    const emit = (type, payload, sequence) => appendTurnEvent({ userId, event: createTurnEvent({
      ...context, turnId, id: turnId + '-' + sequence, sequence, type, payload, createdAt: 4000 + sequence,
    }) })
    emit('turn.started', {}, 0)
    emit('tool.started', { name: 'run_project_check', toolCallId }, 1)
    emit('tool.completed', { name: 'run_project_check', toolCallId, result: { ok: true } }, 2)
    emit('turn.completed', { text: 'done' }, 3)
    return set(number, 'done', { evidence: { turnId, toolCallId } })
  }
  return { context, draft, planId, ids, read, status, approve, set, finish }
}

test('a blocked branch yields to independent work; verified parents unlock a join', () => {
  const f = fixture('branch')
  assert.equal(f.status().nextStepId, null)
  assert.deepEqual(f.status().readyStepIds, [])
  f.approve()
  const paused = dispatchGoalTool('goal_step_update', {
    plan_id: f.planId, step_id: f.ids[0], status: 'blocked', note: 'Waiting for sample data',
  }, f.context)
  assert.equal(paused.ok, true)
  assert.equal(paused.nextStepId, f.ids[2])
  assert.deepEqual(paused.readyStepIds, [f.ids[2]])
  assert.deepEqual(paused.waitingStepIds, [f.ids[1], f.ids[3], f.ids[4]])
  assert.equal(paused.step.blockedReason, 'Waiting for sample data')
  assert.deepEqual(paused.openSteps[4].waitingFor, [2, 4])
  assert.match(buildGoalPlanPromptBlock(f.read()), /Next actionable step: 3\. Prepare schema/u)
  const work = createTaskWork()
  work.observe({ name: 'goal_step_update' }, paused)
  assert.equal(createTaskWork({ guards: work.snapshot() }).project().next.stepId, f.ids[2])
  f.finish(3)
  assert.equal(f.status().nextStepId, f.ids[3])
  f.finish(4)
  const stuck = f.status()
  assert.equal(stuck.nextStepId, null)
  assert.equal(stuck.replanRequired, true)
  assert.deepEqual(stuck.openSteps.at(-1).waitingFor, [2])
  assert.match(buildGoalPlanPromptBlock(f.read()), /Remaining work is blocked/u)
  work.observe({ name: 'goal_plan_status' }, stuck)
  assert.equal(work.project().next.action, 'replan_blocked_goal')
  f.set(1, 'in_progress')
  assert.ok(!f.read().steps[0].blockedReason)
  f.finish(1)
  f.finish(2)
  assert.deepEqual(f.status().readyStepIds, [f.ids[4]])
  assert.equal(f.finish(5).status, 'completed')
})

test('unmet prerequisites cannot be started or proved, skipped as a shortcut, or invalidated under running dependents', () => {
  const f = fixture('guard')
  f.approve()
  let reads = 0
  const reject = { code: 'GOAL_PLAN_INVALID_TRANSITION' }
  assert.throws(() => f.set(2, 'in_progress'), reject)
  assert.throws(() => f.set(2, 'done', { evidence: { turnId: 'premature' }, loadEvidenceEvents: () => { reads++; return [] } }), reject)
  assert.throws(() => f.set(1, 'skipped'), reject)
  assert.equal(reads, 0)
  assert.equal(f.read().version, 2)
  assert.equal(listGoalPlanEvents({ userId, planId: f.planId }).length, 2)
  f.finish(1)
  f.set(2, 'in_progress')
  assert.throws(() => f.set(1, 'in_progress'), reject)
  f.finish(2)
  assert.throws(() => f.set(1, 'in_progress'), reject)
  assert.equal(f.read().steps[0].evidenceVerified, true)
  assert.throws(() => f.set(4, 'in_progress', { expectedVersion: 1 }), { code: 'GOAL_PLAN_VERSION_CONFLICT' })
})

test('cycle, duplicate, self and out-of-range dependencies are rejected atomically including CLI preflight', () => {
  const f = fixture('invalid')
  for (const links of [[1], [2, 2], [0], [3], ['2'], [1.5], null, '2', [2]]) {
    const bad = [{ title: 'First', dependsOn: links }, { title: 'Second', dependsOn: [1] }]
    assert.throws(() => rewriteGoalPlan({ userId, planId: f.planId, steps: bad }), { code: 'GOAL_PLAN_INVALID_INPUT' })
    assert.throws(() => resolveGoalSteps({ steps: JSON.stringify(bad) }), { code: 'GOAL_PLAN_INVALID_INPUT' })
    assert.equal(f.read().status, 'awaiting_approval')
    assert.equal(f.read().version, 1)
  }
  const revised = rewriteGoalPlan({ userId, planId: f.planId, steps: [{ title: 'Publish', dependsOn: [2] }, { title: 'Verify' }] })
  assert.equal(revised.status, 'awaiting_approval')
  assert.equal(f.read().status, 'superseded')
  assert.deepEqual(revised.steps[0].dependsOn, [2])
})

test('active work takes priority; otherwise prioritize the available step that unlocks more work', () => {
  const f = fixture('order', [{ title: 'Independent' }, { title: 'Foundation' },
    { title: 'First follow-up', dependsOn: [2] }, { title: 'Second follow-up', dependsOn: [2] }])
  f.approve()
  assert.equal(f.status().nextStepId, f.ids[1])
  f.set(1, 'in_progress')
  assert.equal(f.status().nextStepId, f.ids[0])
  assert.match(buildGoalPlanPromptBlock(f.read()), /Next actionable step: 1\. Independent/u)
})

test('dependency preview handles forward references and joins without changing source order', () => {
  assert.deepEqual(goalStages(steps), [[1, 3], [2, 4], [5]])
  assert.deepEqual(goalStages([{ dependsOn: [2, 3] }, {}, { dependsOn: [4] }, {}]), [[2, 4], [3], [1]])
  assert.deepEqual(goalStages([]), [])
})

test('the next step and its acceptance remain visible beyond the prompt display limit', () => {
  const plan = { id: 'long', revision: 1, status: 'approved', objective: 'Complete', steps:
    Array.from({ length: 48 }, (_, ordinal) => ({
      id: 's' + ordinal, ordinal, status: ordinal === 47 ? 'pending' : 'done', title: 'Stage ' + ordinal,
      evidenceVerified: ordinal !== 47, acceptance: ordinal === 47 ? ['confirm publication'] : [],
    })) }
  const block = buildGoalPlanPromptBlock(plan)
  assert.match(block, /Next actionable step: 48\. Stage 47/u)
  assert.match(block, /acceptance: confirm publication/u)
  assert.match(block, /16 more step/u)
})

test('corrupted stored dependencies never turn into independent steps or allow approval', () => {
  const f = fixture('corrupt')
  getDb().prepare('UPDATE goal_plan_steps SET depends_on_json=? WHERE id=?').run('[12]', f.ids[0])
  assert.throws(f.approve, { code: 'GOAL_PLAN_INVALID_INPUT' })
  assert.equal(f.status().ok, false)
  assert.equal(getDb().prepare('SELECT status FROM goal_plans WHERE id=?').get(f.planId).status, 'awaiting_approval')
})
