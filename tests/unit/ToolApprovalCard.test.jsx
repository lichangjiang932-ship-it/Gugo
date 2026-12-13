import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import ToolApprovalCard from '../../src/components/ToolApprovalCard.jsx'
import PermissionModeSwitcher from '../../src/components/PermissionModeSwitcher.jsx'
import { ApprovalCard } from '../../src/pages/ApprovalsInbox.jsx'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import useChatApprovals from '../../src/pages/ChatSplit/useChatApprovals.js'
import useChatEscapePause from '../../src/pages/ChatSplit/useChatEscapePause.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  return dom
}

async function renderInto(dom, node) {
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => { root.render(<I18nProvider>{node}</I18nProvider>) })
  return {
    html: () => dom.window.document.getElementById('root').innerHTML,
    cleanup: async () => { await act(async () => root.unmount()) },
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function renderChatApprovalsHook(dom) {
  const root = createRoot(dom.window.document.getElementById('root'))
  let latest
  function Harness() {
    latest = useChatApprovals({
      setWorkbenchMessage: () => {},
      toast: { info: () => {}, error: () => {} },
      t: (key) => key,
    })
    return null
  }
  await act(async () => { root.render(<Harness />) })
  return { root, latest: () => latest }
}

function installApprovalFetchRecorder({ decideStatus = 200 } = {}) {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init })
    if (String(url) === '/api/approvals/settings') {
      return jsonResponse({ mode: 'normal', rememberedTools: [], rememberedGrants: [] })
    }
    if (String(url).endsWith('/decide') && decideStatus !== 200) {
      return jsonResponse({ error: { code: 'APPROVAL_DECISION_FAILED', message: 'approval service unavailable' } }, decideStatus)
    }
    return jsonResponse({ ok: true })
  }
  return {
    decisions: () => requests
      .filter((request) => request.url.endsWith('/decide'))
      .map((request) => JSON.parse(String(request.init.body || '{}'))),
    decideUrls: () => requests
      .filter((request) => request.url.endsWith('/decide'))
      .map((request) => request.url),
    restore: () => { globalThis.fetch = originalFetch },
  }
}

const SHELL_REQUEST = {
  name: 'bash_exec',
  args: { command: 'rm -rf /tmp/x' },
  risk: 'high',
  reason: '执行 shell 命令',
  preview: null,
}

const FILE_REQUEST = {
  name: 'write_file',
  args: { path: 'demo.txt', content: 'hello' },
  risk: 'medium',
  metadataSource: 'declared',
  reason: '写入文件',
  preview: null,
}

async function renderKeyboardApproval(context, { busy = false, request = FILE_REQUEST } = {}) {
  const dom = setupDom()
  const decisions = []
  const view = await renderInto(dom, (
    <ToolApprovalCard open request={request} busy={busy} onDecide={(decision) => decisions.push(decision)} />
  ))
  context.after(async () => {
    await view.cleanup()
    dom.window.close()
  })
  return { dom, decisions }
}

async function pressApprovalKey(dom, target, options, prevented = false) {
  const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options })
  if (prevented) event.preventDefault()
  await act(async () => target.dispatchEvent(event))
  return event
}

test('approval shortcuts ignore consumed, composing, repeated, and modified keyboard events', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  for (const options of [
    { key: 'Enter', isComposing: true },
    { key: 'Enter', keyCode: 229 },
    { key: 'Enter', which: 229 },
    { key: 'Enter', repeat: true },
    { key: 'Enter', shiftKey: true },
    { key: 'Enter', ctrlKey: true },
    { key: 'Enter', altKey: true },
    { key: 'Enter', metaKey: true },
    { key: 'Escape', isComposing: true },
  ]) {
    await pressApprovalKey(dom, dom.window.document.body, options)
    assert.deepEqual(decisions, [], JSON.stringify(options))
  }
  for (const key of ['Enter', 'Escape']) {
    await pressApprovalKey(dom, dom.window.document.body, { key }, true)
    assert.deepEqual(decisions, [], `consumed ${key}`)
  }
})

