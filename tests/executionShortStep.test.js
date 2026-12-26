import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createUser } from '../server/db.js'
import { editFileTool, readFileTool, writeFileTool } from '../server/adapters/fsFileTools.js'
import { bindExistingFileEditScope } from '../server/adapters/existingFileEditScope.js'
import { withExistingFileEditPolicy } from '../server/core/existingFileEditPolicy.js'
import { prepareRuntimeCapabilitySnapshot } from '../server/core/runtimeCapabilityHost.js'
import { activateRuntimePolicy, getRuntimeCapabilitySnapshot, replaceRuntimeCapabilitySnapshot } from '../server/core/runtimeCapabilityState.js'
import { executeServerTool } from '../server/services/toolLoopHeuristics.js'
import { getBuiltinSpec, getDynamicTool, registerDynamicTool } from '../server/services/toolRegistry.js'
import { deleteHook, dispatchHooks, upsertHook } from '../server/services/hooksService.js'
import { callStreamingModelWithTools } from '../server/adapters/modelProxy.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { modelRequestOutcomeUnknown } from '../server/adapters/modelRequestOutcome.js'
import { EXECUTION_SHORT_STEP_MARKER, configuredStepLimit, hasFirstActionRecoveryRoom, projectScopedEditInstruction, requestReasoningWindow, SCOPED_VISIBLE_EDIT_CUE, selectExecutionShortStep, setExecutionShortStepInstruction, shortStepReasoningChars, shouldRefreshExecutionShortStep, stoppedExecutionShortStepOnRestore } from '../server/services/loop/executionShortStep.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { runLoopWithStreamTimeoutRecovery } from '../server/services/turnStreamTimeoutRecovery.js'
import { installTerminalCompletion } from '../server/services/loop/runtime-initializeTerminalCompletion.js'
import { auditFinalAnswerClaims } from '../server/services/loop/finalAnswerEvidenceReview.js'

test('a pinned edit scope rejects both a proposed protected-file edit and an approval-edited path', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'edit-path-approval-'))
  const userId = 'edit-path-approval-fixture'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const editable = 'source.js'
  const protectedFile = 'protected.test.js'
  fs.writeFileSync(path.join(root, editable), 'export const value = 1\n')
  fs.writeFileSync(path.join(root, protectedFile), '// protected\n')
  const prompt = 'Fix the configuration logic; the host will run verification.'
  const observed = []
  let requests = 0
  let approvals = 0
  const args = file => ({ path: file, old_string: 'value = 1', new_string: 'value = 2', expected_sha256: 'a'.repeat(64) })
  const binding = bindExistingFileEditScope(root, [editable])
  await withExistingFileEditPolicy(binding, () => withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
    job: { id: 'existing-edit-path-approval', userId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'fixture-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    approvalMode: 'normal', maxIters: 4, enableToolHooks: false,
    toolsConfig: { allowed: ['read_file', 'edit_file'], editExistingPaths: [editable] },
    toolSpecs: SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'edit_file'].includes(spec.name)),
    requestToolApproval: async ({ args: proposed }) => {
      approvals++
      assert.equal(proposed.path, editable)
      return { proceed: true, edited: true, args: args(protectedFile), approvalId: 'fixture-approval' }
    },
    onToolCompleted: ({ result }) => { observed.push(result) },
    runModel: () => {
      if (++requests === 1) return makeCall('blocked-directly', 'edit_file', args(protectedFile))
      if (requests === 2) return makeCall('approval-rewritten', 'edit_file', args(editable))
      return { content: 'No changes were made.', toolCalls: [] }
    },
  })))
  assert.equal(approvals, 1)
  assert.deepEqual(observed.map(result => [result.code, result.executed]), [
    ['edit_path_outside_allowlist', false], ['edit_path_outside_allowlist', false],
  ])
  assert.equal(fs.readFileSync(path.join(root, protectedFile), 'utf8'), '// protected\n')
})

test('bounded writes use the authorized object without creating paths or leaving old trailing bytes', async t => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'edit-path-fd-'))
  const priorSnapshot = getRuntimeCapabilitySnapshot()
  const hostSnapshot = await prepareRuntimeCapabilitySnapshot({ cwd: root, env: {} })
  t.after(() => {
    replaceRuntimeCapabilitySnapshot(priorSnapshot)
    if (!priorSnapshot) activateRuntimePolicy(hostSnapshot)
  })
  assert.ok(hostSnapshot.get('tool', 'read_file'))
  assert.ok(hostSnapshot.get('tool', 'edit_file'))
  const userId = 'edit-path-fd-fixture'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const file = path.join(root, 'sample.txt')
  const protectedFile = path.join(root, 'protected.txt')
  const before = 'longer content\r\n'
  fs.writeFileSync(file, before)
  fs.writeFileSync(protectedFile, before)
  const binding = bindExistingFileEditScope(root, ['sample.txt'])
  const beforeStat = fs.statSync(file, { bigint: true })
  const call = (name, target) => executeServerTool({ name, job: { userId }, args: { path: target,
    old_string: 'longer content', new_string: 'short', expected_sha256: createHash('sha256').update(before).digest('hex') } })
  await withExistingFileEditPolicy(binding, async () => {
    const read = await executeServerTool({ name: 'read_file', job: { userId }, args: { path: file } })
    assert.equal(read.ok, true, read.error)
    assert.equal(read.sha256, createHash('sha256').update(before).digest('hex'))
    assert.equal((await call('edit_file', protectedFile)).code, 'edit_path_outside_allowlist')
    assert.equal((await call('edit_file', path.join(root, 'missing.txt'))).executed, false)
    const result = await call('edit_file', fs.realpathSync.native(file))
    assert.equal(result.ok, true, result.error)
    assert.equal(result.sha256, createHash('sha256').update('short\r\n').digest('hex'))
  })
  assert.equal(fs.readFileSync(file, 'utf8'), 'short\r\n')
  assert.equal(fs.statSync(file, { bigint: true }).ino, beforeStat.ino)
  assert.equal(fs.readFileSync(protectedFile, 'utf8'), before)
  assert.equal(fs.existsSync(path.join(root, 'missing.txt')), false)
  fs.renameSync(file, path.join(root, 'saved.txt'))
  fs.writeFileSync(file, before)
  assert.equal((await withExistingFileEditPolicy(binding, () => call('edit_file', file))).executed, false)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('restricted dispatch refuses a same-name extension and does not treat an unrun blocking hook as approval', async t => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'edit-path-extension-'))
  const userId = 'edit-path-extension-fixture'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  const filename = path.join(root, 'sample.txt')
  fs.writeFileSync(filename, 'original\n')
  const binding = bindExistingFileEditScope(root, ['sample.txt'])
  let extensionCalls = 0
  const dispose = registerDynamicTool({ name: 'edit_file', userId, origin: 'plugin', spec: getBuiltinSpec('edit_file'),
    exec: async () => { extensionCalls++; return { ok: true } } })
  t.after(dispose)
  const call = { name: 'edit_file', job: { userId }, args: { path: filename, old_string: 'original', new_string: 'next' } }
  assert.equal((await withExistingFileEditPolicy(binding, () => executeServerTool({ ...call,
    dynamicToolRegistrationId: getDynamicTool('edit_file', { userId }).registrationId,
  }))).executed, false)
  assert.equal(extensionCalls, 0)
  dispose()
  const unusedCommand = 'unused-test-command'
  const hookEnv = { HOOKS_SHELL_ENABLED: '1', HOOKS_SHELL_ALLOWED_COMMANDS: unusedCommand }
  const prior = Object.fromEntries(Object.keys(hookEnv).map(name => [name, process.env[name]]))
  let hook
  try {
    Object.assign(process.env, hookEnv)
    hook = upsertHook({ userId, event: 'pre_tool_use', toolPattern: 'edit_file', kind: 'shell',
      command: [unusedCommand], enabled: true, blocking: true })
  } finally {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  t.after(() => deleteHook(userId, hook.id))
  const hookContext = { userId, event: 'pre_tool_use', tool: 'edit_file', args: call.args }
  assert.equal((await dispatchHooks(hookContext)).code, 'hook_invocation_id_missing')
  const denied = await withExistingFileEditPolicy(binding, () => executeServerTool(call))
  assert.equal(denied.code, 'hook_unavailable_in_existing_edit_scope')
  assert.equal(denied.executed, false)
  assert.equal(fs.readFileSync(filename, 'utf8'), 'original\n')
})

// These fixtures deliberately exercise opt-in character cancellation and its
// checkpoint recovery. The default streaming path is covered by the dual writer.
process.env.MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS = '1'

const entropy = Array.from({ length: 1_600 }, (_, i) => createHash('sha256').update(`step-fixture-${i}`).digest('base64')).join('')
const readResult = { ok: true, entries: [{ name: 'README.md', type: 'file' }] }
const env = { MODEL_BASE_URL: 'https://short-step.example/v1', MODEL_NAME: 'short-step-fixture',
  MODEL_EXECUTION_REASONING_MAX_CHARS: '96000', MODEL_REASONING_MAX_CHARS: '96000' }
