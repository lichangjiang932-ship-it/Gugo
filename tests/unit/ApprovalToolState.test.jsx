import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'

import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import { translateKey } from '../../src/i18n/translations.js'
import ToolCallCard from '../../src/components/ToolCallCard.jsx'
import { ExecutionDisclosure } from '../../src/pages/ChatSplit/chatMessages/messageRow/ExecutionTimeline.jsx'
import { reduceMessageState } from '../../src/store/reducers/messageReducer.js'
import { dispatchTurnEvent } from '../../src/lib/turnClient/turnEventDispatch.js'

const SESSION_ID = 'session-approval'
const MESSAGE_ID = 'assistant-1'

function stateWithCalls(calls) {
  return {
    activeSessionId: SESSION_ID,
    sessions: [{
      id: SESSION_ID,
      messages: [{
        id: MESSAGE_ID,
        role: 'assistant',
        content: '',
        meta: { toolCalls: calls },
      }],
    }],
  }
}

function callsOf(state) {
  return state.sessions[0].messages[0].meta.toolCalls
}

function metaOf(state) {
  return state.sessions[0].messages[0].meta
}

function dispatch(state, payload) {
  return reduceMessageState(state, {
    type: 'UPDATE_TOOL_CALL_APPROVAL',
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    payload,
  })
}

function appendCall(state, call) {
  return reduceMessageState(state, {
    type: 'APPEND_TOOL_CALL_TO_LAST_MESSAGE',
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    payload: call,
  })
}

function renderCall(call, language = 'en') {
  const previousWindow = globalThis.window
  const hadWindow = Object.hasOwn(globalThis, 'window')
  globalThis.window = { localStorage: { getItem: (key) => (key === 'lang' ? language : null), setItem: () => {} } }
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <ToolCallCard call={call} expanded={false} onToggle={() => {}} />
      </I18nProvider>,
    )
  } finally {
    if (hadWindow) globalThis.window = previousWindow
    else delete globalThis.window
  }
}

const SHELL_CALL = {
  id: 'call-shell',
  name: 'bash_exec',
  arguments: JSON.stringify({ command: 'rm -rf build' }),
  status: 'running',
  startedAt: 1000,
}

const READ_CALL = {
  id: 'call-read',
  name: 'read_file',
  arguments: JSON.stringify({ path: 'notes.md' }),
  status: 'running',
  startedAt: 1000,
}

test('a pending approval never names a tool step as the one waiting', () => {
  const state = dispatch(stateWithCalls([SHELL_CALL, READ_CALL]), {
    approvalId: 'approval-1',
    toolName: 'bash_exec',
    pending: 'open',
  })
  const calls = callsOf(state)
  assert.strictEqual(calls[0], SHELL_CALL)
  assert.strictEqual(calls[1], READ_CALL)
  assert.equal(metaOf(state).pendingApprovals['approval-1'].toolName, 'bash_exec')
})

test('call declaration is not a start, even with an approval and a running same-name sibling', async () => {
  const declared = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'approval-late', toolName: 'bash_exec' } },
    { type: 'tool.call', payload: { toolCallId: 'call-late', name: 'bash_exec' } },
  ])
  const [unrelated, late] = callsOf(declared)
  assert.match(renderCall(unrelated), />Running</)
  assert.match(renderCall(late), /Waiting to start/)
  assert.doesNotMatch(renderCall(late), /data-testid="live-elapsed"/)
  assert.equal(late.approvalState, undefined)
  const started = await applyTurnEvents(declared, [
    { type: 'tool.started', sequence: 3, payload: { toolCallId: 'call-late', name: 'bash_exec' } },
  ])
  assert.match(renderCall(callsOf(started)[1]), />Running</)
  assert.ok(metaOf(started).pendingApprovals['approval-late'], 'a start is not a decision for an unidentified request')
})

test('F01 a tool that is provably running keeps its own state', () => {
  let state = dispatch(stateWithCalls([READ_CALL]), {
    approvalId: 'approval-late', toolName: 'bash_exec', pending: 'open',
  })
  state = appendCall(state, { ...SHELL_CALL, id: 'call-late' })
  const calls = callsOf(state)
  assert.equal(calls[0].approvalState, undefined, 'the other tool is not touched')
  assert.equal(calls[0].status, 'running')
  const markup = renderCall(calls[0])
  assert.match(markup, />Running</)
})

