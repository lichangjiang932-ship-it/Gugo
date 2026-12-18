import assert from 'node:assert/strict'
import test from 'node:test'
import { act, useLayoutEffect, useReducer, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { translateKey } from '../../src/i18n/translations.js'
import { setAuthToken } from '../../src/lib/accountClient.js'
import { HashRouter } from '../../src/lib/router.jsx'
import { normalizeServerSessionSnapshot } from '../../src/lib/turnClient/sessionSnapshot.js'
import MessageRow from '../../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import ChatNoticeDocks from '../../src/pages/ChatSplit/chatSplitView/ChatNoticeDocks.jsx'
import useChatTurnRecovery from '../../src/pages/ChatSplit/useChatTurnRecovery.js'
import { reduceMessageState } from '../../src/store/reducers/messageReducer.js'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'

const t = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/gu, (token, name) => values[name] ?? token)
const noop = () => {}
const approvals = { requestServerToolApproval: noop, clearToolApprovalForOwner: noop }
const sessionId = 'session-retry'
const turnId = 'turn-retry'
const runaway = { code: 'REASONING_RUNAWAY', incompleteReason: 'reasoning_runaway', retryable: false }

function snapshot(error, evidenceState = 'failed', content = '') {
  const { messages } = normalizeServerSessionSnapshot({ complete: true, messages: [
    { role: 'user', id: 'question', content: 'Continue the report', createdAt: 1 },
    { role: 'assistant', id: 'answer', content, createdAt: 2, modelContext: {
      turnEvidence: true, turnId, evidenceState, serverLastSequence: 8, error,
    } },
  ] })
  return { activeSessionId: sessionId, isLoggedIn: true, user: { id: 'local-test' },
    sessionCatalogSource: { backendInstanceId: 'retry-test' }, sessions: [{ id: sessionId, messages }] }
}

function Harness({ initial, view }) {
  const [state, dispatch] = useReducer((current, action) => reduceMessageState(current, action) || current, initial)
  const stateRef = useRef(state)
  const abortCtrlRef = useRef(null)
  const resumingTurnIdsRef = useRef(new Set())
  const messages = state.sessions[0].messages
  const msg = messages.at(-1)
  const isGenerating = msg.meta?.streaming === true
  useLayoutEffect(() => { stateRef.current = state }, [state])
  const recovery = useChatTurnRecovery({
    abortCtrlRef, activeSessionId: sessionId, approvals, dispatch, isGenerating, messages,
    resumingTurnIdsRef, setInput: noop, setWorkbenchMessage: noop, state, stateRef, t,
  })
  useLayoutEffect(() => { Object.assign(view, { stateRef, recovery }) })
  return <>
    <MessageRow msg={msg} rowKey={msg.id} lang="zh" t={t} />
    <ChatNoticeDocks {...recovery} onResume={recovery.handleResume} onDismissResume={recovery.handleDismissResume}
      isGenerating={isGenerating} t={t} />
  </>
}

async function mount(context, initial) {
  const dom = setupDom()
  setAuthToken('isolated-retry-test')
  const root = createRoot(document.getElementById('root'))
  const view = { requests: [] }
  const unexpected = []
  const pending = Promise.withResolvers()
  const timeout = globalThis.setTimeout
  context.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 5000) return {}
    return timeout(callback, delay, ...args)
  })
  context.mock.method(globalThis, 'fetch', async (target, init = {}) => {
    const { pathname } = new URL(target, 'http://localhost')
    if (pathname === '/api/health') return Response.json({ ok: true })
    if (pathname === '/api/turns/' + turnId + '/resume') {
      view.requests.push({ method: init.method, body: JSON.parse(init.body) })
      return pending.promise
    }
    unexpected.push(pathname)
    return Response.json({}, { status: 400 })
  })
  view.reject = () => act(async () => pending.resolve(Response.json({
    error: { code: 'TURN_FAILED_RETRY_NOT_ALLOWED', retryable: false },
  }, { status: 409 })))
  context.after(async () => {
    await view.reject()
    await act(async () => root.unmount())
    setAuthToken('')
    dom.window.close()
    assert.deepEqual(unexpected, [])
  })
  await act(async () => root.render(<HashRouter><Harness initial={initial} view={view} /></HashRouter>))
  return view
}

const retryButton = () => document.querySelector('[data-testid="chat-resume-dock"] button')

test('legacy provider reasoning exhaustion offers a single explicit retry on the same turn', async context => {
  const error = { code: 'AGENT_BUDGET_EXHAUSTED', incompleteReason: 'model_output_truncated', retryable: false, manualRetryable: false }
  const page = await mount(context, snapshot(error, 'failed', '推理耗尽了输出预算。请使用 /compact 后重试。'))
  assert.deepEqual(page.requests, [])
  assert.ok(retryButton())
  await act(async () => retryButton().click())
  assert.deepEqual(page.requests, [{ method: 'POST', body: { sessionId, retryFailed: true } }])
})

for (const [name, error, state, flag] of [
  ['legacy reasoning stop', runaway, 'failed', 'retryFailed'],
  ['explicit manual retry', { ...runaway, manualRetryable: true }, 'failed', 'retryFailed'],
  ['withheld answer', { code: 'FINAL_ANSWER_EVIDENCE_CONTRADICTION', retryable: true,
    incompleteReason: 'final_answer_evidence_contradiction', missingRequirements: ['visual_verification_missing'] }, 'failed', 'retryFailed'],
  ['blocked recovery', { code: 'TURN_MODEL_RECOVERY_EXHAUSTED', manualRetryable: true,
    incompleteReason: 'recovery_attempts_exhausted' }, 'blocked', 'retryRecovery'],
]) {
  test(name + ' waits for one explicit click on the original turn and explains a rejection', async context => {
    const page = await mount(context, snapshot(error, state))
    assert.deepEqual(page.requests, [])
    const button = retryButton()
    assert.ok(button)
    await act(async () => { button.click(); button.click() })
    assert.deepEqual(page.requests, [{ method: 'POST', body: { sessionId, [flag]: true } }])
    assert.ok(!retryButton())
    await page.reject()
    assert.ok(!retryButton())
    assert.ok(document.body.textContent.includes(t('errors.turnFailedRetryNotAllowed')))
    assert.equal(document.body.textContent.split(t('errors.turnFailedRetryNotAllowed')).length, 2)
  })
}

test('an old retry handler cannot resume a newer failure on the same turn', async context => {
  const initial = snapshot({ ...runaway, manualRetryable: true })
  const page = await mount(context, initial)
  const newer = structuredClone(initial)
  newer.sessions[0].messages.at(-1).meta.serverLastSequence++
  page.stateRef.current = newer
  await act(async () => page.recovery.handleResume())
  assert.deepEqual(page.requests, [])
})

test('an explicit denial, an unverified outcome or an incomplete legacy record has no generic retry', async context => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  context.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/health')
    return Response.json({ ok: true })
  })
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  for (const error of [
    { ...runaway, manualRetryable: false },
    { code: 'REASONING_RUNAWAY', retryable: false },
    { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', manualRetryable: true },
    { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', manualRetryable: true },
    { code: 'APPROVAL_DENIED', manualRetryable: true },
    { code: 'TURN_FAILED_RETRY_CONFLICT', manualRetryable: true },
    { code: 'TURN_INCOMPLETE', incompleteReason: 'task_verification_repair_exhausted', retryable: true },
  ]) {
    await act(async () => root.render(<HashRouter><Harness key={JSON.stringify(error)}
      initial={snapshot(error, 'failed', 'Partial result')} view={{}} /></HashRouter>))
    assert.ok(!retryButton(), error.code)
  }
})