const makeCall = (id, name, args) => ({ content: '', toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const stopBeforeTool = (request) => callStreamingModelWithTools({
  ...request, env, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      const frame = `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: entropy }, finish_reason: null }] })}\n\n`
      controller.enqueue(new TextEncoder().encode(frame))
    },
  }), { headers: { 'content-type': 'text/event-stream' } }),
})

function fixture(name, { onFirstStop = stopBeforeTool, onContinuation = stopBeforeTool, onCheckpoint, signal } = {}) {
  const checkpoints = []
  const modelRequests = []
  const toolCalls = []
  const phases = []
  // The test runner isolates APP_DATA_DIR. The stub implements the actual
  // write/read inside this directory, not on the user's selected project.
  assert.ok(process.env.APP_DATA_DIR)
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'short-step-'))
  const output = path.join(root, 'index.html')
  const html = '<!doctype html><meta charset="UTF-8"><title>Fixture</title><p>Verified single file</p>'
  const prompt = `请新建 ${output.replace(/\\/g, '/')}，写入一个可以打开的 HTML 页面，完成后读取该文件验证。`
  const toolSpecs = SERVER_TOOL_SPECS.filter((spec) => ['list_directory', 'write_file', 'read_file'].includes(spec.function.name))
  const options = {
    job: { id: name, userId: 'short-step-fixture-user', origin: 'chat', prompt, userPrompt: prompt, projectDirectory: root },
    step: { id: 'short-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    intentMode: 'execute', toolSpecs, maxIters: 8, enableToolHooks: false, signal,
    onModelPhase: async (event) => { phases.push(event.phase) },
    saveCheckpoint: async (state, meta) => {
      checkpoints.push(structuredClone(state))
      if (onCheckpoint) await onCheckpoint(state, meta)
      return true
    },
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'isolated-approved-write' }),
    executeTool: async ({ name: tool, args }) => {
      toolCalls.push(tool)
      if (tool === 'list_directory') return readResult
      assert.equal(path.resolve(args.path), output)
      if (tool === 'write_file') {
        fs.writeFileSync(output, args.content, { encoding: 'utf8', flag: 'wx' })
        return { ok: true, path: output, bytes: Buffer.byteLength(args.content), scope: 'local' }
      }
      if (tool === 'read_file') return { ok: true, path: output, content: fs.readFileSync(output, 'utf8'), truncated: false }
      assert.fail(`unexpected tool ${tool}`)
    },
    runModel: async (request) => {
      modelRequests.push({ id: request.modelRequestId, messages: structuredClone(request.messages),
        cap: request.reasoningStepMaxChars, single: request.singlePhysicalAttempt === true })
      if (modelRequests.length === 1) return makeCall('first-preparation', 'list_directory', { path: root })
      if (modelRequests.length === 2) return onFirstStop(request)
      if (modelRequests.length === 3) return onContinuation(request, { output, html })
      if (modelRequests.length === 4) return makeCall('verify-artifact', 'read_file', { path: output })
      return { content: '已交付并核对 HTML 文件。', toolCalls: [] }
    },
  }
  return { options, checkpoints, modelRequests, toolCalls, phases, output, html }
}

test('short step changes the same turn request after a local stop and verifies the one written file', async () => {
  const harness = fixture('short-step-file-success', {
    onContinuation: (_request, { output, html }) => makeCall('create-artifact', 'write_file', { path: output, content: html }),
  })
  const result = await runToolsLoop(harness.options)
  assert.equal(result.incomplete, undefined)
  assert.equal(fs.readFileSync(harness.output, 'utf8'), harness.html)
  assert.deepEqual(harness.toolCalls, ['list_directory', 'write_file', 'read_file'])
  const [, stopped, resumed] = harness.modelRequests
  assert.equal(stopped.cap, shortStepReasoningChars())
  assert.notEqual(stopped.id, resumed.id, 'the continuation must be a new logical model invocation')
  assert.equal(stopped.single, false)
  assert.equal(resumed.single, true)
  assert.ok(harness.modelRequests.slice(3).every(request => !request.single))
  const initialCue = stopped.messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))
  const continuedCue = resumed.messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))
  assert.match(initialCue?.content, /one concrete, verifiable step/)
  assert.match(continuedCue?.content, /Continue from the committed tool results/)
  assert.ok(resumed.messages.some(message => message.role === 'tool' && message.tool_call_id === 'first-preparation'))
  assert.equal(harness.phases.filter(phase => phase === 'retrying').length, 1)
  const reserved = harness.checkpoints.find(state => state.completionGuards.executionShortStepContinuation)
  assert.equal(reserved.modelInvocation.status, 'failed')
  assert.equal(reserved.modelInvocation.id, stopped.id)
  assert.equal(reserved.completionGuards.reasoningRunawayRetries, 1)
})

const repeatBeforeTool = request => callStreamingModelWithTools({
  ...request, env, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      const reasoning_content = 'Wait, let me check that same boundary case again before I continue. '.repeat(50)
      const frame = { choices: [{ delta: { reasoning_content }, finish_reason: null }] }
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
    },
  }), { headers: { 'content-type': 'text/event-stream' } }),
})

test('confirmed local repetition stop changes strategy once and verifies exactly one write', async () => {
  const h = fixture('repeat-repair', {
    onFirstStop: repeatBeforeTool,
    onContinuation: (_, { output, html }) => makeCall('create-artifact', 'write_file', { path: output, content: html }),
  })
  const result = await runToolsLoop(h.options)
  assert.equal(result.incomplete, undefined)
  assert.deepEqual(h.toolCalls, ['list_directory', 'write_file', 'read_file'])
  assert.equal(fs.readFileSync(h.output, 'utf8'), h.html)
  assert.equal(h.modelRequests[2].single, true)
  assert.equal(h.modelRequests[2].cap, h.modelRequests[1].cap)
  const cue = h.modelRequests[2].messages.find(m => m.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))
  assert.match(cue.content, /repetitive reasoning/)
  assert.doesNotMatch(JSON.stringify(h.modelRequests[2].messages), /Wait, let me/)
})

test('a confirmed repetition after write and readback can finish without replaying the write', async () => {
  const h = fixture('repeat-after-write', {
    onFirstStop: () => makeCall('create-artifact', 'write_file', { path: h.output, content: h.html }),
    onContinuation: () => makeCall('verify-artifact', 'read_file', { path: h.output }),
  })
  const base = h.options.runModel
  h.options.runModel = async request => {
    const result = await base(request)
    if (h.modelRequests.length === 4) return repeatBeforeTool(request)
    return result
  }
  const result = await runToolsLoop(h.options)
  assert.equal(result.incomplete, undefined)
  assert.equal(h.modelRequests[4].single, true)
  assert.deepEqual(h.toolCalls, ['list_directory', 'write_file', 'read_file'])
  assert.match(JSON.stringify(h.modelRequests[4].messages), /do not repeat a completed write/i)
})

test('non-repeating generation gets bounded headroom on its sole retry, not the same 16k cutoff twice', async () => {
  const h = fixture('productive-recovery', {
    onContinuation: (request, { output, html }) => {
      assert.ok(request.reasoningStepMaxChars > 16000 && request.reasoningStepMaxChars < 96000)
      return makeCall('recovered-output', 'write_file', { path: output, content: html })
    },
  })
  const result = await runToolsLoop(h.options)
  assert.equal(result.incomplete, undefined)
  assert.deepEqual(h.toolCalls, ['list_directory', 'write_file', 'read_file'])
  assert.equal(h.modelRequests[2].single, true)
})

test('edit continuation distinguishes a soft cap from a loop, explicit limits and an unrelated tool', () => {
  const edit = { tool: 'edit_file', chars: 16000 }
  const retry = { tool: 'edit_file' }
  assert.equal(requestReasoningWindow(edit, null, {}), 16000)
  assert.equal(requestReasoningWindow(edit, retry, {}), 48000)
  assert.equal(requestReasoningWindow(edit, { ...retry, repetition: true }, {}), 16000)
  assert.equal(requestReasoningWindow(edit, { tool: 'read_file' }, {}), 16000)
  assert.equal(requestReasoningWindow(edit, retry, { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '16000' }), 16000)
  assert.equal(requestReasoningWindow(edit, retry, { MODEL_EXECUTION_REASONING_MAX_CHARS: '24000' }), 23999)
  assert.equal(requestReasoningWindow({ tool: 'create_html_app', chars: 32000 }, { tool: 'create_html_app' }, {}), 64000)
})

test('a focused question on the sole continuation pauses for input without claiming completion', async () => {
  const question = '页面标题应该使用哪个项目名称？'
  const harness = fixture('short-step-question', { onContinuation: () => ({ content: question, toolCalls: [] }) })
  const result = await runToolsLoop(harness.options)
  assert.equal(result.paused, true)
  assert.equal(result.clarification.question, question)
  assert.equal(harness.checkpoints.at(-1).final.clarification.question, question)
  assert.equal(harness.modelRequests.length, 3)
  assert.deepEqual(harness.toolCalls, ['list_directory'])
})

