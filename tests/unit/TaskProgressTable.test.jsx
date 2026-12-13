import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import TaskProgressTable from '../../src/pages/ChatSplit/chatMessages/messageRow/TaskProgressTable.jsx'
import { hasStructuredProgress } from '../../src/pages/ChatSplit/chatMessages/messageRow/taskProgressPresentation.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

async function renderProgress(root, progress) {
  await act(async () => {
    root.render(<TaskProgressTable progress={progress} />)
  })
}

test('renders one structured row per present progress field', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await renderProgress(root, {
      phase: 'research',
      completed: 3,
      total: 8,
      iteration: 2,
      filesChanged: 4,
      additions: 120,
      deletions: 30,
    })

    const table = rootElement.querySelector('[data-testid="task-progress-table"]')
    assert.ok(table, 'progress table missing')
    for (const key of ['phase', 'steps', 'iteration', 'files', 'changes']) {
      assert.ok(table.querySelector(`[data-testid="task-progress-row-${key}"]`), `row ${key} missing`)
    }
    assert.match(table.textContent, /research/)
    assert.match(table.textContent, /3\/8/)
    assert.match(table.textContent, /120/)
    assert.match(table.textContent, /30/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('the task status presents the observed repair state and clears stale action hints', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  try {
    await renderProgress(root, { phase: 'tools_scheduled', openSteps: 3, pendingChecks: 1, nextAction: 'rerun_check' })
    assert.match(element.querySelector('[data-testid="task-progress-row-phase"]').textContent, /工具调用已排队|Tool calls queued/u)
    assert.match(element.querySelector('[data-testid="task-progress-row-next"]').textContent, /复测|fresh check/u)
    assert.match(element.querySelector('[data-testid="task-progress-row-open"]').textContent, /3/u)
    assert.match(element.querySelector('[data-testid="task-progress-row-checks"]').textContent, /1/u)
    await renderProgress(root, { completed: 5, total: 5 })
    assert.equal(element.querySelector('[data-testid="task-progress-row-next"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('omits rows whose fields are absent and prefers combined step counter', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await renderProgress(root, { completed: 5 })
    const table = rootElement.querySelector('[data-testid="task-progress-table"]')
    assert.ok(table)
    assert.equal(table.querySelector('[data-testid="task-progress-row-steps"]'), null)
    assert.ok(table.querySelector('[data-testid="task-progress-row-completed"]'))
    assert.equal(table.querySelector('[data-testid="task-progress-row-phase"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('renders nothing without structured progress data', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    for (const progress of [null, undefined, {}, { phase: undefined }]) {
      assert.equal(hasStructuredProgress(progress), false)
      await renderProgress(root, progress)
      assert.equal(rootElement.querySelector('[data-testid="task-progress-table"]'), null)
    }
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
