import { getOfflineEvalNetworkAttempts } from '../../scripts/offlineEvalNetworkGuard.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { closeDb, createUser } from '../../server/db.js'
import { setApprovalMode } from '../../server/services/approvalSettingsStore.js'
import { runToolLoop } from '../../server/services/toolLoopRuntime.js'
import { upsertSession } from '../../server/services/sessionStore.js'
import { createSideEffectScope, getSideEffectExecutionLedger } from '../../server/services/sideEffectExecutionLedger.js'
import { getSideEffectTurnInteraction } from '../../server/services/sideEffectTurnRecoveryService.js'
import { SERVER_TOOL_SPECS } from '../../server/services/toolLoopHeuristics.js'
import { getTurnCheckpoint } from '../../server/services/turnCheckpointStore.js'
import { TurnEngine } from '../../server/services/TurnEngine.js'
import { listTurnEvents } from '../../server/services/turnEventStore.js'
import { createTurnExecutionLeaseCoordinator } from '../../server/services/turnExecutionLeaseRuntime.js'
import { getTurnExecutionLease, isTurnExecutionLeaseActive } from '../../server/services/turnExecutionLeaseStore.js'

const [phase, boundary, scenario] = process.argv.slice(2)
const remaining = scenario === 'three-changes' ? [
  { id: 'change-two', path: 'second.log', content: 'two\n' },
  { id: 'change-three', path: 'third.log', content: 'three\n' },
] : []
const dispatched = []
assert.ok(['crash', 'recover'].includes(phase) && ['committed', 'executing'].includes(boundary))
assert.equal(typeof process.send, 'function', 'this fixture requires a test parent and IPC')
const root = process.cwd()
assert.equal(process.env.APP_DATA_DIR, root)
assert.equal(process.env.APP_DB_PATH, path.join(root, 'app.db'))
const scope = { userId: 'side-effect-crash-user', sessionId: 'side-effect-crash-session', turnId: 'side-effect-crash-turn' }
const toolCallId = 'local-effect'
const toolName = 'write_file'
const args = { path: 'effect.log', content: 'one local effect\n' }
const result = { ok: true, path: args.path, receipt: 'fixture-append' }
const reply = 'The saved tool result was recovered.'
const readCallId = 'verify-local-effect'
const readArgs = { path: args.path }
const recoverySteps = [{ id: readCallId, name: 'read_file', args: readArgs }]
for (const { id, path, content } of remaining) {
  recoverySteps.push({ id, name: toolName, args: { path, content } })
  recoverySteps.push({ id: 'verify-' + id, name: 'read_file', args: { path } })
}
const toolSpecs = SERVER_TOOL_SPECS.filter((spec) => [toolName, 'read_file'].includes(spec.function?.name))
const ledger = getSideEffectExecutionLedger()
const owner = (workerPhase) => `side-effect-${workerPhase}-worker`
const turnEvents = () => listTurnEvents({ ...scope, limit: 100 })

async function waitForHardKill() {
  assert.deepEqual(getOfflineEvalNetworkAttempts(), [])
  const disconnected = once(process, 'disconnect')
  process.send(boundary)
  await disconnected
  throw new Error('test parent disconnected without killing the blocked worker')
}

function readPreCrashCall() {
  const state = getTurnCheckpoint(scope)?.state
  const call = state?.toolCalls?.find(({ id }) => id === toolCallId)
  assert.equal(call?.checkpointStatus, 'executing', 'the Turn does not yet have a completed call')
  assert.equal(call.checkpointResult ?? null, null)
  assert.ok(!state.messages.some(({ role, tool_call_id }) => role === 'tool' && tool_call_id === toolCallId))
  const events = turnEvents()
  assert.ok(events.some(({ type }) => type === 'tool.started'))
  assert.ok(!events.some(({ type }) => ['tool.completed', 'turn.completed', 'turn.blocked', 'turn.failed', 'turn.cancelled'].includes(type)))
  return {
    scope: createSideEffectScope({ job: { ...scope, id: scope.turnId }, step: { id: scope.turnId }, approvalOrigin: 'chat' }),
    toolCallId, toolName, idempotencyKey: call.idempotencyKey, args: call.checkpointExecutionArgs,
  }
}

let modelCalls = 0
let writeCalls = 0
let readCalls = 0
let recoveredResult = null