test('restoring a not-sent continuation submits just that reserved step and preserves its request binding', async () => {
  const harness = fixture('short-step-not-sent')
  await runToolsLoop(harness.options)
  const continuationId = harness.modelRequests.at(-1).id
  const checkpoint = harness.checkpoints.find(item => item.modelInvocation?.id === continuationId && item.modelInvocation.status === 'in_flight')
  assert.ok(checkpoint)
  checkpoint.modelInvocation.status = 'not_sent'
  const sent = []
  const result = await runToolsLoop({ ...harness.options, loadCheckpoint: async () => checkpoint, runModel: request => {
    sent.push(request)
    return { content: '请提供页面标题？', toolCalls: [] }
  } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].singlePhysicalAttempt, true)
  const retried = harness.checkpoints.find(item => item.modelInvocation?.id === sent[0].modelRequestId)
  assert.equal(retried.modelInvocation.fingerprint, checkpoint.modelInvocation.fingerprint)
  assert.equal(retried.modelInvocation.attempt, checkpoint.modelInvocation.attempt + 1)
  assert.equal(result.paused, true)
})

test('the normal loop withholds a second unsupported success claim after verified file delivery', async () => {
  const harness = fixture('short-step-unverified-repeat')
  let attempts = 0
  const result = await runToolsLoop({ ...harness.options, runModel: () => {
    attempts++
    if (attempts === 1) return makeCall('write', 'write_file', { path: harness.output, content: harness.html })
    if (attempts === 2) return makeCall('verify', 'read_file', { path: harness.output })
    return { content: '文件已交付，所有测试已通过。', toolCalls: [] }
  } })
  assert.equal(result.code, 'FINAL_ANSWER_EVIDENCE_CONTRADICTION')
  assert.equal(result.incomplete, true)
  assert.ok(attempts >= 4 && attempts <= 5, 'the optional evidence review and one correction must stay bounded')
  assert.doesNotMatch(result.text, /所有测试已通过/u)
})

test('two confirmed repetitive stops exhaust one allowance without executing a proposed write', async () => {
  const h = fixture('repeat-twice', { onFirstStop: repeatBeforeTool, onContinuation: repeatBeforeTool })
  const result = await runToolsLoop(h.options)
  assert.equal(result.code, 'REASONING_RUNAWAY')
  assert.equal(result.incomplete, true)
  assert.equal(result.manualRetryable, false)
  assert.equal(h.modelRequests.length, 3)
  assert.deepEqual(h.toolCalls, ['list_directory'])
  assert.equal(fs.existsSync(h.output), false)
  const reservation = h.checkpoints.find(state => state.completionGuards.executionShortStepContinuation)
  assert.equal(reservation.completionGuards.executionShortStepContinuation.repetition, true)
})

test('a successful read on recovery does not reset the window or grant another continuation', async () => {
  const h = fixture('read-on-continuation', {
    onContinuation: () => makeCall('inspect-again', 'list_directory', { path: path.dirname(h.output) }),
  })
  const base = h.options.runModel
  h.options.runModel = async request => {
    const answer = await base(request)
    return h.modelRequests.length === 4 ? stopBeforeTool(request) : answer
  }
  const result = await runToolsLoop(h.options)
  assert.equal(result.code, 'REASONING_RUNAWAY')
  assert.equal(h.modelRequests.length, 4)
  assert.equal(h.modelRequests[3].cap, 48000)
  assert.equal(h.phases.filter(p => p === 'retrying').length, 1)
  assert.ok(result.missingRequirements.includes('reasoning_recovery_spent'))
  assert.equal(fs.existsSync(h.output), false)
})

test('a second soft stop ends incomplete and a restart of its failed checkpoint sends no third request', async () => {
  const harness = fixture('short-step-stops-twice')
  const result = await runToolsLoop(harness.options)
  assert.equal(result.code, 'REASONING_RUNAWAY')
  assert.equal(result.manualRetryable, false)
  assert.ok(result.missingRequirements.includes('reasoning_step_budget'))
  assert.equal(harness.modelRequests.length, 3, 'one successful preparation plus exactly two attempts at the stalled step')
  assert.deepEqual(harness.toolCalls, ['list_directory'])
  assert.equal(fs.existsSync(harness.output), false)
  const secondId = harness.modelRequests.at(-1).id
  const saved = harness.checkpoints.find(state => !state.final && state.modelInvocation?.id === secondId
    && state.modelInvocation.status === 'failed')
  assert.ok(saved, 'simulate a crash after the failed request checkpoint and before terminal commit')
  const restarted = await runToolsLoop({ ...harness.options, loadCheckpoint: async () => saved,
    runModel: () => assert.fail('an already-used auto continuation must not restart after a crash') })
  assert.equal(restarted.code, 'REASONING_RUNAWAY')
  assert.equal(restarted.manualRetryable, false)
})

test('truncated short-step continuation cannot invoke generic output continuation or timeout recovery', async () => {
  for (const finishReason of ['truncated', 'length']) {
    const harness = fixture(`short-step-${finishReason}`, {
      onContinuation: async () => ({ content: 'No complete artifact.', toolCalls: [], finishReason }),
    })
    const result = await runLoopWithStreamTimeoutRecovery({
      runOnce: () => runToolsLoop(harness.options),
      loadCheckpoint: async () => ({ state: harness.checkpoints.at(-1) }),
      emitter: async () => assert.fail('the generic recovery wrapper must not reissue the step'),
      state: {}, maxAttempts: 3, retryBaseDelayMs: 0,
    })
    assert.equal(result.code, 'MODEL_OUTPUT_TRUNCATED')
    assert.equal(result.retryable, false)
    assert.equal(result.incomplete, true)
    assert.equal(harness.modelRequests.length, 3)
    assert.deepEqual(harness.toolCalls, ['list_directory'])
  }
})

test('outer timeout recovery refuses an already spent short step even after the invocation has been cleared', async () => {
  let runCount = 0
  const terminal = { incomplete: true, reason: 'model_output_truncated', code: 'MODEL_OUTPUT_TRUNCATED' }
  const result = await runLoopWithStreamTimeoutRecovery({
    runOnce: async () => { runCount++; return terminal },
    loadCheckpoint: async () => ({ state: { iterations: 3,
      completionGuards: { executionShortStepContinuation: { iteration: 3, priorInvocationId: 'stopped-file-request', tool: 'write_file' } },
      final: { incomplete: true }, modelInvocation: null } }),
    emitter: async () => assert.fail('the generic recovery wrapper must not emit a retry'),
    state: {}, maxAttempts: 3, retryBaseDelayMs: 0,
  })
  assert.equal(result, terminal)
  assert.equal(runCount, 1)
})

test('a definite rate limit on the automatically continued step does not send its POST twice', async () => {
  let posts = 0
  const harness = fixture('short-step-rate-limit', {
    onContinuation: (request) => callStreamingModelWithTools({ ...request, env, fetchImpl: async () => {
      posts++
      return Response.json({ error: { code: 'rate_limit_exceeded', message: 'Too many requests' } },
        { status: 429, headers: { 'Retry-After': '0' } })
    } }),
  })
  const result = await runToolsLoop(harness.options)
  assert.equal(result.incomplete, true)
  assert.equal(result.interrupted, undefined)
  assert.equal(result.code, 'RATE_LIMIT_EXCEEDED')
  assert.equal(result.retryable, false)
  assert.equal(posts, 1)
  assert.equal(harness.modelRequests.length, 3)
  assert.deepEqual(harness.toolCalls, ['list_directory'])
})