test('typing and editing controls never decide an unrelated tool approval', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const controls = [
    ['input', {}], ['textarea', {}], ['select', {}],
    ['div', { contenteditable: 'true' }],
    ['div', { contenteditable: 'plaintext-only' }],
    ['div', { role: 'textbox' }],
    ['div', { role: 'combobox' }],
  ]
  for (const [tag, attributes] of controls) {
    const control = dom.window.document.createElement(tag)
    for (const [key, value] of Object.entries(attributes)) control.setAttribute(key, value)
    dom.window.document.body.appendChild(control)
    const target = tag === 'div' ? control.appendChild(dom.window.document.createElement('span')) : control
    for (const key of ['Enter', 'Escape']) await pressApprovalKey(dom, target, { key })
    assert.deepEqual(decisions, [], `${tag} ${JSON.stringify(attributes)}`)
    control.remove()
  }
})

test('global key events also respect the focused chat editor', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const editor = dom.window.document.createElement('textarea')
  dom.window.document.body.appendChild(editor)
  editor.focus()
  for (const key of ['Enter', 'Escape']) await pressApprovalKey(dom, dom.window, { key })
  assert.deepEqual(decisions, [])
})

test('keyboard use of other page controls does not decide the tool approval', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  for (const tag of ['button', 'a']) {
    const control = dom.window.document.createElement(tag)
    if (tag === 'a') control.href = '#other-control'
    dom.window.document.body.appendChild(control)
    for (const key of ['Enter', 'Escape']) await pressApprovalKey(dom, control, { key })
    assert.deepEqual(decisions, [], tag)
    control.remove()
  }
})

test('approval action buttons keep their native Enter activation instead of globally approving', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const buttons = [...dom.window.document.querySelector('[data-testid="tool-approval-actions"]').querySelectorAll('button')]
  // Primary action last, at the right edge, as in Claude Code and platform dialogs.
  const expected = [{ approved: false }, { approved: true, remember: true }, { approved: true }]
  for (const [index, button] of buttons.entries()) {
    const event = await pressApprovalKey(dom, button, { key: 'Enter' })
    assert.equal(event.defaultPrevented, false, 'native button activation stays available')
    assert.equal(decisions.length, index, 'keydown must not submit a second or different decision')
    await act(async () => button.click())
    assert.deepEqual(decisions[index], expected[index])
  }
})

test('unmodified page shortcuts and Escape within the approval card remain usable', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const enter = await pressApprovalKey(dom, dom.window.document.body, { key: 'Enter' })
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(decisions, [{ approved: true }])
  const button = dom.window.document.querySelector('[data-testid="tool-approval-actions"] button')
  const escape = await pressApprovalKey(dom, button, { key: 'Escape' })
  assert.equal(escape.defaultPrevented, true)
  assert.deepEqual(decisions, [{ approved: true }, { approved: false }])
})

function renderApprovalCards(context) {
  const dom = setupDom()
  // React DOM is imported before jsdom in this file and uses its legacy input shim.
  dom.window.HTMLTextAreaElement.prototype.attachEvent = () => {}
  dom.window.HTMLTextAreaElement.prototype.detachEvent = () => {}
  const doc = dom.window.document
  const decisions = []
  const root = createRoot(doc.getElementById('root'))
  const render = (cards) => act(async () => root.render(
    <I18nProvider>
      <div id="outside-approval" tabIndex={-1} />
      {cards.map(({ id, request = FILE_REQUEST, busy }) => (
        <div id={id} key={id}>
          <ToolApprovalCard open request={request} busy={busy} onDecide={(decision) => decisions.push([id, decision])} />
        </div>
      ))}
    </I18nProvider>,
  ))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  return {
    dom, doc, decisions, render,
    card: (id) => doc.getElementById(id).querySelector('[data-testid="tool-approval-card"]'),
    hint: (id) => doc.getElementById(id).querySelector('[data-testid="tool-approval-hint"]').textContent,
  }
}

