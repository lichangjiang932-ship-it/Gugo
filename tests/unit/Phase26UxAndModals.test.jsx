import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createRefusalWithFeedback } from '../../src/pages/ChatSplit/useTurnSteering.js'
import { normalizeServerSessionSnapshot } from '../../src/lib/turnClient/sessionSnapshot.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><button data-launcher>Launcher</button><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.HTMLInputElement = dom.window.HTMLInputElement
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.Event = dom.window.Event
  globalThis.InputEvent = dom.window.InputEvent
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  return dom
}

async function loadUiModules() {
  const [
    { act, useCallback, useRef },
    { createRoot },
    { default: ComposerActions },
    { default: ToolApprovalCard },
    { default: AccountArea },
    { default: GlobalApprovalOverlay },
    { default: ConfirmDialog },
    { default: useModalFocusTrap },
    { I18nProvider },
    { HashRouter },
    { AppProvider },
  ] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../../src/pages/ChatSplit/chatComposer/ComposerActions.jsx'),
    import('../../src/components/ToolApprovalCard.jsx'),
    import('../../src/components/leftRail/AccountArea.jsx'),
    import('../../src/components/GlobalApprovalOverlay.jsx'),
    import('../../src/components/ui/ConfirmDialog.jsx'),
    import('../../src/lib/useModalFocusTrap.js'),
    import('../../src/i18n/I18nProvider.jsx'),
    import('../../src/lib/router.jsx'),
    import('../../src/store/AppContext.jsx'),
  ])
  return {
    act,
    useCallback,
    useRef,
    createRoot,
    ComposerActions,
    ToolApprovalCard,
    AccountArea,
    GlobalApprovalOverlay,
    ConfirmDialog,
    useModalFocusTrap,
    I18nProvider,
    HashRouter,
    AppProvider,
  }
}

test('ComposerActions exposes only Pause and hides Stop while generating', async (tContext) => {
  const dom = setupDom()
  const { act, createRoot, ComposerActions } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  let pauses = 0
  let stops = 0
  tContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })

  await act(async () => {
    root.render(
      <ComposerActions
        approvalMode="normal"
        fileInputRef={{ current: null }}
        hasDraftText={false}
        hasAttachments={false}
        isGenerating
        modelOptions={[{ name: 'm1' }]}
        modelReadiness={{ kind: 'ready', canSend: true }}
        modelPickerOpen={false}
        onPause={() => { pauses += 1 }}
        onAbort={() => { stops += 1 }}
        onApprovalModeChange={() => {}}
        onCloseModelPicker={() => {}}
        onFileChange={() => {}}
        onManageModels={() => {}}
        onModelChange={() => {}}
        onOpenModelPicker={() => {}}
        onSend={() => {}}
        selectedModel="m1"
        t={(key) => key}
      />,
    )
  })

  const pauseBtn = rootEl.querySelector('[data-testid="composer-primary-action"]')
  assert.ok(pauseBtn)
  assert.equal(rootEl.querySelector('[data-testid="composer-stop-action"]'), null)
  await act(async () => pauseBtn.click())
  assert.equal(pauses, 1)
  assert.equal(stops, 0)
})

test('ToolApprovalCard blocks bare Enter on high-risk tools and sends open feedback on Deny click', async (tContext) => {
  const dom = setupDom()
  const { act, createRoot, ToolApprovalCard, I18nProvider } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  const decisions = []
  tContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })

  await act(async () => {
    root.render(
      <I18nProvider>
        <ToolApprovalCard
          open
          busy={false}
          request={{ name: 'bash_exec', args: { command: 'rm -rf tmp' }, risk: 'high', reason: 'shell' }}
          onDecide={(d) => decisions.push(d)}
        />
      </I18nProvider>,
    )
  })

  // Bare Enter must NOT approve high-risk tool
  const enterEvt = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { document.body.dispatchEvent(enterEvt) })
  assert.deepEqual(decisions, [])

  // Open feedback box, type guidance, then click Deny button — feedback must be included
  await act(async () => { document.querySelector('[data-testid="tool-approval-suggest"]').click() })
  const textarea = document.querySelector('[data-testid="tool-approval-feedback"] textarea')
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, 'Use dry-run instead')
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  const denyButton = document.querySelector('[data-testid="tool-approval-actions"] button')
  await act(async () => { denyButton.click() })
  assert.deepEqual(decisions, [{ approved: false, feedback: 'Use dry-run instead' }])
})

