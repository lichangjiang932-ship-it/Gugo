/**
 * 审批契约回归：等待 → 决策 → 实际执行 → 最终结果。
 *
 * 覆盖首轮「等待审批」后端契约依赖的语义：
 *   1. 请求待批时工具尚未调用（审批 pending，执行器调用次数为 0）
 *   2. 拒绝后仍未调用（执行器调用次数仍为 0，结果是拒绝而不是成功）
 *   3. 允许一次只放行当前请求：既不落常驻授权，相同范围的后续请求也重新进入 pending
 *   4. 批准后工具执行失败时，结果仍然是失败（批准 ≠ 执行成功）
 *
 * 断言同时使用「工具调用次数」和「事件顺序」：
 *   - 事件名/载荷取自生产 turn 运行时真实发出的 Turn 事件（turnLoopExecutionRuntime），
 *     并用 shared/turnEvents.js 的严格 schema 复验，避免用源码字符串断言冒充行为测试。
 *   - 审批入口走真实的 approvalGate + approvalStore（SQLite），
 *     决策走真实的 approvalDecisionService.decideApprovalRequest（HTTP/WS 同一入口）。
 *
 * 「允许一次」的正对照/负对照用**支持记住授权**的工具与作用域（publish_report +
 * target:channelId=...），与既有定向回归 tests/jobToolsApproval.test.js 的
 * standing rule 用例同源。shell 类工具按设计永远不能创建常驻授权
 * （approvalPolicy.NON_REMEMBERABLE_TOOLS），用它们断言「没有常驻授权」是空断言，
 * 因此常驻授权的判定只在可记住的工具上做。
 *
 * 全程本地 mock：不调用真实模型、不执行真实 shell、不联网。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-approval-contract-data-'))
const PREV_ENV = {
  APP_DATA_DIR: process.env.APP_DATA_DIR,
  APPROVAL_MODE: process.env.APPROVAL_MODE,
}
process.env.APP_DATA_DIR = TMP_DATA_DIR
process.env.APPROVAL_MODE = 'all'

const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { _resetWaiters } = await import('../server/services/approvalGate.js')
const { decideApprovalRequest } = await import('../server/services/approvalDecisionService.js')
const { getPendingApproval, listPendingApprovals } = await import('../server/services/approvalStore.js')
const { getApprovalSettings, setApprovalMode } = await import('../server/services/approvalSettingsStore.js')
const { createJob } = await import('../server/services/jobStore.js')
const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { createTurnLoopExecutionRuntime } = await import('../server/services/turnLoopExecutionRuntime.js')
const { buildRememberedGrant } = await import('../server/utils/approvalPolicy.js')
const {
  TURN_EVENT_PAYLOAD_SCHEMAS,
  TURN_EVENT_TYPES,
  createTurnEvent,
} = await import('../shared/turnEvents.js')
const { projectTurnEventForClient } = await import('../shared/turnEventProjection.js')

/** 可记住授权的工具与作用域：与 tests/jobToolsApproval.test.js 的 standing rule 同源。 */
const REMEMBERABLE_TOOL = 'publish_report'
const REMEMBERABLE_ARGS = { channelId: 'C-ops', text: 'first' }
const REMEMBERABLE_SCOPE = 'target:channelId=C-ops'
const SAME_SCOPE_ARGS = { channelId: 'C-ops', text: 'later' }

// 作用域由生产代码算出，避免用例里写死两套口径。
assert.equal(buildRememberedGrant(REMEMBERABLE_TOOL, REMEMBERABLE_ARGS).commandPrefix, REMEMBERABLE_SCOPE)
assert.equal(buildRememberedGrant(REMEMBERABLE_TOOL, SAME_SCOPE_ARGS).commandPrefix, REMEMBERABLE_SCOPE,
  'the follow-up call must share the scope of the approved call')

function spec(name) {
  const found = SERVER_TOOL_SPECS.find((item) => item?.function?.name === name)
  assert.ok(found, `missing server tool spec: ${name}`)
  return found
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
}

let jobCounter = 0

function setupUser(tag, mode = 'normal') {
  const session = issueTestSession({ email: `approval-contract-${tag}-${process.pid}@example.com` })
  setApprovalMode({ userId: session.userId, mode })
  jobCounter += 1
  const jobId = `job-approval-contract-${tag}-${process.pid}-${jobCounter}`
  createJob({ id: jobId, userId: session.userId, title: `contract ${tag}`, prompt: 'approval contract', status: 'running' })
  return { userId: session.userId, jobId }
}