for (const [first, second] of [['inline', 'overlay'], ['overlay', 'inline']]) {
  test(`approval keyboard ownership does not depend on mounting ${first} before ${second}`, async (context) => {
    const { dom, doc, decisions, render, card, hint } = renderApprovalCards(context)
    const press = (target, key) => pressApprovalKey(dom, target, { key })
    await render([{ id: first }])
    assert.match(hint(first), /Enter 允许 · Esc 拒绝/)

    await render([{ id: first }, { id: second }])
    for (const id of [first, second]) assert.match(hint(id), /焦点不在卡片上/)
    const outside = doc.getElementById('outside-approval')
    const unclaimed = []
    dom.window.addEventListener('keydown', (event) => {
      if (!event.defaultPrevented) unclaimed.push(event.key)
    })
    await act(async () => { outside.focus() })
    for (const key of ['Enter', 'Escape']) assert.equal((await press(outside, key)).defaultPrevented, false)
    assert.deepEqual(decisions, [])
    assert.deepEqual(unclaimed, ['Enter', 'Escape'], 'other page shortcuts can still handle both keys')

    const secondDeny = card(second).querySelector('[data-testid="tool-approval-actions"] button')
    await act(async () => { secondDeny.focus() })
    assert.match(hint(second), /触发当前聚焦的按钮 · Esc 拒绝/)
    assert.match(hint(first), /焦点不在卡片上/)
    assert.equal((await press(secondDeny, 'Enter')).defaultPrevented, false)
    assert.deepEqual(decisions, [], 'keydown leaves native button activation to the browser')
    const mismatched = await press(card(first).querySelector('pre'), 'Escape')
    assert.equal(mismatched.defaultPrevented, false, 'conflicting target and focus must not choose a card')
    assert.equal((await press(dom.window, 'Escape')).defaultPrevented, true)
    assert.deepEqual(decisions, [[second, { approved: false }]])

    await act(async () => { outside.focus() })
    assert.equal((await press(card(second).querySelector('pre'), 'Enter')).defaultPrevented, true)
    assert.deepEqual(decisions.at(-1), [second, { approved: true }], 'a card can own the event target without focus')

    await act(async () => { secondDeny.focus() })
    await render([{ id: first }])
    assert.match(hint(first), /Enter 允许 · Esc 拒绝/, 'unmounting the other card restores page shortcuts')
    for (const key of ['Enter', 'Escape']) assert.equal((await press(doc.body, key)).defaultPrevented, true)
    assert.deepEqual(decisions, [
      [second, { approved: false }],
      [second, { approved: true }],
      [first, { approved: true }],
      [first, { approved: false }],
    ])
    await render([])
    assert.equal((await press(doc.body, 'Escape')).defaultPrevented, false)
    assert.equal(decisions.length, 4)
  })
}

test('a busy, high-risk or feedback scope never redirects the key to another approval', async (context) => {
  const { dom, doc, decisions, render, card, hint } = renderApprovalCards(context)
  const press = (target, key) => pressApprovalKey(dom, target, { key })
  const cards = [{ id: 'ready' }, { id: 'other', busy: true }]
  await render(cards)
  for (const key of ['Enter', 'Escape']) {
    assert.equal((await press(doc.body, key)).defaultPrevented, false)
    assert.equal((await press(card('other').querySelector('pre'), key)).defaultPrevented, false)
  }
  assert.match(hint('ready'), /焦点不在卡片上/)
  assert.match(hint('other'), /正在提交决定/)
  assert.deepEqual(decisions, [])

  await render([cards[0], { id: 'other', request: SHELL_REQUEST }])
  assert.equal((await press(card('other').querySelector('pre'), 'Enter')).defaultPrevented, false)
  assert.deepEqual(decisions, [])

  await act(async () => { card('other').querySelector('[data-testid="tool-approval-suggest"]').click() })
  const note = card('other').querySelector('textarea')
  assert.equal(doc.activeElement, note)
  assert.match(hint('other'), /Enter 提交建议/)
  assert.match(hint('ready'), /焦点不在卡片上/)
  assert.equal((await press(note, 'Enter')).defaultPrevented, true)
  assert.equal((await press(note, 'Escape')).defaultPrevented, true)
  assert.equal(card('other').querySelector('textarea'), null)
  assert.match(hint('other'), /焦点不在卡片上/, 'the removed note no longer owns the focus')
  assert.deepEqual(decisions, [])
})

