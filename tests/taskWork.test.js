import assert from 'node:assert/strict'
import test from 'node:test'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { callModelWithContextRecovery } from '../server/services/contextCompactionRuntime.js'
import { validateToolCallChain } from '../server/services/compactionService.js'

const current = { content: 'Finish the remaining target', status: 'in_progress' }
const tool = { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }

test('checkpoints preserve bounded work, isolate steering, and invalidate superseded observations', () => {
  const work = createTaskWork()
  work.observe({ name: 'manage_todos' }, { ok: true, todos: [current] })
  for (let i = 0; i < 30; i++) work.observe({ name: 'read_file' }, {
    ok: true, path: `src/${i}.js`, content: 'NEVER_PERSIST_RAW_SOURCE', version_ref: 'NEVER_REUSE_VERSION',
  })
  work.observe({ name: 'find_symbol', args: { name: 'invoice', include_references: true } }, {
    ok: true, total: 1, impact: { callers: [{ file: 'src/app.js', line: 4 }], tests: ['test/invoice.test.js'],
      dependentTests: [{ file: 'test/checkout.test.js', via: 'src/app.js', depth: 1 }] },
  })
  const saved = work.snapshot()
  assert.ok(saved.taskProgress.reads.length <= 12)
  assert.doesNotMatch(JSON.stringify(saved), /NEVER_/u)
  const restored = createTaskWork({ guards: saved })
  saved.taskProgress.todos[0].content = 'changed outside controller'
  const plan = restored.project({ missing: ['src/17.js', 'src/29.js'], count: 32 })
  assert.deepEqual(plan.next, { action: 'address_read_target', path: 'src/29.js' })
  assert.deepEqual(plan.impact.tests, ['test/invoice.test.js'])
  assert.deepEqual(plan.impact.dependentTests, ['test/checkout.test.js'])
  assert.deepEqual(plan.todos, [current])
  restored.mutation(['src/29.js'])
  assert.equal(restored.project({ missing: ['src/29.js'] }).next.action, 'inspect_target')
  assert.equal(restored.project().impact, null)
  assert.equal(restored.project().next.action, 'continue_checklist')
  restored.steer()
  assert.equal(restored.project().next, null)
  assert.deepEqual(restored.project().recentReads, [])
})

test('a failure reference to an unrelated file cannot become an automatic read; repeated searches change strategy', () => {
  const work = createTaskWork()
  const search = { name: 'find_symbol', args: { name: 'store' } }
  for (let i = 0; i < 3; i++) work.observe(search, { ok: true, total: 0 })
  assert.equal(work.project().next.action, 'change_search_strategy')
  work.mutation(['src/actual.js'])
  assert.equal(work.project().next, null)
  work.verify({ name: 'run_project_check', args: { check: 'test' } }, {
    ok: false, exitCode: 1, stderr: 'AssertionError: incorrect result at other/private.js:15:1',
  }, { mutationObserved: true, batchId: 'first' })
  assert.equal(work.inspection(), null)
  const saved = work.snapshot()
  saved.taskVerificationRepair.pending[0].locations.length = 0
  assert.equal(work.project().next.locations[0].line, 15)
  assert.equal(work.verificationStop().code, 'TASK_VERIFICATION_REPAIR_PENDING')
})

test('a timeout supersedes the displayed pass and counts each unresolved check once across restart', () => {
  const work = createTaskWork()
  work.mutation(['src/checkout.js'])
  const testCall = { name: 'run_project_check', args: { check: 'test' } }
  const lintCall = { name: 'run_project_check', args: { check: 'lint' } }
  const success = { ok: true, exitCode: 0 }
  const timeout = { ok: false, timedOut: true, code: 'COMMAND_TIMEOUT' }
  work.verify(testCall, success)
  work.verify(lintCall, success)
  work.verify(testCall, timeout)
  const resumed = createTaskWork({ guards: work.snapshot() })
  assert.deepEqual(resumed.progressFields(), { nextAction: 'restore_check_environment', pendingChecks: 1 })
  assert.deepEqual(resumed.project().checksPassed.map(check => check.kind), ['lint'])
  resumed.verify(testCall, { ok: false, exitCode: 1, stderr: 'AssertionError: wrong amount' })
  resumed.verify(testCall, timeout)
  assert.equal(resumed.project().pendingChecks, 1)
  resumed.verify(lintCall, timeout)
  assert.equal(resumed.progressFields().pendingChecks, 2)
  assert.deepEqual(resumed.project().checksPassed, [])
  resumed.verify(testCall, success)
  assert.equal(resumed.project().pendingChecks, 1)
  resumed.verify(lintCall, success)
  assert.deepEqual(resumed.progressFields(), {})
  assert.equal(resumed.project().checksPassed.length, 2)
})

