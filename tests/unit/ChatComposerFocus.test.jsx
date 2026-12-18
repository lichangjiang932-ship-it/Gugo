import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

import ChatComposer from '../../src/pages/ChatSplit/ChatComposer.jsx'
import { setAuthToken } from '../../src/lib/accountClient.js'
import { useChatSendActions } from '../../src/pages/ChatSplit/chatSendActions.js'
import { registerTurnRun, unregisterTurnRun } from '../../src/pages/ChatSplit/turnRunRegistry.js'
import useChatSendFlow from '../../src/pages/ChatSplit/useChatSendFlow.js'
import useChatSessionLifecycle from '../../src/pages/ChatSplit/useChatSessionLifecycle.js'
import useTurnSteering from '../../src/pages/ChatSplit/useTurnSteering.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><button id="outside">Outside</button><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  return dom
}

test('composer whitespace focuses the textarea while controls keep their own click behavior', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const outside = document.getElementById('outside')
  const root = createRoot(rootElement)
  let modelPickerOpens = 0
  let sends = 0

  try {
    await act(async () => root.render(
      <ChatComposer
        input=""
        setInput={() => {}}
        onSend={() => { sends += 1 }}
        attachments={[]}
        setAttachments={() => {}}
        voiceState="idle"
        modelPickerOpen={false}
        modelOptions={[]}
        selectedModel="local-model"
        isGenerating={false}
        onAbort={() => {}}
        onFileChange={() => {}}
        onVoiceClick={() => {}}
        onOpenModelPicker={() => { modelPickerOpens += 1 }}
        onCloseModelPicker={() => {}}
        onModelChange={() => {}}
        onManageModels={() => {}}
        approvalMode="normal"
        onApprovalModeChange={() => {}}
        handleKeyDown={() => {}}
      />,
    ))

    const textarea = rootElement.querySelector('textarea')
    const surface = rootElement.querySelector('[data-testid="chat-composer-surface"]')
    const actions = rootElement.querySelector('[data-testid="chat-composer-actions"]')
    const modelPicker = rootElement.querySelector('[data-testid="model-picker-trigger"]')
    const sendButton = rootElement.querySelector('.lucide-arrow-up')?.closest('button')

    assert.ok(textarea.placeholder.trim())
    assert.equal(textarea.getAttribute('aria-label'), textarea.placeholder)
    assert.equal(surface.classList.contains('cursor-text'), false)
    for (const className of ['chat-composer-surface', 'min-h-[108px]', 'rounded-[22px]', 'border']) {
      assert.ok(surface.classList.contains(className), `composer surface is missing ${className}`)
    }
    assert.equal(surface.classList.contains('focus-within:-translate-y-px'), false)
    assert.equal(surface.classList.contains('focus-within:border-blue-400/60'), false)
    assert.ok(textarea.classList.contains('cursor-text'))
    assert.ok(textarea.parentElement.classList.contains('cursor-text'))
    assert.ok(textarea.classList.contains('placeholder:text-ink-soft'))

    outside.focus()
    await act(async () => surface.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(document.activeElement, textarea)
    assert.equal(rootElement.querySelector('#chat-input-history-hint'), null)
    assert.equal(textarea.hasAttribute('aria-describedby'), false)

    outside.focus()
    await act(async () => actions.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(document.activeElement, textarea)

    outside.focus()
    await act(async () => modelPicker.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(modelPickerOpens, 1)
    assert.notEqual(document.activeElement, textarea)

    outside.focus()
    assert.equal(sendButton.disabled, true, 'an empty draft cannot be sent')
    await act(async () => sendButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))
    assert.equal(sends, 0)
    assert.notEqual(document.activeElement, textarea)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('composer places compact project selection outside the input upper-left and hides it after selection', async () => {
  const dom = setupDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const selectedPaths = []

  function Harness() {
    const [selectedWorkspacePath, setSelectedWorkspacePath] = useState('')
    return (
      <ChatComposer
        input=""
        setInput={() => {}}
        onSend={() => {}}
        attachments={[]}
        setAttachments={() => {}}
        modelPickerOpen={false}
        modelOptions={[]}
        selectedModel="local-model"
        isGenerating={false}
        onAbort={() => {}}
        onFileChange={() => {}}
        onOpenModelPicker={() => {}}
        onCloseModelPicker={() => {}}
        onModelChange={() => {}}
        onManageModels={() => {}}
        approvalMode="normal"
        onApprovalModeChange={() => {}}
        handleKeyDown={() => {}}
        recentWorkspaces={[{ path: 'D:\\Work\\alpha', name: 'Alpha', usedAt: 1 }]}
        selectedWorkspacePath={selectedWorkspacePath}
        showWorkspacePicker={!selectedWorkspacePath}
        onSelectWorkspace={async (path) => {
          selectedPaths.push(path)
          setSelectedWorkspacePath(path)
          return { path }
        }}
      />
    )
  }

  try {
    await act(async () => root.render(<Harness />))
    const strip = rootElement.querySelector('[data-testid="chat-composer-project-strip"]')
    const surface = rootElement.querySelector('[data-testid="chat-composer-surface"]')
    assert.ok(strip)
    assert.equal(strip.parentElement, surface.parentElement)
    assert.equal(strip.nextElementSibling, surface)
    assert.equal(surface.contains(strip), false)

    await act(async () => strip.querySelector('[data-testid="workspace-project-trigger"]').click())
    const option = strip.querySelector('[data-testid="workspace-project-option"]')
    assert.ok(option)
    await act(async () => {
      option.click()
      await Promise.resolve()
    })

    assert.deepEqual(selectedPaths, ['D:\\Work\\alpha'])
    assert.equal(rootElement.querySelector('[data-testid="chat-composer-project-strip"]'), null)
    assert.ok(rootElement.querySelector('[data-testid="chat-composer-surface"]'))
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('running composer sends text, keeps pause reachable with an attachment, and pauses an empty draft', async () => {
  const dom = setupDom()
  const element = document.getElementById('root')
  const root = createRoot(element)
  let sent = 0
  let paused = 0
  const render = async ({ input = '', attachments = [], isGenerating = true } = {}) => act(async () => root.render(
    <ChatComposer
      input={input} attachments={attachments} setInput={() => {}} setAttachments={() => {}}
      onSend={() => { sent += 1 }} onPause={() => { paused += 1 }}
      isGenerating={isGenerating} modelPickerOpen={false} modelOptions={[]} selectedModel="local-model"
      onFileChange={() => {}} onOpenModelPicker={() => {}} onCloseModelPicker={() => {}}
      onModelChange={() => {}} onManageModels={() => {}}
      approvalMode="normal" onApprovalModeChange={() => {}} handleKeyDown={() => {}}
    />,
  ))
  try {
    // Idle attachment-only drafts are a send. While a turn runs, an attachment
    // cannot steer it: the primary explains that and Stop is a separate control.
    await render({
      attachments: [{ id: 'owned-file', name: 'brief.txt', kind: 'text', uploadStatus: 'ready' }],
      isGenerating: false,
    })
    let primary = element.querySelector('[data-testid="composer-primary-action"]')
    assert.ok(primary.querySelector('.lucide-arrow-up'), 'a ready attachment alone is a send, never pause')
    assert.equal(primary.disabled, false)
    await act(async () => primary.click())
    assert.equal(sent, 1)
    assert.equal(paused, 0)

    await render({ attachments: [{ id: 'owned-file', name: 'brief.txt', kind: 'text', uploadStatus: 'ready' }] })
    primary = element.querySelector('[data-testid="composer-primary-action"]')
    assert.ok(primary.querySelector('.lucide-arrow-up'))
    assert.equal(primary.disabled, true, 'attachment-only steering is not sendable while running')
    assert.match(primary.getAttribute('aria-label'), /任务运行中|text guidance/i)
    const attachmentPause = element.querySelector('[data-testid="composer-pause-action"]')
    assert.equal(element.querySelector('[data-testid="composer-stop-action"]'), null)
    assert.ok(attachmentPause, 'Pause stays reachable for an attachment-only draft')
    await act(async () => attachmentPause.click())
    assert.equal(paused, 1)
    assert.equal(sent, 1)

    for (const uploadStatus of ['uploading', 'error']) {
      await render({ attachments: [{ id: 'pending-file', name: 'brief.txt', kind: 'file', uploadStatus }] })
      primary = element.querySelector('[data-testid="composer-primary-action"]')
      assert.ok(primary.querySelector('.lucide-arrow-up'), 'a pending attachment must not turn send into pause')
      assert.equal(primary.disabled, true, 'unavailable attachments cannot be sent as steering')
      await act(async () => primary.click())
    }
    assert.equal(sent, 1)
    assert.equal(paused, 1)

    await render({ input: 'Correct the current task' })
    primary = element.querySelector('[data-testid="composer-primary-action"]')
    assert.ok(primary.querySelector('.lucide-arrow-up'))
    assert.equal(primary.disabled, false)
    await act(async () => primary.click())
    assert.equal(sent, 2)

    await render({ input: '  ' })
    primary = element.querySelector('[data-testid="composer-primary-action"]')
    assert.ok(primary.querySelector('.lucide-pause'))
    assert.match(primary.getAttribute('aria-label'), /暂停|Pause/u)
    await act(async () => primary.click())
    assert.equal(paused, 2)
    assert.equal(sent, 2)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})


test('send preflight opens an empty editor immediately and recovers the retained draft on rejection', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const sends = []
  let paused = 0
  const send = () => new Promise((resolve, reject) => sends.push({ resolve, reject }))
  const render = (session = 's1', isGenerating = false, input = 'editable') => act(async () => root.render(
    <ChatComposer activeSessionId={session} input={input} setInput={() => assert.fail('draft was cleared')}
      onSend={send} handleKeyDown={event => event.key === 'Enter' ? send() : undefined}
      attachments={[]} setAttachments={() => {}} isGenerating={isGenerating} onPause={() => { paused++ }}
      approvalMode="normal" modelOptions={[]} modelPickerOpen={false} selectedModel="test" />
  ))
  const button = () => document.querySelector('[data-testid="composer-primary-action"]')
  const enter = () => {
    const textarea = document.querySelector('textarea')
    textarea.focus()
    textarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  }
  try {
    await render()
    await act(async () => button().click())
    assert.equal(button().getAttribute('aria-busy'), 'true')
    assert.ok(button().disabled)
    assert.equal(document.querySelector('textarea').value, '')
    await act(async () => { button().click(); enter() })
    assert.equal(sends.length, 1)
    await render('s2')
    assert.equal(button().disabled, false)
    assert.equal(document.querySelector('textarea').value, 'editable')
    await render()
    assert.equal(document.querySelector('textarea').value, '')
    await act(async () => sends[0].reject(new Error('preflight failed')))
    assert.equal(button().disabled, false)
    assert.equal(document.querySelector('textarea').value, 'editable')
    await act(async () => { enter() })
    assert.equal(sends.length, 2)
    assert.equal(button().getAttribute('aria-busy'), 'true')
    await render('s1', true, '')
    assert.equal(button().getAttribute('data-primary-action'), 'pause')
    assert.ok(!button().disabled)
    await act(async () => button().click())
    assert.equal(paused, 1)
    await act(async () => sends[1].resolve(false))
    await render()
    assert.equal(button().disabled, false)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('plain Enter and the arrow use the same send action without consuming Shift+Enter or duplicating a pending send', async () => {
  const dom = setupDom()
  const mounted = document.getElementById('root')
  const root = createRoot(mounted)
  let sends = 0
  let resolveSend
  let arrowNavigations = 0
  try {
    await act(async () => root.render(
      <ChatComposer input="Can you send this?" setInput={() => {}} attachments={[]} setAttachments={() => {}}
        modelOptions={[]} modelPickerOpen={false} modelReadiness={{ kind: 'ready', canSend: true }}
        isGenerating={false} approvalMode="normal" activeSessionId="session-fixture"
        onSend={() => {
          sends += 1
          return new Promise(resolve => { resolveSend = resolve })
        }}
        handleKeyDown={({ key }) => { if (key === 'ArrowUp') arrowNavigations += 1 }}
      />,
    ))
    const textarea = mounted.querySelector('textarea')
    const button = mounted.querySelector('[data-testid=composer-primary-action]')
    const press = async (options = {}) => {
      const event = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })
      await act(async () => textarea.dispatchEvent(event))
      return event.defaultPrevented
    }
    assert.equal(await press({ shiftKey: true }), false)
    assert.equal(await press({ isComposing: true }), false)
    await act(async () => textarea.dispatchEvent(new dom.window.KeyboardEvent('keyup', {
      key: 'Enter', bubbles: true,
    })))
    assert.equal(await press({ key: 'ArrowUp' }), false)
    assert.equal(arrowNavigations, 1)
    assert.equal(sends, 0)
    assert.equal(await press(), true)
    assert.equal(sends, 1)
    assert.equal(button.disabled, true)
    assert.equal(await press(), true)
    await act(async () => button.click())
    assert.equal(sends, 1)
    await act(async () => resolveSend())
    assert.equal(button.disabled, false)
    await act(async () => button.click())
    assert.equal(sends, 2)
    await act(async () => resolveSend())
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('local registration keeps Enter and click waiting for the actual receipt while pause stays available', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const requests = []
  const send = options => new Promise(resolve => { requests.push({ onReceipt: options?.onReceipt, resolve }) })
  let pauses = 0
  const render = (input, isGenerating, activeSessionId = 'one') => act(async () => root.render(
    <ChatComposer input={input} isGenerating={isGenerating} activeSessionId={activeSessionId}
      setInput={() => assert.fail('pending send must not clear a draft')}
      onSend={send} onPause={() => { pauses += 1 }} modelOptions={[]}
      attachments={[]} setAttachments={() => {}} modelPickerOpen={false}
      selectedModel="fixture" approvalMode="normal" />,
  ))
  const primary = () => document.querySelector('[data-testid="composer-primary-action"]')
  const pressEnter = () => {
    const field = document.querySelector('textarea')
    field.focus()
    field.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  }
  try {
    await render('original draft', false)
    await act(async () => { primary().click(); pressEnter() })
    assert.equal(requests.length, 1, 'a second press before rendering the spinner cannot dispatch again')
    assert.equal(document.querySelector('textarea').value, '')
    await render('original draft', true)
    assert.equal(document.querySelector('textarea').value, '')
    assert.equal(primary().dataset.primaryAction, 'pause')
    assert.equal(primary().disabled, false)
    assert.equal(document.querySelector('[data-testid="composer-pause-action"]'), null)
    await render('edited draft', true)
    assert.equal(primary().getAttribute('aria-busy'), 'true')
    assert.ok(primary().disabled, 'a local run is not yet a server receipt')
    await act(async () => { primary().click(); pressEnter() })
    assert.equal(requests.length, 1, 'pre-ACK input must not go through steering')
    await act(async () => document.querySelector('[data-testid="composer-pause-action"]').click())
    assert.equal(pauses, 1, 'pause remains independent of the send control')
    await render('draft for a different conversation', false, 'other')
    assert.equal(primary().disabled, false)
    await act(async () => requests[0].onReceipt())
    await render('edited draft', true)
    assert.equal(primary().disabled, false)
    assert.equal(primary().hasAttribute('aria-busy'), false)
    assert.equal(document.querySelector('textarea').value, 'edited draft')
    await act(async () => pressEnter())
    assert.equal(requests.length, 2, 'steering is available before the first generation promise resolves')
    assert.equal(document.querySelector('textarea').value, '')
    assert.equal(primary().dataset.primaryAction, 'pause')
    await act(async () => pressEnter())
    assert.equal(requests.length, 2, 'pending guidance cannot be submitted twice')
    await act(async () => { requests[0].resolve(); requests[1].resolve() })
    assert.equal(document.querySelector('textarea').value, 'edited draft')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('the editor follows preflight, registration, acceptance and steering while the first turn is still running', async context => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const session = { id: 'chat', title: 'Chat', messages: [] }
  const state = { activeSessionId: session.id, sessions: [session], agentMode: 'chat' }
  const modelOptions = [{ name: 'fixture', provider: 'local' }]
  const modelReadiness = { canSend: true, kind: 'ready' }
  const preflight = Promise.withResolvers()
  const completion = Promise.withResolvers()
  const guidance = Promise.withResolvers()
  const sent = []
  const steered = []
  const events = []
  const dispatch = action => events.push(action)
  const t = key => key
  let run
  let pauses = 0
  setAuthToken('fixture')
  context.mock.method(globalThis, 'fetch', async (path, options) => {
    const request = JSON.parse(options.body)
    steered.push({ path, request })
    await guidance.promise
    return Response.json({ steering: { ...request, turnId: run.turnId, messageId: 'guidance' } }, { status: 202 })
  })
  function Chat() {
    const [input, setInput] = useState('First request')
    const [attachments, setAttachments] = useState([{ id: 'file', name: 'brief.txt', uploadStatus: 'ready' }])
    const [isGenerating, setIsGenerating] = useState(false)
    const abortCtrlRef = useRef(null)
    const stateRef = useRef(state)
    const directoryApprovalResolveRef = useRef(null)
    const { inputRef, attachmentsRef, abortSessionIdRef } = useChatSessionLifecycle({
      abortCtrlRef, attachments, dispatch, input, isGenerating, messages: session.messages,
      setAttachments, setInput, setIsGenerating, state,
    })
    const triggerSendFlow = useChatSendFlow({
      abortCtrlRef, abortSessionIdRef, attachments, directoryApprovalResolveRef, dispatch,
      modelOptions, modelReadiness, runtimeSkills: [], selectedModel: 'fixture', state, t,
      ensureLocalPathAccess: async () => ({ proceed: true }),
      preflightModelSelection: () => preflight.promise,
      runChatTurn: request => {
        sent.push(request)
        run = registerTurnRun({ ...request, controller: new AbortController() })
        return completion.promise
      },
    })
    const steerActiveTurn = useTurnSteering({ dispatch, inputRef, setInput, setWorkbenchMessage: () => {}, stateRef, t })
    const { handleSend } = useChatSendActions({
      attachments, attachmentsRef, dispatch, input, inputRef, isGenerating, lang: 'en', modelReadiness,
      setAttachments, setInput, showPendingDirectoryGuidance: () => false, state, stateRef, steerActiveTurn, t, triggerSendFlow,
    })
    return <ChatComposer activeSessionId={session.id} input={input} setInput={setInput}
      attachments={attachments} setAttachments={setAttachments} isGenerating={isGenerating}
      onSend={handleSend} onPause={() => { pauses++ }} modelOptions={modelOptions}
      selectedModel="fixture" approvalMode="normal" />
  }
  try {
    await act(async () => root.render(<Chat />))
    const field = document.querySelector('textarea')
    const primary = () => document.querySelector('[data-testid="composer-primary-action"]')
    const enter = () => field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    const type = text => act(async () => {
      field.focus()
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, text)
      field.dispatchEvent(new window.InputEvent('input', { bubbles: true }))
      field.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'x', bubbles: true }))
    })
    await act(async () => { primary().click(); enter() })
    assert.equal(field.value, '')
    assert.equal(primary().getAttribute('aria-busy'), 'true')
    assert.doesNotMatch(document.body.textContent, /brief\.txt/)
    await act(async () => preflight.resolve({ ok: true, selection: { modelName: 'fixture', modelProviderId: 'local' } }))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].content, 'First request')
    assert.equal(sent[0].explicitAttachments[0].id, 'file')
    assert.equal(primary().dataset.primaryAction, 'pause')
    assert.equal(document.querySelector('[data-testid="composer-pause-action"]'), null)
    await act(async () => primary().click())
    assert.equal(pauses, 1)
    await type('First request')
    assert.equal(field.value, 'First request')
    assert.equal(primary().disabled, true)
    await act(async () => enter())
    assert.equal(steered.length, 0)
    await act(async () => sent[0].onTurnAccepted())
    assert.equal(field.value, 'First request', 'a new paste equal to the first message belongs to the next draft')
    assert.equal(primary().disabled, false)
    await type('Follow up')
    await act(async () => { enter(); enter() })
    assert.equal(steered.length, 1)
    assert.equal(steered[0].path, `/api/turns/${run.turnId}/steer`)
    assert.equal(steered[0].request.content, 'Follow up')
    assert.equal(field.value, '')
    assert.equal(primary().dataset.primaryAction, 'pause')
    await type('Next draft')
    await act(async () => guidance.resolve())
    assert.equal(events.filter(action => action.type === 'INSERT_STEERING_MESSAGE').length, 1)
    assert.equal(field.value, 'Next draft')
    assert.equal(primary().disabled, false)
  } finally {
    await act(async () => {
      if (run) unregisterTurnRun(run)
      completion.resolve({ completed: true })
      root.unmount()
    })
    setAuthToken('')
    dom.window.close()
  }
})