/**
 * 跑一轮真实审批门控的本地 mock 回合。
 *
 * timeline 记录的是生产 loop 回调（onToolCall / onToolStarted / onApprovalPending /
 * onApprovalResolved / onToolCompleted）。turn 运行时正是把这些回调映射成
 * Turn 事件（见本文件的 turn 事件用例）；本用例负责「顺序 + 调用次数」，
 * 事件名与载荷形状由那个独立的 Turn 事件用例负责。
 */
async function runGatedTurn({
  userId,
  jobId,
  toolName,
  toolArgs,
  toolCallId,
  decisions = ['deny'],
  remembers = [false],
  executeToolResult = { ok: true },
  modelTurns = () => 1,
  stepId,
  toolSpecs,
}) {
  const calls = []
  const timeline = []
  const pendingSnapshots = []
  const seenModelMessages = []
  let modelTurn = 0

  const result = await runToolsLoop({
    loopPolicyMode: 'light',
    job: { id: jobId, userId, prompt: `run ${toolName}` },
    step: { id: stepId || `step-${jobId}`, kind: 'execute' },
    messages: [{ role: 'user', content: `run ${toolName}` }],
    ...(toolSpecs ? { toolSpecs } : {}),
    enableToolHooks: false,
    onToolCall: async (call) => {
      timeline.push({ event: 'tool.call', toolCallId: call.id, name: call.name })
    },
    onToolStarted: async (call) => {
      timeline.push({ event: 'tool.started', toolCallId: call.id, name: call.name })
    },
    onToolCompleted: async (outcome) => {
      timeline.push({
        event: 'tool.completed',
        toolCallId: outcome.call?.id,
        ok: outcome.result?.ok === true,
        code: outcome.result?.code || null,
        approvalAuthorization: outcome.result?.approvalAuthorization || null,
      })
    },
    onApprovalPending: async (approval) => {
      timeline.push({
        event: 'approval.required',
        approvalId: approval.id,
        toolName: approval.toolName,
        risk: approval.risk,
      })
      const index = pendingSnapshots.length
      pendingSnapshots.push({
        approvalId: approval.id,
        toolName: approval.toolName,
        args: approval.args,
        risk: approval.risk,
        metadataSource: approval.metadataSource,
        executeCalls: calls.length,
        completedEvents: timeline.filter((item) => item.event === 'tool.completed').length,
        dbStatus: getPendingApproval({ userId, id: approval.id })?.status || null,
      })
      const decision = Array.isArray(decisions)
        ? (decisions[index] ?? decisions[decisions.length - 1])
        : decisions
      const remember = Array.isArray(remembers)
        ? (remembers[index] ?? remembers[remembers.length - 1])
        : remembers
      setImmediate(() => {
        decideApprovalRequest({ userId, id: approval.id, decision, remember })
      })
    },
    onApprovalResolved: async (gate) => {
      timeline.push({
        event: 'approval.resolved',
        approvalId: gate.approvalId || null,
        proceed: gate.proceed === true,
        edited: gate.edited === true,
      })
    },
    runModel: async ({ messages }) => {
      modelTurn += 1
      seenModelMessages.push(messages)
      if (modelTurn === 1) {
        return { content: '', toolCalls: [toolCall(toolCallId, toolName, toolArgs)] }
      }
      if (modelTurn <= modelTurns()) {
        return { content: '', toolCalls: [toolCall(`${toolCallId}-retry`, toolName, toolArgs)] }
      }
      return { content: 'done', toolCalls: [] }
    },
    executeTool: async ({ name, args }) => {
      calls.push({ name, args: structuredClone(args) })
      return typeof executeToolResult === 'function' ? executeToolResult({ name, args }) : executeToolResult
    },
  })

  return { result, calls, timeline, pendingSnapshots, seenModelMessages }
}

test.beforeEach(() => {
  _resetWaiters()
})

test.after(() => {
  _resetWaiters()
  try { closeDb() } catch { /* already closed */ }
  for (const [key, value] of Object.entries(PREV_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true })
})

/* ------------------------------------------------------------------ *
 * 第一部分：Turn 事件的真实名字 / 载荷 / 关联字段
 * ------------------------------------------------------------------ */

