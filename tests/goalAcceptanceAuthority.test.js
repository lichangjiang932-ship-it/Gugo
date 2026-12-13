import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { closeDb } from '../server/db.js'
import { issueEmailCode, verifyEmailCode } from '../server/adapters/authAccount.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnEvent } from '../server/services/turnEventStore.js'
import { createTurnEvent } from '../shared/turnEvents.js'
import { createGoalPlan, getGoalPlan, setGoalStepStatus } from '../server/services/goalPlanService.js'
import { normalizeStepAcceptance, verifyStepEvidence } from '../server/services/goalPlanEvidence.js'
import { buildGoalPlanPromptBlock } from '../server/services/goalPlanPrompt.js'
import { dispatchGoalTool, findActiveGoalPlan } from '../server/utils/goalTools.js'
import { executeServerTool } from '../server/services/loop/heuristics/toolExecutor.js'
import { isSubstantiveToolCall } from '../server/utils/toolLoopGuard.js'
import { installToolFailureRecovery } from '../server/services/loop/executeToolCalls.js'

after(() => closeDb())
const issued = issueEmailCode({ email: 'goal-authority@example.invalid' })
const userId = verifyEmailCode({ email: issued.email, code: issued.devCode }).user.id
for (const id of ['authority-session', 'foreign-session', 'older-session']) {
  upsertSession({ id, userId, title: id })
}

function makePlan(sessionId, acceptance = []) {
  return createGoalPlan({ userId, sessionId, objective: 'Verified objective', requireApproval: false,
    steps: [{ title: 'Required step', acceptance }] })
}

function seedTerminal(turnId) {
  for (const [sequence, type] of ['turn.started', 'turn.completed'].entries()) {
    appendTurnEvent({ userId, event: createTurnEvent({ userId, sessionId: 'authority-session',
      turnId, id: `${turnId}-${sequence}`, sequence, type,
      payload: type === 'turn.completed' ? { text: 'Ready for human review' } : {} }) })
  }
}

test('model goal dispatch cannot manufacture a human confirmation', async () => {
  const plan = makePlan('authority-session', [{ kind: 'manual' }])
  seedTerminal('authority-manual-turn')
  const result = await executeServerTool({ name: 'goal_step_update', job: {
    userId, sessionId: 'authority-session', id: 'authority-manual-turn',
  }, args: { plan_id: plan.id, step_id: plan.steps[0].id, status: 'done',
    turn_id: 'authority-manual-turn', manual_confirm: true, confirmed_by: userId } })
  assert.equal(result.ok, false)
  assert.equal(getGoalPlan({ userId, planId: plan.id }).steps[0].status, 'pending')
  const human = setGoalStepStatus({ userId, planId: plan.id, stepId: plan.steps[0].id, status: 'done',
    evidence: { turnId: 'authority-manual-turn', manualConfirm: true, confirmedBy: userId } })
  assert.equal(human.steps[0].status, 'done', 'trusted human service entry stays available')
})

test('model plan writes require their current session and reject stale versions', () => {
  const foreign = makePlan('foreign-session')
  const rejected = dispatchGoalTool('goal_step_update', {
    plan_id: foreign.id, step_id: foreign.steps[0].id, status: 'blocked',
  }, { userId, sessionId: 'authority-session' })
  assert.equal(rejected.ok, false)
  assert.equal(getGoalPlan({ userId, planId: foreign.id }).steps[0].status, 'pending')
  const current = makePlan('authority-session')
  const stale = dispatchGoalTool('goal_step_update', {
    plan_id: current.id, step_id: current.steps[0].id, status: 'blocked', expected_version: current.version + 1,
  }, { userId, sessionId: 'authority-session' })
  assert.equal(stale.code, 'GOAL_PLAN_VERSION_CONFLICT')
})

test('session lookup does not lose an older plan behind another sessions recent plans', () => {
  const older = makePlan('older-session')
  for (let index = 0; index < 55; index += 1) makePlan('foreign-session')
  assert.equal(findActiveGoalPlan({ userId, sessionId: 'older-session' })?.id, older.id)
})

function checkEvidence(acceptance, { name = 'bash_exec', result = {}, args = {}, verification } = {}) {
  return verifyStepEvidence({ sessionId: 'authority-session', acceptance,
    evidence: { turnId: 'predicate-turn', ...(verification === undefined ? { toolCallId: 'predicate-tool' } : {}) },
    events: [
      { type: 'tool.started', turnId: 'predicate-turn', sessionId: 'authority-session',
        payload: { name, toolCallId: 'predicate-tool', args } },
      { type: 'tool.completed', turnId: 'predicate-turn', sessionId: 'authority-session',
        payload: { name, toolCallId: 'predicate-tool', args, result } },
      { type: 'turn.completed', turnId: 'predicate-turn', sessionId: 'authority-session',
        payload: { text: 'done', ...(verification === undefined ? {} : { taskVerification: verification }) } },
    ] })
}

