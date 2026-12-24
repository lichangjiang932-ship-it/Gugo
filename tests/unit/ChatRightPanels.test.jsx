import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import { createPreviewTab } from '../../src/pages/ChatSplit/preview/previewTabs.js'
import { ChatRightPanels } from '../../src/pages/ChatSplit/ChatSplitView.jsx'
import { closeDock, openDock, resetDockForTests } from '../../src/pages/ChatSplit/dock/dockStore.js'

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

test('an open file joins the workbench in the bottom row instead of replacing it', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const el = () => dom.window.document
  try {
    await act(async () => root.render(
      <I18nProvider><ChatRightPanels {...baseProps({ previewArtifact: PREVIEW_ARTIFACT })} /></I18nProvider>,
    ))
    assert.ok(el().querySelector('[data-testid="right-pane-top"] [data-testid="right-workbench"]'), 'the workbench keeps its pane')
    assert.ok(el().querySelector('[data-testid="right-pane-bottom-right"] [data-testid="direct-file-pane"]'), 'the file gets its own')
    assert.equal(
      el().querySelector('[data-testid="workbench-tool-switch"] [aria-current="page"]').getAttribute('data-tool'),
      'files',
    )
    assert.ok(el().querySelector('[data-testid="workbench-files"]'), 'the workspace files panel is still rendered')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a region with nothing to show renders nothing at all', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  try {
    await act(async () => root.render(
      <I18nProvider><ChatRightPanels {...baseProps({ workbenchOpen: false, previewArtifact: null, planVisible: false })} /></I18nProvider>,
    ))
    assert.equal(dom.window.document.querySelector('[data-testid="right-pane-grid"]'), null)
    assert.equal(dom.window.document.querySelector('[data-testid="direct-file-pane"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('a file opens on its own without switching the tool panel on', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const el = () => dom.window.document
  try {
    // The tool panel was never asked for. Opening a file used to switch it on so
    // the file had somewhere to appear, which also parked the tool list in the
    // pane above it — half the region showing a launcher nobody had opened.
    await act(async () => root.render(
      <I18nProvider><ChatRightPanels {...baseProps({ workbenchOpen: false, previewArtifact: PREVIEW_ARTIFACT })} /></I18nProvider>,
    ))
    assert.ok(el().querySelector('[data-testid="direct-file-pane"]'), 'the file is up')
    assert.equal(el().querySelector('[data-testid="right-pane-top"]'), null, 'and nothing shares the region with it')
    assert.equal(el().querySelector('[data-testid="right-workbench"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('file previews share one set of panel controls and show tabs only for multiple files', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const pdf = createPreviewTab(PREVIEW_ARTIFACT)
  const image = createPreviewTab({ directFile: { id: 'img', filename: 'other.png', type: 'png' } })
  const render = async (tabs) => {
    const props = baseProps({
      workbenchOpen: false, workbenchTab: 'browser', previewArtifact: pdf.artifact,
      previewTabs: tabs, previewActiveId: pdf.id,
    })
    await act(async () => root.render(<I18nProvider><ChatRightPanels {...props} /></I18nProvider>))
  }
  const find = (id) => dom.window.document.querySelector(`[data-testid="${id}"]`)
  try {
    await render([pdf])
    assert.equal(find('preview-header'), null)
    assert.equal(find('preview-file-path').textContent, 'final-report.pdf')
    assert.ok(find('workbench-tool-expand') && find('workbench-close'))
    for (const action of ['entry', 'forward', 'select', 'refresh', 'open-external']) {
      assert.equal(find('workbench-tool-' + action), null)
    }
    const more = find('workbench-tool-settings')
    await act(async () => more.click())
    assert.equal(more.closest('details').open, true)
    await act(async () => find('preview-open-menu').dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true })))
    assert.equal(more.closest('details').open, false)
    const request = find('preview-annotate-toggle')
    assert.equal(request.getAttribute('aria-expanded'), 'false')
    await act(async () => request.click())
    assert.equal(request.getAttribute('aria-expanded'), 'true')
    assert.ok(find('preview-annotation-bar'))
    assert.equal(dom.window.document.activeElement, find('preview-annotation-note'))
    await act(async () => request.click())
    assert.equal(find('preview-annotation-bar'), null)
    await render([pdf, image])
    assert.equal(find('preview-header').querySelectorAll('[role="tab"]').length, 2)
    assert.ok(find('preview-close'))
    assert.equal(find('workbench-close'), null)
    assert.equal(find('workbench-tool-expand'), null)
    assert.doesNotMatch(find('preview-open-menu').textContent, /final-report/u)
    assert.match(find('preview-open-menu-title').textContent, /final-report/u)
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
  const find = id => document.querySelector(`[data-testid="preview-${id}"]`)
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

test('closing the file leaves the workbench where it was', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const el = () => dom.window.document
  const render = (props) => act(async () => root.render(
    <I18nProvider><ChatRightPanels {...props} /></I18nProvider>,
  ))
  try {
    await render(baseProps({ previewArtifact: PREVIEW_ARTIFACT }))
    assert.ok(el().querySelector('[data-testid="direct-file-pane"]'))
    await render(baseProps({ previewArtifact: null }))
    assert.ok(el().querySelector('[data-testid="right-workbench"]'), 'the workbench is still there')
    assert.equal(el().querySelector('[data-testid="direct-file-pane"]'), null)
    assert.equal(el().querySelector('[data-testid="right-pane-bottom"]'), null, 'the bottom row goes with it')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('the change review takes a pane beside an open file instead of covering its neighbours', async () => {
  const dom = setupDom()
  const root = createRoot(dom.window.document.getElementById('root'))
  const el = () => dom.window.document
  try {
    openDock()
    await act(async () => root.render(
      <I18nProvider>
        <ChatRightPanels {...baseProps({ previewArtifact: PREVIEW_ARTIFACT })} />
      </I18nProvider>,
    ))
    // The review has its own pane, the workbench keeps the one above it, and the
    // file keeps its own — nothing is drawn over anything else, and the review
    // is no longer the one pane with no edge of its own.
    assert.ok(el().querySelector('[data-testid="right-pane-bottom-middle"]'), 'the review has its own pane')
    assert.ok(el().querySelector('[data-testid="right-pane-bottom-right"] [data-testid="direct-file-pane"]'))
    assert.ok(el().querySelector('[data-testid="right-pane-top"] [data-testid="right-workbench"]'), 'the workbench keeps its pane')
    assert.equal(el().querySelector('[data-testid="right-pane-takeover"]'), null, 'nothing is covered')
    assert.ok(el().querySelector('[data-testid="right-pane-column-divider"]'), 'the panes below can be dragged apart')
  } finally {
    closeDock()
    await act(async () => root.unmount())
    dom.window.close()
  }
})