/**
 * 用生产的 turn 运行时（server/services/turnLoopExecutionRuntime.js）驱动一轮，
 * 捕获它真实发出的 Turn 事件名与载荷，再交给 shared/turnEvents.js 的严格 schema 复验。
 *
 * 这个用例与下面的 loop 用例是**两条独立证据**：
 *   - 本用例只验证「事件契约」：名字、载荷形状、载荷里的值，以及客户端投影后仍可用的字段；
 *     它用替身 loop，不跑真实循环，不产生任何工具执行。
 *   - 下面的 loop 用例跑真实循环，负责「顺序 + 调用次数」。
 * 两者靠同一个回调来源（onApprovalPending / onApprovalResolved / onTool*）对齐。
 */
async function captureTurnRuntimeEvents() {
  const events = []
  let sequence = 0
  const emitter = async (type, payload) => {
    sequence += 1
    const event = { type, payload, sequence, createdAt: Date.now() }
    events.push(event)
    return event
  }
  let loopOptions = null
  const deps = {
    env: {},
    now: () => Date.now(),
    supportsAtomicCheckpointState: true,
    modelRequestRunnerFactory: () => async () => ({ content: '', toolCalls: [] }),
    executeTool: async () => ({ ok: true }),
    runLoop: async (options) => {
      loopOptions = options
      return { text: 'ok', iterations: 1 }
    },
    runtimeCore: {
      checkpoint: { loadMeta: async () => ({ eventSequence: 0, hasState: true }) },
      lease: { closeSteeringInbox: async () => ({ closed: true }) },
    },
  }
  const runtime = createTurnLoopExecutionRuntime({ deps })
  await runtime({
    scope: { userId: 'contract-user', sessionId: 'contract-session', turnId: 'contract-turn' },
    signal: null,
    content: 'run the command',
    displayContent: 'run the command',
    locale: 'zh',
    modelName: 'mock-model',
    attachmentIdsForFirstModelRequest: [],
    effectiveIntentMode: 'execute',
    resolvedToolSpecs: [spec('bash_exec')],
    deferredToolSpecs: [spec('bash_exec')],
    effectiveToolsConfig: { enabled: [], disabled: [] },
    toolResolutionDecision: null,
    activeSkillId: null,
    effectiveSkillIds: [],
    skillDefinitions: [],
    promptContextSnapshot: { effectiveAgentId: null },
    promptContext: { effectiveAgentId: null },
    agentId: null,
    previousUserPrompt: null,
    managedAttachments: [],
    messages: [{ role: 'user', content: 'run the command' }],
    chatOnlyMode: false,
    effectiveApprovalMode: 'normal',
    steeringOwnerId: null,
    steeringScope: null,
    restoredCheckpointState: null,
    effectiveExecutionEnvironment: null,
    emitter,
    executionLease: null,
    state: {
      publicTimeline: null,
      streamedAssistantText: '',
      confirmedStreamedAssistantText: '',
      checkpointMessages: [],
      checkpointIterations: 0,
      checkpointRecovery: null,
      latestModelUsage: null,
      latestPromptTokenEstimate: null,
      turnModelUsage: null,
      latestEstimatedPromptTokenEstimate: null,
      requestDiagnostics: null,
      latestCheckpointSequence: 0,
    },
  })
  assert.ok(loopOptions, 'the turn runtime must hand the loop its event callbacks')
  return { events, loopOptions }
}

