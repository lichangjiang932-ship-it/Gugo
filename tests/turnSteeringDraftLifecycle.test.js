import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'

import { setAuthToken } from '../src/lib/accountClient.js'
import { useChatSendActions } from '../src/pages/ChatSplit/chatSendActions.js'
import { registerTurnRun, unregisterTurnRun } from '../src/pages/ChatSplit/turnRunRegistry.js'
import useChatSendFlow from '../src/pages/ChatSplit/useChatSendFlow.js'
import useTurnSteering from '../src/pages/ChatSplit/useTurnSteering.js'

const ID = 'session-a'
const TURN = 'active-turn'
const DRAFT = '  Keep this instruction  '
const TEXT = DRAFT.trim()
const model = { name: 'test-model', provider: 'test-provider', configRevision: 1 }
const modelOptions = [model]
const readiness = { canSend: true, kind: 'ready' }
const noop = () => {}
const testSelection = {
  ok: true,
  selection: { modelName: model.name, modelProviderId: model.provider, modelConfigRevision: 1, modelMode: 'agent' },
}
const conflict = (code = 'TURN_STEERING_TURN_FINISHED', status = 409) =>
  new Response(JSON.stringify({ error: { code } }), { status })
const receipt = (request, fields = {}) => new Response(JSON.stringify({
  steering: { ...request, messageId: 'accepted-id', userId: 'user-a', createdAt: 1000, ...fields },
}), { status: 202 })
const assistant = (extra = {}) => ({
  id: TURN + ':assistant', role: 'assistant', meta: { serverTurnId: TURN, streaming: true, ...extra },
})
const stateWith = (message, { sessionId = ID, userId = 'user-a' } = {}) => ({
  activeSessionId: sessionId, user: { id: userId }, sessionCatalogSource: { backendInstanceId: 'backend-a' },
  sessions: [{ id: sessionId, title: 'Test Session', messages: [message] }],
  agentMode: 'chat', toolsConfig: {}, skillConfigs: {},
})
const terminal = () => stateWith(assistant({ streaming: false, serverLastSequence: 5, turnCompletedAt: 1000 }))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function Harness({ controls, snapshot }) {
  const go = useChatSendFlow({
    abortCtrlRef: controls.ref(null, 'abortCtrl'), abortSessionIdRef: controls.ref(ID, 'abortSession'),
    attachments: snapshot.attachments, directoryApprovalResolveRef: controls.ref(null, 'directory'),
    dispatch: controls.dispatch, ensureLocalPathAccess: async () => ({ proceed: true }),
    isGenerating: snapshot.generating, lang: 'en', modelOptions, modelReadiness: readiness,
    onSendBlocked: reason => controls.blocked.push(reason),
    preflightModelSelection: controls.preflight, runChatTurn: controls.runTurn, runtimeSkills: [],
    selectedModel: model.name, selectedModelProviderId: model.provider,
    state: snapshot.state, t: key => key,
  })
  const steer = useTurnSteering({
    dispatch: controls.dispatch, inputRef: controls.inputRef, setInput: controls.setInput,
    setWorkbenchMessage: controls.setStatus, stateRef: controls.stateRef, t: key => key,
  })
  const actions = useChatSendActions({
    attachments: snapshot.attachments, attachmentsRef: controls.attachmentsRef,
    continueSameTaskAvailable: snapshot.paused,
    directoryApprovalOpen: false, dispatch: controls.dispatch, handleContinueSameTask: controls.resume,
    input: snapshot.input, inputRef: controls.inputRef, isGenerating: snapshot.generating, lang: 'en',
    modelReadiness: readiness, navigateInputHistory: () => false, setAttachments: noop,
    setInput: controls.setInput, setWorkbenchMessage: controls.setStatus, showAuthenticationRequired: noop,
    showModelUnavailable: noop, showPendingDirectoryGuidance: () => false, state: snapshot.state,
    stateRef: controls.stateRef, steerActiveTurn: steer, t: key => key, triggerSendFlow: go,
  })
  useLayoutEffect(() => controls.setActions(actions), [actions, controls])
  return null
}