test('createRefusalWithFeedback aborts denial when steering fails and guards against duplicate submits', async () => {
  let resolveCount = 0
  let steerCount = 0
  let releaseSteer
  const handler = createRefusalWithFeedback({
    resolveToolApproval: () => { resolveCount += 1; return true },
    steerActiveTurn: () => {
      steerCount += 1
      return new Promise((resolve) => { releaseSteer = resolve })
    },
  })

  const first = handler({ approved: false, feedback: 'try approach B' })
  const duplicate = handler({ approved: false, feedback: 'try approach B' })
  assert.equal(duplicate, false)
  assert.equal(steerCount, 1)
  releaseSteer(false)
  const firstResult = await first
  assert.equal(firstResult, false)
  assert.equal(resolveCount, 0, 'failed steering must keep approval open')

  const second = handler({ approved: false, feedback: 'try approach B' })
  releaseSteer(true)
  await second
  assert.equal(resolveCount, 1)
})

test('useModalFocusTrap stacks nested modals cleanly for Escape, Tab, overflow, and focus return', async (tContext) => {
  const dom = setupDom()
  const { act, useCallback, useRef, createRoot, useModalFocusTrap } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  const launcher = document.querySelector('[data-launcher]')
  launcher.focus()
  const closed = []
  tContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })

  function TestModal({ id, onClose, restoreFocusSelector }) {
    const dialogRef = useRef(null)
    const firstRef = useRef(null)
    const close = useCallback(() => onClose(), [onClose])
    useModalFocusTrap({ dialogRef, initialFocusRef: firstRef, onClose: close, restoreFocusSelector })
    return (
      <div ref={dialogRef} role="dialog" aria-modal="true" data-modal-id={id} tabIndex={-1}>
        <button ref={firstRef} type="button" data-first={id}>First {id}</button>
        <button type="button" data-last={id}>Last {id}</button>
      </div>
    )
  }

  await act(async () => {
    root.render(
      <>
        <TestModal id="outer" onClose={() => closed.push('outer')} restoreFocusSelector="[data-launcher]" />
        <TestModal id="inner" onClose={() => closed.push('inner')} />
      </>,
    )
  })

  const innerFirst = document.querySelector('[data-first="inner"]')
  const innerLast = document.querySelector('[data-last="inner"]')
  assert.equal(document.activeElement?.getAttribute?.('data-first'), 'inner')
  assert.equal(document.body.style.overflow, 'hidden')

  // Tab wraps strictly inside inner modal
  innerLast.focus()
  const tabEvt = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  innerLast.dispatchEvent(tabEvt)
  assert.equal(tabEvt.defaultPrevented, true)
  assert.equal(document.activeElement?.getAttribute?.('data-first'), 'inner')

  // Escape closes ONLY inner modal
  const escInner = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  innerFirst.dispatchEvent(escInner)
  assert.deepEqual(closed, ['inner'])

  // Unmount inner modal -> outer remains open, overflow stays hidden, focus returns inside outer
  await act(async () => {
    root.render(<TestModal id="outer" onClose={() => closed.push('outer')} restoreFocusSelector="[data-launcher]" />)
  })
  await new Promise((resolve) => dom.window.setTimeout(resolve, 10))
  assert.equal(document.body.style.overflow, 'hidden')
  const outerDialog = document.querySelector('[data-modal-id="outer"]')
  assert.equal(outerDialog.contains(document.activeElement), true)

  // Now Escape closes outer modal
  const escOuter = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  document.activeElement.dispatchEvent(escOuter)
  assert.deepEqual(closed, ['inner', 'outer'])

  await act(async () => root.unmount())
  await new Promise((resolve) => dom.window.setTimeout(resolve, 10))
  assert.equal(document.body.style.overflow, '')
  assert.equal(document.activeElement?.hasAttribute?.('data-launcher'), true)
})

test('AccountArea keeps approvals out of the settings menu while GlobalApprovalOverlay handles inline popups', async (tContext) => {
  const dom = setupDom()
  const { act, createRoot, AccountArea } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  tContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })

  await act(async () => {
    root.render(
      <AccountArea
        accountMenuOpen
        accountMenuRef={{ current: null }}
        user={{ name: 'Tester', email: 't@example.com' }}
        onToggle={() => {}}
        onNavigate={() => {}}
        t={(key) => key}
      />,
    )
  })

  assert.equal(rootEl.querySelector('[data-testid="account-pending-approvals-badge"]'), null)
  const approvalsBtn = [...rootEl.querySelectorAll('[data-left-rail-account-menu] button')]
    .find((btn) => btn.textContent.includes('approvals.nav'))
  assert.equal(approvalsBtn, undefined)
})