test('the turn runtime publishes approval.required / approval.resolved with the documented payload shape', async () => {
  const { events, loopOptions } = await captureTurnRuntimeEvents()

  await loopOptions.onToolCall({ id: 'call-1', name: 'bash_exec', args: { command: 'echo hi' } })
  await loopOptions.onToolStarted({ id: 'call-1', name: 'bash_exec', args: { command: 'echo hi' } })
  await loopOptions.onApprovalPending({
    id: 'approval-1',
    toolName: 'bash_exec',
    args: { command: 'echo hi' },
    risk: 'high',
    metadataSource: 'declared',
    reason: 'run a shell command',
    expiresAt: 123,
  })
  await loopOptions.onApprovalResolved({
    approvalId: 'approval-1',
    proceed: true,
    edited: false,
    args: { command: 'echo hi' },
  })
  await loopOptions.onToolCompleted({
    call: { id: 'call-1', name: 'bash_exec', args: { command: 'echo hi' } },
    executionArgs: { command: 'echo hi' },
    result: { ok: true },
  })

  // 真实事件名与顺序。
  assert.deepEqual(
    events.map((event) => event.type),
    ['tool.call', 'tool.started', 'approval.required', 'approval.resolved', 'tool.completed'],
  )
  assert.ok(TURN_EVENT_TYPES.includes('approval.required'))
  assert.ok(TURN_EVENT_TYPES.includes('approval.resolved'))

  // 载荷必须满足共享的严格 schema。
  for (const event of events) {
    assert.ok(TURN_EVENT_TYPES.includes(event.type), `unknown turn event type: ${event.type}`)
    const parsed = TURN_EVENT_PAYLOAD_SCHEMAS[event.type].safeParse(event.payload)
    assert.equal(parsed.success, true, `${event.type} payload must match the shared schema`)
  }

  const required = events.find((event) => event.type === 'approval.required')
  const resolved = events.find((event) => event.type === 'approval.resolved')
  const started = events.find((event) => event.type === 'tool.started')
  const completed = events.find((event) => event.type === 'tool.completed')

  // UI 直接依赖的字段与取值（只断言「存在 + 取值正确」，不断言完整键集合，
  // 也不断言某些字段「不存在」——那会把当前契约缺口固化成回归）。
  assert.equal(typeof required.payload.approvalId, 'string')
  assert.ok(required.payload.approvalId.length > 0)
  assert.equal(required.payload.toolName, 'bash_exec')
  assert.deepEqual(required.payload.args, { command: 'echo hi' })
  assert.ok(['low', 'medium', 'high'].includes(required.payload.risk))
  assert.ok(['declared', 'fallback'].includes(required.payload.metadataSource))
  assert.equal(typeof required.payload.reason, 'string')
  assert.equal(typeof required.payload.expiresAt, 'number')

  assert.equal(resolved.payload.approvalId, required.payload.approvalId,
    'the request and the decision share one approval id: this is the join key the UI uses')
  assert.equal(resolved.payload.proceed, true)
  assert.equal(resolved.payload.edited, false)
  assert.deepEqual(resolved.payload.args, { command: 'echo hi' })
  assert.equal(resolved.payload.reason, null)

  assert.equal(started.payload.toolCallId, 'call-1')
  assert.equal(started.payload.name, 'bash_exec')
  assert.equal(completed.payload.toolCallId, 'call-1')
  assert.equal(completed.payload.name, 'bash_exec')
  assert.equal(required.payload.toolName, started.payload.name,
    'the approval request names the tool the UI has to relate it to')

  // 客户端投影后，UI 依赖的字段仍在。
  const projectedRequired = projectTurnEventForClient({
    type: required.type, payload: required.payload, sessionId: 'contract-session', turnId: 'contract-turn',
  })
  assert.equal(projectedRequired.payload.approvalId, required.payload.approvalId)
  assert.equal(projectedRequired.payload.toolName, required.payload.toolName)
  assert.deepEqual(projectedRequired.payload.args, required.payload.args)
  const projectedResolved = projectTurnEventForClient({
    type: resolved.type, payload: resolved.payload, sessionId: 'contract-session', turnId: 'contract-turn',
  })
  assert.equal(projectedResolved.payload.approvalId, resolved.payload.approvalId)
  assert.equal(projectedResolved.payload.proceed, resolved.payload.proceed)

  // 事件本身可以按生产 envelope 构造并通过严格解析。
  const durable = createTurnEvent({
    id: 'event-1',
    sessionId: 'contract-session',
    turnId: 'contract-turn',
    sequence: events[0].sequence,
    type: required.type,
    payload: required.payload,
    createdAt: required.createdAt,
  })
  assert.equal(durable.type, 'approval.required')
  assert.equal(durable.sessionId, 'contract-session')
  assert.equal(durable.turnId, 'contract-turn')
})

/* ------------------------------------------------------------------ *
 * 第二部分：等待 / 拒绝 / 允许一次 / 批准后失败
 * ------------------------------------------------------------------ */