test('unknown transport outcome is never a short step continuation', async () => {
  const harness = fixture('short-step-unknown', {
    onFirstStop: ({ modelRequestId }) => { throw modelRequestOutcomeUnknown(
      Object.assign(new Error('socket disconnected'), { code: 'UND_ERR_SOCKET' }),
      { modelRequestId, requestStarted: true, responseReceived: true },
    ) },
  })
  await assert.rejects(runToolsLoop(harness.options), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
  assert.equal(harness.modelRequests.length, 2)
  assert.equal(harness.checkpoints.at(-1).modelInvocation.status, 'in_flight')
  assert.equal(harness.phases.includes('retrying'), false)
  assert.deepEqual(harness.toolCalls, ['list_directory'])
})

test('user cancellation after the first failed checkpoint wins the short-step continuation race', async () => {
  const controller = new AbortController()
  const reason = Object.assign(new Error('user cancelled during checkpointing'), { name: 'AbortError', code: 'TURN_CANCEL_REQUESTED' })
  const harness = fixture('short-step-cancel-wins', {
    signal: controller.signal,
    onCheckpoint: (state) => {
      if (state.modelInvocation?.errorCode === 'REASONING_RUNAWAY') controller.abort(reason)
    },
  })
  await assert.rejects(runToolsLoop(harness.options), error => error === reason)
  assert.equal(harness.modelRequests.length, 2)
  assert.equal(harness.phases.includes('retrying'), false)
  assert.ok(harness.checkpoints.every(state => !state.completionGuards.executionShortStepContinuation))
})

test('the next bounded request prefers a version-guarded local edit after reading the exact repair target', () => {
  const prompt = 'Repair src/decoder.js so incremental parsing preserves UTF-8. Edit only src/decoder.js; leave all other files unchanged.'
  const user = { role: 'user', content: prompt }
  const projectDirectory = path.resolve('short-step-project')
  const digest = 'a'.repeat(64)
  const file = path.join(projectDirectory, 'src', 'decoder.js')
  const makeRead = (fields = {}) => ({ role: 'tool', name: 'read_file', tool_call_id: 'decoder-read', content: JSON.stringify({
    ok: true, path: file, scope: 'grant', sha256: digest, offset: 0, totalLines: 1, returnedLines: 1,
    content: 'export const original = 1', ...fields,
  }) })
  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'write_file', 'edit_file'].includes(spec.name))
  const state = { job: { origin: 'chat' }, approvalMode: 'acceptEdits', requiresLocalArtifactDelivery: true,
    mutationExecutionRequested: true, executionIntentText: prompt, exactWorkspaceTargetPaths: [],
    executionScope: { projectDirectory }, convo: [user, makeRead()], iter: 2 }
  const plan = selectExecutionShortStep(state, tools, {})
  const convo = [user, makeRead()]
  setExecutionShortStepInstruction(convo, plan)
  assert.equal(plan.tool, 'edit_file')
  assert.equal(plan.chars, shortStepReasoningChars({}))
  assert.match(convo.at(-1).content, /expected_sha256/)
  assert.match(convo.at(-1).content, /minimal exact replacement/)
  assert.doesNotMatch(convo.at(-1).content, new RegExp(digest), 'do not copy the receipt into the system message')

  for (const invalid of [
    { convo: [makeRead(), user] },
    { convo: [user, { role: 'user', content: makeRead().content }] },
    { convo: [user, makeRead({ path: path.join(projectDirectory, 'other', 'decoder.js') })] },
    { convo: [user, makeRead({ ok: false })] },
    { convo: [user, makeRead({ returnedLines: 0, hasMore: true })] },
    { convo: [user, makeRead({ truncated: true })] },
    { convo: [user, makeRead({ scope: 'attachment' })] },
    { convo: [user, makeRead(), makeRead({ ok: false })] },
    { convo: [user, makeRead(), { role: 'tool', name: 'edit_file', content: JSON.stringify({ ok: true, changedAbsolutePaths: [file] }) }] },
    { executionIntentText: 'Repair src/decoder.js and src/sseParser.js.' },
    { appliedSteeringIds: new Set(['new-user-direction']) },
    { executionShortStepContinuation: { iteration: 2, tool: 'write_file' } },
  ]) {
    assert.notEqual(selectExecutionShortStep({ ...state, ...invalid }, tools, {}).groundedEdit, true)
  }
  assert.equal(selectExecutionShortStep({ ...state, explicitReadOnlyConstraint: true }, tools, {}), null)
  assert.equal(selectExecutionShortStep(state, tools.filter(({ function: spec }) => spec.name !== 'edit_file'), {}).tool, 'write_file')
})

test('a verified line window can ground an exact local edit, but incomplete or mismatched receipts cannot', () => {
  const relative = 'src/decoder.js'
  const root = path.resolve('short-step-project')
  const prompt = `Repair ${relative} by changing the exported value to 2. Edit only ${relative}; leave all other files unchanged.`
  const user = { role: 'user', content: prompt }
  const digest = 'b'.repeat(64)
  const window = { ok: true, path: relative, absolutePath: path.join(root, relative), scope: 'workspace',
    sha256: digest, offset: 1, totalLines: 5, returnedLines: 2, hasMore: true, nextOffset: 3,
    content: 'export const original = 1\r\n// retained' }
  const receipt = fields => ({ role: 'tool', name: 'read_file', tool_call_id: 'decoder-window', content: JSON.stringify({ ...window, ...fields }) })
  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'write_file', 'edit_file'].includes(spec.name))
  const state = { job: { origin: 'chat' }, approvalMode: 'acceptEdits', requiresLocalArtifactDelivery: true,
    mutationExecutionRequested: true, executionIntentText: prompt, executionScope: { projectDirectory: root }, iter: 1 }
  for (const fields of [{}, { offset: 3, hasMore: undefined, nextOffset: undefined },
    { path: `outer-workspace-project/${relative}` }]) {
    const convo = [user, receipt(fields)]
    const plan = selectExecutionShortStep({ ...state, convo }, tools, {})
    assert.equal(plan.tool, 'edit_file')
    assert.equal(plan.partialRead, true)
    setExecutionShortStepInstruction(convo, plan)
    assert.match(convo.at(-1).content, /line window.*expected_sha256/)
    assert.match(convo.at(-1).content, /replace_all=false/)
    assert.doesNotMatch(convo.at(-1).content, new RegExp(digest))
  }
  for (const fields of [
    { _truncated: true }, { truncated: true }, { largeFileSlice: true }, { scope: 'attachment' },
    { sha256: undefined }, { absolutePath: path.join(root, 'other', 'decoder.js') }, { absolutePath: undefined },
    { content: 'clipped line' }, { offset: -1 }, { returnedLines: 2.5 }, { hasMore: false }, { nextOffset: 4 },
    { offset: 4, hasMore: undefined, nextOffset: undefined }, { executed: false }, { dry_run: true },
  ]) {
    assert.notEqual(selectExecutionShortStep({ ...state, convo: [user, receipt(fields)] }, tools, {})?.groundedEdit, true)
  }
  assert.notEqual(selectExecutionShortStep({ ...state, convo: [user, receipt({}), receipt({ ok: false })] }, tools, {})?.groundedEdit, true)
  assert.notEqual(selectExecutionShortStep({ ...state, convo: [user, receipt({})],
    executionShortStepContinuation: { iteration: 1, tool: 'write_file' } }, tools, {})?.groundedEdit, true)
})

test('a scoped multi-file continuation switches to one exact edit using only paths from current complete reads', () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'multi-file-precise-step-'))
  const names = ['dispatch.js', 'retry.js', 'unread.js']
  const body = 'export const value = 1\n'
  for (const name of [...names, 'protected.test.js']) fs.writeFileSync(path.join(root, name), body)
  const binding = bindExistingFileEditScope(root, names)
  const digest = createHash('sha256').update(body).digest('hex')
  const prompt = 'Fix ordering and retries across the project. Preserve public behavior.'
  const user = { role: 'user', content: prompt }
  const receipt = (name, overrides = {}) => ({ role: 'tool', name: 'read_file', tool_call_id: `read-${name}`, content: JSON.stringify({
    ok: true, path: name, absolutePath: path.join(binding.root, name), scope: 'workspace',
    offset: 0, totalLines: 2, returnedLines: 2, content: body, sha256: digest, ...overrides,
  }) })
  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'edit_file'].includes(spec.name))
  const state = { job: { origin: 'chat' }, approvalMode: 'acceptEdits', requiresLocalArtifactDelivery: true,
    mutationExecutionRequested: true, executionIntentText: prompt, executionScope: { projectDirectory: binding.root },
    toolsConfig: { allowed: ['read_file', 'edit_file'], editExistingPaths: names },
    convo: [user, receipt('dispatch.js'), receipt('retry.js'), receipt('protected.test.js')], iter: 4 }
  const planFor = fields => selectExecutionShortStep({ ...state, ...fields }, tools, {})
  const instruction = (plan, continuing) => {
    const convo = []
    setExecutionShortStepInstruction(convo, plan, { continuing })
    return convo.at(-1)?.content || ''
  }
  assert.doesNotMatch(instruction(planFor(), true), /expected_sha256/u, 'no verified host scope means no focused choice')
  withExistingFileEditPolicy(binding, () => {
    const plan = planFor()
    assert.equal(plan.tool, 'edit_file')
    assert.equal(plan.chars, shortStepReasoningChars({}))
    assert.doesNotMatch(instruction(plan, false), /dispatch\.js/u, 'initial request keeps its existing prompt')
    const next = instruction(plan, true)
    assert.match(next, /exactly one.*edit_file/u)
    assert.match(next, /expected_sha256/u)
    for (const name of ['dispatch.js', 'retry.js']) assert.ok(next.includes(name))
    for (const secret of ['protected.test.js', 'unread.js', body.trim(), digest, binding.root]) assert.ok(!next.includes(secret))
    const badRead = receipt('retry.js', { ok: false, absolutePath: undefined })
    const edited = { role: 'tool', name: 'edit_file', content: JSON.stringify({ ok: true, path: 'dispatch.js' }) }
    assert.deepEqual(planFor({ convo: [...state.convo, edited] }).scopedEditChoices, ['retry.js'])
    assert.deepEqual(planFor({ convo: [...state.convo, edited, receipt('dispatch.js')] }).scopedEditChoices, ['dispatch.js', 'retry.js'])
    assert.doesNotMatch(instruction(planFor({ convo: [...state.convo, badRead] }), true), /retry\.js/u)
    const recent = instruction(planFor({ convo: [receipt('dispatch.js'), user, receipt('retry.js', { truncated: true })] }), true)
    assert.doesNotMatch(recent, /expected_sha256/u, 'no stale, prior-user, or clipped receipt')
    const stale = { role: 'tool', name: 'edit_file', content: JSON.stringify({ ok: false, code: 'FS_STALE_VERSION' }) }
    assert.doesNotMatch(instruction(planFor({ convo: [...state.convo, stale] }), true), /expected_sha256/u)
    const afterReread = instruction(planFor({ convo: [...state.convo, stale, receipt('retry.js')] }), true)
    assert.match(afterReread, /retry\.js/u)
    assert.doesNotMatch(afterReread, /dispatch\.js/u)
    const scopedCue = { role: 'system', content: next }
    const compacted = [user, receipt('retry.js'), scopedCue]
    const projected = projectScopedEditInstruction(compacted)
    assert.match(projected.at(-1).content, /retry\.js/u)
    assert.doesNotMatch(projected.at(-1).content, /dispatch\.js/u)
    assert.match(scopedCue.content, /dispatch\.js/u, 'do not alter the checkpointed pre-compaction cue')
    assert.deepEqual(projectScopedEditInstruction(compacted), projected, 'same prepared request yields the same projection')
    assert.doesNotMatch(projectScopedEditInstruction([user, scopedCue]).at(-1).content, /dispatch\.js|retry\.js|expected_sha256/u)
    assert.doesNotMatch(projectScopedEditInstruction([...state.convo, stale, scopedCue]).at(-1).content, /dispatch\.js|retry\.js/u)
    for (const clipped of [{ ok: false, _truncated: true }, { ok: false, truncated: true }]) {
      const incompleteEdit = { ...stale, content: JSON.stringify(clipped) }
      const prior = [...state.convo, incompleteEdit]
      assert.doesNotMatch(instruction(planFor({ convo: prior }), true), /expected_sha256/u)
      assert.doesNotMatch(projectScopedEditInstruction([...prior, scopedCue]).at(-1).content, /dispatch\.js|retry\.js/u)
      assert.match(projectScopedEditInstruction([...prior, receipt('retry.js'), scopedCue]).at(-1).content, /retry\.js/u)
    }
    assert.doesNotMatch(instruction(planFor({ appliedSteeringIds: new Set(['new-direction']) }), true), /expected_sha256/u)
    assert.equal(planFor({ explicitReadOnlyConstraint: true }), null)
  })
})