test('two identical running steps are not relabeled by an approval without a call id', () => {
  const first = { ...SHELL_CALL, id: 'call-a' }
  const second = { ...SHELL_CALL, id: 'call-b' }
  const state = dispatch(stateWithCalls([first, second]), {
    approvalId: 'approval-twin',
    toolName: 'bash_exec',
    pending: 'open',
  })
  assert.strictEqual(callsOf(state)[0], first)
  assert.strictEqual(callsOf(state)[1], second)
})

test('the pending request is recorded on the turn and cleared when decided', () => {
  let state = dispatch(stateWithCalls([SHELL_CALL]), {
    approvalId: 'approval-turn',
    toolName: 'bash_exec',
    pending: 'open',
  })
  const pending = metaOf(state).pendingApprovals
  assert.equal(pending['approval-turn'].toolName, 'bash_exec')
  assert.equal(Object.keys(pending).length, 1)

  state = dispatch(state, { approvalId: 'approval-turn', pending: 'closed' })
  assert.equal(metaOf(state).pendingApprovals, undefined)
  assert.equal(callsOf(state)[0].approvalState, undefined, 'the unconfirmed mark is released')
})

test('an approved decision is not inferred as a tool success or failure', () => {
  let state = dispatch(stateWithCalls([SHELL_CALL]), {
    approvalId: 'approval-ok',
    toolName: 'bash_exec',
    pending: 'open',
  })
  state = dispatch(state, { approvalId: 'approval-ok', pending: 'closed' })
  const call = callsOf(state)[0]
  assert.equal(call.status, 'running', 'the tool has its own result later')
  assert.equal(call.approvalState, undefined)
})

test('a refused tool result lands on its own step because it carries the call id', () => {
  const first = { ...SHELL_CALL, id: 'call-a' }
  const second = { ...SHELL_CALL, id: 'call-b' }
  let state = dispatch(stateWithCalls([first, second]), {
    approvalId: 'approval-twin',
    toolName: 'bash_exec',
    pending: 'open',
  })
  state = appendCall(state, { id: 'call-b', status: 'error', approvalState: 'rejected' })
  const calls = callsOf(state)
  assert.strictEqual(calls[0], first, 'the other identical step keeps its own state')
  assert.equal(calls[0].status, 'running')
  assert.equal(calls[1].approvalState, 'rejected')
})

