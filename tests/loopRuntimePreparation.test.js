import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createUser } from '../server/db.js'
import { getSideEffectExecutionLedger } from '../server/services/sideEffectExecutionLedger.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnArtifact } from '../server/services/turnArtifactStore.js'
import { createHostLoopContext } from '../server/services/toolLoopRuntime.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopHeuristics.js'
import {
  consumePreparedToolsLoopTerminalOutcome,
  executePreparedToolsLoop,
  prepareToolsLoopRuntime,
  runToolsLoopCore,
  usePreparedToolsLoopRuntime as inspectRuntime,
} from '../server/services/loop/runtime.js'

function runtimeContext(text = 'prepared loop complete', overrides = {}) {
  return createHostLoopContext({
    job: {
      id: 'prepared-loop-runtime',
      userId: 'prepared-loop-user',
      origin: 'job',
      prompt: 'Answer once.',
    },
    step: { id: 'prepared-loop-step', kind: 'chat' },
    messages: [{ role: 'user', content: 'Answer once.' }],
    toolSpecs: [],
    writeToolAudit: () => {},
    maxIters: 1,
    runModel: async () => ({ content: text, toolCalls: [] }),
    ...overrides,
  })
}

function hasCode(code) {
  return (error) => {
    assert.equal(error?.code, code)
    assert.equal(error?.retryable, false)
    return true
  }
}

function workspaceContext({
  prompt = 'What happened in this project?', userId = 'workspace-baseline-user', hasManagedAttachments = false, ...options
} = {}) {
  return runtimeContext('unused', {
    job: { id: 'workspace-baseline', origin: 'chat', userId, prompt, userPrompt: prompt, hasManagedAttachments },
    messages: [{ role: 'user', content: prompt }],
    toolSpecs: SERVER_TOOL_SPECS.filter(spec => spec.function.name === 'search_tools'),
    fallbackToolSpecs: SERVER_TOOL_SPECS.filter(spec => ['bash_exec', 'write_file'].includes(spec.function.name)),
    ...options,
  })
}

function workspaceCheckpoint(projectDirectory, options) {
  const context = workspaceContext(options)
  return withTurnProjectDirectory({ userId: context.input.job.userId, projectDirectory }, async () => {
    const prepared = await prepareToolsLoopRuntime(context)
    const checkpoint = inspectRuntime(prepared, state => state.buildCheckpointState())
    return JSON.parse(JSON.stringify(checkpoint))
  })
}

function temporaryWorkspace(t) {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'workspace-baseline-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'before.txt'), 'existing')
  return root
}

test('chat with attachments or deferred tools does no workspace scan at initialization', async (t) => {
  const root = temporaryWorkspace(t)
  const readDirectory = t.mock.method(fs, 'readdirSync')
  for (const hasManagedAttachments of [false, true]) {
    const initial = await workspaceCheckpoint(root, { hasManagedAttachments })
    assert.equal(initial.capabilityDecision.capabilityMode, 'answer')
    assert.deepEqual(initial.capabilityDecision.requiredCapabilities, [])
    assert.ok(initial.capabilityDecision.selectedTools.includes('search_tools'))
    assert.ok(!initial.capabilityDecision.selectedTools.includes('bash_exec'))
    assert.equal(initial.completionGuards.workspaceGitBaseline, undefined)
    assert.equal(initial.completionGuards.workspaceFsBaseline, undefined)
    assert.equal(initial.completionGuards.workspaceBaselinePending, true)
  }
  assert.equal(readDirectory.mock.calls.filter(call => call.arguments[0] === root).length, 0)
})