test('patch contracts verify only final written bytes and preserve typed command receipts', () => {
  const sha256 = 'a'.repeat(64)
  const spec = { kind: 'file', path: 'new.js', sha256, contractReceipt: true }
  const changes = [{ op: 'update', path: 'old.js', movedTo: 'new.js', sha256 }]
  const verify = (result, path = spec.path) => checkEvidence([{ ...spec, path }], { name: 'apply_patch', result: { ok: true, changes, ...result } }).verified
  const writtenFileDigests = [{ path: '/project/new.js', displayPath: 'new.js', sha256 }]
  assert.equal(verify({ writtenFileDigests }), true)
  assert.equal(verify({ writtenFileDigests }, '/project/new.js'), true)
  assert.equal(verify({}), true)
  assert.equal(verify({ writtenFileDigests: [] }), false)
  assert.equal(verify({ writtenFileDigests }, 'old.js'), false)
  assert.equal(verify({ writtenFileDigests, dry_run: true }), false)
  const laterRemoval = [
    authorityTool('tool.completed', 'write', 'apply_patch', {}, { ok: true, writtenFileDigests }),
    authorityTool('tool.completed', 'delete', 'apply_patch', {}, { ok: true, writtenFileDigests: [],
      changedAbsolutePaths: ['/project/new.js'], changedPaths: ['new.js'], changes: [{ op: 'delete', path: 'new.js' }] }),
  ]
  assert.equal(commandVerdict(laterRemoval, 'write', [spec]).verified, false)
  const command = { kind: 'command', command: 'npm test', cwd: '/project', contractReceipt: true }
  assert.equal(normalizeStepAcceptance([command]).checks[0].contractReceipt, true)
})

test('command evidence needs the expected command, directory, and a final successful exit', () => {
  const acceptance = [{ kind: 'command', command: 'npm test', cwd: '/project' }]
  assert.equal(checkEvidence(acceptance, { args: { command: 'echo ok', cwd: '/project' }, result: { exitCode: 0 } }).verified, false)
  assert.equal(checkEvidence(acceptance, { args: { command: 'npm test' }, result: { exitCode: 0 } }).verified, false)
  assert.equal(checkEvidence(acceptance, { args: { command: 'npm test', cwd: '/project' }, result: { ok: true, pid: 123 } }).verified, false)
  assert.equal(checkEvidence(acceptance, { args: { command: 'npm test', cwd: '/project' }, result: { exitCode: 0 } }).verified, true)
})

const testCommandAcceptance = [{ kind: 'command', command: 'npm test', cwd: '/project' }]
const authorityTool = (type, toolCallId, name, args, result) => ({
  type, turnId: 'command-order-turn', sessionId: 'authority-session', payload: { toolCallId, name, args, result },
})
const testAttempt = (id, exitCode, cwd = '/project') => [
  authorityTool('tool.started', id, 'bash_exec', { command: 'npm test', cwd }),
  authorityTool('tool.completed', id, 'bash_exec', {}, { exitCode, executionCwd: cwd }),
]
const editReceipt = (id, file, result = {}) => authorityTool('tool.completed', id, 'edit_file', { path: file },
  { ok: true, changed: true, changedPaths: [file], ...result })
const commandVerdict = (events, toolCallId, acceptance = testCommandAcceptance) => verifyStepEvidence({
  sessionId: 'authority-session', acceptance, evidence: { turnId: 'command-order-turn', toolCallId }, events,
})

test('exact command acceptance does not reuse an older pass after a matching failure or unresolved newer start', () => {
  const oldPass = testAttempt('before', 0)
  const scopeOther = testAttempt('elsewhere', 1, '/project-other')
  assert.equal(commandVerdict([...oldPass, ...scopeOther], 'before').verified, true)
  assert.equal(commandVerdict([...oldPass, ...testAttempt('failed', 1)], 'before').verified, false)
  const failed = testAttempt('failed', 1)
  const retry = testAttempt('retry', 0)
  assert.equal(commandVerdict([...oldPass, ...failed, ...retry], 'retry').verified, true)
  assert.equal(commandVerdict([...oldPass, ...failed, ...retry], 'before').code, 'GOAL_EVIDENCE_TOOL_CALL_IRRELEVANT')
  const onlyStarted = authorityTool('tool.started', 'working', 'bash_exec', { command: 'npm test', cwd: '/project' })
  assert.equal(commandVerdict([...oldPass, onlyStarted], 'before').verified, false)
  assert.equal(commandVerdict([...oldPass, { ...onlyStarted, type: 'tool.call' }], 'before').verified, true)
  assert.equal(commandVerdict([...oldPass, onlyStarted,
    authorityTool('tool.completed', 'working', 'bash_exec', {}, { exitCode: 0, executionCwd: '' })], 'before').verified, false)
  assert.equal(commandVerdict([...oldPass, onlyStarted,
    authorityTool('tool.completed', 'working', 'bash_exec', {}, { exitCode: 0, timedOut: true, executionCwd: '/project' })], 'before').verified, false)
  const [startOld, endOld] = oldPass
  assert.equal(commandVerdict([startOld, failed[0], failed[1], endOld], 'before').verified, false,
    'late completion of the earlier attempt must not outrank a newer attempt')
})