for (const options of [{ busy: true }, { request: null }]) {
  test(`approval shortcuts do nothing without an actionable request: ${JSON.stringify(options)}`, async (context) => {
    const { dom, decisions } = await renderKeyboardApproval(context, options)
    for (const key of ['Enter', 'Escape']) await pressApprovalKey(dom, dom.window.document.body, { key })
    assert.deepEqual(decisions, [])
  })
}

test('shell approval never offers a standing-rule action', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, <ToolApprovalCard open request={SHELL_REQUEST} onDecide={() => {}} busy={false} />)
  const html = view.html()
  assert.match(html, /bash_exec/)
  assert.match(html, /rm -rf/)
  assert.match(html, /允许一次/)
  assert.doesNotMatch(html, /总是允许/)
  assert.match(html, /拒绝/)
  assert.equal(
    dom.window.document.querySelector('[data-testid="tool-risk-source"]').textContent.trim(),
    '风险来源: 兼容兜底',
  )
  const actionGroup = dom.window.document.querySelector('[data-testid="tool-approval-actions"]')
  assert.ok(actionGroup.classList.contains('ml-auto'))
  assert.ok(actionGroup.classList.contains('flex-wrap'))
  assert.ok(actionGroup.classList.contains('justify-end'))
  assert.equal(actionGroup.querySelectorAll('button').length, 2)
  await view.cleanup()
})

test('run_command approval shows env key names and never offers a standing rule', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, (
    <ToolApprovalCard
      open
      busy={false}
      onDecide={() => {}}
      request={{
        name: 'run_command',
        args: { command: 'npm publish', env_keys: ['NPM_TOKEN'] },
        risk: 'high',
        reason: 'credential-aware command',
      }}
    />
  ))
  const html = view.html()
  assert.match(html, /run_command/)
  assert.match(html, /npm publish/)
  assert.match(html, /NPM_TOKEN/)
  assert.doesNotMatch(html, /always allow/i)
  await view.cleanup()
})

test('run_code approval shows the description and code but never a standing-rule action', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, (
    <ToolApprovalCard
      open
      busy={false}
      onDecide={() => {}}
      request={{
        name: 'run_code',
        args: { code: 'return 42', description: 'Calculate an answer' },
        risk: 'high',
        reason: 'Execute model-authored code',
      }}
    />
  ))
  const html = view.html()
  assert.match(html, /run_code/u)
  assert.match(html, /Calculate an answer/u)
  assert.match(html, /return 42/u)
  assert.doesNotMatch(html, /总是允许|Always allow/iu)
  await view.cleanup()
})

test('ToolApprovalCard renders an apply_patch diff preview', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, (
    <ToolApprovalCard
      open
      busy={false}
      onDecide={() => {}}
      request={{
        name: 'apply_patch',
        args: { patch: 'x' },
        risk: 'medium',
        reason: '原子修改 1 个文件',
        preview: [{ path: 'demo.txt', op: 'add', preview: '+hello\n-world' }],
      }}
    />
  ))
  assert.match(view.html(), /demo\.txt/)
  await view.cleanup()
})

test('ToolApprovalCard localizes missing paths and truncated diff counts in English', async () => {
  const dom = setupDom()
  dom.window.localStorage.setItem('lang', 'en')
  const view = await renderInto(dom, (
    <ToolApprovalCard
      open
      busy={false}
      onDecide={() => {}}
      request={{
        name: 'apply_patch',
        args: { patch: 'x' },
        risk: 'medium',
        preview: Array.from({ length: 10 }, (_, index) => ({
          path: index === 0 ? '' : `file-${index}.txt`,
          preview: '+hello',
        })),
      }}
    />
  ))
  const text = dom.window.document.body.textContent
  assert.match(text, /Unknown path/)
  assert.match(text, /and 2 more files/)
  assert.doesNotMatch(text, /未知路径|还有 2 个文件/)
  await view.cleanup()
})