test('F03 one request settling leaves the other request waiting', () => {
  const writeCall = { id: 'call-write', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt' }), status: 'running' }
  let state = dispatch(stateWithCalls([SHELL_CALL, writeCall]), {
    approvalId: 'approval-a', toolName: 'bash_exec', pending: 'open',
  })
  state = dispatch(state, { approvalId: 'approval-b', toolName: 'write_file', pending: 'open' })
  assert.deepEqual(Object.keys(metaOf(state).pendingApprovals).sort(), ['approval-a', 'approval-b'])

  state = dispatch(state, { approvalId: 'approval-a', pending: 'closed' })
  assert.deepEqual(Object.keys(metaOf(state).pendingApprovals), ['approval-b'])
  const calls = callsOf(state)
  assert.equal(calls[0].approvalState, undefined, 'the settled request releases its own step')
  assert.strictEqual(calls[1], writeCall, 'the other request stays on the turn and does not change the call')
})

test('F03 a tool result without a request id settles no request', () => {
  const writeCall = { id: 'call-write', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt' }), status: 'running' }
  let state = dispatch(stateWithCalls([SHELL_CALL, writeCall]), {
    approvalId: 'approval-b', toolName: 'write_file', pending: 'open',
  })
  state = appendCall(state, { id: 'call-shell', status: 'error', approvalState: 'rejected' })
  assert.deepEqual(Object.keys(metaOf(state).pendingApprovals), ['approval-b'], 'the other request is still waiting')
  assert.strictEqual(callsOf(state)[1], writeCall)
})

test('F05 a cancelled turn stops waiting without deciding anything', () => {
  let state = dispatch(stateWithCalls([SHELL_CALL]), {
    approvalId: 'approval-cancel', toolName: 'bash_exec', pending: 'open',
  })
  state = dispatch(state, { pending: 'clear' })
  assert.equal(metaOf(state).pendingApprovals, undefined)
  const call = callsOf(state)[0]
  assert.equal(call.status, 'running', 'the turn ending decides nothing about the tool')
  assert.notEqual(call.approvalState, 'rejected')
  assert.notEqual(call.approvalState, 'approved_pending')
})

test('the trace says unconfirmed instead of running while the decision is open', () => {
  const unconfirmed = renderCall({ ...SHELL_CALL, approvalState: 'approval_unconfirmed' })
  assert.match(unconfirmed, /Execution unconfirmed/)
  assert.doesNotMatch(unconfirmed, />Running</)
  assert.doesNotMatch(unconfirmed, /data-testid="live-elapsed"/, 'an unconfirmed step does not run a clock')

  const untouched = renderCall(READ_CALL)
  assert.match(untouched, />Running</)
})

test('the trace says refused instead of failed, in both languages', () => {
  const refused = renderCall({ ...SHELL_CALL, status: 'error', errorCode: 'approval_denied', approvalState: 'rejected' })
  assert.match(refused, /Rejected · not run/)
  assert.doesNotMatch(refused, />Failed</)

  assert.match(renderCall({ ...SHELL_CALL, approvalState: 'approval_unconfirmed' }, 'zh'), /执行状态待确认/)
  assert.match(renderCall({ ...SHELL_CALL, status: 'error', approvalState: 'rejected' }, 'zh'), /已拒绝 · 未执行/)
  assert.match(renderCall({ ...SHELL_CALL, status: 'error', approvalState: 'expired' }, 'zh'), /审批超时 · 未执行/)
})

test('F02 a restored session reads the same refusal from the tool result code', () => {
  // A session restored from the server has no memory of the approval, only the
  // tool result and its code. It must still say the step never ran.
  const restored = { ...SHELL_CALL, status: 'error', errorCode: 'approval_denied' }
  const markup = renderCall(restored)
  assert.match(markup, /Rejected · not run/)
  assert.doesNotMatch(markup, />Failed</)
  assert.doesNotMatch(markup, /Do not retry it as-is/)
  assert.doesNotMatch(markup, /不要原样重试/)
  assert.match(markup, /You declined this step/)
})

test('F02 a real failure is still shown as a real failure', () => {
  const failed = { ...SHELL_CALL, status: 'error', errorCode: 'tool_execution_failed', error: 'exit code 1' }
  const markup = renderCall(failed)
  assert.match(markup, />Failed</)
  assert.doesNotMatch(markup, /Rejected · not run/)
  assert.doesNotMatch(markup, /not run/)
})

test('a finished tool keeps its own outcome instead of the approval wording', () => {
  const done = renderCall({ ...SHELL_CALL, status: 'success', approvalState: 'approval_unconfirmed' })
  assert.doesNotMatch(done, /Execution unconfirmed/)
  assert.match(done, /Completed/)
})

async function applyTurnEvents(initialState, events) {
  let state = initialState
  for (const [index, event] of events.entries()) {
    const actions = []
    await dispatchTurnEvent({
      id: `event-${index}`,
      sequence: index + 1,
      createdAt: 1000 + index,
      turnId: 'turn-1',
      ...event,
    }, {
      dispatch: (action) => actions.push(action),
      taskId: 'task-1',
      messageTarget: { sessionId: SESSION_ID, messageId: MESSAGE_ID },
      onApproval: async () => {},
    })
    for (const action of actions) {
      const next = reduceMessageState(state, action)
      if (next !== null) state = next
    }
  }
  return state
}

test('an approval that arrives before its own step still names no step', async () => {
  // The reader sees one running bash_exec step; the request's own step is not
  // in the list. A single visible candidate is not proof of ownership.
  const state = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'approval-early', toolName: 'bash_exec', args: { command: 'rm -rf build' } } },
  ])
  const calls = callsOf(state)
  assert.equal(calls.length, 1)
  assert.strictEqual(calls[0], SHELL_CALL)
  assert.equal(metaOf(state).pendingApprovals['approval-early'].toolName, 'bash_exec')
})