test('standalone managed HTML defers the workspace scan while a requested local edit captures immediately', async (t) => {
  const root = temporaryWorkspace(t)
  const readDirectory = t.mock.method(fs, 'readdirSync')
  const managed = await workspaceCheckpoint(root, {
    prompt: '请用 SVG 绘制一个星空 HTML 页面', toolSpecs: SERVER_TOOL_SPECS,
  })
  assert.ok(managed.capabilityDecision.selectedTools.includes('create_html_app'))
  assert.ok(managed.capabilityDecision.requiredCapabilities.includes('artifact_generation'))
  assert.ok(!managed.capabilityDecision.requiredCapabilities.includes('execution_evidence'))
  assert.equal(managed.completionGuards.workspaceFsBaseline, undefined)
  assert.equal(managed.completionGuards.workspaceGitBaseline, undefined)
  assert.equal(managed.completionGuards.workspaceBaselinePending, true)
  assert.equal(readDirectory.mock.calls.filter(call => call.arguments[0] === root).length, 0)

  const mixed = await workspaceCheckpoint(root, {
    prompt: 'Create an HTML app and edit src/index.js in this project.', toolSpecs: SERVER_TOOL_SPECS,
  })
  assert.ok(mixed.capabilityDecision.requiredCapabilities.includes('artifact_generation'))
  assert.ok(mixed.capabilityDecision.requiredCapabilities.includes('execution_evidence'))
  assert.deepEqual(Object.keys(mixed.completionGuards.workspaceFsBaseline.files), ['before.txt'])
  assert.equal(mixed.completionGuards.workspaceBaselinePending, undefined)
})

test('a resumed chat captures Git after discovery and before the first write checkpoint', async (t) => {
  const root = temporaryWorkspace(t)
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true })
  const userId = 'workspace-baseline-user'
  createUser({ id: userId, email: 'workspace-baseline@example.invalid' })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const initial = await workspaceCheckpoint(root)
  assert.equal(initial.completionGuards.workspaceGitBaseline, undefined)
  fs.writeFileSync(path.join(root, 'before-write.txt'), 'during discovery')
  const target = path.join(root, 'during.txt')
  const calls = [
    ['search_tools', { query: 'select:write_file,bash_exec' }],
    ['write_file', { path: target, content: 'new' }],
    ['bash_exec', { command: 'node generate.js', cwd: root }],
  ]
  const executing = new Map()
  const context = workspaceContext({
    maxIters: 6, enableToolHooks: false,
    loadCheckpoint: async () => initial,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'baseline-fixture' }),
    runModel: async () => {
      if (!calls.length) return { content: 'Finished.', toolCalls: [] }
      const [name, args] = calls.shift()
      return { content: '', toolCalls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
    },
    saveCheckpoint: async (state) => {
      const call = state.toolCalls.find(item => item.checkpointStatus === 'executing')
      if (!call || executing.has(call.name)) return true
      executing.set(call.name, { guards: structuredClone(state.completionGuards), written: fs.existsSync(target) })
      return call.name !== 'bash_exec'
    },
  })
  await assert.rejects(withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoopCore(context)),
    { code: 'CHECKPOINT_FLUSH_FAILED' })
  assert.equal(executing.get('search_tools').guards.workspaceBaselinePending, true)
  const { guards, written } = executing.get('write_file')
  assert.equal(written, false)
  assert.equal(guards.workspaceBaselinePending, undefined)
  assert.deepEqual(Object.keys(guards.workspaceGitBaseline.files).sort(), ['before-write.txt', 'before.txt'])
  assert.equal(executing.get('bash_exec').written, true)
  assert.deepEqual(executing.get('bash_exec').guards.workspaceGitBaseline, guards.workspaceGitBaseline)
  const resumed = await workspaceCheckpoint(root, { loadCheckpoint: async () => ({ ...initial, completionGuards: guards }) })
  assert.deepEqual(resumed.completionGuards.workspaceGitBaseline, guards.workspaceGitBaseline)
})

test('a deferred shell mutation captures the filesystem before the executing checkpoint', async (t) => {
  const root = temporaryWorkspace(t)
  const userId = 'workspace-shell-baseline'
  createUser({ id: userId, email: 'workspace-shell-baseline@example.invalid' })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  let checkpoint
  const context = workspaceContext({
    userId, maxIters: 3, enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'shell-fixture' }),
    runModel: async () => ({
      content: '',
      toolCalls: [{ id: 'generate', type: 'function', function: {
        name: 'bash_exec', arguments: JSON.stringify({ command: 'node generate.js', cwd: root }),
      } }],
    }),
    saveCheckpoint: async state => {
      if (!state.toolCalls.some(call => call.checkpointStatus === 'executing')) return true
      checkpoint = structuredClone(state)
      return false
    },
  })
  await assert.rejects(withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoopCore(context)),
    { code: 'CHECKPOINT_FLUSH_FAILED' })
  assert.equal(checkpoint.completionGuards.workspaceBaselinePending, undefined)
  assert.deepEqual(Object.keys(checkpoint.completionGuards.workspaceFsBaseline.files), ['before.txt'])
})

