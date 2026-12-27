import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-dsh-agent-')))
process.env.APP_DATA_DIR = root
process.env.APP_DB_PATH = path.join(root, 'app.db')
process.env.APP_CONFIG_PATH = path.join(root, 'config.json')
process.env.APPROVAL_MODE = 'unattended'
process.env.GUGO_LOAD_DOTENV = '0'
process.env.GUGO_PURE_LOCAL_MODE = '1'

const { createUser, getDb, closeDb } = await import('../server/db.js')
const { upsertSession, getMessage } = await import('../server/services/sessionStore.js')
const { TurnEngine } = await import('../server/services/TurnEngine.js')
const { SERVER_TOOL_SPECS } = await import('../server/services/toolLoopRuntime.js')
const { prepareTurnPromptContext } = await import('../server/services/turnPromptContext.js')
const { listTurnEvents } = await import('../server/services/turnEventStore.js')
const { getPendingApproval, decideApproval } = await import('../server/services/approvalStore.js')
const { releaseApproval, resumePersistedApproval } = await import('../server/services/approvalGate.js')
const { setApprovalMode, setRiskOverride, rememberTool } = await import('../server/services/approvalSettingsStore.js')
const { prepareRuntimeCapabilitySnapshot } = await import('../server/core/runtimeCapabilityHost.js')
const { getRuntimeCapabilitySnapshot, replaceRuntimeCapabilitySnapshot } = await import('../server/core/runtimeCapabilityState.js')
const { admitDshAdapterApproval, mintDshAdapterApprovalProof, consumeDshAdapterApprovalProof } =
  await import('../server/utils/dshAdapterApprovalProof.js')
const { normalizeEffectiveCapabilityResponse } = await import('../src/lib/capabilityInventoryClient.js')
const { resolveTurnToolSpecs } = await import('../server/services/turnToolSpecs.js')
const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
const { executeAuthorizedTool } = await import('../server/services/loop/runtime-toolCallExecution.js')
const { resolveToolImplementationRevisions } = await import('../server/services/toolImplementationRevision.js')
const { listEffectiveCapabilityInventory } = await import('../server/services/capabilityInventoryService.js')
const { listAllSpecs, getToolMetadata } = await import('../server/services/toolRegistry.js')
const { classifyToolRisk } = await import('../server/utils/approvalPolicy.js')
const { getDynamicTool, registerDynamicTool, registerDshAdapterTool } = await import('../server/utils/toolSchemaDynamicRegistry.js')
const { DSH_ADAPTER_TOOL_SPEC } = await import('../server/utils/dshAdapterToolContract.js')
const { enableDshFixture, uninstallDshFixture } = await import('../server/services/dshPluginCompatibilityService.js')
const { createTestTurnEnginePersistence } = await import('./helpers/turnEnginePersistence.js')

const OWNER = 'dsh-agent-owner'
const OTHER = 'dsh-agent-other'
const TOOL = 'dsh_demo_greet'
const ARGS = { name: 'Ada' }
const owners = [OWNER, OTHER]
function scope(userId, turnId) { return { userId, sessionId: `${userId}-session`, turnId } }
function events(input) { return listTurnEvents(input) }
function registration(userId = OWNER) { return getDynamicTool(TOOL, { userId }) }
function visible(specs) { return specs.some(spec => spec.function?.name === TOOL) }
function call(id, args = ARGS) { return { id, type: 'function', function: { name: TOOL, arguments: JSON.stringify(args) } } }