test('non-shell approval actions return one-time, standing-rule, and deny decisions', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderInto(dom, (
    <ToolApprovalCard open request={FILE_REQUEST} busy={false} onDecide={(decision) => decisions.push(decision)} />
  ))
  const buttons = [...dom.window.document.querySelectorAll('button')]
  const byText = (text) => buttons.find((button) => button.textContent.includes(text))
  const actionGroup = dom.window.document.querySelector('[data-testid="tool-approval-actions"]')
  const hint = dom.window.document.querySelector('[data-testid="tool-approval-hint"]')
  assert.equal(
    dom.window.document.querySelector('[data-testid="tool-risk-source"]').textContent.trim(),
    '风险来源: 显式声明',
  )
  assert.equal(hint.parentElement.firstElementChild, hint)
  assert.equal(actionGroup.parentElement.lastElementChild, actionGroup)
  assert.ok(hint.classList.contains('mr-auto'))
  assert.ok(actionGroup.classList.contains('ml-auto'))
  assert.ok(actionGroup.classList.contains('flex-wrap'))
  assert.ok(actionGroup.classList.contains('justify-end'))
  for (const label of ['允许一次', '总是允许', '拒绝']) {
    const button = byText(label)
    assert.ok(button, `找不到按钮: ${label}`)
    assert.equal(button.closest('[data-testid="tool-approval-actions"]'), actionGroup)
    await act(async () => { button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  }
  assert.deepEqual(decisions, [
    { approved: true },
    { approved: true, remember: true },
    { approved: false },
  ])
  await view.cleanup()
})

test('ToolApprovalCard renders nothing while closed', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, <ToolApprovalCard open={false} request={null} onDecide={() => {}} />)
  assert.equal(view.html(), '')
  await view.cleanup()
})

test('ToolApprovalCard tolerates a request with optional fields missing', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, (
    <ToolApprovalCard open request={{ name: 'mystery_tool' }} onDecide={() => {}} busy={false} />
  ))
  assert.match(view.html(), /mystery_tool/)
  assert.match(view.html(), /兼容兜底/)
  await view.cleanup()
})

test('approval inbox card displays the persisted metadata source', async () => {
  const dom = setupDom()
  const labels = {
    'approvals.risk.medium': '中风险',
    'approvals.source.label': '风险来源',
    'approvals.source.declared': '显式声明',
    'approvals.origin.job': '后台任务',
  }
  const view = await renderInto(dom, (
    <ApprovalCard
      approval={{
        id: 'approval-1', toolName: 'write_file', args: { path: 'demo.txt' },
        risk: 'medium', metadataSource: 'declared', origin: 'job', createdAt: 1,
      }}
      busy={false}
      onDecide={() => {}}
      t={(key) => labels[key] || key}
    />
  ))
  assert.equal(
    dom.window.document.querySelector('[data-testid="approval-risk-source"]').textContent.trim(),
    '风险来源: 显式声明',
  )
  await view.cleanup()
})

test('PermissionModeSwitcher renders every supported mode', async () => {
  for (const mode of ['normal', 'acceptEdits', 'plan', 'bypass']) {
    const dom = setupDom()
    const view = await renderInto(dom, <PermissionModeSwitcher mode={mode} onChange={() => {}} />)
    assert.ok(view.html().length > 0, `${mode} rendered empty`)
    await view.cleanup()
  }
})