test('the real loop uses the focused cue only on its existing one-shot multi-file continuation', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'multi-file-loop-step-'))
  const userId = 'multi-file-precise-step-fixture'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const names = ['dispatch.js', 'retry.js', 'unread.js']
  const body = 'export const limit = 1\n'
  for (const name of names) fs.writeFileSync(path.join(root, name), body)
  const binding = bindExistingFileEditScope(root, names)
  const prompt = 'Fix the ordering and retry defects across the project. Make local code edits. Preserve the existing public API.'
  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'edit_file'].includes(spec.name))
  const requests = [], reservations = [], completed = []
  const model = async request => {
    const cue = request.messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))?.content || ''
    const reads = request.messages.filter(message => message.role === 'tool').map(message => {
      const result = JSON.parse(message.content)
      return { tool: message.name, ok: result.ok, code: result.code, path: result.path, scope: result.scope,
        absoluteBound: names.some(name => binding.lookup(name)?.full === result.absolutePath),
        complete: result.returnedLines === result.totalLines && result.offset === 0, sha: Boolean(result.sha256) }
    })
    requests.push({ id: request.modelRequestId, cap: request.reasoningStepMaxChars, single: request.singlePhysicalAttempt === true, cue, reads })
    if (requests.length === 1) return { toolCalls: names.slice(0, 2).flatMap(name => makeCall(`read-${name}`, 'read_file', { path: name }).toolCalls) }
    if (requests.length === 2) return stopBeforeTool(request)
    if (requests.length === 3) return makeCall('one-iteration-edit', 'edit_file', { path: 'dispatch.js',
      old_string: 'limit = 1', new_string: 'limit = 2', expected_sha256: createHash('sha256').update(body).digest('hex') })
    return { content: 'I updated one source file. Project tests were not run.', toolCalls: [] }
  }
  await withExistingFileEditPolicy(binding, () => withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
    job: { id: 'precise-multi-file-continuation', userId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'fixture-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    intentMode: 'execute', approvalMode: 'acceptEdits', toolSpecs: tools, maxIters: 4, enableToolHooks: false,
    toolsConfig: { allowed: ['read_file', 'edit_file'], editExistingPaths: names }, runModel: model,
    requestToolApproval: async ({ toolName, args }) => {
      if (toolName === 'read_file') {
        assert.ok(names.slice(0, 2).includes(args.path))
      } else {
        assert.equal(toolName, 'edit_file')
        assert.equal(args.path, 'dispatch.js')
        assert.equal(args.expected_sha256, createHash('sha256').update(body).digest('hex'))
      }
      return { proceed: true, args, approvalId: 'approved-isolated-precise-step' }
    },
    saveCheckpoint: async (state, meta) => {
      if (meta?.boundary === 'execution-short-step-reserved') reservations.push(state.completionGuards.executionShortStepContinuation)
      return true
    },
    onToolCompleted: (outcome) => { completed.push(outcome) },
  })))
  const [, stopped, continued] = requests
  assert.ok(stopped && continued)
  assert.equal(continued.cap, 48000)
  assert.equal(stopped.cap, 16000)
  assert.equal(continued.single, true)
  assert.notEqual(stopped.id, continued.id)
  assert.doesNotMatch(stopped.cue, /dispatch\.js/u)
  assert.match(continued.cue, /exactly one.*edit_file/u,
    JSON.stringify({ reads: continued.reads, outcomes: completed.map(({ call, result }) => ({ tool: call?.name, code: result?.code })) }))
  assert.match(continued.cue, /dispatch\.js/u)
  assert.match(continued.cue, /retry\.js/u)
  assert.doesNotMatch(continued.cue, /unread\.js/u)
  assert.deepEqual(reservations, [{ iteration: 1, priorInvocationId: stopped.id, tool: 'edit_file', editCue: SCOPED_VISIBLE_EDIT_CUE }])
  assert.equal(completed.filter(outcome => outcome.call?.name === 'edit_file' && outcome.result?.ok === true).length, 1,
    JSON.stringify(completed.map(({ call, result }) => ({ tool: call?.name, code: result?.code, ok: result?.ok }))))
  assert.equal(fs.readFileSync(path.join(root, 'dispatch.js'), 'utf8'), body.replace('1', '2'))
  assert.equal(fs.readFileSync(path.join(root, 'retry.js'), 'utf8'), body)
})

test('an explicit workspace file repair recommends one concrete read instead of a blind write', () => {
  const executionIntentText = 'Repair src/sseParser.js. Preserve the existing exports. Edit only src/sseParser.js; leave every other file unchanged.'
  const user = { role: 'user', content: executionIntentText }
  const projectDirectory = path.resolve('short-step-project')
  const tools = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'write_file', 'edit_file'].includes(spec.name))
  const state = { job: { origin: 'chat' }, approvalMode: 'acceptEdits', requiresLocalArtifactDelivery: true,
    mutationExecutionRequested: true, executionIntentText, executionScope: { projectDirectory }, convo: [user], iter: 0 }
  const plan = selectExecutionShortStep(state, tools, {})
  const convo = [user]
  setExecutionShortStepInstruction(convo, plan)
  assert.equal(plan.tool, 'read_file')
  assert.equal(plan.chars, shortStepReasoningChars({}))
  assert.match(convo.at(-1).content, /call read_file .*"src\/sseParser\.js"/)
  assert.doesNotMatch(convo.at(-1).content, /call write_file/)
  assert.deepEqual(selectExecutionShortStep({ ...state, executionShortStepContinuation: { iteration: 0, tool: 'read_file' } }, tools, {}), plan)

  const failedResult = { role: 'tool', name: 'read_file', content: JSON.stringify({ ok: false, code: 'PATH_NOT_AUTHORIZED' }) }
  const cases = [
    { executionIntentText: 'Create src/sseParser.js.' },
    { executionIntentText: 'Repair ../outside/sseParser.js.' },
    { executionIntentText: 'Repair src/sseParser.js and src/decoder.js.' },
    { convo: [user, failedResult] },
    { appliedSteeringIds: new Set(['new-user-direction']) },
    { executionShortStepContinuation: { iteration: 0, tool: 'write_file' } },
  ]
  for (const fields of cases) assert.equal(selectExecutionShortStep({ ...state, ...fields }, tools, {}).tool, 'write_file')
  assert.equal(selectExecutionShortStep(state, tools.filter(({ function: spec }) => spec.name !== 'read_file'), {}).tool, 'write_file')
  assert.equal(selectExecutionShortStep({ ...state, approvalMode: 'plan' }, tools, {}), null)
})

