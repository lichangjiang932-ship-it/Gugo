import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createHostLoopContext } from '../server/services/toolLoopRuntime.js'
import { prepareToolsLoopRuntime, runToolsLoopCore, usePreparedToolsLoopRuntime as inspectRuntime } from '../server/services/loop/runtime.js'
import { createOutcomeRecorder } from '../server/services/loop/runtime-createOutcomeRecorder.js'
import { processModelResult } from '../server/services/loop/runtime-processModelResult.js'
import { missingRequestedCheckRequirement } from '../server/services/loop/requestedProjectCheck.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopHeuristics.js'

async function prepare(prompt, mode, checkpoint = null) {
  const runtime = await prepareToolsLoopRuntime(createHostLoopContext({
    job: { id: 'deterministic-intent-review', origin: 'chat', userId: null, prompt, userPrompt: prompt },
    step: { id: 'intent-review-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    loopPolicyMode: mode,
    intentMode: 'execute',
    enableToolHooks: false,
    toolSpecs: SERVER_TOOL_SPECS,
    fallbackToolSpecs: SERVER_TOOL_SPECS,
    loadCheckpoint: async () => checkpoint && { state: structuredClone(checkpoint) },
    runModel: async () => assert.fail('A real model is not needed for the intent contract'),
    executeTool: async () => assert.fail('No underlying tool should run during the mock receipt replay'),
  }))
  return inspectRuntime(runtime, state => state)
}

async function receipt(state, name, args, result) {
  const call = { id: 'receipt-' + state.convo.length, name, args }
  state.iteration = {
    toolCalls: [call], markCall: async () => {}, observeFailureRecovery: () => {},
    convergenceBatch: {}, deferredPostBatchMessages: [], deferredEphemeralToolMessages: [],
  }
  await createOutcomeRecorder(state)
  await state.iteration.recordOutcome({ call, executionArgs: args, result, toolExecutionAttempted: true })
}

async function changedAndRead(state, relative) {
  const absolute = path.resolve(state.executionScope.projectDirectory, relative)
  const args = { path: relative, content: 'fixture content' }
  await receipt(state, 'write_file', args, {
    ok: true, path: relative, changed: true, changedPaths: [relative], changedAbsolutePaths: [absolute],
  })
  await receipt(state, 'read_file', { path: relative }, { ok: true, ...args })
}

async function answer(state, content = '已完成文件更新。') {
  state.iteration = { modelResult: { content, toolCalls: [] } }
  return processModelResult(state)
}

test('the execution broker rejects a protected write before asking or dispatching', async () => {
  const prompt = '修改 src/a.js，不要修改 src/c.js。'
  const observed = []
  const approvals = []
  const executed = []
  let requests = 0
  await runToolsLoopCore(createHostLoopContext({
    job: { id: 'intent-reject-before-dispatch', origin: 'chat', userId: null, prompt, userPrompt: prompt },
    step: { id: 'intent-reject-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    loopPolicyMode: 'light',
    intentMode: 'execute',
    enableToolHooks: false,
    maxIters: 2,
    toolSpecs: SERVER_TOOL_SPECS,
    requestToolApproval: async ({ args }) => { approvals.push(args.path); return { proceed: true, args } },
    onToolCompleted: async ({ result }) => { observed.push(result) },
    executeTool: async ({ name, args }) => {
      executed.push([name, args.path])
      return { ok: true, path: args.path, content: 'fixture content' }
    },
    runModel: async () => requests++ === 0
      ? { content: '', toolCalls: [{
          id: 'excluded-write', type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/c.js', content: 'forbidden' }) },
        }] }
      : { content: '替换请求不适用于受保护的文件。', toolCalls: [] },
  }))
  assert.equal(observed[0]?.code, 'requested_file_scope_violation')
  assert.equal(observed[0]?.executed, false)
  assert.ok(!approvals.includes('src/c.js'))
  assert.ok(!executed.some(([name, file]) => name === 'write_file' && file === 'src/c.js'))
})

for (const mode of ['light', 'guided']) {
  test(mode + ': a named exclusion restricts writes without removing allowed edits', async () => {
    for (const prompt of ['修复 src/a.js 和 src/b.js，别改 src/c.js。', 'Edit src/a.js and src/b.js, do not edit src/c.js.']) {
      const state = await prepare(prompt, mode)
      assert.equal(state.explicitReadOnlyConstraint, false)
      assert.equal(state.activeToolSpecs.some(spec => spec.function?.name === 'write_file'), true)
      assert.equal(state.workspaceTargetValidationError('write_file', { path: 'src/a.js' }), null)
      assert.equal(state.workspaceTargetValidationError('write_file', { path: 'src/c.js' })?.code, 'requested_file_scope_violation')
      assert.equal(state.workspaceTargetValidationError('read_file', { path: 'src/c.js' }), null)
      await changedAndRead(state, 'src/a.js')
      await changedAndRead(state, 'src/b.js')
      assert.equal(state.hasRequiredExecutionEvidence(), true)
      assert.deepEqual(state.requestedMutationContract.missing(), [])
      const restored = await prepare(prompt, mode, state.buildCheckpointState())
      assert.equal(restored.workspaceTargetValidationError('write_file', { path: 'src/c.js' })?.code, 'requested_file_scope_violation')
    }
    const readOnly = await prepare('Edit src/a.js. Do not modify any files.', mode)
    assert.equal(readOnly.explicitReadOnlyConstraint, true)
    assert.ok(readOnly.explicitReadOnlyValidationError('write_file', { path: 'src/a.js' }))
  })

  test(mode + ': managed deliverable names do not also become local file obligations', async () => {
    const prompt = 'Create report.docx as a downloadable Word document.'
    const state = await prepare(prompt, mode)
    assert.equal(state.requiresPersistedArtifact, true)
    assert.deepEqual(state.requestedMutationContract.missing(), [])
    const mixed = await prepare('修复 src/a.js，然后创建 report.docx，给我可下载的 Word 文档。', mode)
    assert.equal(mixed.requiresPersistedArtifact, true)
    assert.deepEqual(mixed.requestedMutationContract.missing(), ['src/a.js'])
    await changedAndRead(mixed, 'src/a.js')
    assert.deepEqual(mixed.requestedMutationContract.missing(), [])
    assert.equal(mixed.hasRequiredArtifacts(), false)
    const sameExtension = await prepare('Edit original.docx. Then create report.docx as a downloadable Word document.', mode)
    assert.equal(sameExtension.requiresPersistedArtifact, true)
    assert.deepEqual(sameExtension.requestedMutationContract.missing(), ['original.docx'])
  })

  test(mode + ': the literal desired path—not the other same-named file—settles completion', async () => {
    const state = await prepare('修改 apps/backend/index.js。', mode)
    await changedAndRead(state, 'apps/frontend/index.js')
    assert.deepEqual(state.requestedMutationContract.missing(), ['apps/backend/index.js'])
    assert.equal((await answer(state)).kind, 'continue')
    assert.equal(state.finalText, '')
  })

  test(mode + ': completion waits for each correct whole-workspace check without executing examples', async () => {
    const state = await prepare('修改 src/a.js，完成后执行 npm test 和 pnpm run build。', mode)
    await changedAndRead(state, 'src/a.js')
    assert.equal((await answer(state)).kind, 'continue')
    assert.equal(state.finalText, '')
    assert.match(state.convo.at(-1).content, /npm run test/u)
    const cwd = state.executionScope.projectDirectory
    for (const command of ['pnpm test', 'npm test', 'npm run build']) {
      await receipt(state, 'bash_exec', { command, cwd }, { ok: true, exitCode: 0, cwd })
    }
    assert.equal(missingRequestedCheckRequirement(state).family, 'package-script:pnpm:build')
    assert.equal((await answer(state)).kind, 'continue')
    assert.match(state.convo.at(-1).content, /pnpm run build/u)
    await receipt(state, 'bash_exec', { command: 'pnpm run build', cwd }, { ok: true, exitCode: 0, cwd })
    assert.equal(missingRequestedCheckRequirement(state), null)
    const docs = await prepare('更新 README.md，内容写为“安装 Node.js”。示例：\n~~~\nRun npm test.\n~~~', mode)
    await changedAndRead(docs, 'README.md')
    assert.equal(docs.hasRequiredExecutionEvidence(), true)
    assert.equal(missingRequestedCheckRequirement(docs), null)
  })
}

for (const mode of ['light', 'guided']) {
  test(mode + ': verification-only test and build complete without changing source files', async () => {
    const state = await prepare('Run npm test and npm run build.', mode)
    const cwd = state.executionScope.projectDirectory
    assert.equal(state.mutationExecutionRequested, false)
    assert.equal((await answer(state, '尚未运行检查。')).kind, 'continue')
    assert.match(state.convo.at(-1).content, /remaining requested check is npm run test/u)
    assert.doesNotMatch(state.convo.at(-1).content, /concrete mutation/u)

    await receipt(state, 'bash_exec', { command: 'npm test', cwd }, { ok: true, exitCode: 0, cwd })
    assert.equal((await answer(state, '测试执行了，构建还没跑。')).kind, 'continue')
    assert.match(state.convo.at(-1).content, /remaining requested check is npm run build/u)
    assert.doesNotMatch(state.convo.at(-1).content, /npm run test/u)
    await receipt(state, 'bash_exec', { command: 'npm run build', cwd }, { ok: true, exitCode: 0, cwd })

    assert.equal(state.mutationExecutionObserved, false)
    assert.equal(missingRequestedCheckRequirement(state), null)
    assert.equal((await answer(state, '已完成本轮请求的两项检查。')).kind, 'break')
    assert.equal(state.finalCheckpointPersisted, true)
  })

  test(mode + ': partial verification-only checkpoint keeps the pass and requests only the missing lint', async () => {
    const prompt = '运行 npm test 和 npm run lint。'
    const state = await prepare(prompt, mode)
    const cwd = state.executionScope.projectDirectory
    await receipt(state, 'bash_exec', { command: 'npm test', cwd }, { ok: true, exitCode: 0, cwd })

    const restored = await prepare(prompt, mode, state.buildCheckpointState())
    for (const [command, location] of [
      ['pnpm run lint', cwd],
      ['npm run lint', path.join(cwd, 'child')],
      ['npm run lint -- src/one.js', cwd],
    ]) await receipt(restored, 'bash_exec', { command, cwd: location }, { ok: true, exitCode: 0, cwd: location })
    assert.equal(missingRequestedCheckRequirement(restored).family, 'package-script:npm:lint')
    assert.equal((await answer(restored, '已运行单元测试，未运行项目 lint。')).kind, 'continue')
    assert.match(restored.convo.at(-1).content, /remaining requested check is npm run lint/u)
    assert.doesNotMatch(restored.convo.at(-1).content, /npm run test/u)
    assert.equal(restored.finalText, '')

    restored.iter = restored.maxIters - 1
    const { value } = await answer(restored, '已运行单元测试，未运行项目 lint。')
    assert.equal(value?.incomplete, true)
    assert.equal(value.reason, 'requested_project_check_missing')
    assert.equal(value.taskVerification.checks.length, 1)
    assert.equal(value.taskVerification.checks[0].commandScope, 'npm run lint')
  })
}