test('concurrent first mutations share one filesystem scan per turn', async (t) => {
  const root = temporaryWorkspace(t)
  const readDirectory = t.mock.method(fs, 'readdirSync')
  const prepared = await withTurnProjectDirectory({ userId: 'workspace-baseline-user', projectDirectory: root },
    () => prepareToolsLoopRuntime(workspaceContext()))
  const capture = inspectRuntime(prepared, state => state.captureWorkspaceBaseline)
  assert.equal(typeof capture, 'function')
  const results = await Promise.allSettled([Promise.resolve().then(capture), Promise.resolve().then(capture)])
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled'])
  const saved = inspectRuntime(prepared, state => state.buildCheckpointState())
  assert.equal(readDirectory.mock.calls.filter(call => call.arguments[0] === root).length, 1)
  assert.deepEqual(Object.keys(saved.completionGuards.workspaceFsBaseline.files), ['before.txt'])
  assert.equal(saved.completionGuards.workspaceBaselinePending, undefined)
})

test('a failed capture cannot be retried after a write or on restart', async (t) => {
  const root = temporaryWorkspace(t)
  // A Git marker without a repository makes both capture methods unavailable.
  fs.mkdirSync(path.join(root, '.git'))
  const prepared = await withTurnProjectDirectory({ userId: 'workspace-baseline-user', projectDirectory: root },
    () => prepareToolsLoopRuntime(workspaceContext()))
  const capture = inspectRuntime(prepared, state => state.captureWorkspaceBaseline)
  capture()
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true })
  fs.writeFileSync(path.join(root, 'during.txt'), 'new')
  capture()
  const saved = inspectRuntime(prepared, state => state.buildCheckpointState())
  assert.equal(saved.completionGuards.workspaceBaselinePending, undefined)
  assert.equal(saved.completionGuards.workspaceGitBaseline, undefined)
  assert.equal(saved.completionGuards.workspaceFsBaseline, undefined)
  const resumed = await workspaceCheckpoint(root, {
    prompt: 'Edit during.txt and verify the result.',
    loadCheckpoint: async () => saved,
  })
  assert.equal(resumed.completionGuards.workspaceGitBaseline, undefined)
})

test('resuming without a baseline never treats earlier writes as pre-existing', async (t) => {
  const root = temporaryWorkspace(t)
  fs.writeFileSync(path.join(root, 'during.txt'), 'new')
  const checkpoint = {
    iterations: 2, toolCalls: [],
    completionGuards: { mutationExecutionObserved: true, pendingMutationTargets: ['during.txt'] },
  }
  const options = { prompt: 'Edit during.txt and verify the result.', loadCheckpoint: async () => checkpoint }
  const plain = await workspaceCheckpoint(root, options)
  assert.equal(plain.completionGuards.workspaceBaselinePending, undefined)
  assert.equal(plain.completionGuards.workspaceFsBaseline, undefined)
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true })
  const git = await workspaceCheckpoint(root, options)
  assert.equal(git.completionGuards.workspaceGitBaseline, undefined)
})

test('capture respects executor and read-only boundaries and preserves the original filesystem snapshot', async (t) => {
  const root = temporaryWorkspace(t)
  const toolSpecs = SERVER_TOOL_SPECS.filter(spec => spec.function.name === 'bash_exec')
  for (const options of [
    { executeTool: async () => ({ ok: true }) },
    { prompt: 'Read only. Do not modify any files.' },
    { approvalMode: 'plan' },
    { toolSpecs: [], fallbackToolSpecs: [] },
  ]) {
    const saved = await workspaceCheckpoint(root, { toolSpecs, ...options })
    assert.equal(saved.completionGuards.workspaceFsBaseline, undefined)
    assert.equal(saved.completionGuards.workspaceBaselinePending, undefined)
  }
  const initial = await workspaceCheckpoint(root, { toolSpecs, prompt: 'Edit before.txt and verify the result.' })
  const baseline = initial.completionGuards.workspaceFsBaseline
  assert.ok(baseline)
  assert.deepEqual(Object.keys(baseline.files), ['before.txt'])
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true })
  const resumed = await workspaceCheckpoint(root, { toolSpecs, loadCheckpoint: async () => initial })
  assert.deepEqual(resumed.completionGuards.workspaceFsBaseline, baseline)
  assert.equal(resumed.completionGuards.workspaceGitBaseline, undefined)
})