test('normalizeServerSessionSnapshot marks existing paused assistant row streaming when activeTurnId matches', () => {
  const normalized = normalizeServerSessionSnapshot({
    complete: true,
    revision: 5,
    activeTurnId: 'turn-resumed-1',
    messages: [
      { id: 'turn-resumed-1:user', role: 'user', content: 'continue work', createdAt: 1000, modelContext: { turnId: 'turn-resumed-1' } },
      {
        id: 'turn-resumed-1:assistant',
        role: 'assistant',
        content: 'partial output',
        createdAt: 2000,
        modelContext: {
          turnId: 'turn-resumed-1',
          paused: true,
          pausedSequence: 4,
          clarification: { reason_code: 'user_paused', question: 'Paused' },
        },
      },
    ],
  })
  const assistant = normalized.messages.find((m) => m.role === 'assistant')
  assert.equal(assistant.meta.streaming, true)
  assert.equal(assistant.meta.paused, false)
  assert.equal(assistant.meta.failed, false)
  assert.equal(assistant.meta.serverConnectionState, 'reconnecting')
})

test('ConfirmDialog invokes confirm and cancel callbacks cleanly', async (tContext) => {
  const dom = setupDom()
  const { act, createRoot, ConfirmDialog, I18nProvider } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  let confirmed = 0
  let cancelled = 0
  tContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })

  await act(async () => {
    root.render(
      <I18nProvider>
        <ConfirmDialog
          open
          title="Delete item?"
          onConfirm={() => { confirmed += 1 }}
          onCancel={() => { cancelled += 1 }}
        />
      </I18nProvider>,
    )
  })

  await act(async () => { document.querySelector('[data-testid="confirm-dialog-confirm"]').click() })
  await act(async () => { document.querySelector('[data-testid="confirm-dialog-cancel"]').click() })
  assert.equal(confirmed, 1)
  assert.equal(cancelled, 1)
})

test('GlobalApprovalOverlay pops pending approvals inline and approves without leaving the view', async (tContext) => {
  const dom = setupDom()
  globalThis.CustomEvent = dom.window.CustomEvent
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ authMode: 'local', authenticated: true, user: { id: 'u1', name: 'Tester' } }),
  })
  const { act, createRoot, GlobalApprovalOverlay, I18nProvider, HashRouter, AppProvider } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  const decided = []
  let queue = [
    { id: 'appr-chat-dup', origin: 'chat', toolName: 'read_file', args: { path: 'a.js' }, risk: 'low' },
    { id: 'appr-job-1', origin: 'job', toolName: 'bash_exec', args: { command: 'npm test' }, risk: 'medium', reason: 'Run tests' },
  ]
  const fetchApprovalsImpl = async () => queue
  const decideApprovalImpl = async (id, decision, _args, opts) => {
    decided.push({ id, decision, opts })
    queue = queue.filter((item) => item.id !== id)
    return { ok: true }
  }
  const subscribeImpl = () => () => {}
  const hasAuthTokenImpl = () => true
  tContext.after(async () => {
    await act(async () => root.unmount())
    globalThis.fetch = prevFetch
    dom.window.close()
  })

  window.location.hash = '#/chat'
  await act(async () => {
    root.render(
      <HashRouter>
        <AppProvider>
          <I18nProvider>
            <GlobalApprovalOverlay
              fetchApprovalsImpl={fetchApprovalsImpl}
              decideApprovalImpl={decideApprovalImpl}
              subscribeImpl={subscribeImpl}
              hasAuthTokenImpl={hasAuthTokenImpl}
            />
          </I18nProvider>
        </AppProvider>
      </HashRouter>,
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
  })

  const overlay = rootEl.querySelector('[data-testid="global-inline-approval-overlay"]')
  assert.ok(overlay, 'background job approval must pop inline over /chat')
  assert.match(overlay.textContent, /bash_exec/)
  assert.doesNotMatch(overlay.textContent, /read_file/)

  const approveBtn = overlay.querySelector('button[data-approval-action="approve"]')
    || [...overlay.querySelectorAll('button')].find((btn) => /允许|Approve/i.test(btn.textContent || ''))
  assert.ok(approveBtn, 'inline overlay must expose an approve button')
  await act(async () => {
    approveBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  assert.equal(decided.length, 1)
  assert.equal(decided[0].id, 'appr-job-1')
  assert.equal(decided[0].decision, 'approve')
  assert.equal(rootEl.querySelector('[data-testid="global-inline-approval-overlay"]'), null)

  const refresh = () => act(async () => window.dispatchEvent(new CustomEvent('gugo:approvals-changed')))
  queue = [{ id: 'lost-stream', origin: 'chat', sessionId: 'disconnected', toolName: 'edit_file',
    args: { path: 'app.js', old_string: 'old', new_string: 'new' } }]
  await refresh()
  const pending = rootEl.querySelector('[data-testid="global-inline-approval-overlay"]')
  assert.match(pending.textContent, /\+new/)
  await act(async () => pending.querySelector('[data-testid="tool-approval-suggest"]').click())
  const textarea = pending.querySelector('textarea')
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, 'Keep the original')
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  queue = structuredClone(queue)
  await refresh()
  assert.equal(pending.querySelector('textarea')?.value, 'Keep the original')
  await act(async () => pending.querySelector('[data-testid="tool-approval-actions"] button').click())
  assert.equal(decided[1].decision, 'deny')
  assert.equal(decided[1].opts.feedback, 'Keep the original')
})