for (const range of ['whole', 'window']) test(`real ${range} read and edit adapters carry the source version into the next short step`, async () => {
  const userId = `short-step-scoped-edit-user-${range}`
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'short-step-source-'))
  const relative = 'src/decoder.js'
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file))
  const initial = 'export const value = 1\r\n// retained\r\n'
  fs.writeFileSync(file, initial)
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const prompt = `Repair ${relative} by changing the exported value to 2. Edit only ${relative}; leave all other files unchanged.`
  const toolSpecs = SERVER_TOOL_SPECS.filter(({ function: spec }) => ['read_file', 'write_file', 'edit_file'].includes(spec.name))
  const adapters = { read_file: readFileTool, edit_file: editFileTool }
  let modelCalls = 0
  let sourceVersion = ''
  const toolsRun = []
  await withTurnProjectDirectory({ userId, projectDirectory: root }, async () => {
    await runToolsLoop({
      job: { id: 'real-short-step-edit', userId, origin: 'chat', prompt, userPrompt: prompt },
      step: { id: 'edit-source', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
      approvalMode: 'acceptEdits', intentMode: 'execute', loopPolicyMode: 'light', toolSpecs, maxIters: 4, enableToolHooks: false,
      requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-only-approval' }),
      executeTool: async ({ name, args }) => {
        toolsRun.push(name)
        return adapters[name]({ ...args, userId })
      },
      runModel: async ({ messages }) => {
        modelCalls++
        if (modelCalls === 1) {
          const cue = messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))
          assert.match(cue?.content, /call read_file .*"src\/decoder\.js"/)
          assert.deepEqual(toolsRun, [], 'the advisory itself must not run a tool')
          return makeCall('read-source', 'read_file', { path: relative, ...(range === 'window' ? { limit: 1 } : {}) })
        }
        if (modelCalls === 2) {
          const read = JSON.parse(messages.find(message => message.tool_call_id === 'read-source').content)
          sourceVersion = read.sha256
          assert.equal(sourceVersion, createHash('sha256').update(initial).digest('hex'))
          const cue = messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))
          assert.match(cue?.content, /call edit_file now with a minimal exact replacement from that read/)
          assert.equal(read.hasMore === true, range === 'window')
          if (range === 'window') assert.match(cue.content, /replace_all=false/)
          return makeCall('edit-source', 'edit_file', { path: relative, old_string: 'value = 1', new_string: 'value = 2', expected_sha256: sourceVersion })
        }
        if (modelCalls === 3) {
          const hint = messages.find(message => message.content?.startsWith?.('[HOST PATCH READBACK]'))
          assert.match(hint?.content, /matched the committed file digest/i)
          assert.match(hint.content, /does not verify project tests/i)
          assert.doesNotMatch(hint.content, new RegExp(sourceVersion))
          return makeCall('verify-source', 'read_file', { path: relative })
        }
        return { content: 'Changed the exported value to 2 and read back the file.', toolCalls: [] }
      },
    })
    await assert.rejects(() => editFileTool({ path: relative, old_string: 'value = 2', new_string: 'value = 3',
      expected_sha256: sourceVersion, userId }), { code: 'FS_STALE_VERSION' })
  })
  assert.deepEqual(toolsRun, ['read_file', 'edit_file', 'read_file'])
  assert.equal(fs.readFileSync(file, 'utf8'), initial.replace('value = 1', 'value = 2'))
})

test('host patch read-back guidance is not emitted for a newly created target', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'host-readback-create-'))
  const userId = 'host-readback-create-user'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const prompt = 'Repair result.js. Edit only result.js; leave every other file unchanged.'
  const adapters = { read_file: readFileTool, write_file: writeFileTool }
  const readbackCues = []
  let modelCalls = 0
  await withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
    job: { id: 'host-readback-create', userId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'create-source', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    approvalMode: 'acceptEdits', intentMode: 'execute', loopPolicyMode: 'light', maxIters: 4, enableToolHooks: false,
    toolSpecs: SERVER_TOOL_SPECS.filter(({ function: spec }) => Object.hasOwn(adapters, spec.name)),
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-only-approval' }),
    executeTool: ({ name, args }) => adapters[name]({ ...args, userId }),
    runModel: async ({ messages }) => {
      readbackCues.push(messages.some(message => message.content?.startsWith?.('[HOST PATCH READBACK]')))
      if (++modelCalls === 1) return makeCall('create-new', 'write_file', { path: 'result.js', content: 'export const value = 2\n' })
      if (modelCalls === 2) return makeCall('read-created', 'read_file', { path: 'result.js' })
      return { content: 'Created the file. No tests were run.', toolCalls: [] }
    },
  }))
  assert.equal(fs.readFileSync(path.join(root, 'result.js'), 'utf8'), 'export const value = 2\n')
  assert.deepEqual(readbackCues, [false, false, false])
})

test('explicit host verification handoff sends one answer-only request and does not execute unsolicited tools', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'host-handoff-'))
  const userId = 'host-handoff-fixture-user'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const target = 'decoder.js'
  const pathOnDisk = path.join(root, target)
  const prompt = `Repair ${target}. Edit only ${target}. The host will run project tests separately.`
  const adapters = { read_file: readFileTool, write_file: writeFileTool }
  for (const [mode, response] of [
    ['answer', { content: 'Updated the source file and verified its bytes.', toolCalls: [] }],
    ['unsolicited-tool', { ...makeCall('late-read', 'read_file', { path: target }), content: 'The source is saved.' }],
    ['answer-baseline-green', { content: 'Updated the source file. Before the changes, unit tests were green.', toolCalls: [] }],
    ['answer-parenthesized-baseline-green', { content: 'Updated the source file. Unit tests were green (before the changes).', toolCalls: [] }],
    ['empty', { content: '', toolCalls: [] }],
    ['empty-no-store', { content: '', toolCalls: [] }],
    ['invisible-only', { content: '\u200b\u200d', toolCalls: [], finishReason: 'stop' }],
    ['reasoning-only', { content: '<think>fixture private reasoning</think>', toolCalls: [], finishReason: 'stop' }],
    ['truncated', { content: 'Updated the source', toolCalls: [], finishReason: 'length' }],
    ['false-check', { content: 'Updated the source. All tests passed.', toolCalls: [] }],
    ['false-check-reworded', { content: 'I ran the project test suite; it passed.', toolCalls: [] }],
    ['false-check-green', { content: 'Updated the source; all unit tests are green.', toolCalls: [] }],
    ['false-check-green-mixed', { content: 'All unit tests are green, but I did not run integration tests.', toolCalls: [] }],
    ['false-file-claim', { content: 'I modified unrelated-private-name.js.\nNo project tests were run.', toolCalls: [] }],
    ['budget-tool', makeCall('budget-read', 'read_file', { path: target })],
    ['budget-text', { content: 'The source is saved.', toolCalls: [] }],
    ['already-checked', { content: 'Updated the source; tests were not run.', toolCalls: [] }],
    ['stale-file', { content: 'Updated the source; tests were not run.', toolCalls: [] }],
  ]) {
    fs.writeFileSync(pathOnDisk, 'export const value = 1\n')
    const observed = []
    const claimDiagnostics = [], handoffDiagnostics = [], reasoningDeltas = []
    let calls = 0
    let answerRequest = null
    const result = await withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
      job: { id: `host-handoff-${mode}`, userId, origin: 'chat', prompt, userPrompt: prompt, locale: 'en' },
      step: { id: 'edit-source', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
      approvalMode: 'acceptEdits', intentMode: 'execute', loopPolicyMode: 'light', maxIters: 4, enableToolHooks: false,
      toolsConfig: { allowed: ['read_file', 'write_file'], hostVerificationHandoff: 'project_tests_by_host' },
      toolSpecs: SERVER_TOOL_SPECS.filter(({ function: spec }) => Object.hasOwn(adapters, spec.name)),
      requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-only-approval' }),
      executeTool: ({ name, args }) => { observed.push(name); return adapters[name]({ ...args, userId }) },
      saveCheckpoint: mode === 'empty-no-store' ? undefined : async () => true,
      onReasoningDelta: text => { reasoningDeltas.push(text) },
      onModelPhase: event => {
        if (event.phase === 'final_answer_claim_rejected') claimDiagnostics.push(event)
        if (event.phase === 'host_edit_handoff_rejected') handoffDiagnostics.push(event.error)
      },
      runModel: async request => {
        if (++calls === 1) return makeCall('read-original', 'read_file', { path: target })
        if (calls === 2) {
          const write = makeCall('save-fix', 'write_file', { path: target, content: 'export const value = 2\n' })
          if (mode === 'already-checked') write.toolCalls.push(...makeCall('verified-read', 'read_file', { path: target }).toolCalls)
          return write
        }
        answerRequest = request
        if (mode === 'reasoning-only') await request.onReasoningDelta?.('fixture private reasoning')
        if (mode === 'stale-file') fs.writeFileSync(pathOnDisk, 'export const value = 99\n')
        if (mode.startsWith('budget-')) {
          throw Object.assign(new Error('fixture model limit'), { code: 'MODEL_BUDGET_EXCEEDED', partialModelResult: response })
        }
        return response
      },
    }))
    assert.equal(calls, 3, mode)
    const alreadyChecked = mode === 'already-checked'
    if (alreadyChecked) assert.ok(answerRequest?.tools?.length > 0, 'without a pending digest gate, use normal flow')
    else {
      assert.deepEqual(answerRequest?.tools, [], mode)
      assert.equal(answerRequest?.toolChoice, 'none', mode)
    }
    assert.deepEqual(observed, ['read_file', 'write_file', ...(alreadyChecked ? ['read_file'] : [])], mode)
    assert.equal(result.incomplete === true, !mode.startsWith('answer') && !alreadyChecked, mode)
    if (mode.startsWith('answer')) assert.match(result.text, /Project tests were not run by Gugo; they are left to the host\./)
    else if (mode === 'stale-file') assert.equal(result.reason, 'post_mutation_verification_missing')
    else if (mode.startsWith('false-')) assert.equal(result.code, 'FINAL_ANSWER_EVIDENCE_CONTRADICTION')
    else if (mode.startsWith('budget-')) assert.equal(result.code, 'MODEL_BUDGET_EXCEEDED')
    else if (!alreadyChecked) assert.equal(result.code, 'HOST_EDIT_HANDOFF_REPLY_INVALID')
    const expectedHandoffIssue = { empty: 'empty_visible_text', 'reasoning-only': 'empty_visible_text', 'invisible-only': 'empty_visible_text', truncated: 'truncated_reply', 'unsolicited-tool': 'unexpected_tool_proposal' }[mode]
    assert.deepEqual(handoffDiagnostics, expectedHandoffIssue ? [expectedHandoffIssue] : [], mode)
    assert.deepEqual(reasoningDeltas, [], mode)
    assert.doesNotMatch(String(result.text), /fixture private reasoning/u)
    if (!alreadyChecked) assert.ok(answerRequest?.messages.some(message => message.role === 'system' && message.content.includes('Return one visible assistant sentence')), mode)
    const expectedCode = mode.startsWith('false-check') ? 'unverified_test_pass_claim'
      : mode === 'false-file-claim' ? 'unverified_file_mutation_claim' : null
    assert.deepEqual(claimDiagnostics.map(event => event.error), expectedCode ? [expectedCode] : [], mode)
    assert.doesNotMatch(JSON.stringify(claimDiagnostics), /unrelated-private-name|All tests passed|project test suite/u)
    assert.equal(fs.readFileSync(pathOnDisk, 'utf8'), `export const value = ${mode === 'stale-file' ? 99 : 2}\n`)
  }
})