test('a targeted test of a known caller can fail the changed definition, even after a restart', () => {
  const workspaceRoot = '/project'
  const work = createTaskWork({ workspaceRoot })
  work.observe({ name: 'find_symbol', args: { name: 'cents', include_references: true } }, {
    ok: true, searched_path: '.', symbols: [{ file: 'src/amount.mjs', line: 1 }],
    impact: { dependentTests: [{ file: 'tests/price.test.mjs', via: 'src/price.mjs', depth: 1 }] },
  })
  work.mutation(['src/amount.mjs'])
  const resumed = createTaskWork({ workspaceRoot, guards: work.snapshot() })
  const check = name => ({ name: 'bash_exec', args: { command: `node --test --test-reporter=tap tests/${name}.test.mjs`, cwd: workspaceRoot } })
  const failure = { ok: false, exitCode: 1, stdout: 'not ok 1 - wrong amount' }
  const pass = { ok: true, exitCode: 0 }
  resumed.verify(check('unrelated'), failure, { batchId: 'other' })
  assert.equal(resumed.pending(), false)
  resumed.verify(check('price'), failure, { batchId: 'first' })
  assert.deepEqual(resumed.progressFields(), { pendingChecks: 1, nextAction: 'diagnose_failure' })
  resumed.mutation(['src/unrelated.mjs'])
  assert.equal(resumed.project().next.action, 'diagnose_failure')
  resumed.mutation(['src/amount.mjs'])
  assert.equal(resumed.project().next.action, 'rerun_check')
  resumed.verify(check('unrelated'), pass)
  assert.equal(resumed.pending(), true)
  resumed.verify(check('price'), pass)
  assert.equal(resumed.pending(), false)
  const afterPass = createTaskWork({ workspaceRoot, guards: resumed.snapshot() })
  afterPass.mutation(['src/amount.mjs'])
  assert.equal(afterPass.project().next.action, 'rerun_check')
  assert.equal(afterPass.project().pendingChecks, 1)
})

test('TAP case numbering can change while the actual assertion value identifies a new symptom', () => {
  const work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/price.js'])
  const fail = (ordinal, actual) => work.verify({ name: 'run_project_check', args: { check: 'test' } }, {
    ok: false, exitCode: 1, stdout: [
      `not ok ${ordinal} - total`, '  error: |-', '    Expected values to be strictly equal:',
      `    ${actual} !== 1`, "  code: 'ERR_ASSERTION'", '  expected: 1', `  actual: ${actual}`,
    ].join('\n'),
  }, { batchId: String(ordinal) })
  fail(1, 2)
  fail(2, 2)
  assert.equal(work.project().next.action, 'change_hypothesis')
  fail(3, 4)
  assert.equal(work.project().next.action, 'diagnose_failure')
  assert.equal(work.project().next.failures, 3)
})

test('an approved goal advances to the next actionable step and preserves blocked steps across restore', () => {
  const work = createTaskWork()
  work.observe({ name: 'goal_step_update' }, { ok: true, plan: { id: 'p', revision: 2, status: 'approved' },
    nextStepId: 'third', openSteps: [
      { id: 'second', title: 'Wait for fixture', status: 'blocked' },
      { id: 'third', title: 'Run the independent check', status: 'pending' },
    ] })
  const restored = createTaskWork({ guards: work.snapshot() })
  assert.equal(restored.project().next.stepId, 'third')
  assert.deepEqual(restored.project().blockedSteps, ['second'])
  restored.observe({ name: 'goal_step_update' }, { ok: true, plan: { id: 'p', revision: 2, status: 'approved' },
    nextStepId: null, openSteps: [{ id: 'second', title: 'Wait for fixture', status: 'blocked' }] })
  assert.equal(restored.project().next.action, 'replan_blocked_goal')
  restored.observe({ name: 'goal_step_update' }, { ok: true, completed: true, openSteps: [] })
  assert.equal(restored.project().next, null)
})

