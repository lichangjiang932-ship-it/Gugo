import test from 'node:test'
import assert from 'node:assert/strict'
import { missingRequestedCheck, missingRequestedCheckRequirement } from '../server/services/loop/requestedProjectCheck.js'
import { taskVerificationScopes } from '../server/services/loop/taskVerificationCheckScope.js'

function chat(prompt, ...updates) {
  return {
    job: { origin: 'chat' },
    executionIntentText: prompt,
    mutationExecutionObserved: true,
    executionScope: { projectDirectory: '/app' },
    appliedSteeringIds: new Set(updates.keys()),
    convo: [prompt, ...updates].map(content => ({ role: 'user', content })),
  }
}

test('the project check receipt must prove npm actually ran the requested root check', () => {
  const state = chat('修复后执行 npm test。')
  for (const manager of ['pnpm', 'yarn', 'bun', 'npm']) {
    const command = manager + ' run test'
    const result = { cwd: '/app', command, check: 'test', passed: true, ok: true }
    const [scope] = taskVerificationScopes({ name: 'run_project_check', args: { check: 'test' } }, result)
    const [shell] = taskVerificationScopes({ name: 'bash_exec', args: { command } }, result)
    assert.equal(scope.verifierFamily, 'package-script:' + manager + ':test')
    assert.equal(scope.scope, shell.scope)
    const verified = [{ ...scope, verifiedEpoch: 1 }]
    state.taskWork = { snapshot: () => ({ taskVerificationRepair: { verified, mutationEpoch: 1 } }) }
    assert.equal(missingRequestedCheck(state), manager === 'npm' ? null : 'test')
  }
})

test('different managers do not overwrite one another in the same verification chain', () => {
  const scopes = taskVerificationScopes({ name: 'bash_exec', args: { command: 'npm test && pnpm test' } })
  assert.deepEqual(scopes.map(scope => scope.verifierFamily), ['package-script:npm:test', 'package-script:pnpm:test'])
  assert.notEqual(scopes[0].scope, scopes[1].scope)
})

test('negation and explanation are local to the relevant instruction', () => {
  for (const prompt of ['不要提交，修改后执行 npm test。', 'Run npm test. Do not deploy.',
    'Do not commit but run npm test.', '请执行 npm test，不要运行 npm run lint。']) {
    assert.equal(missingRequestedCheck(chat(prompt)), 'test', prompt)
  }
  for (const prompt of ['不要执行 npm test。', 'Do not run npm test.', 'Explain how to run npm test.',
    '运行 npm test -- foo.js', 'Run npm test. Actually, skip npm test.']) {
    assert.equal(missingRequestedCheck(chat(prompt)), null, prompt)
  }
})

test('unrelated steering preserves a request while explicit cancellations and reinstatements take precedence', () => {
  const prompt = '修改后执行 npm test。'
  const state = chat(prompt, '不要改文档。')
  state.convo.push({ role: 'assistant', content: 'Skip npm test.' })
  assert.equal(missingRequestedCheck(state), 'test')
  assert.equal(missingRequestedCheck(chat(prompt, '不用跑测试了。', '继续。')), null)
  assert.equal(missingRequestedCheck(chat(prompt, 'Skip npm test.', 'Run npm test.')), 'test')
  assert.equal(missingRequestedCheck(chat(prompt, '取消运行 npm test，执行 npm run lint。')), 'lint')
  assert.equal(missingRequestedCheck(chat('Run npm test. Run npm run build.', 'Skip tests.')), 'build')
  assert.equal(missingRequestedCheck(chat('修复这里。', '请执行 npm run typecheck。')), 'typecheck')
})

test('resume instructions can cancel the original check without reading older user turns', () => {
  const state = chat('Run npm test.')
  state.convo.unshift({ role: 'user', content: 'Run npm run lint.' })
  state.restoredState = { pendingResumeSteering: { content: 'Do not run npm test.' } }
  assert.equal(missingRequestedCheck(state), null)
})

test('resume steering supersedes earlier live requests and can be revised by a later live message', () => {
  const state = chat('修复问题。', '执行 npm run lint。', '执行 npm test。')
  state.restoredState = { pendingResumeSteering: { marker: '[resume]', content: 'npm test 不用跑了。' } }
  state.convo.push({ role: 'user', content: '[resume] wrapped response' })
  assert.equal(missingRequestedCheck(state), 'lint')
  state.appliedSteeringIds.add(3)
  state.convo.push({ role: 'user', content: '取消 lint。' })
  assert.equal(missingRequestedCheck(state), null)
  state.appliedSteeringIds.add(4)
  state.convo.push({ role: 'user', content: '现在运行 npm test。' })
  assert.equal(missingRequestedCheck(state), 'test')
})