test('continuing after a status inquiry retains outstanding files, the check and written bytes', async () => {
  const request = 'Edit src/a.js and src/b.js. Run npm test.'
  const prompt = '继续任务，执行失败就说明原因'
  const digest = 'a'.repeat(64)
  const messages = [
    { role: 'user', content: request },
    { role: 'assistant', tool_calls: [{ id: 'first', function: { name: 'write_file', arguments: '{"path":"src/a.js","content":"a"}' } }] },
    { role: 'tool', name: 'write_file', tool_call_id: 'first', content: JSON.stringify({ ok: true, path: 'src/a.js', sha256: digest }) },
    { role: 'system', content: '[PRIOR TURN OUTCOME]\n{"state":"failed","error":{"incompleteReason":"task_verification_repair_pending"}}' },
    { role: 'user', content: '现在什么进度？' },
    { role: 'assistant', content: 'A was written. B and the project check are outstanding.' },
    { role: 'user', content: prompt },
  ]
  const context = runtimeContext('unused', {
    job: { id: 'continue-partial', origin: 'chat', prompt, userPrompt: prompt },
    messages, intentMode: 'execute', toolSpecs: SERVER_TOOL_SPECS,
  })
  const prepared = await prepareToolsLoopRuntime(context)
  inspectRuntime(prepared, state => {
    assert.deepEqual([...state.pendingMutationTargets], ['src/a.js'])
    assert.deepEqual(state.requestedMutationContract.missing(), ['src/b.js'])
    assert.equal(state.mutationContentBinding.readMatches('src/a.js', { sha256: 'b'.repeat(64) }), false)
    assert.match(state.executionIntentText, /Run npm test/)
    assert.equal(state.hasRequiredExecutionEvidence(), false)
    assert.deepEqual(state.finalAnswerToolEvidence, [])
  })
})

test('runtime preparation rejects incomplete built-in dispatch before opening the ledger', async () => {
  const context = runtimeContext('incomplete', {
    getDefaultLedger: () => assert.fail('invalid dispatch must stop before opening storage'),
  })
  const toolDispatch = { ...context.tools.dispatch, isWebSearchReady: null }
  await assert.rejects(prepareToolsLoopRuntime(context.withOverrides({ toolDispatch })), {
    code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.isWebSearchReady', retryable: false,
  })
})

test('the host ledger factory is lazy and only serves the default executor', async () => {
  const ledger = getSideEffectExecutionLedger()
  let calls = 0
  const getDefaultLedger = () => {
    calls++
    return ledger
  }
  for (const [options, expected] of [
    [{ executeTool: async () => ({ ok: true }) }, null],
    [{ sideEffectLedger: null }, null],
    [{ sideEffectLedger: ledger }, ledger],
    [{}, ledger],
  ]) {
    const context = runtimeContext('done', { ...options, getDefaultLedger })
    assert.equal(calls, 0)
    const prepared = await prepareToolsLoopRuntime(context)
    inspectRuntime(prepared, state => assert.equal(state.sideEffectLedger, expected))
  }
  assert.equal(calls, 1)
  await assert.rejects(prepareToolsLoopRuntime(runtimeContext('missing', { getDefaultLedger: null })), {
    code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'getDefaultLedger', retryable: false,
  })
})