async function setup(overrides = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/chat' })
  const saved = Object.fromEntries([
    'window', 'document', 'localStorage', 'sessionStorage', 'fetch', 'IS_REACT_ACT_ENVIRONMENT',
  ].map(key => [key, globalThis[key]]))
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  setAuthToken('test-token')
  const root = createRoot(document.getElementById('root'))
  const nextRequests = []
  const requests = []
  const freshTurns = []
  const resumeCalls = []
  const dispatched = []
  const status = []
  const blocked = []
  const refs = new Map()
  const run = { sessionId: ID, turnId: TURN, controller: new AbortController() }
  registerTurnRun(run)
  const finish = () => unregisterTurnRun(run)
  globalThis.fetch = async (path, options) => {
    assert.equal(options.method, 'POST')
    assert.match(path, /^\/api\/turns\/(active-turn|turn-b)\/steer$/u)
    const request = { ...JSON.parse(options.body), turnId: path.split('/')[3] }
    requests.push(request)
    assert.ok(nextRequests.length > 0, 'no unscripted fetch')
    return nextRequests.shift()(request)
  }
  const controls = {
    inputRef: { current: DRAFT }, attachmentsRef: { current: null }, stateRef: { current: null },
    ref(initial, name) {
      if (!refs.has(name)) refs.set(name, { current: initial })
      return refs.get(name)
    },
    setActions(actions) { controls.actions = actions },
    dispatch(action) { dispatched.push(action) },
    setInput(text) { controls.inputRef.current = text },
    setStatus(key) { status.push(key) },
    preflight: overrides.preflight || (async () => testSelection),
    async runTurn(request) {
      freshTurns.push(request)
      request.onTurnAccepted?.({ sessionId: request.sessionId, turnId: request.turnId })
      return { completed: true }
    },
    resume(options) { resumeCalls.push(options) },
    blocked,
  }
  let snapshot = { generating: true, paused: false, input: DRAFT, attachments: [], state: stateWith(assistant()) }
  const render = (updates = {}) => act(async () => {
    snapshot = { ...snapshot, ...updates }
    controls.inputRef.current = snapshot.input
    controls.attachmentsRef.current = snapshot.attachments
    controls.stateRef.current = snapshot.state
    root.render(createElement(Harness, { controls, snapshot }))
  })
  await render()
  const begin = async (respond, options) => {
    nextRequests.push(respond)
    let pending
    await act(async () => { pending = controls.actions.handleSend(options) })
    return { pending }
  }
  const settle = async ({ pending }, complete = noop) => {
    await act(async () => { complete(); await pending })
  }
  return {
    controls, freshTurns, resumeCalls, requests, dispatched, blocked, status, render, begin, settle, finish,
    async cleanup() {
      finish()
      await act(async () => root.unmount())
      setAuthToken('')
      dom.window.close()
      Object.assign(globalThis, saved)
    },
  }
}

test('a steering receipt acknowledges the comments together with the original composer text', async () => {
  const h = await setup()
  let accepted = 0
  try {
    const options = { commentText: '1. Move the title', onCommentsAccepted: () => { accepted++ } }
    const wire = deferred()
    const pending = await h.begin(() => wire.promise, options)
    assert.equal(accepted, 0)
    assert.equal(h.requests[0].content, TEXT + '\n\n1. Move the title')
    await h.settle(pending, () => wire.resolve(receipt(h.requests[0])))
    assert.equal(accepted, 1)
    assert.equal(h.controls.inputRef.current, '')
  } finally { await h.cleanup() }
})

test('two sessions can steer concurrently and settle in reverse order', async () => {
  const h = await setup()
  const other = { sessionId: 'session-b', turnId: 'turn-b', controller: new AbortController() }
  registerTurnRun(other)
  try {
    const wire = deferred()
    const first = await h.begin(() => wire.promise)
    await h.render({ state: stateWith(assistant({ serverTurnId: other.turnId }), other), input: 'B' })
    await h.settle(await h.begin(request => receipt(request, { messageId: 'b' })))
    assert.deepEqual(h.requests.map(request => request.turnId), [TURN, other.turnId])
    assert.equal(h.controls.inputRef.current, '')
    await h.render({ input: 'next B' })
    await h.settle(first, () => wire.resolve(receipt(h.requests[0])))
    assert.equal(h.controls.inputRef.current, 'next B')
    assert.deepEqual(h.dispatched.filter(a => a.type === 'INSERT_STEERING_MESSAGE')
      .map(a => a.payload.sessionId), [other.sessionId, ID])
  } finally {
    unregisterTurnRun(other)
    await h.cleanup()
  }
})