test('the current next step survives forced compaction, stays out of canonical history, and respects tiny windows', async () => {
  const work = createTaskWork()
  work.observe({ name: 'manage_todos' }, { ok: true, todos: [current] })
  const activeState = { work: work.project({ changed: ['src/chosen.js'], count: 29 }), todos: work.todos() }
  const messages = [{ role: 'user', content: 'Finish the requested change.' }]
  for (let i = 0; i < 24; i++) {
    const id = `r-${i}`
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }] })
    messages.push({ role: 'tool', name: 'read_file', tool_call_id: id, content: JSON.stringify({ ok: true, content: 'value '.repeat(500) }) })
  }
  const sent = []
  const invoke = async request => {
    sent.push(request.messages)
    return { content: 'done', toolCalls: [] }
  }
  const options = { activeState, tools: [tool], semanticSummary: false, callModel: invoke }
  const result = await callModelWithContextRecovery({ ...options, messages, contextWindow: 8192 })
  assert.equal(result.recovery.compacted, true)
  assert.equal(validateToolCallChain(sent[0]).ok, true)
  const brief = message => message.role === 'system' && message.content.startsWith('Current turn progress.')
  assert.equal(sent[0].filter(brief).length, 1)
  assert.match(sent[0].find(brief).content, /continue_checklist.*Finish the remaining target/u)
  assert.equal(result.messages.some(brief), false)
  await callModelWithContextRecovery({ ...options, contextWindow: 512, messages: messages.slice(0, 1) })
  assert.equal(sent.at(-1).some(brief), false)
})

test('external directory find_symbol links normalize leading ./ and attribute indirect test failures', () => {
  const externalRoot = process.platform === 'win32' ? 'D:\\ext-proj' : '/ext-proj'
  const work = createTaskWork({ workspaceRoot: externalRoot })
  work.observe({ name: 'find_symbol', args: { name: 'calc', path: externalRoot, include_references: true } }, {
    ok: true,
    searched_path: externalRoot,
    total: 1,
    symbols: [{ file: '.\\src\\amount.mjs', line: 1 }],
    impact: {
      callers: [],
      tests: [],
      dependentTests: [{ file: './tests/price.test.mjs', via: './src/price.mjs', depth: 1 }],
      truncated: false,
    },
  })
  work.mutation([`${externalRoot}/src/amount.mjs`])
  const outcome = work.verify(
    { name: 'bash_exec', args: { command: 'node --test tests/price.test.mjs', cwd: externalRoot } },
    { ok: false, exitCode: 1, stderr: 'not ok 1 - price mismatch\n  at tests/price.test.mjs:8:1' },
    { mutationObserved: true },
  )
  assert.equal(outcome.failed, true)
  assert.equal(work.pending(), true)
  assert.equal(work.project().next?.action, 'diagnose_failure')
})

test('distinct list_imports files and filtered searches do not falsely trigger change_search_strategy', () => {
  const work = createTaskWork()
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) {
    work.observe({ name: 'list_imports', args: { file } }, { ok: true, total: 2 })
  }
  assert.equal(work.project().next, null)
  for (const glob of ['src/*.js', 'server/*.js', 'tests/*.js']) {
    work.observe({ name: 'grep_code', args: { pattern: 'createTaskWork', glob } }, { ok: true, total: 1 })
  }
  assert.equal(work.project().next, null)
  for (let i = 0; i < 3; i += 1) {
    work.observe({ name: 'list_imports', args: { file: 'src/a.js' } }, { ok: true, total: 2 })
  }
  assert.equal(work.project().next?.action, 'change_search_strategy')
})
