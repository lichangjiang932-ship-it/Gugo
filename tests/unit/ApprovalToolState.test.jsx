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
  // The step of that tool cannot be proven to be executing, so it says so.
  assert.equal(calls[0].approvalState, 'approval_unconfirmed')
  assert.notEqual(calls[0].approvalState, 'awaiting_approval')
  // A step of another tool is not touched at all.
  assert.equal(calls[1].approvalState, undefined)
})

test('F01 a step that arrives after the request never claims to be running', () => {
  // The real pending step shows up late: it must not fall back to "running"
  // with a running clock just because the request arrived first.
  let state = stateWithCalls([])
  state = dispatch(state, { approvalId: 'approval-late', toolName: 'bash_exec', pending: 'open' })
  state = appendCall(state, { ...SHELL_CALL, id: 'call-late' })
  const late = callsOf(state)[0]
  assert.equal(late.status, 'running')
  assert.equal(late.approvalState, 'approval_unconfirmed')
  const markup = renderCall(late)
  assert.doesNotMatch(markup, />Running</)
  assert.doesNotMatch(markup, /data-testid="live-elapsed"/)
  assert.match(markup, /Execution unconfirmed/)
})

test('F01 the late step stays unconfirmed in every phase of the request', () => {
  const phases = []
  // Phase 1: the request arrives with no candidate at all.
  let state = dispatch(stateWithCalls([]), {
    approvalId: 'approval-late', toolName: 'bash_exec', pending: 'open',
  })
  phases.push(callsOf(state))
  // Phase 2: the real step arrives while the request is still open.
  state = appendCall(state, { ...SHELL_CALL, id: 'call-late' })
  phases.push(callsOf(state))
  // Phase 3: another step of the same tool and arguments shows up too.
  state = appendCall(state, { ...SHELL_CALL, id: 'call-other' })
  phases.push(callsOf(state))
  for (const calls of phases) {
    for (const call of calls) {
      assert.equal(call.approvalState, 'approval_unconfirmed', 'no step may claim to be the waiting one')
      const markup = renderCall(call)
      assert.doesNotMatch(markup, />Running</)
      assert.doesNotMatch(markup, /data-testid="live-elapsed"/)
    }
  }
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

test('two identical running steps are both unconfirmed and neither is marked as waiting', () => {
  const first = { ...SHELL_CALL, id: 'call-a' }
  const second = { ...SHELL_CALL, id: 'call-b' }
  const state = dispatch(stateWithCalls([first, second]), {
    approvalId: 'approval-twin',
    toolName: 'bash_exec',
    pending: 'open',
  })
  assert.deepEqual(callsOf(state).map((call) => call.approvalState), ['approval_unconfirmed', 'approval_unconfirmed'])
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
  state = dispatch(state, { toolCallId: 'call-b', state: 'rejected' })
  const calls = callsOf(state)
  assert.equal(calls[0].approvalState, 'approval_unconfirmed', 'the other identical step keeps its own state')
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
  assert.equal(calls[1].approvalState, 'approval_unconfirmed', 'the other request keeps its step unconfirmed')
})

test('F03 a tool result without a request id settles no request', () => {
  const writeCall = { id: 'call-write', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt' }), status: 'running' }
  let state = dispatch(stateWithCalls([SHELL_CALL, writeCall]), {
    approvalId: 'approval-b', toolName: 'write_file', pending: 'open',
  })
  state = dispatch(state, { toolCallId: 'call-shell', state: 'rejected' })
  assert.deepEqual(Object.keys(metaOf(state).pendingApprovals), ['approval-b'], 'the other request is still waiting')
  assert.equal(callsOf(state)[1].approvalState, 'approval_unconfirmed')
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
  assert.equal(calls[0].approvalState, 'approval_unconfirmed')
  assert.notEqual(calls[0].approvalState, 'awaiting_approval')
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
  assert.equal(callsOf(state)[0].approvalState, 'approval_unconfirmed', 'and its step still says so')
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
  assert.equal(callsOf(state)[0].approvalState, 'approval_unconfirmed')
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
  assert.equal(next.sessions[1].messages[0].meta.toolCalls[0].approvalState, 'approval_unconfirmed')
})