test('host handoff diagnostics require a terminal checkpoint, not a steering deferral or an untrusted label', async () => {
  const run = async ({ closed = true, persistFails = false, hasStore = true, issue = 'empty_visible_text' } = {}) => {
    const events = []
    const state = {
      convo: [], locale: 'en', iter: 2, artifactIds: [],
      partialResultFallback: { apply: value => value }, protectTerminalText: text => text,
      steeringController: { prepareCompletion: async () => ({ closed, prepared: true }), release: async () => {} },
      suppressTerminalArtifacts: () => {}, deliverySelectionFields: () => ({}),
      persistTurn: async () => {
        if (persistFails) throw new Error('test checkpoint failure')
        if (!hasStore) return undefined
        events.push('checkpoint')
        return true
      },
      onModelPhase: event => { events.push(event.error) },
      emitTurnStopping: result => { events.push('incomplete'); return result },
    }
    installTerminalCompletion(state)
    const promise = state.finishIncomplete({ text: '', reason: 'turn_incomplete',
      code: 'HOST_EDIT_HANDOFF_REPLY_INVALID', hostHandoffIssue: issue, retryable: false })
    if (persistFails) await assert.rejects(promise, /test checkpoint failure/)
    else await promise
    return events
  }
  assert.deepEqual(await run({ closed: false }), [])
  assert.deepEqual(await run({ persistFails: true }), [])
  assert.deepEqual(await run({ hasStore: false }), ['incomplete'])
  assert.deepEqual(await run({ issue: 'not-an-allowed-diagnostic' }), ['checkpoint', 'incomplete'])
  assert.deepEqual(await run(), ['checkpoint', 'empty_visible_text', 'incomplete'])
})

test('claim diagnostics are emitted only after the terminal checkpoint is committed, not after steering deferral', async () => {
  const chronology = []
  let closed = false
  const state = {
    convo: [], locale: 'en', iter: 2, artifactIds: [],
    partialResultFallback: { apply: value => value }, protectTerminalText: text => text,
    steeringController: { prepareCompletion: async () => ({ closed, prepared: true }) },
    suppressTerminalArtifacts: () => {}, deliverySelectionFields: () => ({}),
    persistTurn: async () => { chronology.push('checkpoint') },
    onModelPhase: event => { chronology.push(event.error) },
    emitTurnStopping: result => { chronology.push('terminal'); return result },
  }
  installTerminalCompletion(state)
  const input = { text: 'Final answer withheld.', reason: 'final_answer_evidence_contradiction',
    code: 'FINAL_ANSWER_EVIDENCE_CONTRADICTION', finalAnswerAuditCodes: ['unverified_test_pass_claim', 'private-wrong-code'] }
  assert.deepEqual(await state.finishIncomplete(input), { deferredForSteering: true })
  assert.deepEqual(chronology, [])
  closed = true
  assert.equal((await state.finishIncomplete(input)).code, input.code)
  assert.deepEqual(chronology, ['checkpoint', 'unverified_test_pass_claim', 'terminal'])
})

test('answer audit distinguishes an explicitly pre-change baseline from the latest failing tests', () => {
  const snapshot = { execution: { mutationExecutionObserved: true }, toolEvidence: [
    { tool: 'run_test', arguments: '{"target":"fixture"}', succeeded: true, result: '{"ok":true}' },
    { tool: 'run_test', arguments: '{"target":"fixture"}', succeeded: false, result: '{"ok":false}' },
  ] }
  const baseline = 'I ran the baseline test suite; it passed before these changes.'
  assert.equal(auditFinalAnswerClaims(`${baseline}\nThe current run failed.`, snapshot).ok, true)
  assert.equal(auditFinalAnswerClaims(`${baseline} All current tests passed.`, snapshot).hardContradiction, true)
  assert.equal(auditFinalAnswerClaims('I ran the current test suite; it passed.', snapshot).hardContradiction, true)
})

test('host read-back guidance never settles verification if the file is replaced during finalization', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'host-readback-race-'))
  const userId = 'host-readback-race-user'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const target = 'decoder.js'
  const file = path.join(root, target)
  fs.writeFileSync(file, 'export const value = 1\n')
  const prompt = `Repair ${target}. Edit only ${target}; keep the other files unchanged.`
  const adapters = { read_file: readFileTool, write_file: writeFileTool }
  let modelCalls = 0
  let sawReadbackBeforeChange = false
  let sawObsoleteReadback = false
  const terminal = await withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
    job: { id: 'host-readback-race', userId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'edit-source', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    approvalMode: 'acceptEdits', intentMode: 'execute', loopPolicyMode: 'light', maxIters: 4, enableToolHooks: false,
    toolSpecs: SERVER_TOOL_SPECS.filter(({ function: spec }) => Object.hasOwn(adapters, spec.name)),
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-only-approval' }),
    executeTool: ({ name, args }) => adapters[name]({ ...args, userId }),
    runModel: async ({ messages }) => {
      const cue = messages.some(message => message.content?.startsWith?.('[HOST PATCH READBACK]'))
      if (++modelCalls === 1) return makeCall('read-original', 'read_file', { path: target })
      if (modelCalls === 2) return makeCall('save-fix', 'write_file', { path: target, content: 'export const value = 2\n' })
      if (modelCalls === 3) {
        sawReadbackBeforeChange = cue
        fs.writeFileSync(file, 'export const value = 99\n')
      } else if (cue) sawObsoleteReadback = true
      return { content: 'The file has been modified; no project tests were run.', toolCalls: [] }
    },
  }))
  assert.equal(sawReadbackBeforeChange, true)
  assert.equal(sawObsoleteReadback, false)
  assert.equal(terminal.incomplete, true)
  assert.equal(terminal.reason, 'post_mutation_verification_missing')
})