test('PermissionModeSwitcher can select another mode', async () => {
  const dom = setupDom()
  const picked = []
  const view = await renderInto(dom, <PermissionModeSwitcher mode="normal" onChange={(mode) => picked.push(mode)} />)
  const trigger = dom.window.document.querySelector('button')
  await act(async () => { trigger.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  const planButton = [...dom.window.document.querySelectorAll('button')]
    .find((button) => button.textContent.includes('计划模式'))
  assert.ok(planButton)
  await act(async () => { planButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(picked, ['plan'])
  await view.cleanup()
})

test('PermissionModeSwitcher tolerates an unknown mode', async () => {
  const dom = setupDom()
  const view = await renderInto(dom, <PermissionModeSwitcher mode="unknown" onChange={() => {}} />)
  assert.ok(view.html().length > 0)
  await view.cleanup()
})

test('replayed approval.required reuses one pending decision without submitting deny', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder()
  const view = await renderChatApprovalsHook(dom)
  const request = { id: 'approval-replayed', name: 'bash_exec', args: { command: 'python fill.py' } }
  const owner = { sessionId: 'session-1', turnId: 'turn-1' }
  try {
    let first
    let replay
    await act(async () => {
      first = view.latest().requestServerToolApproval(request, owner)
      replay = view.latest().requestServerToolApproval(request, owner)
    })
    assert.equal(replay, first)
    assert.deepEqual(recorder.decisions(), [])

    await act(async () => {
      view.latest().resolveToolApproval({ approved: true })
      await Promise.all([first, replay])
    })
    assert.deepEqual(recorder.decisions(), [{ decision: 'approve' }])
  } finally {
    await act(async () => view.root.unmount())
    recorder.restore()
    dom.window.close()
  }
})

test('unmounting a pending chat approval does not fabricate a user denial', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder()
  const view = await renderChatApprovalsHook(dom)
  try {
    let pending
    await act(async () => {
      pending = view.latest().requestServerToolApproval(
        { id: 'approval-unmount', name: 'run_test', args: { command: 'npm test' } },
        { sessionId: 'session-2', turnId: 'turn-2' },
      )
    })
    const settled = pending.then(
      () => ({ resolved: true }),
      (error) => ({ error }),
    )
    await act(async () => view.root.unmount())
    const outcome = await settled
    assert.equal(outcome.resolved, undefined)
    assert.equal(outcome.error?.name, 'AbortError')
    assert.equal(outcome.error?.code, 'APPROVAL_PRESENTATION_CLOSED')
    assert.deepEqual(recorder.decisions(), [])
  } finally {
    recorder.restore()
    dom.window.close()
  }
})

test('a failed approval POST rejects and releases the request without fabricating deny', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder({ decideStatus: 503 })
  const view = await renderChatApprovalsHook(dom)
  const request = { id: 'approval-post-failure', name: 'bash_exec', args: { command: 'python fill.py' } }
  const owner = { sessionId: 'session-post-failure', turnId: 'turn-post-failure' }
  try {
    let pending
    await act(async () => {
      pending = view.latest().requestServerToolApproval(request, owner)
    })
    const settled = pending.then(
      () => ({ resolved: true }),
      (error) => ({ error }),
    )
    await act(async () => {
      assert.equal(view.latest().resolveToolApproval({ approved: true }), true)
      await settled
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    const outcome = await settled
    assert.equal(outcome.resolved, undefined)
    assert.equal(outcome.error?.code, 'APPROVAL_DECISION_FAILED')
    assert.equal(outcome.error?.status, 503)
    assert.deepEqual(recorder.decisions(), [{ decision: 'approve' }])
    assert.equal(view.latest().toolApproval.open, false)

    // A replay can own a fresh waiter after the failed POST. The stale Promise
    // must not keep the session locked or swallow the durable approval event.
    let replay
    await act(async () => {
      replay = view.latest().requestServerToolApproval(request, owner)
    })
    assert.notEqual(replay, pending)
    assert.equal(view.latest().toolApproval.request.id, request.id)
    const replaySettled = replay.catch((error) => error)
    await act(async () => view.root.unmount())
    assert.equal((await replaySettled).code, 'APPROVAL_PRESENTATION_CLOSED')
    assert.deepEqual(recorder.decisions(), [{ decision: 'approve' }])
  } finally {
    recorder.restore()
    dom.window.close()
  }
})

test('owner cleanup settles a pending approval locally without submitting deny', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder()
  const view = await renderChatApprovalsHook(dom)
  const owner = { sessionId: 'session-owner-clear', turnId: 'turn-owner-clear' }
  try {
    let pending
    await act(async () => {
      pending = view.latest().requestServerToolApproval(
        { id: 'approval-owner-clear', name: 'write_file', args: { path: 'result.txt' } },
        owner,
      )
    })
    const settled = pending.catch((error) => error)
    await act(async () => {
      assert.equal(view.latest().clearToolApprovalForOwner(owner), true)
      await settled
    })
    const error = await settled
    assert.equal(error.name, 'AbortError')
    assert.equal(error.code, 'APPROVAL_PRESENTATION_CLOSED')
    assert.equal(view.latest().toolApproval.open, false)
    assert.deepEqual(recorder.decisions(), [])
  } finally {
    await act(async () => view.root.unmount())
    recorder.restore()
    dom.window.close()
  }
})

test('different chat approvals wait in order and never deny the active request', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder()
  const view = await renderChatApprovalsHook(dom)
  const owner = { sessionId: 'session-3', turnId: 'turn-3' }
  try {
    let first
    let second
    await act(async () => {
      first = view.latest().requestServerToolApproval(
        { id: 'approval-first', name: 'bash_exec', args: { command: 'python write.py' } },
        owner,
      )
      second = view.latest().requestServerToolApproval(
        { id: 'approval-second', name: 'run_test', args: { command: 'python verify.py' } },
        owner,
      )
    })
    assert.equal(view.latest().toolApproval.request.id, 'approval-first')
    assert.deepEqual(recorder.decisions(), [])

    await act(async () => {
      view.latest().resolveToolApproval({ approved: true })
      await first
      await Promise.resolve()
    })
    assert.equal(view.latest().toolApproval.request.id, 'approval-second')
    assert.deepEqual(recorder.decisions(), [{ decision: 'approve' }])

    await act(async () => {
      view.latest().resolveToolApproval({ approved: true })
      await second
    })
    assert.deepEqual(recorder.decisions(), [
      { decision: 'approve' },
      { decision: 'approve' },
    ])
  } finally {
    await act(async () => view.root.unmount())
    recorder.restore()
    dom.window.close()
  }
})

test('the note box keeps Enter to itself and an empty note sends nothing', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const doc = dom.window.document
  // The card names the tool in words; the raw name stays as a secondary label.
  assert.match(doc.querySelector('[data-testid="tool-approval-card"]').textContent, /写入文件/)
  await act(async () => { doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
  const box = doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
  assert.ok(box)
  const enter = await pressApprovalKey(dom, box, { key: 'Enter' })
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(decisions, [], 'Enter in an empty note neither approves nor denies')
  assert.equal(doc.querySelector('[data-testid="tool-approval-feedback"] button[type="submit"]').disabled, true)
})

test('F04 the note box is described by the shortcut it actually has', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const doc = dom.window.document
  const hint = () => doc.querySelector('[data-testid="tool-approval-hint"]').textContent
  await act(async () => { doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
  const box = doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
  await act(async () => { box.focus() })
  assert.match(hint(), /Enter 提交建议（需有内容）· Esc 收起输入/)
  assert.doesNotMatch(hint(), /触发当前聚焦的按钮/, 'the note box is not a button scope')
  // Enter without text sends nothing at all.
  await pressApprovalKey(dom, box, { key: 'Enter' })
  assert.deepEqual(decisions, [])
})

test('F04 Escape folds the note box away without deciding', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context)
  const doc = dom.window.document
  await act(async () => { doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
  const box = doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
  await act(async () => { box.focus() })
  const escape = await pressApprovalKey(dom, box, { key: 'Escape' })
  assert.equal(escape.defaultPrevented, true)
  assert.deepEqual(decisions, [], 'Esc folds the note box, it does not deny the call')
  assert.equal(doc.querySelector('[data-testid="tool-approval-feedback"]'), null)
})

test('a high risk approval never approves from the keyboard alone', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context, { request: SHELL_REQUEST })
  const enter = await pressApprovalKey(dom, dom.window.document.body, { key: 'Enter' })
  assert.equal(enter.defaultPrevented, false)
  assert.deepEqual(decisions, [], 'Enter on a high risk step must not approve it')
  const hint = dom.window.document.querySelector('[data-testid="tool-approval-hint"]').textContent
  assert.doesNotMatch(hint, /Enter 允许|Enter to allow/, 'the card must not promise a shortcut it refuses to run')
  assert.match(hint, /页面级 Enter 不会批准/, 'the promise is about the page level, not a focused button')
})

test('a high risk approval is decided by the button the reader focused', async (context) => {
  const { dom, decisions } = await renderKeyboardApproval(context, { request: SHELL_REQUEST })
  const actions = dom.window.document.querySelector('[data-testid="tool-approval-actions"]')
  const allowOnce = [...actions.querySelectorAll('button')].at(-1)
  await act(async () => { allowOnce.focus() })
  assert.equal(dom.window.document.activeElement, allowOnce)
  const enter = await pressApprovalKey(dom, allowOnce, { key: 'Enter' })
  assert.equal(enter.defaultPrevented, false, 'the focused button keeps its native activation')
  assert.deepEqual(decisions, [], 'the keydown must not decide a second time')
  await act(async () => { allowOnce.click() })
  assert.deepEqual(decisions, [{ approved: true }])
})

test('the shortcut hint names the shortcut the current focus can honour', async (context) => {
  const { dom } = await renderKeyboardApproval(context)
  const doc = dom.window.document
  const hint = () => doc.querySelector('[data-testid="tool-approval-hint"]').textContent
  assert.match(hint(), /Enter 允许 · Esc 拒绝/)

  const composer = doc.createElement('textarea')
  doc.body.appendChild(composer)
  await act(async () => { composer.focus() })
  assert.match(hint(), /焦点不在卡片上/, 'Enter in the composer sends a message, it does not approve')

  const allowOnce = [...doc.querySelectorAll('[data-testid="tool-approval-actions"] button')].at(-1)
  await act(async () => { allowOnce.focus() })
  assert.match(hint(), /Enter = 触发当前聚焦的按钮 · Esc 拒绝/)
})

test('the approval card says that allowing once is not a standing grant', async (context) => {
  const { dom } = await renderKeyboardApproval(context)
  const note = dom.window.document.querySelector('[data-testid="tool-approval-scope-note"]').textContent
  assert.match(note, /只放行当前这一步/)
  assert.match(note, /以工具返回的结果为准/)
})

test('an approval decision is sent to the request the card was shown for', async () => {
  const dom = setupDom()
  const recorder = installApprovalFetchRecorder()
  const view = await renderChatApprovalsHook(dom)
  const request = { id: 'approval-bound', name: 'bash_exec', args: { command: 'python fill.py' } }
  const owner = { sessionId: 'session-bind', turnId: 'turn-bind' }
  try {
    let pending
    await act(async () => { pending = view.latest().requestServerToolApproval(request, owner) })
    assert.equal(view.latest().toolApproval.request.id, 'approval-bound')
    await act(async () => {
      view.latest().resolveToolApproval({ approved: false })
      await pending
    })
    assert.deepEqual(recorder.decideUrls(), ['/api/approvals/approval-bound/decide'])
    assert.deepEqual(recorder.decisions(), [{ decision: 'deny' }])
  } finally {
    await act(async () => view.root.unmount())
    recorder.restore()
    dom.window.close()
  }
})

function renderPauseHarness(dom, { toolApprovalOpen }) {
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  const paused = []
  const inputRef = { current: null }
  function Harness() {
    useChatEscapePause({
      directoryApprovalOpen: false,
      handlePause: () => paused.push(1),
      inputRef,
      isGenerating: true,
      showContextPanel: false,
      showModelPicker: false,
      slashCommandsLength: 0,
      slashInlinePanel: null,
      toolApprovalOpen,
      triggerSendFlow: () => {},
    })
    return <textarea ref={(node) => { inputRef.current = node }} aria-label="composer" />
  }
  return {
    root,
    paused,
    composer: () => container.querySelector('textarea[aria-label="composer"]'),
    render: () => act(async () => root.render(<Harness />)),
    cleanup: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

test('Escape in the composer pauses the turn only when no approval is waiting', async () => {
  const dom = setupDom()
  const harness = renderPauseHarness(dom, { toolApprovalOpen: false })
  const waiting = renderPauseHarness(dom, { toolApprovalOpen: true })
  try {
    await harness.render()
    const composer = harness.composer()
    await act(async () => { composer.focus() })
    await pressApprovalKey(dom, composer, { key: 'Escape' })
    assert.equal(harness.paused.length, 1, 'Escape in the composer is the pause key')

    await waiting.render()
    const waitingComposer = waiting.composer()
    await act(async () => { waitingComposer.focus() })
    await pressApprovalKey(dom, waitingComposer, { key: 'Escape' })
    assert.equal(waiting.paused.length, 0, 'an open approval must not swallow Escape as a pause')
  } finally {
    await waiting.cleanup()
    await harness.cleanup()
    dom.window.close()
  }
})