test('GlobalApprovalOverlay with default props keeps stable effect identity without re-fetch loops', async (tContext) => {
  const dom = setupDom()
  globalThis.CustomEvent = dom.window.CustomEvent
  const prevFetch = globalThis.fetch
  const prevEventSource = globalThis.EventSource
  const { setAuthToken } = await import('../../src/lib/accountClient.js')
  setAuthToken('test-token-stable-sse')
  let approvalFetches = 0
  let streamTickets = 0
  let sseConnections = 0
  let sseCloses = 0
  class FakeEventSource {
    constructor(url) {
      this.url = url
      sseConnections += 1
    }
    addEventListener() {}
    close() { sseCloses += 1 }
  }
  globalThis.EventSource = FakeEventSource
  globalThis.fetch = async (url) => {
    const href = String(url || '')
    if (href.includes('/api/approvals/stream-ticket')) {
      streamTickets += 1
      return { ok: true, status: 201, json: async () => ({ ticket: `tk-${streamTickets}` }) }
    }
    if (href.includes('/api/approvals')) {
      approvalFetches += 1
      return { ok: true, status: 200, json: async () => ({ approvals: [] }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        mode: 'local',
        authMode: 'local',
        authenticated: true,
        token: 'test-token-stable-sse',
        user: { id: 'u1', name: 'Tester' },
      }),
    }
  }
  const { act, createRoot, GlobalApprovalOverlay, I18nProvider, HashRouter, AppProvider } = await loadUiModules()
  const rootEl = document.getElementById('root')
  const root = createRoot(rootEl)
  tContext.after(async () => {
    await act(async () => root.unmount())
    setAuthToken('')
    globalThis.fetch = prevFetch
    globalThis.EventSource = prevEventSource
    dom.window.close()
  })

  window.location.hash = '#/chat'
  await act(async () => {
    root.render(
      <HashRouter>
        <AppProvider>
          <I18nProvider>
            <GlobalApprovalOverlay />
          </I18nProvider>
        </AppProvider>
      </HashRouter>,
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
  })
  // Triggering an approval refresh event must NOT tear down or storm SSE subscriptions.
  await act(async () => {
    window.dispatchEvent(new dom.window.CustomEvent('gugo:approvals-changed'))
    await new Promise((resolve) => setTimeout(resolve, 60))
  })

  assert.ok(approvalFetches <= 4, `default GlobalApprovalOverlay must not loop (got ${approvalFetches} fetches)`)
  assert.equal(streamTickets, 1, `SSE stream-ticket must be requested exactly once (got ${streamTickets})`)
  assert.equal(sseConnections, 1, `SSE EventSource must open exactly once without reconnect storm (got ${sseConnections})`)
  assert.equal(sseCloses, 0, `SSE EventSource must not churn while mounted (got ${sseCloses} closes)`)
})