for (const scenario of ['edited', 'rejected', 'unchanged', 'same text pasted', 'owner changed']) {
  test(`first send after switching sessions isolates pending edits: ${scenario}`, async () => {
    const h = await setup()
    try {
      h.finish()
      const started = deferred()
      const result = deferred()
      h.controls.runTurn = request => {
        started.resolve(request)
        return result.promise
      }
      const draft = { ...stateWith(assistant()), activeSessionId: null, newDraftVersion: 1 }
      await h.render({ generating: false, state: draft })
      const accepted = scenario !== 'rejected'
      const pending = h.controls.actions.handleSend({ isDraftEdited: () => scenario === 'same text pasted' })
      const request = await started.promise
      if (scenario !== 'unchanged' && scenario !== 'same text pasted') {
        await h.render({ input: 'next A', attachments: [{ id: 'file-a', uploadStatus: 'ready' }] })
      }
      const other = scenario === 'owner changed' ? stateWith(assistant(), { userId: 'user-b' }) : terminal()
      await h.render({ state: other, input: 'other draft', attachments: [] })
      assert.deepEqual(h.dispatched, [])
      await h.settle({ pending }, () => {
        if (accepted) request.onTurnAccepted({ sessionId: request.sessionId, turnId: request.turnId })
        result.resolve(accepted ? { completed: true } : { rejectedBeforeStart: true, error: { status: 400 } })
      })
      assert.equal(h.controls.inputRef.current, 'other draft')
      if (!accepted || scenario === 'owner changed') return assert.deepEqual(h.dispatched, [])
      assert.equal(h.dispatched.find(a => a.type === 'NEW_SESSION').payload.activate, false)
      const drafts = h.dispatched.filter(a => a.type === 'SET_SESSION_DRAFT')
      if (scenario === 'unchanged') return assert.deepEqual(drafts, [])
      assert.equal(drafts.length, 1)
      assert.equal(drafts[0].payload.sessionId, request.sessionId)
      const pasted = scenario === 'same text pasted'
      assert.equal(drafts[0].payload.text, pasted ? DRAFT : 'next A')
      assert.deepEqual(drafts[0].payload.attachments.map(file => file.id), pasted ? [] : ['file-a'])
    } finally { await h.cleanup() }
  })
}

test('an in-flight steering draft survives a second Send and clears once on the exact receipt', async () => {
  const h = await setup()
  try {
    const wire = deferred()
    const pending = await h.begin(() => wire.promise)
    assert.equal(h.controls.inputRef.current, DRAFT)
    assert.equal(h.dispatched.length, 0)
    h.finish()
    await h.render({ state: terminal(), generating: false })
    await act(async () => h.controls.actions.handleSend())
    assert.equal(h.requests.length, 1, 'a second explicit Send cannot duplicate a still-pending request')
    assert.equal(h.freshTurns.length, 0)
    await h.settle(pending, () => wire.resolve(receipt(h.requests[0])))
    assert.equal(h.controls.inputRef.current, '')
    assert.equal(h.dispatched.filter(action => action.type === 'INSERT_STEERING_MESSAGE').length, 1)
    assert.equal(h.dispatched.filter(action => action.type === 'SET_SESSION_DRAFT').length, 1)
  } finally { await h.cleanup() }
})

test('a definitive conflict reroutes once when the same turn is now durably finished, even with a stale rendering flag', async () => {
  const h = await setup()
  try {
    const wire = deferred()
    const pending = await h.begin(() => wire.promise)
    h.finish()
    await h.render({ state: terminal(), generating: true })
    await h.settle(pending, () => wire.resolve(conflict()))
    assert.equal(h.freshTurns.length, 1)
    assert.equal(h.freshTurns[0].content, TEXT)
    assert.equal(h.freshTurns[0].sessionId, ID)
    assert.equal(h.controls.inputRef.current, '')
    assert.equal(h.dispatched.filter(action => action.type === 'SEND_MESSAGE').length, 1)
    assert.equal(h.dispatched.filter(action => action.type === 'INSERT_STEERING_MESSAGE').length, 0)
  } finally { await h.cleanup() }
})

test('a definitive conflict alone does not supersede a running turn, an unverified turn or a newer task', async () => {
  for (const scenario of ['running', 'unverified', 'newer']) {
    const h = await setup()
    try {
      const wire = deferred()
      const pending = await h.begin(() => wire.promise)
      if (scenario !== 'running') h.finish()
      if (scenario === 'newer') {
        await h.render({ state: stateWith(assistant({ serverTurnId: 'newer-turn', streaming: false, turnCompletedAt: 2000 })) })
      }
      await h.settle(pending, () => wire.resolve(conflict('TURN_STEERING_TURN_INACTIVE')))
      assert.equal(h.controls.inputRef.current, DRAFT, scenario)
      assert.equal(h.freshTurns.length, 0, scenario)
      assert.equal(h.dispatched.length, 0, scenario)
    } finally { await h.cleanup() }
  }
})

