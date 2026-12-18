import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useCallback, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { setAuthToken } from '../../src/lib/accountClient.js'
import { HashRouter } from '../../src/lib/router.jsx'
import { reduceMessageState } from '../../src/store/reducers/messageReducer.js'
import { reduceTaskSettingsState } from '../../src/store/reducers/taskSettingsReducer.js'
import { useChatSendActions } from '../../src/pages/ChatSplit/chatSendActions.js'
import ChatNoticeDocks from '../../src/pages/ChatSplit/chatSplitView/ChatNoticeDocks.jsx'
import useChatTurnRecovery from '../../src/pages/ChatSplit/useChatTurnRecovery.js'

const turnId = 'turn-ui-pause'
const sessionId = 'session-ui-pause'
const clarification = { reason_code: 'user_paused', question: 'Paused by the user.' }
const noop = () => {}
const translate = key => key
const approvals = { requestServerToolApproval: noop, clearToolApprovalForOwner: noop }
const ready = { canSend: true }
const empty = []

function pauseMessage(sequence) {
  return { id: turnId + ':assistant', role: 'assistant', content: 'Existing progress', meta: {
    paused: true, streaming: false, serverConnectionState: 'paused', serverTurnId: turnId,
    serverClarification: clarification, serverPartialText: 'Existing progress',
    ...(sequence === undefined ? {} : { serverLastSequence: sequence }),
  } }
}

function modelRejected() {
  return Response.json({ error: { code: 'MODEL_PROVIDER_DISABLED', retryable: false } }, { status: 400 })
}

function event(type, sequence, payload) {
  return { id: turnId + ':' + sequence, sessionId, turnId, type, sequence,
    createdAt: 1_000 + sequence, payload }
}

function acceptedPause(sequence, response, { legacy = false } = {}) {
  const resolution = { type: 'user_paused_resume', paused_sequence: sequence, ...(response ? { response } : {}) }
  const previous = event('turn.paused', sequence, { text: '', clarification })
  const resumed = event('turn.resumed', sequence + 1, { resolution, pausedSequence: sequence })
  const paused = event('turn.paused', sequence + 2, { text: '', clarification })
  return {
    response: Response.json({ turn: { turnId, sessionId, status: 'paused', lastEvent: paused } }),
    events: legacy ? [previous, resumed, paused] : [resumed, paused],
  }
}

function reducer(state, action) {
  if (action.type === 'TEST_REPLACE_PAUSE') {
    return { ...state, sessions: state.sessions.map(session => session.id === sessionId
      ? { ...session, messages: [pauseMessage(action.sequence)] } : session) }
  }
  if (action.type === 'TEST_SWITCH_SESSION') return { ...state, activeSessionId: 'second-session' }
  return reduceMessageState(state, action) || reduceTaskSettingsState(state, action) || state
}

function Harness({ initial, view }) {
  const [state, dispatch] = useReducer(reducer, initial)
  const [input, updateInput] = useState('')
  const stateRef = useRef(state)
  const inputRef = useRef(input)
  const attachmentsRef = useRef(empty)
  const abortCtrlRef = useRef(null)
  const resumingTurnIdsRef = useRef(new Set())
  const session = state.sessions.find(s => s.id === state.activeSessionId)
  const messages = session?.messages || empty
  const isGenerating = messages.some(message => message.meta?.streaming === true)
  useLayoutEffect(() => { stateRef.current = state }, [state])
  const setInput = useCallback(value => { inputRef.current = value; updateInput(value) }, [])
  const recovery = useChatTurnRecovery({
    abortCtrlRef, activeSessionId: state.activeSessionId, approvals, dispatch, isGenerating,
    messages, resumingTurnIdsRef, setInput, setWorkbenchMessage: noop,
    state, stateRef, t: translate, toast: view.toast,
  })
  const { handleSend } = useChatSendActions({
    attachments: empty, attachmentsRef, continueSameTaskAvailable: recovery.continueSameTaskAvailable,
    directoryApprovalOpen: false, dispatch, handleContinueSameTask: recovery.handleContinueSameTask,
    input, inputRef, isGenerating, lang: 'en', modelReadiness: ready, setInput,
    showPendingDirectoryGuidance: () => false, showAuthenticationRequired: view.noAuth,
    state, stateRef, t: translate, triggerSendFlow: view.unexpectedSend,
  })
  useLayoutEffect(() => { Object.assign(view, { state, setInput, dispatch, recovery, isGenerating }) })
  return <><ChatNoticeDocks {...recovery} isGenerating={isGenerating} t={translate} />
    <input aria-label="Draft" value={input} onChange={e => setInput(e.currentTarget.value)} />
    <button type="button" onClick={handleSend}>Send guidance</button></>
}

