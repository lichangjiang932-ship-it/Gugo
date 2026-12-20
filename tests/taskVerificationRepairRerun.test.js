import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-check-rerun-'))
process.env.APP_DATA_DIR = root
process.env.WORKSPACE_ROOT = root
process.env.GUGO_LOAD_DOTENV = '0'
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { closeDb } = await import('../server/db.js')
const { createTaskWork } = await import('../server/services/loop/taskWork.js')
const { unchangedVerification } = await import('../server/services/loop/repairProgression.js')
const { resetManualRetryVerificationBudget } = await import('../server/services/turnFailedRetryPolicy.js')
test.after(() => {
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

const check = { name: 'run_project_check', args: { check: 'test' } }
const failure = { ok: false, check: 'test', exitCode: 1, stderr: 'src/price.js:1: AssertionError: expected 24, got 20' }
const write = { name: 'write_file', args: { path: 'src/price.js', content: 'return 20' } }
const fix = { name: 'edit_file', args: { path: 'src/price.js', old_string: 'return 20', new_string: 'return 24' } }

async function scenario(prompt, calls, failures = []) {
  const executed = []
  const observations = []
  const advice = []
  let repaired = false
  let index = 0
  const result = await runToolsLoop({
    job: { id: 'rerun-' + prompt.length, userId: 'repair-test', origin: 'chat', prompt, projectDirectory: root },
    step: { id: 'verify', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    intentMode: 'execute', maxIters: 12, enableToolHooks: false,
    toolSpecs: SERVER_TOOL_SPECS.filter(spec => calls.some(call => spec.function.name === call.name)),
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'approved' }),
    runModel: async ({ messages }) => {
      advice.push(messages.filter(message => message.role === 'system').map(message => message.content).join('\n'))
      observations.push(messages.filter(message => message.role === 'tool').at(-1)?.content)
      const call = calls[index++]
      if (!call) return { content: 'The corrected result passed the check.', toolCalls: [] }
      return { content: '', toolCalls: [{ id: 'call-' + index, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    },
    executeTool: async ({ name, args }) => {
      executed.push(name)
      if (name === 'run_project_check') {
        if (failures.length) return failures.shift()
        return repaired ? { ok: true, check: 'test', exitCode: 0 } : failure
      }
      if (name === 'edit_file' && args.new_string === args.old_string) return { ok: true, changed: false, path: args.path }
      if (name === 'edit_file') repaired = true
      return { ok: true, changed: true, path: args.path, changedPaths: [args.path] }
    },
  })
  return { executed, observations, advice, result }
}

test('a failed check needs new evidence before execution, then a repair can pass', async () => {
  const run = await scenario('Fix src/price.js and run project tests.', [write, check, check, fix, check])
  assert.deepEqual(run.executed, ['write_file', 'run_project_check', 'edit_file', 'run_project_check'])
  assert.match(run.observations[3], /verification_no_new_evidence/u)
  assert.equal(run.result.incomplete, undefined)
})

test('an explicit user request to run twice reaches the executor twice before repair', async () => {
  const run = await scenario('Run the tests twice, then fix src/price.js.', [write, check, check, fix, check])
  assert.deepEqual(run.executed, ['write_file', 'run_project_check', 'run_project_check', 'edit_file', 'run_project_check'])
  assert.equal(run.result.incomplete, undefined)
})

test('guided sends comparison advice before the last repair and can verify both cases', async () => {
  const secondFix = { ...fix, args: { ...fix.args, old_string: 'return 24', new_string: 'return quantity * price' } }
  const run = await scenario('Fix src/price.js for all quantities and run tests.',
    [write, check, fix, check, secondFix, check],
    [failure, { ...failure, stderr: 'src/price.js:1: AssertionError: expected 0, got 24' }])
  assert.match(run.advice[4], /both cases/iu)
  assert.doesNotMatch(run.advice[4], /alternating symptoms/iu)
  assert.equal(run.executed.filter(name => name === 'run_project_check').length, 3)
  assert.equal(run.result.incomplete, undefined)
})

test('an edit reporting no change cannot unlock the failed check', async () => {
  const noOp = { ...fix, args: { ...fix.args, new_string: fix.args.old_string } }
  const run = await scenario('Fix src/price.js and verify.', [write, check, noOp, check, fix, check])
  assert.deepEqual(run.executed, ['write_file', 'run_project_check', 'edit_file', 'edit_file', 'run_project_check'])
  assert.equal(run.result.incomplete, undefined)
})

function blocked(taskWork, call = check, prompt = 'Fix the failing test') {
  return unchangedVerification({ taskWork, convo: [
    { role: 'user', content: prompt }, { role: 'assistant', content: 'rerun the test' },
  ] }, call)
}

test('only a new read of the failing lines allows a retry across checkpoints', () => {
  let work = createTaskWork()
  work.mutation(['src/price.js'])
  work.verify(check, failure, { batchId: 'a' })
  const read = { name: 'read_file', args: { path: 'src/price.js' } }
  const receipt = { ok: true, path: read.args.path, content: 'private diagnostic source' }
  for (const extra of [{ ok: false }, { executed: false }, { truncated: true }, { path: 'other.js' }, { offset: 3 }]) {
    work.verify(read, { ...receipt, ...extra })
    assert.equal(blocked(work).executed, false)
  }
  const snapshot = work.verificationSnapshot()
  work.verify(check, blocked(work), { batchId: 'skipped' })
  assert.deepEqual(work.verificationSnapshot(), snapshot)
  work.verify(read, receipt)
  assert.doesNotMatch(JSON.stringify(work.snapshot()), /private diagnostic source/u)
  work = createTaskWork({ guards: structuredClone(work.snapshot()) })
  assert.equal(blocked(work), null)
  work.verify(check, failure, { batchId: 'b' })
  work = createTaskWork({ guards: structuredClone(work.snapshot()) })
  work.verify(read, receipt)
  assert.equal(blocked(work).code, 'verification_no_new_evidence')
  assert.equal(work.verificationSnapshot().consecutiveFailures, 2)
  assert.equal(work.verificationSnapshot().indeterminate.length, 0)
  const retry = resetManualRetryVerificationBudget({ completionGuards: work.snapshot() })
  assert.equal(blocked(createTaskWork({ guards: retry.completionGuards })), null)
})

test('scope, actual command, local changes and user intent govern the next attempt', () => {
  for (const name of ['run_test', 'bash_exec', 'run_project_check']) {
    const work = createTaskWork()
    work.mutation(['pkg/src/price.js'])
    const args = name === 'run_project_check' ? { check: 'test', cwd: 'pkg' } : { command: 'npm test', cwd: 'pkg' }
    const call = { name, args }
    work.verify(call, { ...failure, cwd: 'pkg', command: 'pnpm run test' }, { batchId: 'a' })
    assert.equal(blocked(work, { ...call, id: 'new' }).executed, false)
    assert.equal(blocked(work, { name, args: { ...args, cwd: 'other' } }), null)
    assert.equal(blocked(work, call, '再跑一次测试'), null)
    assert.equal(blocked(work, call, '不要重跑测试').executed, false)
    assert.equal(blocked(work, { ...call, dynamicToolRegistrationId: 'different' }), null)
    work.mutation(['other/index.js'])
    assert.equal(blocked(work, call).executed, false)
    work.mutation(['pkg/src/price.js'])
    assert.equal(blocked(work, call), null)
  }
})

test('a targeted test can rerun after editing an unindexed dependency in its cwd', () => {
  const call = { name: 'bash_exec', args: { command: 'node --test --test-reporter=tap labels.test.mjs', cwd: path.join(root, 'pkg') } }
  const failed = { ok: false, exitCode: 1, stdout: 'not ok 1 - normalizes mixed case' }
  let work = createTaskWork({ workspaceRoot: root })
  const guard = () => unchangedVerification({ taskWork: work, verificationProjectDirectory: root }, call)
  work.verify(call, failed)
  assert.equal(guard().executed, false)
  work.mutation(['other/normalize.mjs'])
  assert.equal(guard().executed, false)
  work.mutation(['pkg/normalize.mjs'])
  work.mutation(['pkg/label-key.mjs'])
  work = createTaskWork({ workspaceRoot: root, guards: structuredClone(work.snapshot()) })
  assert.equal(work.pending(), false)
  assert.equal(work.verificationSnapshot().verified.length, 0)
  assert.equal(guard(), null)
  work.verify(call, failed)
  assert.equal(guard().executed, false)
})

test('inconclusive or unexecuted receipts neither consume repair rounds nor prevent recovery', () => {
  for (const extra of [{ timedOut: true }, { executed: false }, { dryRun: true }, { requiresUserVerification: true }]) {
    const work = createTaskWork()
    work.mutation(['src/price.js'])
    work.verify(check, { ...failure, ...extra })
    assert.equal(blocked(work), null)
    assert.equal(work.verificationSnapshot().consecutiveFailures, 0)
    assert.equal(work.verificationStop().taskVerification.checks[0].status, 'indeterminate')
  }
})

test('a focused search is new evidence once, and an uncertain rerun remains recoverable', () => {
  const work = createTaskWork()
  work.mutation(['src/price.js'])
  work.verify(check, failure)
  const hit = { file: 'src/price.js', line: 1, text: 'return 20' }
  work.verify({ name: 'grep_code' }, { ok: true, matches: [hit] })
  assert.equal(blocked(work), null)
  work.verify(check, failure)
  work.verify({ name: 'find_symbol' }, { ok: true, symbols: [{ ...hit, definition: hit.text }] })
  assert.equal(blocked(work).executed, false)
  work.verify(check, { ok: false, timedOut: true, exitCode: 1 })
  assert.equal(blocked(work), null)
  assert.equal(work.verificationSnapshot().consecutiveFailures, 2)
  assert.deepEqual(work.verificationStop().taskVerification.checks.map(row => row.status), ['failed', 'indeterminate'])
})
