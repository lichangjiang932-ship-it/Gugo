import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import ChatComposer from '../../src/pages/ChatSplit/ChatComposer.jsx'
import ReviewCommentsProvider from '../../src/pages/ChatSplit/preview/ReviewCommentsProvider.jsx'
import { createPreviewTab } from '../../src/pages/ChatSplit/preview/previewTabs.js'
import { ChatRightPanels } from '../../src/pages/ChatSplit/ChatSplitView.jsx'
import { resetDockForTests } from '../../src/pages/ChatSplit/dock/dockStore.js'

/**
 * The workbench and an open file are panes that live at the same time.
 *
 * They used to be the two branches of one ternary — opening a file took the
 * panel away from whatever tool was on screen — and this file used to assert
 * exactly that. The requirement changed: the reader keeps both, so what these
 * tests pin now is coexistence and the slots each pane is placed in.
 */
function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
  // React DOM loads before jsdom and selects its legacy focus listener.
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  resetDockForTests()
  return dom
}

const noop = () => {}
const toolTab = tool => ({ id: 'tool:' + tool, kind: 'tool', tool })
function isShown(node) {
  for (let current = node; current; current = current.parentElement) {
    if (current.hidden || current.style?.display === 'none' || current.getAttribute?.('data-workspace-resource-active') === 'false') return false
  }
  return !!node
}
function visibleFind(selector) {
  return [...document.querySelectorAll(selector)].find(isShown) || null
}
const PREVIEW_ARTIFACT = Object.freeze({
  messageId: 'final-message',
  content: '',
  preview: null,
  directFile: { id: 'final-pdf', filename: 'final-report.pdf', type: 'pdf', url: '/api/artifacts/final-pdf' },
})

function baseProps(overrides = {}) {
  return {
    workbenchOpen: true,
    messages: [],
    attachments: [],
    workbenchTab: 'files',
    onWorkbenchTabChange: noop,
    onCloseWorkbench: noop,
    onOpenArtifact: noop,
    onWorkbenchSend: noop,
    isGenerating: false,
    workbenchMessage: '',
    onClosePreview: noop,
    onPreviewMessage: noop,
    previewTabs: [],
    previewActiveId: '',
    onActivatePreviewTab: noop,
    onClosePreviewTab: noop,
    ...overrides,
  }
}