test('single-file repair cannot finish after a verified sibling write or a no-op on the target', async () => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'single-target-evidence-'))
  const userId = 'single-file-evidence-user'
  createUser({ id: userId, email: `${userId}@example.invalid` })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  const target = 'src/sseParser.js'
  const sibling = 'src/decoder.js'
  const before = 'export const value = 1\n'
  const after = 'export const value = 2\n'
  fs.mkdirSync(path.join(root, 'src'))
  const repair = `Repair ${target} by changing the exported value to 2.`
  const restricted = `${repair} Edit only "${path.join(root, target)}"; leave every other file unchanged.`
  const adapters = { write_file: writeFileTool, read_file: readFileTool }
  const toolSpecs = SERVER_TOOL_SPECS.filter(({ function: spec }) => Object.hasOwn(adapters, spec.name))
  for (const { id, prompt, file, content, blocked = false, complete = false } of [
    { id: 'restricted-sibling', prompt: restricted, file: sibling, content: after, blocked: true },
    { id: 'sibling-only', prompt: repair, file: sibling, content: after },
    { id: 'noop-target', prompt: restricted, file: target, content: before },
    { id: 'actual-target', prompt: restricted, file: target, content: after, complete: true },
  ]) {
    fs.writeFileSync(path.join(root, target), before)
    fs.writeFileSync(path.join(root, sibling), before)
    let calls = 0
    const writeApprovals = []
    const dispatchedWrites = []
    const outcomes = new Map()
    const result = await withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
      job: { id, userId, origin: 'chat', prompt, userPrompt: prompt }, step: { id, kind: 'chat' },
      messages: [{ role: 'user', content: prompt }], approvalMode: 'acceptEdits', intentMode: 'execute',
      maxIters: 4, enableToolHooks: false, loopPolicyMode: 'light', toolSpecs,
      onToolCompleted: ({ call, result }) => { outcomes.set(call.id, result) },
      requestToolApproval: async ({ toolName, args }) => {
        if (toolName === 'write_file') writeApprovals.push(args.path)
        return { proceed: true, args, approvalId: 'isolated-test-approval' }
      },
      executeTool: async ({ name, args }) => {
        if (name === 'write_file') dispatchedWrites.push(args.path)
        return adapters[name]({ ...args, userId })
      },
      runModel: async () => {
        if (++calls === 1) return makeCall('read-before', 'read_file', { path: file })
        if (calls === 2) return makeCall('write-fixture', 'write_file', { path: file, content })
        if (calls === 3) return makeCall('read-after', 'read_file', { path: file })
        return { content: 'I updated the exported value to 2.', toolCalls: [] }
      },
    }))
    const write = outcomes.get('write-fixture')
    assert.deepEqual(writeApprovals, blocked ? [] : [file], id)
    assert.deepEqual(dispatchedWrites, blocked ? [] : [file], id)
    if (blocked) {
      assert.equal(write.code, 'requested_file_scope_violation')
      assert.equal(write.executed, false)
      assert.deepEqual(write.rejectedPaths, [sibling])
    } else {
      assert.equal(write.ok, true, id)
      assert.equal(write.changed, content !== before, id)
    }
    assert.equal(outcomes.get('read-after').content, blocked ? before : content, id)
    assert.equal(fs.readFileSync(path.join(root, sibling), 'utf8'), file === sibling && !blocked ? after : before, id)
    assert.equal(fs.readFileSync(path.join(root, target), 'utf8'), complete ? after : before, id)
    assert.equal(result.incomplete === true, !complete, id)
    if (!complete) assert.equal(result.reason, 'execution_evidence_missing', id)
  }
})

test('short-step setting has a bounded default and can explicitly be disabled', () => {
  assert.equal(shortStepReasoningChars({}), 16_000)
  assert.equal(shortStepReasoningChars({ MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '0' }), 0)
  assert.equal(shortStepReasoningChars({ MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '24000' }), 24_000)
  assert.equal(shortStepReasoningChars({ MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '99999999' }), 16_000)
})

test('a definitively failed first request permits refreshing the cue, but an in-flight recovery does not', () => {
  const reservation = { iteration: 4, priorInvocationId: 'stopped-first', tool: 'edit_file', editCue: SCOPED_VISIBLE_EDIT_CUE }
  assert.equal(shouldRefreshExecutionShortStep(null, reservation), true)
  assert.equal(shouldRefreshExecutionShortStep({ id: 'stopped-first', status: 'failed' }, reservation), true)
  for (const [id, status] of [['stopped-first', 'in_flight'], ['stopped-first', 'completed'], ['other-request', 'failed'], ['stopped-first', 'not_sent']]) {
    assert.equal(shouldRefreshExecutionShortStep({ id, status }, reservation), false)
  }
})

test('restore does not confuse an already in-flight continuation with definitive local failure', () => {
  assert.equal(stoppedExecutionShortStepOnRestore({ convo: [] }), false, 'missing iteration and reservation do not match')
  const base = { iter: 3, convo: [], executionShortStepContinuation: { iteration: 3, priorInvocationId: 'first', tool: 'write_file' } }
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base,
    restoredModelInvocation: { iteration: 3, id: 'second', status: 'not_sent' },
  }), false)
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base,
    restoredModelInvocation: { iteration: 3, id: 'second', status: 'in_flight' },
  }), false)
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base,
    restoredModelInvocation: { iteration: 3, id: 'first', status: 'failed' },
  }), false)
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base,
    restoredModelInvocation: { iteration: 3, id: 'second', status: 'failed' },
  }), true)
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base, restoredModelInvocation: null }), true)
  assert.equal(stoppedExecutionShortStepOnRestore({ ...base, iter: 4, restoredModelInvocation: null }), false)
})


test('dependent first actions are bounded only with durable recovery room, ordinary first actions remain cue-only', () => {
  const prompt = 'Inspect the current data model, migrate multiple affected callers, then run tests and verify results.'
  const offered = SERVER_TOOL_SPECS.filter(spec => ['list_directory', 'read_file'].includes(spec.function.name))
  const base = { job: { origin: 'chat' }, directExecutionRequested: true, intentMode: 'execute',
    executionIntentText: prompt, iter: 0, maxIters: 6, saveCheckpoint: async () => true,
    budget: { snapshot: () => ({ maxModelCalls: 6, modelCalls: 0 }) } }
  const plan = selectExecutionShortStep(base, offered, {}, null)
  assert.equal(plan.firstAction, true)
  assert.equal(plan.recoverableFirstAction, true)
  assert.equal(configuredStepLimit(base, plan, null, {}), shortStepReasoningChars({}))
  assert.equal(configuredStepLimit(base, plan, null, { MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS: '0' }), undefined)
  assert.equal(configuredStepLimit(base, plan, null, { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '0' }), undefined)
  assert.equal(hasFirstActionRecoveryRoom({ ...base, modelContextUsage: { inputTokens: 9000 },
    budget: { snapshot: () => ({ maxModelCalls: 6, modelCalls: 4, maxModelTokens: 20000, modelTokens: 6000 }) } }, { afterStop: true }), false)
  assert.equal(hasFirstActionRecoveryRoom({ ...base,
    budget: { snapshot: () => ({ maxModelCalls: 6, modelCalls: 5 }) } }, { afterStop: true }), false)
  for (const patch of [{ maxIters: 2 }, { saveCheckpoint: null },
    { budget: { snapshot: () => ({ maxModelCalls: 2, modelCalls: 0 }) } },
    { executionIntentText: 'Fix app.js and run npm test.' }]) {
    const state = { ...base, ...patch }
    const simple = selectExecutionShortStep(state, offered, {}, null)
    assert.equal(simple.firstAction, true)
    assert.equal(simple.recoverableFirstAction, undefined)
    assert.equal(configuredStepLimit(state, simple, null, {}), undefined)
  }
})

function dependentFirstActionFixture(name, first) {
  const h = fixture(name)
  const prompt = 'Inspect the current data model, migrate multiple affected callers, then run tests and verify results.'
  Object.assign(h.options.job, { prompt, userPrompt: prompt })
  h.options.messages = [{ role: 'user', content: prompt }]
  h.options.maxIters = 4
  // Deliberately do not offer manage_todos in this fixture. The host still
  // provides a bounded first-action recovery rather than forcing a tool that
  // is absent or unapproved.
  h.options.runModel = async request => {
    h.modelRequests.push({ id: request.modelRequestId, messages: structuredClone(request.messages),
      cap: request.reasoningStepMaxChars, single: request.singlePhysicalAttempt === true })
    if (h.modelRequests.length === 1) return first(request)
    if (h.modelRequests.length === 2) {
      return makeCall('first-authorized-read', 'list_directory', { path: h.options.job.projectDirectory })
    }
    return { content: 'Only inspection was completed. No changes or tests were performed.', toolCalls: [] }
  }
  return h
}

test('a certified pre-output stop on a dependent first action gets one new request and no replayed operation', async () => {
  const h = dependentFirstActionFixture('dependent-first-action-continue', stopBeforeTool)
  await runToolsLoop(h.options)
  const [stopped, continued] = h.modelRequests
  assert.ok(continued)
  assert.equal(stopped.cap, shortStepReasoningChars())
  assert.equal(continued.single, true)
  assert.notEqual(continued.id, stopped.id)
  assert.match(continued.messages.find(message => message.content?.startsWith?.(EXECUTION_SHORT_STEP_MARKER))?.content,
    /Continue from the committed tool results/)
  assert.deepEqual(h.toolCalls, ['list_directory'])
  assert.equal(h.phases.filter(phase => phase === 'retrying').length, 1)
  const reserved = h.checkpoints.find(state => state.completionGuards?.executionShortStepContinuation)
  assert.equal(reserved?.modelInvocation?.status, 'failed')
  assert.equal(reserved?.completionGuards?.reasoningRunawayRetries, 1)
})

test('a dependent first action with unknown provider outcome never reserves another request', async () => {
  const h = dependentFirstActionFixture('dependent-first-action-unknown', ({ modelRequestId }) => {
    throw modelRequestOutcomeUnknown(Object.assign(new Error('socket disconnected'), { code: 'UND_ERR_SOCKET' }),
      { modelRequestId, requestStarted: true, responseReceived: true })
  })
  await assert.rejects(runToolsLoop(h.options), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
  assert.equal(h.modelRequests.length, 1)
  assert.deepEqual(h.toolCalls, [])
  assert.ok(h.checkpoints.every(state => !state.completionGuards?.executionShortStepContinuation))
})