test('ambiguous network or malformed ACK outcomes never auto-route; an explicit repeat verifies the original id', async () => {
  for (const outcome of ['lost', 'false-receipt', 'false-conflict']) {
    const h = await setup()
    try {
      const wire = deferred()
      const pending = await h.begin(() => wire.promise)
      h.finish()
      await h.render({ state: terminal(), generating: false })
      await h.settle(pending, () => {
        if (outcome === 'lost') wire.reject(new TypeError('connection reset'))
        else if (outcome === 'false-receipt') wire.resolve(receipt(h.requests[0], { turnId: 'another-turn' }))
        else wire.resolve(conflict('TURN_STEERING_TURN_FINISHED', 500))
      })
      assert.equal(h.controls.inputRef.current, DRAFT, outcome)
      assert.equal(h.freshTurns.length, 0, outcome)
      assert.equal(h.dispatched.length, 0, outcome)
      const explicit = await h.begin(request => receipt(request))
      await h.settle(explicit)
      assert.equal(h.requests[1].clientRequestId, h.requests[0].clientRequestId, outcome)
      assert.equal(h.freshTurns.length, 0, outcome)
      assert.equal(h.controls.inputRef.current, '', outcome)
    } finally { await h.cleanup() }
  }
})

test('late ACK or definitive rejection cannot clear new typing, reroute other attachments, or leak to another session/owner', async () => {
  for (const scenario of ['edit', 'attachment', 'session', 'owner', 'newer-task']) {
    const h = await setup()
    try {
      const wire = deferred()
      const pending = await h.begin(() => wire.promise)
      h.finish()
      const updated = scenario === 'session' ? { state: stateWith(assistant(), { sessionId: 'session-b' }), input: 'Other session' }
        : scenario === 'owner' ? { state: stateWith(assistant(), { userId: 'user-b' }), input: 'Other owner' }
          : scenario === 'attachment' ? { state: terminal(), attachments: [{ id: 'new-file' }] }
            : scenario === 'newer-task' ? { state: stateWith(assistant({ serverTurnId: 'new-running-turn' })) }
              : { state: terminal(), input: 'New typing' }
      await h.render({ ...updated, generating: false })
      await h.settle(pending, () => wire.resolve(scenario === 'attachment' ? conflict() : receipt(h.requests[0])))
      assert.equal(h.controls.inputRef.current, updated.input || DRAFT, scenario)
      assert.equal(h.freshTurns.length, 0, scenario)
      assert.equal(h.dispatched.filter(action => action.type === 'SET_SESSION_DRAFT').length, 0, scenario)
      const steering = h.dispatched.filter(action => action.type === 'INSERT_STEERING_MESSAGE')
      assert.equal(steering.length, ['attachment', 'owner'].includes(scenario) ? 0 : 1, scenario)
      assert.ok(steering.every(action => action.payload.sessionId === ID))
    } finally { await h.cleanup() }
  }
})

test('a newly paused turn routes to the exact user pause without clearing before the resume is accepted', async () => {
  const h = await setup()
  try {
    const wire = deferred()
    const pending = await h.begin(() => wire.promise)
    h.finish()
    await h.render({
      generating: false, paused: true,
      state: stateWith(assistant({
        streaming: false, paused: true, serverLastSequence: 7,
        serverClarification: { reason_code: 'user_paused' },
      })),
    })
    await h.settle(pending, () => wire.resolve(conflict('TURN_STEERING_INBOX_CLOSED')))
    assert.equal(h.freshTurns.length, 0)
    assert.equal(h.resumeCalls.length, 1)
    assert.equal(h.resumeCalls[0].response, TEXT)
    assert.equal(h.controls.inputRef.current, DRAFT)
    await act(async () => h.resumeCalls[0].onAccepted())
    assert.equal(h.controls.inputRef.current, '')
  } finally { await h.cleanup() }
})

test('a visible edit during fallback preflight also prevents a deferred fresh send', async () => {
  const modelGate = deferred()
  const wire = deferred()
  const h = await setup({ preflight: () => modelGate.promise })
  try {
    const pending = await h.begin(() => wire.promise)
    h.finish()
    await h.render({ state: terminal(), generating: false })
    await act(async () => wire.resolve(conflict()))
    await h.render({ input: 'Do not send the stale text' })
    await h.settle(pending, () => modelGate.resolve(testSelection))
    assert.equal(h.freshTurns.length, 0)
    assert.equal(h.controls.inputRef.current, 'Do not send the stale text')
  } finally { await h.cleanup() }
})