test('prepared Tools Loop runtime is opaque and executes the initialized state once', async () => {
  const context = runtimeContext()
  const prepared = await prepareToolsLoopRuntime(context)

  assert.equal(Object.isFrozen(prepared), true)
  assert.equal(Object.getPrototypeOf(prepared), null)
  assert.deepEqual(Reflect.ownKeys(prepared), [])
  const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
  assert.deepEqual(terminal, { terminal: false })
  assert.equal(Object.isFrozen(terminal), true)
  assert.equal(inspectRuntime(prepared, (state) => {
    assert.strictEqual(state.context, context)
    assert.equal(state.iter, 0)
    assert.equal(state.maxIters, 1)
    assert.equal(state.iteration, null)
    return 'initialized'
  }), 'initialized')

  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'prepared loop complete')
  await assert.rejects(
    executePreparedToolsLoop(prepared),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
  assert.throws(
    () => inspectRuntime(prepared, () => {}),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
})

test('prepared Tools Loop runtime rejects forged handles and reentrant consumption', async () => {
  const forged = Object.freeze(Object.create(null))
  assert.throws(
    () => consumePreparedToolsLoopTerminalOutcome(forged),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )
  await assert.rejects(
    executePreparedToolsLoop(forged),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )
  assert.throws(
    () => inspectRuntime(forged, null),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )

  const prepared = await prepareToolsLoopRuntime(runtimeContext('reentrant guard complete'))
  assert.throws(
    () => inspectRuntime(prepared, () => {
      inspectRuntime(prepared, () => {})
    }),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
  assert.throws(
    () => inspectRuntime(prepared, null),
    hasCode('TOOLS_LOOP_RUNTIME_OPERATION_INVALID'),
  )
  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'reentrant guard complete')
})

test('runToolsLoopCore composes preparation and one-shot execution', async () => {
  const result = await runToolsLoopCore(runtimeContext('composed loop complete'))
  assert.equal(result.text, 'composed loop complete')
})

test('prepared execution preserves an initialization-phase terminal outcome', async () => {
  let modelCalls = 0
  const restoredText = '已恢复终止结果。'
  const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'already completed' }],
        toolCalls: [],
        artifactIds: [],
        iterations: 2,
        final: {
          text: restoredText,
          incomplete: true,
          iterations: 2,
        },
      },
    }),
    runModel: async () => {
      modelCalls += 1
      return { content: 'unexpected model result', toolCalls: [] }
    },
  }))

  const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
  assert.equal(Object.isFrozen(terminal), true)
  assert.deepEqual(Reflect.ownKeys(terminal), ['terminal', 'value'])
  assert.equal(terminal.terminal, true)
  const result = await terminal.value
  assert.equal(result.text, restoredText)
  assert.equal(result.resumed, true)
  assert.equal(result.iterations, 2)
  assert.equal(modelCalls, 0)
  await assert.rejects(
    executePreparedToolsLoop(prepared),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
})

test('restored terminal checkpoints follow the current runtime locale', async (t) => {
  const cases = [
    {
      locale: 'en',
      restoredText: '任务尚未完成。请重试。',
      expected: /The task is incomplete/i,
      rejected: /[\u3400-\u9fff]/u,
    },
    {
      locale: 'zh',
      restoredText: 'The task is incomplete. Retry to continue.',
      expected: /任务尚未完成/u,
      rejected: /The task is incomplete/i,
    },
  ]

  for (const scenario of cases) {
    await t.test(scenario.locale, async () => {
      let modelCalls = 0
      const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
        job: {
          id: `restored-terminal-${scenario.locale}`,
          userId: `restored-terminal-${scenario.locale}-user`,
          origin: 'job',
          locale: scenario.locale,
          prompt: 'Answer once.',
        },
        loadCheckpoint: async () => ({
          state: {
            messages: [{ role: 'user', content: 'already completed' }],
            toolCalls: [],
            artifactIds: [],
            iterations: 2,
            final: {
              text: scenario.restoredText,
              incomplete: true,
              reason: 'legacy_incomplete',
              iterations: 2,
            },
          },
        }),
        runModel: async () => {
          modelCalls += 1
          return { content: 'unexpected model result', toolCalls: [] }
        },
      }))

      const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
      assert.equal(terminal.terminal, true)
      const result = await terminal.value
      assert.match(result.text, scenario.expected)
      assert.doesNotMatch(result.text, scenario.rejected)
      assert.equal(result.resumed, true)
      assert.equal(modelCalls, 0)
    })
  }
})

test('restored clarification prose follows the current runtime locale', async (t) => {
  const cases = [
    {
      locale: 'en',
      restoredText: '请提供缺少的范围。',
      expected: /More information is required/i,
      rejected: /[\u3400-\u9fff]/u,
    },
    {
      locale: 'zh',
      restoredText: 'Please provide the missing scope.',
      expected: /需要你补充信息/u,
      rejected: /Please provide the missing scope/i,
    },
  ]

  for (const scenario of cases) {
    await t.test(scenario.locale, async () => {
      const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
        job: {
          id: `restored-clarification-${scenario.locale}`,
          userId: `restored-clarification-${scenario.locale}-user`,
          origin: 'job',
          locale: scenario.locale,
          prompt: 'Answer once.',
        },
        loadCheckpoint: async () => ({
          state: {
            messages: [{ role: 'user', content: 'already paused' }],
            toolCalls: [],
            artifactIds: [],
            iterations: 2,
            final: {
              text: scenario.restoredText,
              paused: true,
              iterations: 2,
              clarification: {
                question: scenario.restoredText,
                message: scenario.restoredText,
                why: scenario.restoredText,
                blocker_kind: 'missing_info',
                options: ['npm run test'],
              },
            },
          },
        }),
      }))

      const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
      assert.equal(terminal.terminal, true)
      const result = await terminal.value
      assert.match(result.text, scenario.expected)
      assert.match(result.clarification.question, scenario.expected)
      assert.match(result.clarification.message, scenario.expected)
      assert.equal(result.clarification.why, '')
      assert.deepEqual(result.clarification.options, ['npm run test'])
      assert.doesNotMatch(result.text, scenario.rejected)
      assert.equal(result.resumed, true)
    })
  }
})