test('a pending approval request never reaches the tool executor', async () => {
  const { userId, jobId } = setupUser('pending')
  const { calls, timeline, pendingSnapshots } = await runGatedTurn({
    userId,
    jobId,
    toolName: 'bash_exec',
    toolArgs: { command: 'echo pending > approval-output.txt' },
    toolCallId: 'call-pending',
    decisions: ['deny'],
  })

  assert.equal(pendingSnapshots.length, 1)
  assert.equal(pendingSnapshots[0].toolName, 'bash_exec')
  assert.equal(pendingSnapshots[0].executeCalls, 0,
    'the executor must not run while the request is still pending')
  assert.equal(pendingSnapshots[0].completedEvents, 0,
    'no tool outcome may be published before the decision')
  assert.equal(pendingSnapshots[0].dbStatus, 'pending',
    'the request is durably pending in SQLite while it waits')
  assert.equal(calls.length, 0)
  assert.deepEqual(timeline.map((item) => item.event),
    ['tool.call', 'tool.started', 'approval.required', 'approval.resolved', 'tool.completed'])
})

test('a denied approval leaves the tool uncalled and the outcome a refusal', async () => {
  const { userId, jobId } = setupUser('deny')
  const { result, calls, timeline, pendingSnapshots } = await runGatedTurn({
    userId,
    jobId,
    toolName: 'bash_exec',
    toolArgs: { command: 'echo denied > approval-output.txt' },
    toolCallId: 'call-deny',
    decisions: ['deny'],
  })

  assert.equal(pendingSnapshots[0].executeCalls, 0)
  assert.equal(calls.length, 0, 'a refused call must never reach the executor')

  const resolved = timeline.find((item) => item.event === 'approval.resolved')
  assert.equal(resolved.proceed, false)
  const completed = timeline.find((item) => item.event === 'tool.completed')
  assert.equal(completed.ok, false)
  assert.equal(completed.code, 'approval_denied')
  assert.equal(result.incomplete, true)
  assert.equal(result.code, 'approval_denied')
  assert.equal(getPendingApproval({ userId, id: pendingSnapshots[0].approvalId }).status, 'denied')
})

test('a second identical shell request re-enters approval instead of reusing the previous decision', async () => {
  const { userId, jobId } = setupUser('shell-allow-once')
  const command = 'echo shell-allow-once > approval-output.txt'

  const first = await runGatedTurn({
    userId,
    jobId,
    toolName: 'bash_exec',
    toolArgs: { command },
    toolCallId: 'call-shell-once-1',
    decisions: ['approve'],
    remembers: [false],
  })
  assert.equal(first.pendingSnapshots.length, 1)
  assert.equal(first.calls.length, 1, 'the approved shell call runs exactly once')

  // shell 类工具按设计不可记住（approvalPolicy.NON_REMEMBERABLE_TOOLS），
  // 所以本例只覆盖「一次批准不覆盖下一次请求」，常驻授权的判定见下面 publish_report 两例。
  const second = await runGatedTurn({
    userId,
    jobId,
    toolName: 'bash_exec',
    toolArgs: { command },
    toolCallId: 'call-shell-once-2',
    decisions: ['deny'],
  })
  assert.equal(second.pendingSnapshots.length, 1, 'the follow-up request must ask again')
  assert.notEqual(second.pendingSnapshots[0].approvalId, first.pendingSnapshots[0].approvalId,
    'the follow-up is a new approval record, not a replay of the approved one')
  assert.equal(second.pendingSnapshots[0].executeCalls, 0,
    'the follow-up must not execute before it is decided')
  assert.equal(second.calls.length, 0)

  const all = listPendingApprovals({ userId, status: 'all' })
  assert.equal(all.length, 2, 'both approval records stay visible in the audit trail')
  assert.deepEqual(all.map((row) => row.status).sort(), ['approved', 'denied'])
})

test('an explicit remember persists a scope grant so the next same-scope call is auto-allowed', async () => {
  const { userId, jobId } = setupUser('remember-positive')

  const first = await runGatedTurn({
    userId,
    jobId,
    toolName: REMEMBERABLE_TOOL,
    toolArgs: REMEMBERABLE_ARGS,
    toolCallId: 'call-remember-1',
    decisions: ['approve'],
    remembers: [true],
  })
  assert.equal(first.pendingSnapshots.length, 1)
  assert.equal(first.calls.length, 1, 'the approved call runs exactly once')

  // 正对照：这个工具与作用域**可以**被记住。
  const settings = getApprovalSettings({ userId })
  assert.ok(settings.rememberedTools.includes(REMEMBERABLE_TOOL),
    'remember must persist the tool name')
  assert.deepEqual(settings.rememberedGrants,
    [{
      toolName: REMEMBERABLE_TOOL,
      commandPrefix: buildRememberedGrant(REMEMBERABLE_TOOL, REMEMBERABLE_ARGS).commandPrefix,
    }],
    'remember must persist the exact scope the user approved')

  // 相同作用域（参数变了、作用域没变）的后续调用：不再排队审批，直接放行。
  const second = await runGatedTurn({
    userId,
    jobId,
    toolName: REMEMBERABLE_TOOL,
    toolArgs: SAME_SCOPE_ARGS,
    toolCallId: 'call-remember-2',
    decisions: ['deny'],
  })
  assert.equal(second.pendingSnapshots.length, 0, 'a remembered scope must not ask again')
  assert.equal(second.calls.length, 1, 'the remembered scope runs without a new approval')
  const completed = second.timeline.find((item) => item.event === 'tool.completed')
  assert.deepEqual(completed.approvalAuthorization, {
    kind: 'standing_rule',
    toolName: REMEMBERABLE_TOOL,
    scope: REMEMBERABLE_SCOPE,
  })
})