test('the approval event and the refusal outcome both reach the store', async () => {
  const state = await applyTurnEvents(stateWithCalls([]), [
    { type: 'tool.started', payload: { toolCallId: 'call-a', name: 'bash_exec', args: { command: 'rm -rf build' } } },
    { type: 'tool.started', payload: { toolCallId: 'call-b', name: 'bash_exec', args: { command: 'rm -rf build' } } },
    { type: 'approval.required', payload: { approvalId: 'approval-twin', toolName: 'bash_exec', args: { command: 'rm -rf build' } } },
    { type: 'approval.resolved', payload: { approvalId: 'approval-twin', proceed: false } },
    {
      type: 'tool.completed',
      payload: {
        toolCallId: 'call-b',
        name: 'bash_exec',
        result: { ok: false, code: 'approval_denied', denied: true, deniedByUser: true, error: '用户拒绝了这次调用' },
      },
    },
  ])
  const calls = callsOf(state)
  assert.equal(calls[0].approvalState, undefined, 'the other identical step is left alone')
  assert.equal(calls[0].status, 'running')
  assert.equal(calls[1].approvalState, 'rejected')
  assert.equal(calls[1].status, 'error')
  assert.equal(metaOf(state).pendingApprovals, undefined)
})

test('an older, duplicate or wrong-turn tool completion cannot write just the refusal', async () => {
  const failure = { toolCallId: SHELL_CALL.id, name: SHELL_CALL.name, result: { ok: false, code: 'approval_denied' } }
  const state = stateOnTurn([SHELL_CALL], { turnId: 'live', lastSequence: 20 })
  const next = await applyTurnEvents(state, [
    { type: 'tool.completed', turnId: 'live', sequence: 20, payload: failure },
    { type: 'tool.completed', turnId: 'live', sequence: 19, payload: failure },
    { type: 'tool.completed', turnId: 'other', sequence: 99, payload: failure },
  ])
  assert.strictEqual(callsOf(next)[0], SHELL_CALL)
  assert.equal(metaOf(next).serverLastSequence, 20)
  const completed = await applyTurnEvents(next, [{
    type: 'tool.completed', turnId: 'live', sequence: 21,
    payload: { toolCallId: failure.toolCallId, name: failure.name, error: { code: 'approval_denied' } },
  }])
  assert.equal(callsOf(completed)[0].status, 'error')
  assert.equal(callsOf(completed)[0].approvalState, 'rejected')
  assert.equal(metaOf(completed).serverLastSequence, 21)
})

test('a lost connection leaves the approval unverified until its own durable update', async () => {
  let state = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'a', toolName: 'bash_exec' } },
    { type: 'approval.required', payload: { approvalId: 'b', toolName: 'read_file' } },
  ])
  state = reduceMessageState(state, {
    type: 'UPDATE_LAST_MESSAGE_META', sessionId: SESSION_ID, messageId: MESSAGE_ID,
    payload: { streaming: true, serverConnectionState: 'reconnecting' },
  })
  state = reduceMessageState(state, {
    type: 'UPDATE_LAST_MESSAGE_META', sessionId: SESSION_ID, messageId: MESSAGE_ID,
    payload: { serverConnectionState: 'connected' },
  })
  assert.equal(metaOf(state).pendingApprovals.a.unverified, true, 'transport recovery is not a decision receipt')
  assert.equal(metaOf(state).pendingApprovals.b.unverified, true)
  const checked = dispatch(state, { approvalId: 'a', pending: 'verified' })
  assert.equal(metaOf(checked).pendingApprovals.a.unverified, undefined)
  assert.equal(metaOf(checked).pendingApprovals.b.unverified, true)
  const closed = dispatch(checked, { approvalId: 'b', pending: 'closed' })
  assert.equal(metaOf(dispatch(closed, { approvalId: 'b', pending: 'verified' })).pendingApprovals.b, undefined)
  assert.match(renderExecutionHeader(metaOf(state)), /审批状态待核对/)
  assert.doesNotMatch(renderExecutionHeader(metaOf(state)), /审批待决/)
  assert.equal(callsOf(state)[0].approvalState, undefined)
  state = await applyTurnEvents(state, [
    { type: 'approval.required', sequence: 3, payload: { approvalId: 'a', toolName: 'bash_exec' } },
    { type: 'approval.resolved', sequence: 4, payload: { approvalId: 'b', proceed: false } },
  ])
  assert.equal(metaOf(state).pendingApprovals.a.unverified, undefined)
  assert.deepEqual(Object.keys(metaOf(state).pendingApprovals), ['a'])
  assert.match(renderExecutionHeader(metaOf(state)), /审批待决：运行命令/)
})

