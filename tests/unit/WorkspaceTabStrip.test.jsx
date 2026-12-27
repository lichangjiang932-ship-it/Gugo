import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import WorkspaceTabStrip from '../../src/pages/ChatSplit/rightWorkbench/WorkspaceTabStrip.jsx'

const t = (key, args) => args?.filename ? key + ': ' + args.filename : key

test('workspace navigation and contextual file actions occupy separate rows, with keyboard close focus', async context => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  const filename = 'verified-receipt-with-very-long-pdf-filename-for-tab-layout.pdf'
  const file = { filename, path: 'D:/project/' + filename, type: 'pdf' }
  const allTabs = [
    { id: 'entry', kind: 'tool', tool: 'entry' },
    { id: 'pdf', kind: 'artifact', artifact: { directFile: file }, preview: { filename: file.filename, type: file.type } },
  ]
  let tabs = allTabs
  let activeId = 'pdf'
  let inlineToolbar = false
  let headerFile = file
  let toolbar = <nav data-testid="fixture-context-action" />
  const selected = []
  const closed = []
  const render = () => root.render(<WorkspaceTabStrip tabs={tabs} activeId={activeId}
    headerFile={headerFile} toolbar={toolbar} inlineToolbar={inlineToolbar} t={t}
    onActivate={id => { selected.push(id); activeId = id; render() }}
    onCloseTab={id => {
      closed.push(id)
      tabs = tabs.filter(tab => tab.id !== id)
      if (activeId === id) activeId = tabs.at(-1)?.id || ''
      render()
    }} />)
  const find = testId => document.querySelector('[data-testid="' + testId + '"]')
  const key = (element, value) => element.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: value }))
  const activeTab = () => document.querySelector('[data-testid="workspace-tab"][aria-selected="true"]')
  await act(async () => render())

  assert.ok(find('workspace-tab-row').contains(find('workspace-tab-new')))
  assert.equal(find('workspace-tab-new').previousElementSibling.getAttribute('role'), 'tablist',
    'new tab stays beside the file tabs, outside their scrollable list')
  assert.ok(find('workspace-tab-new').nextElementSibling.contains(find('workspace-expand')))
  assert.ok(find('workspace-tab-row').contains(find('workspace-expand')))
  assert.ok(!find('workspace-tab-row').contains(find('preview-open-menu')))
  assert.ok(find('workspace-context-toolbar').contains(find('preview-open-menu')))
  assert.ok(find('workspace-context-toolbar').contains(find('fixture-context-action')))
  assert.equal(document.querySelectorAll('[data-testid="preview-open-menu"]').length, 1)
  assert.equal(activeTab().parentElement.dataset.active, 'true')
  const closeButtons = [...document.querySelectorAll('[data-testid="workspace-tab-close"]')]
  assert.deepEqual(closeButtons.map(button => button.tabIndex), [-1, 0])
  assert.equal(activeTab().querySelector('[data-filename-extension]').textContent, '.pdf')
  assert.equal(activeTab().getAttribute('aria-label'), filename, 'truncation keeps the full accessible name')
  const tab = activeTab().parentElement
  assert.ok(tab.classList.contains('max-w-[185px]'), 'cap the tab without a cyclic percentage of the list')
  assert.ok(!tab.className.includes('100%'), 'intrinsic tab list width cannot depend on its own percentage')
  assert.ok(tab.classList.contains('shrink-0'), 'tabs scroll instead of shrinking until labels and close controls vanish')
  assert.ok(find('workspace-tab-new').classList.contains('shrink-0'))
  assert.ok(find('workspace-tab-new').previousElementSibling.classList.contains('overflow-x-auto'))

  activeTab().focus()
  await act(async () => key(activeTab(), 'ArrowLeft'))
  assert.deepEqual(selected, ['entry'])
  assert.equal(document.activeElement, activeTab())
  await act(async () => key(activeTab(), 'End'))
  assert.deepEqual(selected, ['entry', 'pdf'])
  assert.equal(document.activeElement, activeTab())
  await act(async () => key(activeTab(), 'Delete'))
  assert.deepEqual(closed, ['pdf'])
  assert.equal(document.activeElement, activeTab())
  await act(async () => key(activeTab(), 'Delete'))
  assert.deepEqual(closed, ['pdf', 'entry'])
  assert.equal(document.activeElement, find('workspace-tab-new'))

  headerFile = null
  inlineToolbar = true
  await act(async () => render())
  assert.ok(find('workspace-tab-row').contains(find('fixture-context-action')),
    'a generic workspace menu lives next to the right-side panel controls')
  assert.equal(find('workspace-context-toolbar'), null, 'no second row for a single generic menu')
  toolbar = null
  await act(async () => render())
  assert.equal(find('workspace-context-toolbar'), null, 'no unused second row on a bare launcher')
})