async function mountPaused(context, sequence) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/chat' })
  const globals = {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  setAuthToken('isolated-pause-test')
  const timeout = globalThis.setTimeout
  const removals = []
  context.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 5_000) {
      removals.push(() => callback(...args))
      return {}
    }
    return timeout(callback, delay, ...args)
  })
  const requests = [], events = [], unexpected = [], errors = []
  let reply, pendingRelease
  const lookups = []
  context.mock.method(globalThis, 'fetch', async (target, init = {}) => {
    const url = new URL(target, 'http://localhost')
    if (url.pathname === '/api/turns/' + turnId + '/resume') {
      requests.push({ method: init.method, body: JSON.parse(init.body) })
      assert.equal(typeof reply, 'function', 'test did not prepare a mock resume response')
      return reply()
    }
    if (url.pathname === '/api/turns/' + turnId) {
      lookups.push(url.pathname)
      const lastEvent = event('turn.paused', 1, { text: '', clarification })
      return Response.json({ turn: { sessionId, turnId, status: 'paused', lastEvent } })
    }
    if (url.pathname === '/api/turns/events') {
      return Response.json({ events: events.filter(item => item.sequence > Number(url.searchParams.get('after'))) })
    }
    if (url.pathname.startsWith('/api/sessions/')) return Response.json({}, { status: 404 })
    unexpected.push(url.pathname)
    return Response.json({ error: { code: 'UNEXPECTED_TEST_TRANSPORT' } }, { status: 400 })
  })
  const view = { toast: { error: value => errors.push(value) },
    noAuth: () => assert.fail('local test must authenticate'), unexpectedSend: () => assert.fail('must not start a new turn') }
  const initial = { activeSessionId: sessionId, isLoggedIn: true, user: { id: 'pause-test' },
    sessionCatalogSource: { backendInstanceId: 'pause-fixture' }, tasks: [],
    sessions: [{ id: sessionId, messages: [pauseMessage(sequence)] }, { id: 'second-session', messages: [] }] }
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(<HashRouter><Harness initial={initial} view={view} /></HashRouter>))
  context.after(async () => {
    if (pendingRelease) await act(async () => pendingRelease(modelRejected()))
    await act(async () => root.unmount())
    setAuthToken('')
    dom.window.close()
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    assert.deepEqual(unexpected, [])
  })
  return { view, requests, lookups, errors, removals,
    reject() { reply = async () => modelRejected() },
    defer() {
      let release
      const deferred = new Promise(resolve => { release = resolve; pendingRelease = resolve })
      reply = () => deferred
      return async (receipt) => {
        if (receipt?.events) events.push(...receipt.events)
        pendingRelease = null
        await act(async () => release(receipt?.response || receipt))
      }
    },
    click() { return act(async () => document.querySelector('[data-testid="chat-continue-dock"] button').click()) },
    send() { return act(async () => [...document.querySelectorAll('button')].find(el => el.textContent === 'Send guidance').click()) },
    edit(text) { return act(async () => view.setInput(text)) },
    get draft() { return document.querySelector('input').value },
    get continueButton() { return document.querySelector('[data-testid="chat-continue-dock"] button') },
    get messages() { return view.state.sessions[0].messages },
  }
}

test('a rejected click restores the actual paused turn and its continue button', async context => {
  const page = await mountPaused(context, 21)
  assert.ok(page.continueButton)
  page.reject()
  await page.click()
  assert.deepEqual(page.requests, [{ method: 'POST', body: {
    sessionId, resolution: { type: 'user_paused_resume', paused_sequence: 21 },
  } }])
  const [message] = page.messages
  assert.equal(message.meta.serverLastSequence, 21)
  assert.equal(message.meta.serverConnectionState, 'paused')
  assert.equal(message.meta.serverPartialText, 'Existing progress')
  assert.deepEqual(message.meta.serverClarification, clarification)
  assert.ok(page.continueButton, 'a confirmed resume refusal must not remove the continue button')
  assert.match(JSON.stringify(page.errors), /errors.modelProviderChanged/u)
})