test('an interrupted turn does not infer a decision for an open approval', async () => {
  const state = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'interrupted', toolName: 'bash_exec' } },
    { type: 'turn.interrupted', payload: { code: 'TURN_INTERRUPTED', retryable: true } },
  ])
  assert.equal(metaOf(state).pendingApprovals.interrupted.unverified, true)
  assert.equal(callsOf(state)[0].approvalState, undefined)
})

test('F05 a cancelled turn without any decision stops showing the request', async () => {
  const state = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'approval-cancel', toolName: 'bash_exec' } },
    { type: 'turn.cancelled', payload: { reason: 'user cancelled' } },
  ])
  assert.equal(metaOf(state).pendingApprovals, undefined)
  const call = callsOf(state)[0]
  assert.notEqual(call.approvalState, 'rejected')
  assert.notEqual(call.approvalState, 'approved_pending')
})

test('F05 a paused turn keeps the request answerable', async () => {
  const state = await applyTurnEvents(stateWithCalls([SHELL_CALL]), [
    { type: 'approval.required', payload: { approvalId: 'approval-pause', toolName: 'bash_exec' } },
    { type: 'turn.paused', payload: { partialText: 'still waiting' } },
  ])
  assert.ok(metaOf(state).pendingApprovals['approval-pause'], 'a pause is not a cancel')
})