test('exact command acceptance needs a fresh result after observed edits in its working directory', () => {
  const oldPass = testAttempt('before', 0)
  const updated = editReceipt('write', '/project/src/main.mjs')
  assert.equal(commandVerdict([...oldPass, updated], 'before').verified, false)
  assert.equal(commandVerdict([oldPass[0], updated, oldPass[1]], 'before').verified, false)
  assert.equal(commandVerdict([...oldPass, updated, ...testAttempt('after', 0)], 'after').verified, true)
  assert.equal(commandVerdict([...oldPass, editReceipt('elsewhere', '/project-other/src/main.mjs')], 'before').verified, true)
  assert.equal(commandVerdict([...oldPass, editReceipt('noop', '/project/src/main.mjs', { changed: false, changedPaths: [] })], 'before').verified, true)
  const legacyOutput = authorityTool('tool.completed', 'legacy', 'write_file', {},
    { ok: true, path: '/project/report.md', sha256: 'a'.repeat(64) })
  assert.equal(commandVerdict([...oldPass, legacyOutput], 'before').verified, true)
  assert.equal(commandVerdict([...oldPass, authorityTool('tool.completed', 'shell-edit', 'bash_exec', {},
    { exitCode: 0, executionCwd: '/project', changedPaths: ['/project/src/main.mjs'] })], 'before').verified, false)
})

test('a command that was skipped without starting does not replace the last executed check', () => {
  const oldPass = testAttempt('before', 0)
  const args = { command: 'npm test', cwd: '/project' }
  const proposed = authorityTool('tool.call', 'skipped', 'bash_exec', args)
  const skipped = authorityTool('tool.completed', 'skipped', 'bash_exec', args,
    { ok: false, code: 'tool_execution_skipped', executed: false })
  assert.equal(commandVerdict([...oldPass, proposed, skipped], 'before').verified, true)
  const started = { ...proposed, type: 'tool.started' }
  assert.equal(commandVerdict([...oldPass, started, skipped], 'before').verified, false)
})

test('native edit deltas, absolute targets and filesystem roots bind command freshness', () => {
  const oldPass = testAttempt('before', 0)
  const legacyEdit = authorityTool('tool.completed', 'delta', 'edit_file', {}, {
    ok: true, path: 'src/main.mjs', replacedCount: 1, deltaBytes: 0,
    changes: [{ path: 'src/main.mjs', additions: 1, deletions: 1 }],
  })
  assert.equal(commandVerdict([...oldPass, legacyEdit], 'before').verified, false)
  const resolvedSibling = editReceipt('sibling', 'packages/other/src/main.mjs',
    { changedAbsolutePaths: ['/project-other/src/main.mjs'] })
  assert.equal(commandVerdict([...oldPass, resolvedSibling], 'before').verified, true)
  const resolvedHere = editReceipt('current', 'src/main.mjs', { changedAbsolutePaths: ['/project/src/main.mjs'] })
  assert.equal(commandVerdict([...oldPass, resolvedHere], 'before').verified, false)
  const shellSibling = authorityTool('tool.completed', 'shell-sibling', 'bash_exec', {}, {
    exitCode: 0, executionCwd: '/project-other', changedPaths: ['src/main.mjs'],
    verifiedOutputs: [{ path: 'src/main.mjs', absolutePath: '/project-other/src/main.mjs' }],
  })
  assert.equal(commandVerdict([...oldPass, shellSibling], 'before').verified, true)
  for (const [cwd, target] of [['/', '/src/main.mjs'], ['C:/', 'c:\\src\\main.mjs'], ['//SERVER/share/', '\\\\server\\share\\src\\main.mjs']]) {
    const rootAccept = [{ kind: 'command', command: 'npm test', cwd }]
    const rootPass = testAttempt('root', 0, cwd)
    assert.equal(commandVerdict(rootPass, 'root', rootAccept).verified, true)
    assert.equal(commandVerdict([...rootPass, editReceipt('root-change', target)], 'root', rootAccept).verified, false)
  }
})