await prepareRuntimeCapabilitySnapshot({ env: { APP_DATA_DIR: root, GUGO_LOAD_DOTENV: '0', GUGO_PURE_LOCAL_MODE: '1' } })
for (const userId of owners) {
  createUser({ id: userId, email: `${userId}@example.invalid` })
  upsertSession({ id: `${userId}-session`, userId, title: 'DSH runtime verification' })
}
test.afterEach(() => {
  for (const userId of owners) {
    uninstallDshFixture(userId)
    setApprovalMode({ userId, mode: 'normal' })
  }
})
test.after(() => {
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-dsh-agent-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

async function required(input) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const all = events(input)
    const pending = all.find(event => event.type === 'approval.required')
    if (pending) return pending
    if (all.some(event => ['turn.failed', 'turn.completed', 'turn.cancelled'].includes(event.type))) {
      assert.fail(`Turn ended before approval: ${JSON.stringify(all.map(event => [event.type,event.payload])).slice(-5000)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('Approval required event did not arrive')
}

function engineFor(model) {
  return new TurnEngine({
    persistence: createTestTurnEnginePersistence(),
    toolSpecs: SERVER_TOOL_SPECS,
    preparePromptContext: prepareTurnPromptContext,
    scheduleMemoryExtraction: () => {},
    scheduleExperienceAbstraction: () => {},
    readFileAccessStatus: () => ({ grants: [] }),
    runModel: model,
  })
}

test('host-only DSH registration remains user-scoped under a real runtime capability snapshot', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  const current = registration()
  assert.ok(current)
  assert.equal(getDynamicTool(TOOL), null)
  assert.equal(registration(OTHER), null)
  assert.equal(listAllSpecs({ userId: OWNER }).find(entry => entry.name === TOOL)?.origin, 'dsh-adapter')
  assert.equal(listAllSpecs({ userId: OTHER }).some(entry => entry.name === TOOL), false)
  assert.equal(getToolMetadata(TOOL, { userId: OWNER }).isReadOnly, false)
  assert.equal(getToolMetadata(TOOL, { userId: OWNER }).isIdempotent, false)
  assert.throws(() => registerDynamicTool({
    name: TOOL, origin: 'plugin', spec: DSH_ADAPTER_TOOL_SPEC, userId: OWNER, exec: () => {},
  }), { code: 'DSH_ADAPTER_REGISTRATION_FORBIDDEN' })
  assert.throws(() => registerDynamicTool({
    name: 'read_file', origin: 'dsh-adapter', spec: DSH_ADAPTER_TOOL_SPEC, userId: OWNER, exec: () => {},
  }), { code: 'DSH_ADAPTER_REGISTRATION_FORBIDDEN' })
  assert.throws(() => registerDynamicTool({
    name: 'alias', origin: 'plugin', spec: DSH_ADAPTER_TOOL_SPEC, userId: OWNER, exec: () => {},
  }), { code: 'DSH_ADAPTER_REGISTRATION_FORBIDDEN' })
  assert.throws(() => registerDshAdapterTool({ userId: OWNER, spec: DSH_ADAPTER_TOOL_SPEC, exec: () => {} }),
    { code: 'DSH_ADAPTER_REGISTRATION_CONFLICT' })
  assert.equal(visible(await resolveTurnToolSpecs({
    userId: OWNER, prompt: 'Use dsh_demo_greet', baseSpecs: [], enabledConnectorTools: [],
    permissionMode: 'normal', fileAccessStatus: { grants: [] },
  })), true)
  assert.equal(visible(await resolveTurnToolSpecs({
    userId: OWNER, prompt: 'Use dsh_demo_greet', baseSpecs: [], enabledConnectorTools: [],
    permissionMode: 'plan', fileAccessStatus: { grants: [] },
  })), false)
  assert.equal(visible(await resolveTurnToolSpecs({
    userId: OTHER, prompt: 'Use dsh_demo_greet', baseSpecs: [], enabledConnectorTools: [],
  })), false)
  const inventory = userId => {
    const capabilities = listEffectiveCapabilityInventory({ userId })
    return normalizeEffectiveCapabilityResponse({ ok: true, schemaVersion: 1, capabilities }).capabilities
  }
  assert.equal(inventory(OWNER).some(x => x.kind === 'dsh-adapter' && x.origin === 'dsh-adapter' && x.state.callable), true)
  assert.equal(inventory(OTHER).some(x => x.kind === 'dsh-adapter'), false)
  const previousSnapshot = getRuntimeCapabilitySnapshot()
  replaceRuntimeCapabilitySnapshot({
    ...previousSnapshot,
    get: (type, slot) => type === 'tool' && slot === TOOL ? { exec: () => {} } : previousSnapshot.get(type, slot),
  })
  try {
    assert.equal(inventory(OWNER).some(x => x.kind === 'dsh-adapter'), false)
    assert.equal(listAllSpecs({ userId: OWNER }).some(entry => entry.name === TOOL), false)
  } finally {
    replaceRuntimeCapabilitySnapshot(previousSnapshot)
  }
  const direct = await executeServerTool({
    name: TOOL, args: ARGS, job: { id: 'fake-direct', userId: OWNER, origin: 'job' }, step: { id: 'fake-step' },
    toolCallId: 'fake-call', dynamicToolRegistrationId: current.registrationId,
    dynamicAdapterApprovalId: 'forged-truthy-id', dshAdapterApprovalProof: {},
  })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'approval_required')
})

test('production TurnEngine executes a real DSH greeting only after persisted approval despite bypass/risk override', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  setApprovalMode({ userId: OWNER, mode: 'bypass' })
  setRiskOverride({ userId: OWNER, toolName: TOOL, riskClass: 'read' })
  assert.throws(() => rememberTool({ userId: OWNER, toolName: TOOL, args: ARGS }), /cannot be remembered/)
  assert.equal(classifyToolRisk(TOOL, ARGS, { mode: 'unattended', permissionMode: 'bypass' }).needsApproval, true)
  assert.equal(classifyToolRisk(TOOL, ARGS, { mode: 'off', permissionMode: 'bypass' }).denied, true)
  const input = scope(OWNER, 'dsh-real-turn')
  let modelCalls = 0
  let sawReceipt = false
  let firstSchema = null
  const engine = engineFor(async ({ tools, messages }) => {
    modelCalls++
    if (modelCalls === 1) {
      firstSchema = tools.find(spec => spec.function?.name === TOOL)
      return { content: '', finishReason: 'tool_calls', toolCalls: [call('real-greet-1')] }
    }
    sawReceipt ||= messages.some(message => message.role === 'tool' && String(message.content).includes('Hello, Ada!'))
    return { content: sawReceipt ? 'Hello, Ada!' : 'No greeting receipt.', finishReason: 'stop', toolCalls: [] }
  })
  await engine.startTurn({ ...input, content: 'Use the DSH adapter tool dsh_demo_greet to greet Ada.', intentMode: 'execute' })
  const pending = await required(input)
  assert.ok(firstSchema)
  assert.deepEqual(firstSchema.function.parameters, DSH_ADAPTER_TOOL_SPEC.function.parameters)
  assert.equal(sawReceipt, false)
  const approval = getPendingApproval({ userId: OWNER, id: pending.payload.approvalId })
  assert.equal(approval.status, 'pending')
  assert.equal(approval.toolName, TOOL)
  assert.equal(approval.risk, 'high')
  assert.deepEqual(approval.args, ARGS)
  assert.equal(getPendingApproval({ userId: OTHER, id: approval.id }), null)
  assert.equal(decideApproval({ userId: OWNER, id: approval.id, decision: 'approve' }).ok, true)
  releaseApproval(approval.id)
  await engine.waitForTurn(input)
  assert.equal(sawReceipt, true, JSON.stringify(events(input).map(event => [event.type,event.payload])).slice(-5000))
  assert.equal((await engine.getTurn(input)).status, 'completed')
  assert.match(getMessage({ ...input, messageId: `${input.turnId}:assistant` }).content, /Hello, Ada!/)
  const row = getDb().prepare('SELECT * FROM side_effect_executions WHERE owner_id = ? AND tool_name = ? AND turn_id = ?').get(OWNER, TOOL, input.turnId)
  assert.equal(row.status, 'committed')
  // The approval ID cannot be used again, even with the exact current registration.
  const remint = await resumePersistedApproval({
    approvalId: approval.id, expectedApprovalContext: {
      userId: OWNER, origin: approval.origin, jobId: approval.jobId, stepId: approval.stepId,
      sessionId: approval.sessionId, toolName: TOOL, policyProvenance: approval.policyProvenance,
      toolCallId: 'real-greet-1', dynamicToolRegistrationId: registration().registrationId,
    },
  })
  assert.equal(remint.proceed, false)
})

test('plan and another account cannot mount or execute the scoped fixture', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  for (const [userId, mode, turnId] of [[OWNER, 'plan', 'dsh-plan'], [OTHER, 'normal', 'dsh-other']]) {
    setApprovalMode({ userId, mode })
    const input = scope(userId, turnId)
    let modelCalls = 0
    let offered = false
    const engine = engineFor(async ({ tools }) => {
      modelCalls++
      offered ||= visible(tools)
      return modelCalls === 1
        ? { content: '', finishReason: 'tool_calls', toolCalls: [call(`${turnId}-forged`)] }
        : { content: 'The unavailable tool was not executed.', finishReason: 'stop', toolCalls: [] }
    })
    await engine.startTurn({ ...input, content: 'Use DSH adapter tool dsh_demo_greet to greet Ada.' })
    await engine.waitForTurn(input)
    assert.ok(modelCalls > 0)
    assert.equal(offered, false)
    assert.equal(events(input).some(event => event.type === 'approval.required'), false)
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM side_effect_executions WHERE owner_id = ? AND tool_name = ? AND turn_id = ? AND status = ?').get(userId, TOOL, turnId, 'committed').n, 0)
  }
})

test('reinstall between actual approval request and decision blocks stale execution and continuation revision', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  const initial = registration()
  const priorRevision = resolveToolImplementationRevisions({ userId: OWNER, toolSpecs: [initial.spec] }).dshTools[0].revision
  const input = scope(OWNER, 'dsh-stale-turn')
  let modelCalls = 0
  let receiptSeen = false
  const engine = engineFor(async ({ tools, messages }) => {
    modelCalls++
    if (modelCalls === 1) {
      assert.equal(visible(tools), true)
      return { content: '', finishReason: 'tool_calls', toolCalls: [call('stale-greet-1')] }
    }
    receiptSeen ||= messages.some(message => message.role === 'tool' && String(message.content).includes('Hello, Ada!'))
    return { content: 'The stale call was not executed.', finishReason: 'stop', toolCalls: [] }
  })
  await engine.startTurn({ ...input, content: 'Use DSH adapter dsh_demo_greet to greet Ada.', intentMode: 'execute' })
  const pending = await required(input)
  const approval = getPendingApproval({ userId: OWNER, id: pending.payload.approvalId })
  uninstallDshFixture(OWNER)
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  const replacement = registration()
  assert.notEqual(replacement.registrationId, initial.registrationId)
  assert.notEqual(resolveToolImplementationRevisions({ userId: OWNER, toolSpecs: [replacement.spec] }).dshTools[0].revision, priorRevision)
  assert.throws(() => resolveToolImplementationRevisions({ userId: OWNER, toolSpecs: [initial.spec] }), { code: 'TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE' })
  assert.equal(decideApproval({ userId: OWNER, id: approval.id, decision: 'approve' }).ok, true)
  releaseApproval(approval.id)
  await engine.waitForTurn(input)
  assert.equal(receiptSeen, false)
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM side_effect_executions WHERE owner_id = ? AND tool_name = ? AND turn_id = ? AND status = ?').get(OWNER, TOOL, input.turnId, 'committed').n, 0)
  const remint = await resumePersistedApproval({
    approvalId: approval.id, expectedApprovalContext: {
      userId: OWNER, origin: approval.origin, jobId: approval.jobId, stepId: approval.stepId,
      sessionId: approval.sessionId, toolName: TOOL, policyProvenance: approval.policyProvenance,
      toolCallId: 'different-call-id', dynamicToolRegistrationId: replacement.registrationId,
    },
  })
  assert.equal(remint.proceed, false)
})


test('actual edited approval uses only the approved valid arguments; invalid edits cannot execute', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  for (const [suffix, editedArgs, expected] of [
    ['valid', { name: 'Bob' }, 'Hello, Bob!'],
    ['invalid', { name: 42 }, null],
  ]) {
    const input = { ...scope(OWNER, `dsh-edited-${suffix}`), sessionId: `${OWNER}-edit-${suffix}-session` }
    upsertSession({ id: input.sessionId, userId: OWNER, title: 'Isolated DSH edit approval' })
    let calls = 0
    let found = false
    let leakedOriginal = false
    const engine = engineFor(async ({ messages, tools }) => {
      calls++
      if (calls === 1) {
        assert.equal(visible(tools), true)
        return { content: '', toolCalls: [call(`greet-edit-${suffix}`)], finishReason: 'tool_calls' }
      }
      found ||= messages.some(msg => msg.role === 'tool' && String(msg.content).includes(expected || 'Hello, 42!'))
      leakedOriginal ||= messages.some(msg => msg.role === 'tool' && String(msg.content).includes('Hello, Ada!'))
      return { content: found ? expected : 'No greeting was executed.', toolCalls: [], finishReason: 'stop' }
    })
    await engine.startTurn({ ...input, content: 'Use the DSH adapter tool dsh_demo_greet to greet Ada.', intentMode: 'execute' })
    const pending = await required(input)
    assert.equal(decideApproval({ userId: OWNER, id: pending.payload.approvalId, decision: 'edit', editedArgs }).ok, true)
    releaseApproval(pending.payload.approvalId)
    await engine.waitForTurn(input)
    assert.equal(found, !!expected)
    assert.equal(leakedOriginal, false)
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM side_effect_executions WHERE owner_id = ? AND tool_name = ? AND turn_id = ? AND status = ?')
      .get(OWNER, TOOL, input.turnId, 'committed').n, expected ? 1 : 0)
  }
})

test('one-use admission rejects changed call, invalid/oversized args, expired proof and remint', t => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  const reg = registration()
  const start = Date.now()
  let fakeNow = start
  t.mock.method(Date, 'now', () => fakeNow)
  const expected = { userId: OWNER, origin: 'chat', jobId: null, stepId: 'proof-turn', sessionId: `${OWNER}-session`,
    toolName: TOOL, toolCallId: 'proof-original-call', dynamicToolRegistrationId: reg.registrationId }
  const approval = { ...expected, id: 'expiry-proof-approval', status: 'pending', expiresAt: fakeNow + 1, args: ARGS }
  assert.equal(admitDshAdapterApproval({ approval, toolCallId: expected.toolCallId, dynamicToolRegistrationId: reg.registrationId }), true)
  const terminal = { ...approval, status: 'approved', decidedBy: OWNER, effectiveArgs: ARGS }
  assert.equal(mintDshAdapterApprovalProof({ approval: terminal, expected: { ...expected, toolCallId: 'different-call' }, args: ARGS }), null)
  assert.equal(mintDshAdapterApprovalProof({ approval: { ...terminal, effectiveArgs: { name: 42 } }, expected, args: { name: 42 } }), null)
  const big = { name: 'x'.repeat(32_769) }
  assert.equal(mintDshAdapterApprovalProof({ approval: { ...terminal, effectiveArgs: big }, expected, args: big }), null)
  const proof = mintDshAdapterApprovalProof({ approval: terminal, expected, args: ARGS })
  assert.ok(proof)
  fakeNow += 86_400_010
  assert.equal(consumeDshAdapterApprovalProof(proof, {
    job: { userId: OWNER, id: expected.stepId, sessionId: expected.sessionId }, name: TOOL, args: ARGS,
    toolCallId: expected.toolCallId, dynamicToolRegistrationId: reg.registrationId, dshAdapterApprovalScope: expected,
  }), false)
  assert.equal(mintDshAdapterApprovalProof({ approval: terminal, expected, args: ARGS }), null)
})

test('confirmed ledger replay discards an existing DSH proof without new authorization or execution', async () => {
  assert.equal(enableDshFixture(OWNER).fixture.state, 'enabled')
  const reg = registration()
  const expected = {
    userId: OWNER, origin: 'chat', jobId: null, stepId: 'proof-replay-turn', sessionId: `${OWNER}-session`,
    toolName: TOOL, toolCallId: 'proof-replayed-call', dynamicToolRegistrationId: reg.registrationId,
  }
  const approval = { ...expected, id: 'replay-proof-approval', status: 'pending', expiresAt: Date.now() + 60_000, args: ARGS }
  assert.equal(admitDshAdapterApproval({ approval, toolCallId: expected.toolCallId, dynamicToolRegistrationId: reg.registrationId }), true)
  const terminal = { ...approval, status: 'approved', decidedBy: OWNER, effectiveArgs: ARGS }
  const proof = mintDshAdapterApprovalProof({ approval: terminal, expected, args: ARGS })
  assert.ok(proof)
  const result = await executeAuthorizedTool({
    state: {
      goalExecutionValidationError: () => assert.fail('confirmed output must not be reauthorized'),
      executeTool: () => assert.fail('confirmed output must not execute again'),
    },
    toolName: TOOL, call: { id: expected.toolCallId }, executionArgs: ARGS, gate: { dshAdapterApprovalProof: proof },
    sideEffectExecution: { prepare: () => ({ replayed: true, result: { ok: true, receipt: 'existing' } }) },
    dependencies: {},
  })
  assert.deepEqual(result.result, { ok: true, receipt: 'existing' })
  assert.equal(result.toolExecutionAttempted, false)
  assert.equal(consumeDshAdapterApprovalProof(proof, {
    job: { userId: OWNER, id: expected.stepId, sessionId: expected.sessionId }, name: TOOL, args: ARGS,
    toolCallId: expected.toolCallId, dynamicToolRegistrationId: reg.registrationId, dshAdapterApprovalScope: expected,
  }), false)
  assert.equal(mintDshAdapterApprovalProof({ approval: terminal, expected, args: ARGS }), null)
})