test('restored successful final without a current evidence review re-enters the model loop', async () => {
  let modelCalls = 0
  let reviewPromptObserved = false
  const prepared = await prepareToolsLoopRuntime(runtimeContext('unused', {
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'Apply and verify the requested fix.' }],
        toolCalls: [],
        artifactIds: [],
        iterations: 0,
        completionGuards: {
          executionEvidenceObserved: true,
          mutationExecutionObserved: true,
        },
        final: {
          text: 'stale unreviewed completion',
          iterations: 1,
        },
      },
    }),
    runModel: async ({ messages }) => {
      modelCalls += 1
      reviewPromptObserved = messages.some((message) => (
        String(message?.content || '').includes('[FINAL ANSWER EVIDENCE REVIEW REQUIRED]')
      ))
      return { content: 'reviewed recovery completion', toolCalls: [] }
    },
  }))

  assert.deepEqual(consumePreparedToolsLoopTerminalOutcome(prepared), { terminal: false })
  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'reviewed recovery completion')
  assert.equal(modelCalls, 1)
  assert.equal(reviewPromptObserved, true)
})

function unselectedArtifactLoopOptions(suffix) {
  const userId = `prepared-artifact-user-${suffix}`
  const sessionId = `prepared-artifact-session-${suffix}`
  const turnId = `prepared-artifact-turn-${suffix}`
  const artifactId = `prepared-artifact-${suffix}`
  const createDocx = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'create_docx')
  return {
    job: {
      id: turnId,
      userId,
      sessionId,
      origin: 'chat',
      prompt: 'Create and deliver the final Word document.',
      userPrompt: 'Create and deliver the final Word document.',
    },
    step: { id: turnId, kind: 'chat' },
    messages: [{ role: 'user', content: 'Create and deliver the final Word document.' }],
    toolSpecs: [createDocx],
    maxIters: 3,
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'Create and deliver the final Word document.' }],
        toolCalls: [],
        artifactIds: [artifactId],
        iterations: 0,
        completionGuards: {
          activeArtifactTools: ['create_docx'],
          requiredArtifactTools: ['create_docx'],
          artifactProvenance: [{
            artifactId,
            toolName: 'create_docx',
            verified: true,
            artifactType: 'docx',
          }],
          executionEvidenceObserved: true,
          mutationExecutionObserved: true,
        },
        final: {
          text: 'stale completion without deliverable selection',
          iterations: 1,
        },
      },
    }),
  }
}

test('restored successful final with an unselected artifact enters set_deliverables first', async () => {
  let modelCalls = 0
  const forcedToolChoices = []
  const prepared = await prepareToolsLoopRuntime(createHostLoopContext({
    ...unselectedArtifactLoopOptions('prose'),
    runModel: async ({ toolChoice }) => {
      modelCalls += 1
      forcedToolChoices.push(toolChoice?.function?.name || null)
      return { content: 'completion attempted without selecting the recovered artifact', toolCalls: [] }
    },
  }))

  assert.deepEqual(consumePreparedToolsLoopTerminalOutcome(prepared), { terminal: false })
  const result = await executePreparedToolsLoop(prepared)
  assert.notEqual(result.text, 'stale completion without deliverable selection')
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'deliverable_selection_missing')
  assert.ok(modelCalls > 0)
  assert.deepEqual(forcedToolChoices, Array(modelCalls).fill('set_deliverables'))
})