function renderExecutionHeader(meta) {
  const t = (key, vars = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
  return renderToStaticMarkup(
    <ExecutionDisclosure hasExecution msg={{ meta }} running t={t}>
      <span />
    </ExecutionDisclosure>,
  )
}

test('the execution header reports the pending approval on the turn', () => {
  const markup = renderExecutionHeader({
    toolCalls: [{ id: 'call-a', name: 'bash_exec', status: 'running' }],
    pendingApprovals: { 'approval-twin': { toolName: 'bash_exec' } },
  })
  assert.match(markup, /审批待决：运行命令/)

  const decided = renderExecutionHeader({
    toolCalls: [{ id: 'call-a', name: 'bash_exec', status: 'running' }],
  })
  assert.doesNotMatch(decided, /审批待决/)
})

function stateOnTurn(calls, { turnId, lastSequence }) {
  const state = stateWithCalls(calls)
  state.sessions[0].messages[0].meta.serverTurnId = turnId
  state.sessions[0].messages[0].meta.serverLastSequence = lastSequence
  state.sessions[0].messages[0].meta.streaming = true
  return state
}

test('R02 a terminal event from another turn does not clear a newer request', async () => {
  let state = stateOnTurn([SHELL_CALL], { turnId: 'new-turn', lastSequence: 20 })
  state = dispatch(state, { approvalId: 'NEW', toolName: 'bash_exec', pending: 'open' })
  assert.ok(metaOf(state).pendingApprovals.NEW)

  state = await applyTurnEvents(state, [
    { type: 'turn.cancelled', turnId: 'old-turn', sequence: 99, payload: { reason: 'stale' } },
  ])
  assert.ok(metaOf(state).pendingApprovals?.NEW, 'the newer request is still waiting')
  assert.strictEqual(callsOf(state)[0], SHELL_CALL, 'the tool step stays independent of the approval request')
  assert.equal(metaOf(state).serverTurnId, 'new-turn', 'the stale event changed nothing')
  assert.equal(metaOf(state).streaming, true)
})

test('R02 a terminal event with an older sequence does not clear the request', async () => {
  let state = stateOnTurn([SHELL_CALL], { turnId: 'new-turn', lastSequence: 20 })
  state = dispatch(state, { approvalId: 'NEW', toolName: 'bash_exec', pending: 'open' })

  state = await applyTurnEvents(state, [
    { type: 'turn.cancelled', turnId: 'new-turn', sequence: 10, payload: { reason: 'stale' } },
  ])
  assert.ok(metaOf(state).pendingApprovals?.NEW, 'a stale sequence is not a terminal state')
  assert.strictEqual(callsOf(state)[0], SHELL_CALL)
  assert.equal(metaOf(state).serverLastSequence, 20)
})

test('R02 a repeated terminal event does not reach a newer request', async () => {
  let state = stateOnTurn([SHELL_CALL], { turnId: 'turn-a', lastSequence: 20 })
  state = dispatch(state, { approvalId: 'OLD', toolName: 'bash_exec', pending: 'open' })
  state = await applyTurnEvents(state, [
    { type: 'turn.cancelled', turnId: 'turn-a', sequence: 21, payload: { reason: 'cancelled' } },
  ])
  assert.equal(metaOf(state).pendingApprovals, undefined, 'the turn ended, so nothing waits')

  // A later turn opens a new request on the same message.
  state = dispatch(state, { approvalId: 'NEW', toolName: 'bash_exec', pending: 'open' })
  state = await applyTurnEvents(state, [
    { type: 'turn.cancelled', turnId: 'turn-a', sequence: 21, payload: { reason: 'duplicate' } },
  ])
  assert.ok(metaOf(state).pendingApprovals?.NEW, 'the repeated event of the old turn changes nothing')
})

test('R02 a valid terminal clears only its own turn and decides nothing', async () => {
  let state = stateOnTurn([SHELL_CALL], { turnId: 'turn-a', lastSequence: 20 })
  state = dispatch(state, { approvalId: 'OLD', toolName: 'bash_exec', pending: 'open' })
  state = await applyTurnEvents(state, [
    { type: 'turn.cancelled', turnId: 'turn-a', sequence: 21, payload: { reason: 'cancelled' } },
  ])
  assert.equal(metaOf(state).pendingApprovals, undefined)
  const call = callsOf(state)[0]
  assert.notEqual(call.approvalState, 'rejected', 'a cancel is not a refusal')
  assert.notEqual(call.approvalState, 'approved_pending', 'and not an approval either')
  assert.notEqual(call.status, 'success', 'the tool did not run')
})

test('R02 a paused turn keeps its request answerable', async () => {
  let state = stateOnTurn([SHELL_CALL], { turnId: 'turn-a', lastSequence: 20 })
  state = dispatch(state, { approvalId: 'NEW', toolName: 'bash_exec', pending: 'open' })
  state = await applyTurnEvents(state, [
    { type: 'turn.paused', turnId: 'turn-a', sequence: 21, payload: { partialText: 'waiting' } },
  ])
  assert.ok(metaOf(state).pendingApprovals?.NEW, 'a pause is not a cancel')
})

test('R02 a request of another session is not touched by this turn', async () => {
  const base = stateWithCalls([SHELL_CALL])
  base.sessions[0].messages[0].meta.serverTurnId = 'turn-a'
  base.sessions[0].messages[0].meta.serverLastSequence = 20
  const other = {
    id: 'session-other',
    messages: [{
      id: 'assistant-other',
      role: 'assistant',
      content: '',
      meta: {
        toolCalls: [{ id: 'call-other', name: 'bash_exec', status: 'running' }],
        serverTurnId: 'turn-b',
        serverLastSequence: 5,
      },
    }],
  }
  let next = { ...base, sessions: [...base.sessions, other] }
  next = dispatch(next, { approvalId: 'NEW-A', toolName: 'bash_exec', pending: 'open' })
  next = reduceMessageState(next, {
    type: 'UPDATE_TOOL_CALL_APPROVAL',
    sessionId: 'session-other',
    messageId: 'assistant-other',
    payload: { approvalId: 'NEW-B', toolName: 'bash_exec', pending: 'open' },
  })

  // The first session's turn ends.
  next = reduceMessageState(next, {
    type: 'UPDATE_LAST_MESSAGE_META',
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    serverTurnId: 'turn-a',
    serverSequence: 21,
    payload: { clearPendingApprovals: true, streaming: false },
  })
  assert.equal(next.sessions[0].messages[0].meta.pendingApprovals, undefined, 'the ended turn stops waiting')
  assert.ok(next.sessions[1].messages[0].meta.pendingApprovals?.['NEW-B'], 'the other session still waits')
  assert.deepEqual(next.sessions[1].messages[0].meta.toolCalls[0], other.messages[0].meta.toolCalls[0])
})
