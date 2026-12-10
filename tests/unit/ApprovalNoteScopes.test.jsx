import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// The note box is a controlled input: React only sees the change when its
// event system was loaded with a DOM in place, so the UI modules are imported
// after the document exists.
function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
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

async function renderCard(dom, { request, onDecide }) {
  const [{ act }, { createRoot }, { default: ToolApprovalCard }, { I18nProvider }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../../src/components/ToolApprovalCard.jsx'),
    import('../../src/i18n/I18nProvider.jsx'),
  ])
  const root = createRoot(dom.window.document.getElementById('root'))
  await act(async () => {
    root.render(
      <I18nProvider>
        <ToolApprovalCard open request={request} busy={false} onDecide={onDecide} />
      </I18nProvider>,
    )
  })
  return {
    act,
    root,
    doc: dom.window.document,
    press: async (target, key) => {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      await act(async () => { target.dispatchEvent(event) })
      return event
    },
    type: async (target, value) => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
      await act(async () => {
        setter.call(target, value)
        target.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
    },
    focusables: () => [...dom.window.document.querySelectorAll(
      '[data-testid="tool-approval-feedback"] textarea, [data-testid="tool-approval-feedback"] button',
    )],
    // A browser moves the focus on Tab; jsdom does not, so the step is done
    // here to reach the same place the reader does.
    tab: async (from) => {
      const list = [...dom.window.document.querySelectorAll(
        '[data-testid="tool-approval-feedback"] textarea, [data-testid="tool-approval-feedback"] button',
      )]
      const next = list[list.indexOf(from) + 1]
      await act(async () => { next?.focus() })
      return next
    },
    click: async (target) => {
      await act(async () => { target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
    },
  }
}

const FILE_REQUEST = {
  name: 'write_file',
  args: { path: 'demo.txt', content: 'hello' },
  risk: 'medium',
  metadataSource: 'declared',
  reason: '写入文件',
  preview: null,
}

test('F04 Enter in the note box sends the note with the refusal', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: (decision) => decisions.push(decision) })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.type(box, '改成用只读方式检查')
    assert.equal(view.doc.querySelector('[data-testid="tool-approval-feedback"] button[type="submit"]').disabled, false)
    await view.press(box, 'Enter')
    assert.deepEqual(decisions, [{ approved: false, feedback: '改成用只读方式检查' }])
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})

test('F04 Enter without text sends nothing, and Escape folds the box away', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: (decision) => decisions.push(decision) })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.press(box, 'Enter')
    assert.deepEqual(decisions, [], 'an empty note decides nothing')
    await view.press(box, 'Escape')
    assert.deepEqual(decisions, [], 'Escape folds the box, it does not deny the call')
    assert.equal(view.doc.querySelector('[data-testid="tool-approval-feedback"]'), null)
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})

test('F04 the note box has its own keyboard scope in both languages', async () => {
  for (const [language, expected] of [['zh', /Enter 提交建议（需有内容）· Esc 收起输入/], ['en', /Enter sends the note \(it needs text\) · Esc folds the box/]]) {
    const dom = setupDom()
    dom.window.localStorage.setItem('lang', language)
    const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: () => {} })
    try {
      await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
      const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
      await view.act(async () => { box.focus() })
      const hint = view.doc.querySelector('[data-testid="tool-approval-hint"]').textContent
      assert.match(hint, expected, language)
      assert.doesNotMatch(hint, /触发当前聚焦的按钮|activates the focused button/)
    } finally {
      await view.act(async () => view.root.unmount())
      dom.window.close()
    }
  }
})

test('F04 a high risk note box is described by the note box scope too', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, {
    request: { ...FILE_REQUEST, risk: 'high' },
    onDecide: (decision) => decisions.push(decision),
  })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.act(async () => { box.focus() })
    const hint = view.doc.querySelector('[data-testid="tool-approval-hint"]').textContent
    assert.match(hint, /Enter 提交建议（需有内容）· Esc 收起输入/)
    assert.doesNotMatch(hint, /页面级 Enter 不会批准/, 'the page-level promise does not describe the note box')
    // Enter in the note box still sends the note, at every risk level.
    await view.type(box, '改成先看日志')
    await view.press(box, 'Enter')
    assert.deepEqual(decisions, [{ approved: false, feedback: '改成先看日志' }])
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})

test('R01 Escape on the note box submit button only folds the box', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: (decision) => decisions.push(decision) })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.type(box, '改成用只读方式检查')
    const submit = await view.tab(box)
    assert.equal(submit?.getAttribute('type'), 'submit', 'Tab reaches the submit button')
    assert.equal(view.doc.activeElement, submit)
    const hint = view.doc.querySelector('[data-testid="tool-approval-hint"]').textContent
    assert.match(hint, /Enter \/ 空格 提交建议 · Esc 收起输入/)

    const escape = await view.press(submit, 'Escape')
    assert.equal(escape.defaultPrevented, true)
    assert.deepEqual(decisions, [], 'Escape on the submit button must not deny the call')
    assert.equal(view.doc.querySelector('[data-testid="tool-approval-feedback"]'), null, 'the box folds away')
    assert.ok(view.doc.querySelector('[data-testid="tool-approval-card"]'), 'the card stays')
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})

test('R01 the submit button sends the note exactly once', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: (decision) => decisions.push(decision) })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.type(box, '改成用只读方式检查')
    const submit = await view.tab(box)
    await view.click(submit)
    assert.deepEqual(decisions, [{ approved: false, feedback: '改成用只读方式检查' }], 'one decision, with the note')
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})

test('R01 Escape inside the note box never decides, at every risk level and language', async () => {
  for (const risk of ['high', 'medium', 'low']) {
    for (const language of ['zh', 'en']) {
      const dom = setupDom()
      dom.window.localStorage.setItem('lang', language)
      const decisions = []
      const view = await renderCard(dom, {
        request: { ...FILE_REQUEST, risk },
        onDecide: (decision) => decisions.push(decision),
      })
      try {
        await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
        const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
        await view.type(box, '先看日志')
        const submit = await view.tab(box)
        await view.press(submit, 'Escape')
        assert.deepEqual(decisions, [], `${risk}/${language}: Escape must not decide`)
        assert.equal(view.doc.querySelector('[data-testid="tool-approval-feedback"]'), null, `${risk}/${language}: the box folds`)
        assert.ok(view.doc.querySelector('[data-testid="tool-approval-card"]'), `${risk}/${language}: the card stays`)
      } finally {
        await view.act(async () => view.root.unmount())
        dom.window.close()
      }
    }
  }
})

test('R01 an IME composition inside the note box is left alone', async () => {
  const dom = setupDom()
  const decisions = []
  const view = await renderCard(dom, { request: FILE_REQUEST, onDecide: (decision) => decisions.push(decision) })
  try {
    await view.act(async () => { view.doc.querySelector('[data-testid="tool-approval-suggest"]').click() })
    const box = view.doc.querySelector('[data-testid="tool-approval-feedback"] textarea')
    await view.act(async () => {
      box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }))
    })
    assert.deepEqual(decisions, [])
    assert.ok(view.doc.querySelector('[data-testid="tool-approval-feedback"]'), 'a composing Escape does not fold the box either')
  } finally {
    await view.act(async () => view.root.unmount())
    dom.window.close()
  }
})