test('allow once persists nothing and the same-scope follow-up re-enters pending', async () => {
  const { userId, jobId } = setupUser('allow-once-negative')

  const first = await runGatedTurn({
    userId,
    jobId,
    toolName: REMEMBERABLE_TOOL,
    toolArgs: REMEMBERABLE_ARGS,
    toolCallId: 'call-once-1',
    decisions: ['approve'],
    remembers: [false],
  })
  assert.equal(first.pendingSnapshots.length, 1)
  assert.equal(first.calls.length, 1, 'the approved call runs exactly once')

  // 负对照：同一个工具、同一个作用域（正对照已证明它可以被持久化），
  // 选「允许一次」时不得留下任何常驻授权。
  const settings = getApprovalSettings({ userId })
  assert.equal(settings.rememberedTools.includes(REMEMBERABLE_TOOL), false,
    'allow once must not persist a standing grant for this tool')
  assert.deepEqual(settings.rememberedGrants, [],
    'allow once must not persist a scope grant for this tool')

  const second = await runGatedTurn({
    userId,
    jobId,
    toolName: REMEMBERABLE_TOOL,
    toolArgs: SAME_SCOPE_ARGS,
    toolCallId: 'call-once-2',
    decisions: ['deny'],
  })
  assert.equal(second.pendingSnapshots.length, 1, 'the same-scope follow-up must ask again')
  assert.notEqual(second.pendingSnapshots[0].approvalId, first.pendingSnapshots[0].approvalId,
    'the follow-up is a new approval record, not a replay of the approved one')
  assert.equal(second.pendingSnapshots[0].executeCalls, 0,
    'the follow-up must not execute before it is decided')
  assert.equal(second.calls.length, 0)
})

test('an approved call that fails to execute still ends as a failure', async () => {
  const { userId, jobId } = setupUser('approved-then-failed')
  const { result, calls, timeline, seenModelMessages } = await runGatedTurn({
    userId,
    jobId,
    toolName: 'bash_exec',
    toolArgs: { command: 'echo approved-then-failed > approval-output.txt' },
    toolCallId: 'call-approved-then-failed',
    decisions: ['approve'],
    remembers: [false],
    executeToolResult: { ok: false, code: 'tool_execution_failed', error: 'mock execution failure' },
    modelTurns: () => 1,
  })

  assert.equal(calls.length, 1, 'the approved call did run')
  const resolved = timeline.find((item) => item.event === 'approval.resolved')
  assert.equal(resolved.proceed, true, 'the approval itself was granted')
  const completed = timeline.find((item) => item.event === 'tool.completed')
  assert.equal(completed.ok, false, 'the published outcome stays a failure')
  assert.equal(completed.code, 'tool_execution_failed')

  // 模型在下一轮读到的仍然是失败结果，不是成功。
  const followUp = seenModelMessages[1]
  const toolMessage = followUp?.find((message) => message.role === 'tool')
  assert.ok(toolMessage, 'the model must see the tool outcome')
  const payload = JSON.parse(toolMessage.content)
  assert.equal(payload.ok, false)
  assert.equal(payload.code, 'tool_execution_failed')
  // 批准 ≠ 成功：本轮仍然是失败/未完成，不能被模型的收尾话术覆盖成成功。
  assert.equal(result.incomplete, true,
    'a failed execution must not be reported as a completed turn')
  assert.equal(result.reason, 'execution_evidence_missing')
  assert.deepEqual(result.missingRequirements, ['execution_evidence'])
  assert.notEqual(result.text, 'done',
    'the loop must not publish the model success claim after a failed execution')
})