test('guidance is committed once per accepted pause, never on rejection, and current edits are not cleared', async context => {
  const page = await mountPaused(context, 12)
  await page.edit('Add tests')
  let release = page.defer()
  await page.send()
  assert.equal(page.draft, 'Add tests', 'POST in flight is not acceptance')
  assert.deepEqual(page.messages.filter(m => m.role === 'user'), [])
  await release(modelRejected())
  assert.equal(page.draft, 'Add tests', 'a rejected send keeps the draft')
  assert.ok(page.continueButton)
  assert.deepEqual(page.messages.filter(m => m.role === 'user'), [])

  release = page.defer()
  await page.send()
  await release(acceptedPause(12, 'Add tests'))
  assert.equal(page.draft, '')
  assert.deepEqual(page.messages.filter(m => m.role === 'user').map(m => m.id), [turnId + ':resume:12:user'])
  assert.equal(page.messages.at(-1).meta.serverLastSequence, 14)
  assert.ok(page.continueButton)

  await page.edit('Tighten the edge cases')
  release = page.defer()
  await page.send()
  await page.edit('An unsent edit during the request')
  await release(acceptedPause(14, 'Tighten the edge cases'))
  assert.equal(page.draft, 'An unsent edit during the request')
  assert.deepEqual(page.messages.filter(m => m.role === 'user').map(m => m.id),
    [turnId + ':resume:12:user', turnId + ':resume:14:user'])
  assert.deepEqual(page.requests.map(request => request.body.resolution.paused_sequence), [12, 12, 14])
})

test('an old pause button cannot resume a newer pause or resume from another session', async context => {
  const page = await mountPaused(context, 10)
  const stale = page.view.recovery.handleContinueSameTask
  await act(async () => page.view.dispatch({ type: 'TEST_REPLACE_PAUSE', sequence: 15 }))
  await act(async () => stale())
  assert.deepEqual(page.requests, [])
  assert.ok(page.continueButton)
  const previousSession = page.view.recovery.handleContinueSameTask
  await act(async () => page.view.dispatch({ type: 'TEST_SWITCH_SESSION' }))
  await act(async () => previousSession())
  assert.deepEqual(page.requests, [])
})

test('a legacy pause without a stored sequence never invents resume:0 and uses the server receipt', async context => {
  const page = await mountPaused(context, undefined)
  await page.edit('Keep the saved work')
  const release = page.defer()
  await page.send()
  assert.deepEqual(page.lookups, ['/api/turns/' + turnId])
  assert.deepEqual(page.requests[0].body.resolution,
    { type: 'user_paused_resume', paused_sequence: 1, response: 'Keep the saved work' })
  assert.deepEqual(page.messages.filter(m => m.role === 'user'), [])
  await release(acceptedPause(1, 'Keep the saved work'))
  assert.deepEqual(page.messages.filter(m => m.role === 'user').map(m => m.id), [turnId + ':resume:1:user'])
  assert.equal(page.draft, '')
})

test('the accepted message stays in its original session without clearing another session draft', async context => {
  const page = await mountPaused(context, 24)
  await page.edit('Original session guidance')
  const release = page.defer()
  await page.send()
  await act(async () => page.view.dispatch({ type: 'TEST_SWITCH_SESSION' }))
  await page.edit('Draft in another session')
  await release(acceptedPause(24, 'Original session guidance'))
  assert.equal(page.draft, 'Draft in another session')
  assert.deepEqual(page.messages.filter(m => m.role === 'user').map(m => m.id), [turnId + ':resume:24:user'])
  assert.deepEqual(page.view.state.sessions[1].messages, [])
})

test('a resume request id is deduplicated within its turn, not across separate turns', () => {
  const original = { activeSessionId: sessionId, sessions: [{ id: sessionId, messages: [{
    id: 'old-turn:resume:12:user', role: 'user', content: 'Old guidance',
    meta: { steeringClientRequestId: 'resume:12', serverTurnId: 'old-turn' },
  }, pauseMessage(12)] }] }
  const action = { type: 'INSERT_STEERING_MESSAGE', payload: {
    id: turnId + ':resume:12:user', sessionId, turnId, clientRequestId: 'resume:12',
    beforeMessageId: turnId + ':assistant', content: 'Current guidance',
  } }
  const inserted = reduceMessageState(original, action)
  assert.deepEqual(inserted.sessions[0].messages.map(m => m.id),
    ['old-turn:resume:12:user', turnId + ':resume:12:user', turnId + ':assistant'])
  const retried = reduceMessageState(inserted, { ...action, payload: { ...action.payload, id: 'duplicate' } })
  assert.deepEqual(retried, inserted)
})

test('a previous resume cleanup cannot remove the currently running task with the same turn', async context => {
  const page = await mountPaused(context, 31)
  let release = page.defer()
  await page.click()
  await release(acceptedPause(31, ''))
  assert.equal(page.removals.length, 1)
  assert.ok(page.continueButton)

  release = page.defer()
  await page.click()
  await act(async () => page.removals[0]())
  assert.deepEqual(page.view.state.tasks.map(task => task.status), ['running'])
  await release(acceptedPause(33, ''))
})