test('joined whole-project checks preserve each exact manager, kind, root, and mutation epoch', () => {
  const manager = 'pnpm'
  for (const prompt of [
    '修改后执行 npm test 和 pnpm run build。',
    'Edit a.js. Run npm test and pnpm run build.',
    '修改后跑一下 \x60npm test\x60 && \x60pnpm run build\x60。',
  ].map(text => text.replaceAll('\\x60', '\x60'))) {
    const state = chat(prompt)
    let verified = []
    state.taskWork = { snapshot: () => ({ taskVerificationRepair: { verified, mutationEpoch: 2 } }) }
    const add = (command, cwd = '/app', verifiedEpoch = 2) => {
      const [scope] = taskVerificationScopes({ name: 'bash_exec', args: { command } }, { cwd, ok: true, exitCode: 0 })
      assert.ok(scope, command)
      verified = [...verified, { ...scope, verifiedEpoch }]
    }
    assert.equal(missingRequestedCheck(state), 'test', prompt)
    add('pnpm test')
    assert.equal(missingRequestedCheck(state), 'test')
    add('npm test')
    assert.equal(missingRequestedCheck(state), 'build')
    assert.equal(missingRequestedCheckRequirement(state).manager, manager)
    add('npm run build')
    add('pnpm run build', '/elsewhere')
    add('pnpm run build', '/app', 1)
    assert.equal(missingRequestedCheck(state), 'build')
    add('pnpm run build')
    assert.equal(missingRequestedCheck(state), null)
  }
})

test('quoted and fenced examples never create obligations; cancellation applies only to its scope', () => {
  for (const prompt of [
    '更新 README.md，示例命令如下：\n~~~\nRun npm test.\n~~~',
    '更新 README.md；文案为“Run npm test.”',
    'Update README.md.\n> Run npm test.\n',
    'Update README.md. Include “Run npm test.” in the documentation.',
    'Update README.md. Mention \x60Run npm test\x60.',
  ].map(text => text.replaceAll('\\x60', '\x60'))) assert.equal(missingRequestedCheck(chat(prompt)), null, prompt)
  const state = chat('Run npm test and pnpm test.', 'Skip npm test.')
  assert.equal(missingRequestedCheckRequirement(state).manager, 'pnpm')
  assert.equal(missingRequestedCheck(chat('Run npm test and npm run build.', '不要执行 npm test。')), 'build')
  assert.equal(missingRequestedCheck(chat('修复后跑一下 npm test。')), 'test')
})

test('a narrower command or a different script cannot provide a whole-project npm receipt', () => {
  const call = { name: 'run_project_check', args: { check: 'test' } }
  for (const command of ['npm run test:unit', 'npm run test -- one.js', 'pnpm run lint']) {
    assert.deepEqual(taskVerificationScopes(call, { check: 'test', command }), [])
  }
})

test('a verified recovered write activates the original check and still respects cancellation', () => {
  const state = chat('修复后执行 npm test。')
  state.mutationExecutionObserved = false
  for (const value of [undefined, false, 'true', 1]) {
    assert.equal(missingRequestedCheck({ ...state, verifiedRecoveredMutationObserved: value }), null)
  }
  state.verifiedRecoveredMutationObserved = true
  assert.equal(missingRequestedCheck(state), 'test')
  state.appliedSteeringIds.add('cancel')
  state.convo.push({ role: 'user', content: '不用再执行 npm test 了。' })
  assert.equal(missingRequestedCheck(state), null)
})

test('pure check orders are independent of writes but honor execution-mode boundaries', () => {
  for (const prompt of [
    'Run npm test and npm run lint.',
    '请运行 npm test 和 pnpm run build。',
    'Run "npm test". Then run pnpm run build.',
    'Only run npm test. Skip npm run build.',
  ]) {
    const state = {
      ...chat(prompt),
      mutationExecutionObserved: false,
      mutationExecutionRequested: false,
      directExecutionRequested: true,
    }
    assert.deepEqual(missingRequestedCheckRequirement(state), {
      manager: 'npm', kind: 'test', family: 'package-script:npm:test', checkOnly: true,
    }, prompt)
    for (const denial of [
      { explicitReadOnlyConstraint: true }, { explicitToolFree: true },
      { approvalMode: 'plan' }, { directExecutionRequested: false },
    ]) assert.equal(missingRequestedCheck({ ...state, ...denial }), null, prompt)
  }
  for (const prompt of [
    'Explain how to run npm run build.',
    '“Run npm run build.”',
    '> Run npm run build.',
    '~~~\nRun npm run build.\n~~~',
    'Run npm run build? ',
    'Run npm test. Skip npm test.',
    'Run npm run build -- file.ts',
    'Edit src/a.js, then run npm test and npm run build.',
    'Run npm test. Build a new site.',
  ]) assert.equal(missingRequestedCheck({ ...chat(prompt), mutationExecutionObserved: false }), null, prompt)
})