test('the workbench alone takes the top pane, with nothing below it', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const el = () => dom.window.document
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps()} /></I18nProvider>))
    assert.ok(el().querySelector('[data-testid="right-pane-grid"]'), 'the region lays its panes out')
    assert.ok(el().querySelector('[data-testid="right-pane-top"] [data-testid="right-workbench"]'))
    assert.equal(el().querySelector('[data-testid="right-pane-bottom"]'), null, 'nothing is below an empty bottom row')
    assert.equal(el().querySelector('[data-testid="direct-file-pane"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a file and the files tool share the tab strip; only the selected reader is visible', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const files = toolTab('files')
  const render = tab => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    workbenchScopeKey: 'test-scope', previewTabs: [files, pdf], previewActiveId: tab.id,
  })} /></I18nProvider>))
  try {
    await render(pdf)
    assert.ok(visibleFind('[data-testid="direct-file-pane"]'))
    assert.equal(!!visibleFind('[data-testid="workbench-files"]'), false)
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 2)
    assert.equal(!!document.querySelector('[data-testid="right-pane-bottom"]'), false)
    await render(files)
    assert.ok(visibleFind('[data-testid="workbench-files"]'))
    assert.equal(!!visibleFind('[data-testid="direct-file-pane"]'), false)
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('hiding the region removes it from layout without closing file resources', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const render = open => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    workbenchScopeKey: 'test-scope', workbenchOpen: open, previewTabs: [pdf], previewActiveId: pdf.id,
  })} /></I18nProvider>))
  try {
    await render(true)
    assert.ok(visibleFind('[data-testid="direct-file-pane"]'))
    await render(false)
    assert.equal(!!visibleFind('[data-testid="right-pane-grid"]'), false)
    await render(true)
    assert.ok(visibleFind('[data-testid="direct-file-pane"]'))
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 1)
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('a linked file uses the tab strip for file actions and leaves the document unobstructed', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const image = createPreviewTab({ directFile: { id: 'img', filename: 'other.png', type: 'png' } })
  const render = tabs => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    workbenchScopeKey: 'test-scope', previewTabs: tabs, previewActiveId: pdf.id,
  })} /></I18nProvider>))
  const find = id => visibleFind(`[data-testid="${id}"]`)
  try {
    await render([pdf])
    assert.ok(find('workspace-tab-new') && find('workspace-expand') && find('workspace-hide'))
    assert.equal(!!find('preview-header'), false)
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 1)
    assert.equal(find('preview-annotate-toggle'), null)
    assert.equal(find('preview-command-bar'), null)
    assert.ok(find('workspace-tabbar').contains(find('preview-open-menu')))
    await act(async () => find('preview-open-menu').click())
    assert.match(find('preview-open-menu-title').textContent, /final-report.pdf/)
    assert.equal(find('preview-annotation-bar'), null)
    await render([pdf, image])
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 2)
    assert.equal(document.querySelectorAll('[data-testid="workspace-tabbar"]').length, 1)
    assert.equal(!!find('preview-header'), false)
    assert.ok(find('direct-file-pane'))
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('standalone previews keep their annotation controls and keyboard focus', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const find = id => visibleFind(`[data-testid="${id}"]`)
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
      workbenchOpen: false, previewArtifact: PREVIEW_ARTIFACT,
    })} /></I18nProvider>))
    const request = find('preview-annotate-toggle')
    assert.equal(request.getAttribute('aria-expanded'), 'false')
    await act(async () => request.click())
    assert.equal(request.getAttribute('aria-expanded'), 'true')
    assert.ok(find('preview-annotation-bar'))
    assert.ok(document.activeElement === find('preview-annotation-note'))
    await act(async () => request.click())
    assert.equal(!!find('preview-annotation-bar'), false)
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('file selection follows the pointer, clips reverse drags and only sends a confirmed comment', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const sent = []
  const props = baseProps({
    workbenchOpen: false, previewArtifact: PREVIEW_ARTIFACT,
    onWorkbenchSend: prompt => { sent.push(prompt); return true },
  })
  const find = id => visibleFind(`[data-testid="preview-${id}"]`)
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', {
      key: '>', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    })))
    const layer = find('selection')
    layer.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 200 })
    const pointer = (type, clientX, clientY) => act(async () => {
      layer.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true }))
    })
    await pointer('pointerdown', 310, 170)
    await pointer('pointermove', -15, 70)
    assert.equal(find('selection-box').style.width, '75%')
    await pointer('pointercancel', 10, 70)
    assert.equal(find('selection-box'), null)
    await pointer('pointerdown', 310, 170)
    await pointer('pointerup', -15, 70)
    assert.equal(find('selection-box').style.top, '25%')
    assert.equal(document.activeElement, find('annotation-note'))
    assert.deepEqual(sent, [])
    assert.equal(find('annotation-send').disabled, true)
    const field = find('annotation-note')
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(field, 'fix heading')
    await act(async () => field.dispatchEvent(new KeyboardEvent('keyup', { key: 'g', bubbles: true })))
    await act(async () => find('annotation-send').click())
    assert.equal(sent.length, 1)
    assert.match(sent[0], /final-report\.pdf/)
    assert.ok(sent[0].includes('(0%, 25%) – (75%, 75%)'))
    assert.match(sent[0], /fix heading/)
    assert.equal(find('selection'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('an element click captures its text without activating it, and a new image region replaces it', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const props = baseProps({
    workbenchOpen: false,
    previewArtifact: { directFile: { filename: 'photo.png', type: 'image', url: '/photo.png' } },
  })
  const find = id => visibleFind(`[data-testid="preview-${id}"]`)
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>))
    await act(async () => find('annotate-toggle').click())
    const layer = find('selection')
    layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 })
    const link = document.createElement('a')
    link.id = 'headline'
    link.textContent = 'Annual report'
    link.getBoundingClientRect = () => ({ left: 30, top: 60, right: 210, bottom: 90, width: 180, height: 30 })
    let activations = 0
    link.onclick = () => { activations++ }
    layer.parentElement.append(link)
    document.elementsFromPoint = () => [layer, link]
    const pointer = (type, clientX, clientY) => act(async () => {
      layer.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true }))
    })
    await pointer('pointermove', 80, 70)
    assert.equal(find('selection-box').style.width, '45%')
    await pointer('pointerdown', 80, 70)
    await pointer('pointerup', 80, 70)
    const title = () => find('annotation-bar').querySelector('[aria-live]').title
    assert.match(title(), /#headline.*Annual report/)
    assert.equal(activations, 0)
    const image = layer.parentElement.querySelector('img')
    Object.defineProperties(image, { naturalWidth: { value: 600 }, naturalHeight: { value: 400 } })
    image.getBoundingClientRect = () => ({ left: 50, top: 50, width: 300, height: 200 })
    await act(async () => find('annotation-bar').querySelector('[data-testid="preview-repick"]').click())
    await pointer('pointerdown', 60, 65)
    await pointer('pointerup', 160, 100)
    assert.ok(title().includes('(20, 30) – (220, 100)'))
    assert.doesNotMatch(title(), /headline/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a native page pick opens a draft and discards an answer from a previous page', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  let navigate
  let answer
  const inserted = []
  window.gugoDesktop = { browser: {
    navigate: noop,
    capture: noop,
    onUpdated: callback => { navigate = callback },
    evaluate: () => new Promise(resolve => { answer = resolve }),
  } }
  const props = baseProps({ workbenchTab: 'browser', onInsertText: prompt => inserted.push(prompt) })
  const find = id => document.querySelector(`[data-testid="${id}"]`)
  const picked = { ok: true, result: JSON.stringify({ selector: '#title', text: 'Overview', tag: 'h1' }) }
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>))
    await act(async () => navigate({ url: 'https://example.org/one' }))
    await act(async () => find('workbench-tool-select').click())
    const stale = answer
    await act(async () => navigate({ url: 'https://example.org/two' }))
    await act(async () => stale(picked))
    assert.equal(find('preview-annotation-bar'), null)
    await act(async () => find('workbench-tool-select').click())
    await act(async () => answer(picked))
    assert.match(find('preview-annotation-bar').textContent, /#title.*Overview/)
    assert.equal(document.activeElement, find('preview-annotation-note'))
    assert.equal(find('preview-annotation-send').disabled, true)
    assert.deepEqual(inserted, [])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('continuous comments reach the composer together and ACK only clears submitted versions', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const sends = []
  const find = id => document.querySelector(`[data-testid="${id}"]`)
  const pins = () => [...document.querySelectorAll('[data-testid="preview-comment-pin"]')]
  const click = node => act(async () => node.click())
  const render = (session = 'one', input = '') => act(async () => root.render(
    <I18nProvider>
      <ReviewCommentsProvider state={{ activeSessionId: session }} workspace="project">
        <ChatComposer input={input} activeSessionId={session} setInput={noop} attachments={[]} setAttachments={noop}
          modelOptions={[]} onSend={options => { sends.push(options); return false }} />
        <ChatRightPanels {...baseProps({
          sessionId: session, workbenchOpen: true,
          workbenchScopeKey: JSON.stringify([session, 'project']),
          previewTabs: [createPreviewTab(PREVIEW_ARTIFACT)],
          previewActiveId: createPreviewTab(PREVIEW_ARTIFACT).id,
        })} />
      </ReviewCommentsProvider>
    </I18nProvider>,
  ))
  const type = (field, text) => act(async () => {
    field.focus()
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(field, text)
    field.dispatchEvent(new KeyboardEvent('keyup', { key: 'g', bubbles: true }))
  })
  const select = async x => {
    const layer = find('preview-selection')
    layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 })
    await act(async () => layer.dispatchEvent(new MouseEvent('pointerdown', { clientX: x, clientY: 20, bubbles: true })))
    await act(async () => layer.dispatchEvent(new MouseEvent('pointerup', { clientX: x + 60, clientY: 60, bubbles: true })))
  }
  try {
    await render()
    await click(find('preview-annotate-toggle'))
    for (const [x, note] of [[40, 'fix title'], [150, 'move legend']]) {
      await select(x)
      await type(find('preview-annotation-note'), note)
      await click(find('preview-add-comment'))
      assert.equal(find('preview-annotate-toggle').getAttribute('aria-expanded'), 'true')
      assert.equal(find('preview-annotation-note').value, '')
    }
    assert.deepEqual(pins().map(pin => pin.textContent), ['1', '2'])
    await click(pins()[0])
    assert.equal(find('preview-annotation-note').value, 'fix title')
    await type(find('preview-annotation-note'), 'center title')
    await click(find('preview-add-comment'))
    await select(240)
    await act(async () => find('preview-annotation-note').dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })))
    assert.equal(pins().length, 2)
    await click(find('preview-annotate-toggle'))
    assert.equal(find('preview-selection'), null)
    assert.equal(sends.length, 0)
    await render('two')
    assert.equal(find('composer-comments'), null)
    await render()
    assert.equal(find('composer-primary-action').disabled, false)
    await click(find('composer-primary-action'))
    assert.equal(sends.length, 1)
    assert.match(sends[0].commentText, /final-report\.pdf[^]*center title[^]*move legend/)
    assert.ok(find('composer-comments'), 'no acceptance yet')
    const summary = find('composer-comments').querySelector('button')
    assert.match(summary.textContent, /move legend/)
    assert.doesNotMatch(summary.textContent, /center title/)
    await click(summary)
    const comments = find('composer-comments')
    assert.equal(comments.querySelectorAll('[data-file-name]').length, 1)
    assert.equal(comments.querySelector('[data-filename-extension]').textContent, '.pdf')
    assert.equal(comments.querySelectorAll('textarea').length, 2)
    await type(comments.querySelector('textarea'), '   ')
    assert.equal(find('composer-primary-action').disabled, true)
    const warning = comments.querySelector('[role="alert"]').textContent
    await act(async () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })))
    assert.equal(summary.getAttribute('aria-expanded'), 'false')
    assert.ok(document.activeElement === summary)
    assert.ok(summary.textContent.includes(warning))
    await click(summary)
    await type(comments.querySelector('textarea'), 'new title')
    assert.equal(find('composer-primary-action').disabled, false)
    await act(async () => sends[0].onCommentsAccepted({ sessionId: 'one' }))
    const remaining = find('composer-comments').querySelectorAll('textarea')
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].value, 'new title')
    await click(find('composer-comments').querySelector('li button'))
    assert.equal(find('composer-comments'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a workspace file stays read-only even with the scoped review composer present', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const workspacePdf = createPreviewTab({
    directFile: { id: 'workspace-pdf', workspaceFile: true, filename: 'workspace-report.pdf', type: 'pdf', path: 'D:/project/workspace-report.pdf' },
  })
  const find = id => visibleFind('[data-testid="' + id + '"]')
  try {
    await act(async () => root.render(
      <I18nProvider>
        <ReviewCommentsProvider state={{ activeSessionId: 'one' }} workspace="D:/project">
          <ChatRightPanels {...baseProps({
            sessionId: 'one', workbenchScopeKey: 'verify-workspace-review-scope', previewTabs: [workspacePdf],
            previewActiveId: workspacePdf.id, selectedWorkspacePath: 'D:/project',
          })} />
        </ReviewCommentsProvider>
      </I18nProvider>,
    ))
    assert.ok(find('direct-file-pane'))
    assert.ok(find('workspace-tabbar').contains(find('preview-open-menu')))
    assert.equal(find('preview-annotate-toggle'), null)
    assert.equal(find('preview-annotation-bar'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a frame comment stays in its own pane and omits the query and fragment', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const inserted = []
  const props = baseProps({
    workbenchTab: 'browser', previewArtifact: PREVIEW_ARTIFACT,
    previewTabs: [toolTab('browser'), createPreviewTab(PREVIEW_ARTIFACT)], previewActiveId: 'tool:browser',
    onInsertText: prompt => inserted.push(prompt),
  })
  const find = id => document.querySelector(`[data-testid="${id}"]`)
  try {
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>))
    await act(async () => window.dispatchEvent(new window.CustomEvent('workbench-browser:open', {
      detail: { url: 'https://example.org/guide?token=private#fragment' },
    })))
    const button = find('workbench-tool-select')
    button.focus()
    await act(async () => button.dispatchEvent(new KeyboardEvent('keydown', {
      key: '.', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    })))
    const layer = find('preview-selection')
    assert.ok(find('embedded-browser-viewport').contains(layer))
    assert.equal(!!visibleFind('[data-testid="preview-annotate-toggle"]'), false)
    layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 })
    await act(async () => layer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
    await act(async () => layer.dispatchEvent(new MouseEvent('pointerup', { clientX: 80, clientY: 30, bubbles: true })))
    assert.deepEqual(inserted, [])
    const field = find('preview-annotation-note')
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(field, 'move logo')
    await act(async () => field.dispatchEvent(new KeyboardEvent('keyup', { key: 'o', bubbles: true })))
    await act(async () => find('preview-annotation-insert').click())
    assert.equal(inserted.length, 1)
    assert.ok(inserted[0].includes('https://example.org/guide'))
    assert.ok(inserted[0].includes('move logo'))
    assert.doesNotMatch(inserted[0], /token|private|fragment/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('revision drafts stay with their tab and clear only after acceptance', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const other = createPreviewTab({ directFile: { id: 'other', filename: 'other.pdf', type: 'pdf' } })
  const find = id => visibleFind(`[data-testid="preview-${id}"]`)
  const click = id => act(async () => find(id).click())
  const pending = []
  const render = (tab, sessionId = 'one') => act(async () => {
    const props = baseProps({
      sessionId, workbenchOpen: false, previewArtifact: tab.artifact,
      previewTabs: [pdf, other], previewActiveId: tab.id,
      onWorkbenchSend: () => new Promise(resolve => pending.push(resolve)),
    })
    root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>)
  })
  const typeNote = value => act(async () => {
    const field = find('annotation-note')
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true }))
    field.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'e', bubbles: true }))
  })
  try {
    await render(pdf)
    await click('annotate-toggle')
    await typeNote('fix heading')
    await click('annotation-send')
    assert.equal(pending.length, 1)
    assert.equal(find('annotation-send').disabled, true)
    await act(async () => pending.shift()(false))
    assert.equal(find('annotation-note').value, 'fix heading')
    assert.ok(find('annotation-bar').querySelector('[role="alert"]'))
    await act(async () => find('annotation-location').dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    ))
    assert.equal(find('annotation-bar'), null)
    assert.equal(document.activeElement, find('annotate-toggle'))
    await click('annotate-toggle')
    assert.equal(find('annotation-note').value, 'fix heading')
    await click('annotation-send')
    await render(other)
    assert.equal(find('annotation-bar'), null)
    await click('annotate-toggle')
    assert.equal(find('annotation-note').value, '')
    await typeNote('change legend')
    await act(async () => pending.shift()(true))
    assert.equal(find('annotation-note').value, 'change legend')
    await render(pdf)
    await click('annotate-toggle')
    assert.equal(find('annotation-note').value, '')
    await render(other)
    assert.equal(find('annotation-note').value, 'change legend')
    await render(other, 'two')
    assert.equal(find('annotation-bar'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('closing a file leaves the other tool tab and its content available', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const files = toolTab('files')
  let tabs = [files, pdf]
  let activeId = pdf.id
  const render = () => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    workbenchScopeKey: 'test-scope', previewTabs: tabs, previewActiveId: activeId,
    onClosePreviewTab: id => { tabs = tabs.filter(tab => tab.id !== id); activeId = files.id },
  })} /></I18nProvider>))
  try {
    await render()
    assert.ok(visibleFind('[data-testid="direct-file-pane"]'))
    const close = document.querySelectorAll('[data-testid="workspace-tab-close"]')[1]
    await act(async () => close.click())
    await render()
    assert.ok(visibleFind('[data-testid="workbench-files"]'))
    assert.equal(!!document.querySelector('[data-testid="direct-file-pane"]'), false)
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 1)
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('change review is a first-class tab; it never creates another competing right column', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const diff = { ...toolTab('diff'), mode: 'session' }
  const render = id => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    workbenchScopeKey: 'test-scope', previewTabs: [pdf, diff], previewActiveId: id,
  })} /></I18nProvider>))
  try {
    await render(diff.id)
    assert.equal(!!visibleFind('[data-testid="direct-file-pane"]'), false)
    assert.ok(document.querySelector('[data-testid="workspace-tab"][data-tool="diff"][aria-selected="true"]'))
    assert.equal(!!document.querySelector('[data-testid="right-pane-bottom"]'), false)
    await render(pdf.id)
    assert.ok(visibleFind('[data-testid="direct-file-pane"]'))
    assert.equal(document.querySelectorAll('[data-testid="workspace-tab"]').length, 2)
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('browser keeps the address bar and moves configured preview controls into More', async context => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  let configured = false
  const navigations = []
  window.addEventListener('workbench-browser:open', event => navigations.push(event.detail.url))
  context.mock.method(globalThis, 'fetch', async url => Response.json({
    ok: true, missing: !configured,
    server: String(url).includes('running') ? { status: 'ready', url: 'http://localhost:8080/' } : { status: 'stopped' },
    configurations: configured ? [{ name: 'app', port: 8080 }] : [],
  }))
  const render = async path => act(async () => root.render(<I18nProvider><ChatRightPanels {...baseProps({
    selectedWorkspacePath: path, workbenchTab: 'browser', previewTabs: [toolTab('browser')], previewActiveId: 'tool:browser',
  })} /></I18nProvider>))
  try {
    await render('D:/empty')
    assert.ok(visibleFind('.browser-address input'))
    assert.equal(document.querySelector('[data-testid="preview-setup"]'), null)
    assert.equal(document.querySelector('[data-testid="preview-server-bar"]'), null)
    assert.equal(document.querySelector('[data-testid="preview-server-controls"]'), null)
    configured = true
    await render('D:/configured')
    assert.ok(document.querySelector('details [data-testid="preview-start"]'))
    assert.equal(document.querySelector('[data-testid="embedded-browser-panel"] [data-testid="preview-start"]'), null)
    await render('D:/running')
    assert.ok(document.querySelector('details [data-testid="preview-stop"]'))
    assert.deepEqual(navigations, [])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
