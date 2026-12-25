import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'

import { setAuthToken } from '../../src/lib/accountClient.js'
import { useChatSendActions } from '../../src/pages/ChatSplit/chatSendActions.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.localStorage = dom.window.localStorage
  globalThis.sessionStorage = dom.window.sessionStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  setAuthToken('test-token')
  return dom
}

function ActionsHarness({ options, actionsRef }) {
  const actions = useChatSendActions(options)
  useEffect(() => { actionsRef.current = actions }, [actions, actionsRef])
  return null
}

async function mountActions(overrides = {}) {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const actionsRef = { current: null }
  const toasts = []
  const workbenchMessages = []
  const counters = { sends: 0, steers: 0 }
  const attachments = overrides.attachments || []
  const options = {
    attachments,
    attachmentsRef: { current: attachments },
    directoryApprovalOpen: false,
    dispatch: () => {},
    executeSlashEntry: () => {},
    input: 'hello',
    inputRef: { current: 'hello' },
    isGenerating: false,
    lang: 'en',
    modelReadiness: { kind: 'ready', canSend: true },
    navigateInputHistory: () => false,
    setAttachments: () => {},
    setInput: () => {},
    setWorkbenchMessage: (message) => { workbenchMessages.push(message) },
    showAuthenticationRequired: () => {},
    showModelUnavailable: () => {},
    showPendingDirectoryGuidance: () => false,
    slashRegistry: null,
    state: { activeSessionId: null },
    stateRef: { current: { activeSessionId: null } },
    steerActiveTurn: async () => { counters.steers += 1 },
    t: (key) => key,
    toast: { info: (message) => { toasts.push(message) } },
    triggerSendFlow: async () => { counters.sends += 1 },
    ...overrides,
  }
  await act(async () => root.render(createElement(ActionsHarness, { options, actionsRef })))
  return {
    actionsRef,
    counters,
    toasts,
    workbenchMessages,
    async unmount() {
      await act(async () => root.unmount())
      dom.window.close()
    },
  }
}

test('comments travel with the draft and attachments and settle only on a durable receipt', async () => {
  const calls = []
  const accepted = []
  const attachments = [{ id: 'file', name: 'report.pdf', uploadStatus: 'ready' }]
  const harness = await mountActions({ attachments, triggerSendFlow: async (...args) => calls.push(args) })
  try {
    await act(async () => harness.actionsRef.current.handleSend({
      commentText: '1. Title\n2. Footer', onCommentsAccepted: receipt => accepted.push(receipt),
    }))
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'hello\n\n1. Title\n2. Footer')
    assert.deepEqual(calls[0][1], attachments)
    assert.deepEqual(accepted, [])
    calls[0][5]({ sessionId: 'accepted' })
    assert.deepEqual(accepted, [{ sessionId: 'accepted' }])
  } finally {
    await harness.unmount()
  }
})

test('directory authorization blocks a send with visible feedback instead of returning silently', async () => {
  const harness = await mountActions({ directoryApprovalOpen: true })
  try {
    await act(async () => { await harness.actionsRef.current.handleSend() })
    assert.equal(harness.counters.sends, 0)
    assert.deepEqual(harness.toasts, ['chatSteering.directoryAuthorizationRequired'])
    assert.deepEqual(harness.workbenchMessages, ['chatSteering.directoryAuthorizationRequired'])
  } finally {
    await harness.unmount()
  }
})

test('an attachment-only draft explains that a running task accepts text guidance only', async () => {
  const attachment = { id: 'ready-file', name: 'brief.txt', uploadStatus: 'ready' }
  const harness = await mountActions({
    attachments: [attachment],
    input: '',
    inputRef: { current: '' },
    isGenerating: true,
  })
  try {
    await act(async () => { await harness.actionsRef.current.handleSend() })
    assert.equal(harness.counters.sends, 0)
    assert.equal(harness.counters.steers, 0)
    assert.deepEqual(harness.toasts, ['chatSteering.textOnly'])
    assert.deepEqual(harness.workbenchMessages, ['chatSteering.textOnly'])
  } finally {
    await harness.unmount()
  }
})

test('an uploading attachment blocks the send with a visible reason', async () => {
  const harness = await mountActions({
    attachments: [{ id: 'pending-file', uploadStatus: 'uploading' }],
  })
  try {
    await act(async () => { await harness.actionsRef.current.handleSend() })
    assert.equal(harness.counters.sends, 0)
    assert.deepEqual(harness.toasts, ['chatAttachments.waitingForUploads'])
    assert.deepEqual(harness.workbenchMessages, ['chatAttachments.waitingForUploads'])
  } finally {
    await harness.unmount()
  }
})

test('local UI slash commands such as /pet execute even while a turn is generating', async () => {
  const executed = []
  const petEntry = { name: 'pet', kind: 'core' }
  const harness = await mountActions({
    input: '/pet',
    inputRef: { current: '/pet' },
    isGenerating: true,
    slashRegistry: { getCommand: (name) => (name === 'pet' ? petEntry : null) },
    executeSlashEntry: (entry, args) => { executed.push({ entry, args }) },
  })
  try {
    await act(async () => { await harness.actionsRef.current.handleSend() })
    assert.equal(harness.counters.steers, 0)
    assert.equal(executed.length, 1)
    assert.equal(executed[0].entry.name, 'pet')
  } finally {
    await harness.unmount()
  }
})