test('file evidence binds path and digest to the same actual output', () => {
  const expected = 'a'.repeat(64)
  const acceptance = [{ kind: 'file', path: '/project/report.md', sha256: expected }]
  assert.equal(checkEvidence(acceptance, { name: 'write_file', result: { ok: true, verifiedOutputs: [
    { path: '/project/report.md', sha256: 'b'.repeat(64) }, { path: '/project/other.md', sha256: expected },
  ] } }).verified, false)
  assert.equal(checkEvidence(acceptance, { name: 'read_file', result: { ok: true, path: '/project/report.md', sha256: expected } }).verified, false)
  assert.equal(checkEvidence(acceptance, { name: 'write_file', result: { ok: true, path: '/project/report.md', sha256: expected } }).verified, true)
})

test('empty or failed task verification does not satisfy verification acceptance', () => {
  const acceptance = [{ kind: 'verification' }]
  assert.equal(checkEvidence(acceptance, { verification: {} }).verified, false)
  assert.equal(checkEvidence(acceptance, { verification: { ok: true, checks: [{ status: 'failed' }] } }).verified, false)
  assert.equal(checkEvidence(acceptance, { verification: { ok: true, checks: [{ status: 'passed' }] } }).verified, true)
})

test('unknown typed acceptance is rejected instead of weakening to any successful tool', () => {
  assert.throws(() => normalizeStepAcceptance([{ kind: 'commnad', command: 'npm test' }]))
  assert.throws(() => normalizeStepAcceptance([{ kind: 'file' }]))
})

test('typed acceptance stays legible and blocked work requests a decision', () => {
  const text = buildGoalPlanPromptBlock({ id: 'plan', objective: 'Fix tests', status: 'approved', revision: 1,
    steps: [{ id: 'step', ordinal: 0, title: 'Tests', status: 'blocked',
      acceptance: [{ kind: 'command', command: 'npm test', cwd: '/project' }] }] })
  assert.ok(!text.includes('[object Object]'))
  assert.match(text, /npm test/)
  assert.ok(!text.includes('Next actionable step: 0. Tests'))
  assert.match(text, /blocked|replan/i)
})

test('goal bookkeeping cannot certify work or reset a real failure sequence', () => {
  assert.equal(checkEvidence([{ kind: 'tool' }], { name: 'goal_plan_status', result: { ok: true } }).verified, false)
  const restore = () => ({ tool: null, count: 0, reflected: false, attempts: [] })
  const state = { d: {
    FAILURE_RECOVERY_MARKER: '[recovery]', FAILURE_RECOVERY_THRESHOLD: 2,
    isCommandExecutionTool: () => true, isSubstantiveToolCall,
    isSuccessfulToolResult: (result) => result.ok === true,
    restoreFailureRecovery: restore, shouldReflectOnFailure: (result) => result.ok === false,
    toolNameFromSpec: () => '',
  }, failureRecovery: restore(), activeToolSpecs: [], convo: [] }
  const iteration = {}
  installToolFailureRecovery(state, iteration)
  iteration.observeFailureRecovery({ name: 'bash_exec' }, { ok: false, code: 'CHECK_FAILED' })
  iteration.observeFailureRecovery({ name: 'goal_plan_status' }, { ok: true })
  assert.equal(state.failureRecovery.count, 1)
  iteration.observeFailureRecovery({ name: 'bash_exec' }, { ok: false, code: 'CHECK_FAILED' })
  assert.equal(state.failureRecovery.count, 2)
  assert.equal(state.pendingFailureRecoveryPrompt, true)
})

test('an unknown step id names the plan steps that do exist', () => {
  const plan = createGoalPlan({ userId, sessionId: 'authority-session', objective: 'Name the steps',
    requireApproval: false, steps: [{ title: 'First step' }, { title: 'Second step' }] })
  let error = null
  try {
    setGoalStepStatus({ userId, planId: plan.id, stepId: 'hand-authored-id', status: 'in_progress' })
  } catch (thrown) {
    error = thrown
  }
  assert.equal(error?.code, 'GOAL_PLAN_STEP_NOT_FOUND')
  // The service assigns step ids, so a caller that supplied its own needs the
  // real ones to recover instead of a bare "not found".
  assert.match(error.message, /hand-authored-id/u)
  for (const step of plan.steps) {
    assert.ok(error.message.includes(step.id), `the error must list ${step.id}`)
    assert.ok(error.message.includes(step.title), `the error must name ${step.title}`)
  }
})

test('a missing step id is reported as not supplied, not as an empty match', () => {
  const plan = createGoalPlan({ userId, sessionId: 'authority-session', objective: 'Missing step id',
    requireApproval: false, steps: [{ title: 'Only step' }] })
  assert.throws(
    () => setGoalStepStatus({ userId, planId: plan.id, stepId: '', status: 'in_progress' }),
    (error) => error?.code === 'GOAL_PLAN_STEP_NOT_FOUND' && /none supplied/u.test(error.message),
  )
})
