import test from 'node:test'
import assert from 'node:assert/strict'
import { createTaskWork } from '../server/services/loop/taskWork.js'

const check = { name: 'run_project_check', args: { check: 'test' } }
const fail = (work, batchId, stdout, command = check) => work.verify(command, {
  ok: false, exitCode: 1, stdout,
}, { mutationObserved: true, batchId })
const resume = work => createTaskWork({ maxFailures: 6, guards: JSON.parse(JSON.stringify(work.snapshot())) })
const symptom = value => 'AssertionError: expected 0, got ' + value

test('guided repair compares two different symptoms before spending its last attempt', () => {
  const work = createTaskWork({ maxFailures: 3 })
  work.mutation(['src/price.js'])
  fail(work, 'first', symptom(1))
  work.mutation(['src/price.js'])
  fail(work, 'second', symptom(2))
  const saved = work.snapshot()
  const resumed = createTaskWork({ guards: saved, maxFailures: 3 })
  assert.equal(resumed.exhausted(), false)
  assert.equal(resumed.progressFields().repairStrategy, 'compare_regressions')
  assert.equal(resumed.project().next.action, 'change_hypothesis')
  assert.equal(resumed.project().next.sameFailureCount, 1)
  assert.match(resumed.repairPrompt(), /both cases/iu)
  assert.doesNotMatch(resumed.repairPrompt(), /alternating symptoms|got 1|got 2/iu)
  resumed.mutation(['src/price.js'])
  assert.equal(resumed.project().next.action, 'rerun_check')
  fail(resumed, 'third', symptom(1))
  assert.match(resumed.repairPrompt(), /alternating symptoms/iu)
  assert.equal(resumed.verificationStop().reason, 'task_verification_repair_exhausted')
  assert.equal(resumed.verificationSnapshot().consecutiveFailures, 3)
})

test('separate batches that reopen an earlier symptom switch strategy across checkpoints without changing attempts', () => {
  let work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/order.js'])
  fail(work, 'a', symptom(1))
  work.mutation(['src/order.js'])
  fail(work, 'b', symptom(2))
  assert.equal(work.project().next.action, 'diagnose_failure')
  work = resume(work)
  work.mutation(['src/order.js'])
  fail(work, 'c', symptom(1))
  fail(work, 'c', symptom(1))
  const { next } = work.project()
  assert.equal(next.action, 'change_hypothesis')
  assert.equal(next.strategy, 'compare_regressions')
  assert.equal(next.sameFailureCount, 1)
  assert.equal(next.failures, 3)
  assert.equal(work.progressFields().nextAction, 'change_hypothesis')
  assert.equal(work.progressFields().repairStrategy, 'compare_regressions')
  assert.match(work.repairPrompt(), /alternating symptoms/iu)
  assert.doesNotMatch(work.repairPrompt(), /expected 0|got 1|got 2/u)
  assert.equal(resume(work).repairPrompt(), work.repairPrompt())
  work.mutation(['src/order.js'])
  assert.equal(work.project().next.action, 'rerun_check')
  assert.equal(work.progressFields().repairStrategy, undefined)
  assert.doesNotMatch(work.repairPrompt(), /alternating symptoms/iu)
  work.verify(check, { ok: true, exitCode: 0 }, { batchId: 'pass' })
  assert.equal(work.pending(), false)
  assert.equal(work.project().next, null)
})

test('the same outer assertion with a different multiline diff is new diagnostic evidence', () => {
  const work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/value.js'])
  const log = actual => 'AssertionError: values differ\n+ actual - expected\n+ ' + actual + '\n- 12'
  fail(work, 'a', log(4))
  fail(work, 'b', log(5))
  assert.equal(work.project().next.action, 'diagnose_failure')
  fail(work, 'c', log(5))
  assert.equal(work.project().next.strategy, 'trace_assertion_inputs')
})

test('different failing source files are not the same symptom, while shifted line numbers are', () => {
  const work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/a.js', 'src/b.js'])
  fail(work, 'a', 'TypeError: missing item\n    at run (src/a.js:12:4)')
  fail(work, 'b', 'TypeError: missing item\n    at run (src/b.js:12:4)')
  assert.equal(work.project().next.action, 'diagnose_failure')
  fail(work, 'c', 'TypeError: missing item\n    at run (src/b.js:18:4)')
  assert.equal(work.project().next.strategy, 'trace_value_origin')
  assert.match(work.repairPrompt(), /first invalid value/iu)
})

test('a repeated type error leads to inspecting the declaration, not another unchanged build or speculative writes', () => {
  const work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/cart.ts'])
  fail(work, 'one', 'src/cart.ts(8,2): error TS2322: Type mismatch')
  fail(work, 'two', 'src/cart.ts(11,2): error TS2322: Type mismatch')
  assert.equal(work.project().next.strategy, 'compare_type_contract')
  assert.match(work.repairPrompt(), /declaration/iu)
  assert.doesNotMatch(work.repairPrompt(), /Type mismatch/u)
})

test('a single parallel batch and independent scopes do not form an oscillation', () => {
  const work = createTaskWork({ maxFailures: 6 })
  work.mutation(['src/app.js'])
  for (const value of [1, 2, 1]) fail(work, 'same', symptom(value))
  assert.equal(work.project().next.action, 'diagnose_failure')
  assert.equal(work.project().next.failures, 1)
  fail(work, 'lint', symptom(2), { name: 'run_project_check', args: { check: 'lint' } })
  assert.equal(work.project().next.action, 'diagnose_failure')
  assert.equal(work.project().pendingChecks, 2)
})