async function runDeliverableSelectionAttempts(options, attempts, restored = null) {
  const requests = []
  const outcomes = []
  const checkpoints = []
  let dispatches = 0
  const prepared = await prepareToolsLoopRuntime(createHostLoopContext({
    ...options,
    writeToolAudit: () => {},
    maxIters: 1,
    ...(restored ? { loadCheckpoint: async () => ({ state: structuredClone(restored) }) } : {}),
    saveCheckpoint: async (state) => { checkpoints.push(structuredClone(state)); return true },
    onToolCompleted: async ({ result }) => { outcomes.push(result.code) },
    executeTool: async () => { dispatches += 1; return { ok: false, code: 'fixture_must_not_dispatch' } },
    runModel: async ({ toolChoice }) => {
      requests.push(toolChoice?.function?.name || toolChoice || null)
      const attempt = attempts[requests.length - 1]
      return attempt ? { content: '', toolCalls: [{ id: attempt.id, type: 'function', function: {
        name: 'set_deliverables', arguments: JSON.stringify(attempt.args),
      } }] } : { content: 'Processing is finished.', toolCalls: [] }
    },
  }))
  const result = await executePreparedToolsLoop(prepared)
  return { requests, outcomes, checkpoints, result, dispatches }
}

test('schema-rejected deliverable attempts consume the two allowed tries even across restart', async () => {
  const options = unselectedArtifactLoopOptions('schema-restart')
  const first = { id: 'invalid-selection-1', args: { artifact_ids: 1 } }
  const second = { id: 'invalid-selection-2', args: { artifact_ids: 2 } }
  const original = await runDeliverableSelectionAttempts(options, [first, second])
  assert.deepEqual(original.outcomes, ['tool_arguments_validation_failed', 'tool_arguments_validation_failed'])
  assert.deepEqual(original.requests, ['set_deliverables', 'set_deliverables'])
  assert.equal(original.dispatches, 0)
  assert.equal(original.result.incomplete, true)
  assert.equal(original.result.reason, 'deliverable_selection_missing')
  assert.deepEqual(original.result.deliveryArtifactIds, [])
  const afterFirst = original.checkpoints.find(({ toolCalls }) => toolCalls?.some((call) => (
    call.id === first.id && call.checkpointStatus === 'completed'
  )))
  assert.equal(afterFirst?.completionGuards?.deliverableSelectionRetries, 1)
  assert.equal(original.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)

  const resumed = await runDeliverableSelectionAttempts(options, [second], afterFirst)
  assert.deepEqual(resumed.requests, ['set_deliverables'], 'only the one unspent attempt remains after restart')
  assert.deepEqual(resumed.outcomes, ['tool_arguments_validation_failed'])
  assert.equal(resumed.dispatches, 0)
  assert.equal(resumed.result.incomplete, true)
  assert.equal(resumed.result.reason, 'deliverable_selection_missing')
  assert.deepEqual(resumed.result.deliveryArtifactIds, [])
  assert.equal(resumed.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)
})

test('a restored artifact cannot be delivered without host ownership lookup', async () => {
  const options = unselectedArtifactLoopOptions('missing-lookup')
  const { state } = await options.loadCheckpoint()
  const attempt = { id: 'no-ownership', args: { artifact_ids: state.artifactIds } }
  const result = await runDeliverableSelectionAttempts({ ...options, toolDispatch: {} }, [attempt])
  assert.equal(result.outcomes[0], 'deliverable_scope_unavailable')
  assert.deepEqual(result.result.deliveryArtifactIds, [])
  assert.equal(result.dispatches, 0)
})

test('a host-rejected selection consumes only one attempt', async () => {
  const attempts = [
    { id: 'wrong-artifact-owner', args: { artifact_ids: ['not-an-owned-artifact'] } },
    { id: 'invalid-selection', args: { artifact_ids: 2 } },
  ]
  const result = await runDeliverableSelectionAttempts(unselectedArtifactLoopOptions('wrong-owner'), attempts)
  assert.deepEqual(result.outcomes, ['deliverable_artifact_scope_mismatch', 'tool_arguments_validation_failed'])
  assert.deepEqual(result.requests, ['set_deliverables', 'set_deliverables'])
  assert.equal(result.dispatches, 0)
  assert.equal(result.result.reason, 'deliverable_selection_missing')
  assert.equal(result.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)
})