function propose(id, name, input) {
  return { content: '', toolCalls: [{ id, function: { name, arguments: JSON.stringify(input) } }] }
}
const engine = new TurnEngine({
  runLoop: (options) => runToolLoop({
    ...options,
    enableToolHooks: false,
    sideEffectLedger: ledger,
    saveCheckpoint: async (state) => {
      // The real tool loop commits the ledger before asking the Turn to save the result.
      if (phase === 'crash' && boundary === 'committed'
        && state.toolCalls.some((call) => call.id === toolCallId && call.checkpointStatus === 'completed')) {
        await waitForHardKill()
      }
      return options.saveCheckpoint(state)
    },
  }),
  executionLeases: createTurnExecutionLeaseCoordinator({ ownerId: owner(phase), leaseMs: phase === 'crash' ? 1_000 : 60_000 }),
  toolSpecs,
  resolveToolSpecs: async () => toolSpecs,
  resolveToolImplementationRevisions: () => ({ version: 1, builtinRevision: `sha256-${'a'.repeat(64)}`, connectorRevision: null, mcpTools: [] }),
  readFileAccessStatus: () => ({
    projectDirectory: root,
    grants: [{ id: 'fixture-root', path: root, resourceType: 'directory', accessMode: 'read_write', scope: 'session', available: true }],
  }),
  readRuntimePluginStates: () => [],
  preparePromptContext: async () => ({ messages: [], skillIds: [], memoryIds: [] }),
  dispatchHooks: async () => ({ allow: true }),
  scheduleMemoryExtraction: () => {},
  scheduleExperienceAbstraction: () => {},
  runModel: async ({ messages }) => {
    modelCalls += 1
    if (phase === 'crash') return propose(toolCallId, toolName, args)
    if (modelCalls === 1) {
      const message = messages.find(({ role, tool_call_id }) => role === 'tool' && tool_call_id === toolCallId)
      recoveredResult = message ? JSON.parse(message.content) : null
    } else {
      const prior = recoverySteps[modelCalls - 2].id
      assert.ok(messages.some(m => m.role === 'tool' && m.tool_call_id === prior))
    }
    const next = recoverySteps[modelCalls - 1]
    return next ? propose(next.id, next.name, next.args) : { content: reply, toolCalls: [] }
  },
  executeTool: async ({ name, toolCallId: id, args: input }) => {
    if (name === 'read_file') {
      const target = recoverySteps[modelCalls - 1]
      const expectedPath = target.args.path
      assert.equal(id, target.id)
      assert.equal(input.path, expectedPath)
      readCalls += 1
      return { ok: true, path: expectedPath, content: readFileSync(path.join(root, expectedPath), 'utf8') }
    }
    if (phase === 'recover' && remaining.length) {
      const next = remaining[dispatched.length]
      assert.equal(name, toolName)
      assert.equal(id, next.id)
      assert.deepEqual(input, { path: next.path, content: next.content })
      appendFileSync(path.join(root, next.path), next.content)
      dispatched.push(id)
      return { ok: true, path: next.path, receipt: id }
    }
    writeCalls += 1
    assert.equal(name, toolName)
    assert.equal(id, toolCallId)
    assert.deepEqual(input, args)
    // Non-idempotent, but limited to a fixed local test file: every replay adds a line.
    appendFileSync(path.join(root, args.path), args.content, 'utf8')
    if (phase === 'crash' && boundary === 'executing') await waitForHardKill()
    return result
  },
})

try {
  if (phase === 'crash') {
    createUser({ id: scope.userId, email: 'side-effect-crash@example.invalid' })
    setApprovalMode({ userId: scope.userId, mode: 'bypass' })
    upsertSession({ id: scope.sessionId, userId: scope.userId, title: 'Side-effect crash fixture' })
    const content = remaining.length ? 'Append one line to each of the three fixture logs in order.' : 'Write a line to the fixture log.'
    await engine.startTurn({ ...scope, content, modelName: 'offline-fixture', intentMode: 'execute' })
    await engine.waitForTurn(scope)
    assert.fail(`crash boundary not reached: ${JSON.stringify(turnEvents().at(-1))}`)
  }

  const ledgerInput = readPreCrashCall()
  const crashedRecord = ledger.read(ledgerInput)
  assert.equal(crashedRecord?.status, boundary)
  assert.deepEqual(JSON.parse(crashedRecord.outcomeJson), boundary === 'committed' ? result : null)

  const crashedLease = getTurnExecutionLease(scope)
  assert.equal(crashedLease?.ownerId, owner('crash'), 'SIGKILL must leave the lease unreleased')
  await delay(Math.max(0, crashedLease.expiresAt - Date.now() + 1))
  assert.equal(isTurnExecutionLeaseActive(scope), false)
  assert.deepEqual(getTurnExecutionLease(scope), crashedLease, 'no test mutation of the expired lease')
  assert.equal((await engine.recoverTurn(scope)).scheduled, true)
  await engine.waitForTurn(scope)

  assert.equal(writeCalls, 0, 'the replacement must not dispatch the original write')
  assert.equal(getTurnExecutionLease(scope), null)
  assert.deepEqual(getOfflineEvalNetworkAttempts(), [])
  const terminal = turnEvents().at(-1)
  const interaction = getSideEffectTurnInteraction({ ...scope, toolCallId })
  if (boundary === 'committed') {
    assert.equal(modelCalls, 1 + recoverySteps.length, JSON.stringify({ dispatched, terminal }))
    assert.deepEqual(dispatched, remaining.map(change => change.id))
    assert.equal(readCalls, 1 + remaining.length)
    assert.deepEqual(recoveredResult, { ...result, sideEffectLedgerReplay: true })
    assert.equal(terminal?.type, 'turn.completed', JSON.stringify(terminal))
    assert.equal(terminal.payload.text, reply)
    assert.deepEqual(ledger.read(ledgerInput), crashedRecord, 'recovery does not rewrite a committed record')
    assert.deepEqual(interaction, { record: null, boundary: null })
  } else {
    assert.equal(modelCalls, 0, 'unknown outcomes must stop before model follow-up')
    assert.equal(readCalls, 0)
    assert.equal(terminal?.type, 'turn.blocked', JSON.stringify(terminal))
    assert.equal(terminal.payload.code, 'SIDE_EFFECT_OUTCOME_UNKNOWN')
    assert.equal(terminal.payload.requiresUserVerification, true)
    assert.equal(terminal.payload.retryable, false)
    assert.equal(ledger.read(ledgerInput)?.status, 'unknown')
    assert.equal(interaction.record?.status, 'unknown')
    assert.equal(interaction.record.toolCallId, toolCallId)
    assert.deepEqual(interaction.boundary, { id: terminal.id, sequence: terminal.sequence, type: 'turn.blocked' })
  }
} finally {
  await engine.shutdown()
  closeDb()
}