test('valid selection and safe fallback still deliver only the verified artifact owned by this turn', async () => {
  for (const fallback of [false, true]) {
    const options = unselectedArtifactLoopOptions(`verified-${fallback}`)
    const { userId, sessionId, id: turnId } = options.job
    const { state } = await options.loadCheckpoint()
    const [id] = state.artifactIds
    createUser({ id: userId, email: `delivery-${fallback}@example.invalid` })
    upsertSession({ id: sessionId, userId, title: 'Isolated delivery fixture' })
    const filename = `${id}.docx`
    appendTurnArtifact({ id, userId, sessionId, turnId, type: 'docx', title: 'Fixture', filename, url: `/api/artifacts/${filename}` })

    const result = await runDeliverableSelectionAttempts(options, [
      { id: 'invalid-selection-1', args: { artifact_ids: 1 } },
      { id: 'selection-attempt-2', args: { artifact_ids: fallback ? 2 : [id] } },
    ])
    assert.deepEqual(result.result.deliveryArtifactIds, [id])
    assert.notEqual(result.result.incomplete, true)
    assert.deepEqual(result.requests, ['set_deliverables', 'set_deliverables', null])
    assert.deepEqual(result.outcomes, [
      'tool_arguments_validation_failed', fallback ? 'tool_arguments_validation_failed' : undefined,
    ])
    assert.equal(result.dispatches, 0)
    const finalCheckpoint = result.checkpoints.at(-1)
    assert.equal(finalCheckpoint?.completionGuards?.deliverableSelectionRetries, 0)
    assert.deepEqual(finalCheckpoint?.deliveryArtifactIds, [id])
    assert.equal(finalCheckpoint?.final?.text, 'Processing is finished.')
    assert.notEqual(finalCheckpoint?.final?.incomplete, true)

    const beforeAnswer = result.checkpoints.find((state) => state.deliveryArtifactIds?.includes(id)
      && !state.modelInvocation && !state.final)
    assert.ok(beforeAnswer, 'capture the first durable choice before a final model request exists')
    const resumed = await runDeliverableSelectionAttempts(options, [], beforeAnswer)
    assert.deepEqual(resumed.requests, [null], 'exactly one normal final request after restoring the choice')
    assert.deepEqual(resumed.outcomes, [])
    assert.equal(resumed.dispatches, 0)
    assert.notEqual(resumed.result.incomplete, true)
    assert.deepEqual(resumed.result.deliveryArtifactIds, [id])
    assert.deepEqual(resumed.checkpoints.at(-1)?.deliveryArtifactIds, [id])
    assert.equal(beforeAnswer.completionGuards?.deliverableFinalAnswerIteration, beforeAnswer.iterations + 1)

    const inFlight = result.checkpoints.find((state) => state.deliveryArtifactIds?.includes(id)
      && state.modelInvocation?.status === 'in_flight')
    assert.ok(inFlight, 'capture an already-fenced final request from the same run')
    let retried = 0
    await assert.rejects(runToolsLoopCore(createHostLoopContext({
      ...options,
      maxIters: 1,
      loadCheckpoint: async () => ({ state: structuredClone(inFlight) }),
      runModel: async () => { retried += 1; return { content: 'Must not be requested.', toolCalls: [] } },
    })), (error) => {
      assert.ok(['MODEL_REQUEST_OUTCOME_UNKNOWN', 'MODEL_REQUEST_CONTEXT_DRIFT'].includes(error.code), error.code)
      assert.equal(error.modelRequestId, inFlight.modelInvocation.id, error.stack)
      assert.equal(error.unsafeToReplay, true)
      return true
    })
    assert.equal(retried, 0)

    const legacy = structuredClone(beforeAnswer)
    delete legacy.completionGuards.deliverableFinalAnswerIteration
    const unowned = { ...structuredClone(beforeAnswer), deliveryArtifactIds: ['outside-this-turn'] }
    const distant = structuredClone(beforeAnswer)
    distant.completionGuards.deliverableFinalAnswerIteration += 100
    for (const invalidWindow of [legacy, unowned, distant]) {
      const unavailable = await runDeliverableSelectionAttempts(options, [], invalidWindow)
      assert.deepEqual(unavailable.requests, ['none'], 'no normal answer window without both a valid slot and receipt')
      assert.equal(unavailable.result.incomplete, true)
      assert.equal(unavailable.result.reason, 'iteration_limit_reached')
      assert.deepEqual(unavailable.result.deliveryArtifactIds, [])
    }
    const terminalResult = await runDeliverableSelectionAttempts(options, [], finalCheckpoint)
    assert.deepEqual(terminalResult.requests, [])
    assert.deepEqual(terminalResult.result.deliveryArtifactIds, [id])
  }
})
