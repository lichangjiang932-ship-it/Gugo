import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'

import ModelPicker from '../../src/pages/ChatSplit/ModelPicker.jsx'

async function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.KeyboardEvent = dom.window.KeyboardEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  // React checks native input event support when the client module loads.
  const { createRoot } = await import('react-dom/client')
  return { dom, createRoot }
}

function verifiedModel(name, provider, providerLabel = '', mode = 'agent') {
  return {
    name,
    provider,
    providerKey: provider,
    providerLabel,
    configRevision: 1,
    readiness: {
      configRevision: 1,
      mode,
      chat: mode !== 'unavailable',
      tools: mode === 'agent',
      agent: mode === 'agent',
    },
  }
}

async function flushFocus() {
  await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)))
}

test('click loads a single pinned effort panel and its model row opens the catalog', async () => {
  const { dom, createRoot } = await installDom()
  const root = createRoot(document.getElementById('root'))
  const name = 'hermes/gpt-6.3-astra'
  const modelOptions = [verifiedModel(name, 'gateway')]
  let loads = 0
  function Harness() {
    const [open, setOpen] = useState(false)
    const [levels, setLevels] = useState([])
    return <ModelPicker open={open} onOpen={() => setOpen(true)} onClose={() => setOpen(false)}
      modelOptions={modelOptions} selectedModel={name} selectedModelProviderId="gateway"
      effortPicker={{ scope: 'draft', levels, value: 'medium', load: async () => {
        loads++
        setLevels(['low', 'medium', 'high'])
      } }} />
  }
  try {
    await act(async () => root.render(<Harness />))
    const trigger = document.querySelector('[data-testid="model-picker-trigger"]')
    await act(async () => trigger.click())
    await flushFocus()
    assert.equal(loads, 1)
    const row = document.querySelector('[data-testid="model-picker-model-row"]')
    assert.equal(row.textContent, 'GPT-6.3 Astra · hermes')
    assert.equal(document.activeElement, row)
    assert.equal(document.querySelectorAll('[role="dialog"] input[type="range"]').length, 1)
    assert.equal(document.querySelector('input').value, '1')
    await act(async () => row.click())
    assert.ok(document.querySelector('[role="listbox"]'))
    assert.equal(document.querySelector('.model-effort'), null)
    await act(async () => document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })))
    assert.equal(document.querySelector('[role="dialog"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('switching models keeps effort visible and replaces fixed, adjustable and unavailable levels', async () => {
  const { dom, createRoot } = await installDom()
  const root = createRoot(document.getElementById('root'))
  const models = ['group/deepseek', 'deepseek/deepseek-flash', 'unknown'].map(name => verifiedModel(name, 'gateway'))
  const levels = [['max'], ['none', 'low', 'high', 'max'], []]
  function Harness() {
    const [name, setName] = useState(models[0].name)
    const [open, setOpen] = useState(true)
    const index = models.findIndex(model => model.name === name)
    return <ModelPicker open={open} onClose={() => setOpen(false)} onSelect={setName}
      modelOptions={models} selectedModel={name} selectedModelProviderId="gateway"
      effortPicker={{ scope: name, levels: levels[index], load: async () => {} }} />
  }
  try {
    await act(async () => root.render(<Harness />))
    const slider = () => document.querySelector('[role="dialog"] input[type="range"]')
    const choose = async name => {
      await act(async () => document.querySelector('[data-testid="model-picker-model-row"]').click())
      await act(async () => document.querySelector('[data-model-name="' + name + '"]').click())
    }
    assert.equal(slider().disabled, true)
    await choose(models[1].name)
    assert.equal(slider().disabled, false)
    assert.equal(slider().max, '3')
    await choose(models[2].name)
    assert.equal(slider().disabled, true)
    assert.match(slider().getAttribute('aria-label'), /未提供|No adjustable/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('hovering a routing group uses its real effort levels and saves a slider change', async () => {
  const { dom, createRoot } = await installDom()
  const root = createRoot(document.getElementById('root'))
  const saved = []
  const name = 'group/deepseek'
  const render = levels => act(async () => root.render(<ModelPicker open={false} selectedModel={name}
    selectedModelProviderId="gateway" modelOptions={[verifiedModel(name, 'gateway')]}
    effortPicker={{ scope: 'session', levels, value: levels[0], load: async () => {}, save: async value => saved.push(value) }} />))
  try {
    await render(['low', 'medium', 'high'])
    const trigger = document.querySelector('[data-testid="model-picker-trigger"]')
    assert.equal(document.querySelector('.model-effort'), null)
    await act(async () => {
      trigger.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 210))
    })
    const slider = document.querySelector('.model-effort input')
    assert.equal(slider.max, '2')
    await act(async () => {
      trigger.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
      slider.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
      await new Promise(resolve => setTimeout(resolve, 260))
    })
    assert.equal(slider.isConnected, true)
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(slider, '1')
      slider.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    assert.deepEqual(saved, ['medium'])
    await render(['max'])
    assert.equal(document.querySelector('.model-effort input').disabled, true)
    assert.equal(document.querySelector('.model-effort-track').style.getPropertyValue('--progress'), '100%')
    assert.equal(document.querySelector('.model-effort button'), null)
    assert.match(document.querySelector('.model-effort').textContent, /固定|fixed/)
    await act(async () => slider.dispatchEvent(new window.Event('input', { bubbles: true })))
    assert.deepEqual(saved, ['medium'])
    await render([])
    assert.equal(document.querySelector('.model-effort'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('Astra exposes six stops, commits only on release and keeps persistent separately keyboard accessible', async () => {
  const { dom, createRoot } = await installDom()
  const root = createRoot(document.getElementById('root'))
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const saved = []
  function Harness() {
    const [value, setValue] = useState('medium')
    return <ModelPicker open={false} selectedModel="6.3 Astra" selectedModelProviderId="hermes"
      modelOptions={[verifiedModel('6.3 Astra', 'hermes')]}
      effortPicker={{ scope: 'astra', levels, value, load: async () => {}, save: level => {
        saved.push(level)
        setValue(level)
      } }} />
  }
  try {
    await act(async () => root.render(<Harness />))
    const trigger = document.querySelector('[data-testid="model-picker-trigger"]')
    const key = key => act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
    trigger.focus()
    await key('ArrowRight')
    await flushFocus()
    const slider = document.querySelector('.model-effort input')
    const button = document.querySelector('.model-effort button')
    const ticks = document.querySelector('.model-effort-ticks')
    assert.equal(document.activeElement, slider)
    assert.equal(ticks.children.length, 6)
    assert.equal(slider.max, '5')
    assert.equal(slider.value, '1')
    assert.equal(button.textContent, '∞')
    ticks.getBoundingClientRect = () => ({ left: 10, width: 150 })
    const pointer = (type, clientX) => act(async () => {
      slider.dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX }))
    })
    await pointer('pointerdown', 40)
    await pointer('pointermove', 100)
    assert.equal(slider.value, '3')
    assert.deepEqual(saved, [])
    await pointer('pointercancel', 100)
    assert.equal(slider.value, '1')
    await pointer('pointerdown', 40)
    await pointer('pointerup', 200)
    assert.deepEqual(saved, ['ultra'])
    await act(async () => button.focus())
    await act(async () => button.click())
    assert.equal(button.getAttribute('aria-pressed'), 'true')
    assert.equal(slider.isConnected, true)
    await act(async () => slider.focus())
    await key('End')
    assert.deepEqual(saved, ['ultra', 'persistent', 'ultra'])
    assert.equal(button.getAttribute('aria-pressed'), 'false')
    await act(async () => button.focus())
    await key('Escape')
    assert.equal(document.activeElement, trigger)
    assert.equal(document.querySelector('.model-effort'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('model picker opens a current-model row before the complete provider catalog', async () => {
  const { dom, createRoot } = await installDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const selectedValues = []
  const modelOptions = [
    verifiedModel('alpha', 'deepseek', 'DeepSeek'),
    { name: 'preview', provider: 'deepseek', providerLabel: 'DeepSeek' },
    verifiedModel('beta', 'local-lab', 'Local Lab', 'chat_only'),
  ]

  function Harness() {
    const [open, setOpen] = useState(false)
    const [selection, setSelection] = useState({ name: 'alpha', provider: 'deepseek' })
    return React.createElement(ModelPicker, {
      open,
      modelOptions,
      selectedModel: selection.name,
      selectedModelProviderId: selection.provider,
      onOpen: () => setOpen(true),
      onClose: () => setOpen(false),
      onSelect: (name, provider) => {
        selectedValues.push([name, provider])
        setSelection({ name, provider })
      },
      onManage: () => {},
    })
  }

  try {
    await act(async () => root.render(React.createElement(Harness)))
    const trigger = rootElement.querySelector('[data-testid="model-picker-trigger"]')
    assert.equal(trigger.textContent.trim(), 'DeepSeek/alpha')

    await act(async () => trigger.click())
    await flushFocus()
    const panel = document.querySelector('[data-testid="model-picker-panel"]')
    const modelRow = document.querySelector('[data-testid="model-picker-model-row"]')
    assert.equal(panel.dataset.modelPickerView, 'settings')
    assert.match(modelRow.textContent, /模型/)
    assert.match(modelRow.textContent, /DeepSeek\/alpha/)
    assert.equal(document.activeElement, modelRow)
    assert.equal(document.querySelector('[role="listbox"]'), null)
    assert.equal(document.querySelector('[data-testid="model-picker-option"]'), null)
    assert.equal(document.querySelector('[data-testid="model-picker-manage"]'), null)

    await act(async () => modelRow.click())
    await flushFocus()
    const catalog = document.querySelector('[data-testid="model-picker-catalog"]')
    const listbox = document.querySelector('[role="listbox"]')
    const groups = [...document.querySelectorAll('[data-testid="model-picker-group"]')]
    const options = [...document.querySelectorAll('[data-testid="model-picker-option"]')]
    assert.equal(panel.dataset.modelPickerView, 'catalog')
    assert.deepEqual(groups.map((group) => group.firstElementChild.textContent.trim()), ['DeepSeek', 'Local Lab'])
    assert.deepEqual(options.map((option) => option.textContent.trim()), ['alpha', 'preview', 'beta'])
    assert.equal(document.activeElement, options[0])
    assert.equal(options[0].getAttribute('aria-selected'), 'true')
    assert.ok(options[0].classList.contains('bg-ink/[0.06]'))

    for (const testId of ['model-picker-search', 'model-picker-agent-only', 'model-picker-more', 'model-picker-readiness']) {
      assert.equal(document.querySelector(`[data-testid="${testId}"]`), null)
    }
    const manageButton = catalog.querySelector('[data-testid="model-picker-manage"]')
    assert.equal(manageButton?.textContent.trim(), '添加模型')
    assert.ok(
      Boolean(options.at(-1).compareDocumentPosition(manageButton) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
      'Add model button should appear below the last model option',
    )
    assert.doesNotMatch(listbox.textContent, /1M|Agent 可用|未测试|更多模型/)

    await act(async () => {
      listbox.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    assert.equal(document.activeElement, options[1])
    await act(async () => options[2].click())
    assert.deepEqual(selectedValues, [['beta', 'local-lab']])
    assert.equal(document.querySelector('[data-testid="model-picker-panel"]'), null)
    assert.equal(rootElement.querySelector('[data-testid="model-picker-trigger"]').textContent.trim(), 'Local Lab/beta')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('model picker preserves provider order and shows every model without legacy disclosures', async () => {
  const { dom, createRoot } = await installDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const modelOptions = [
    verifiedModel('first', 'provider-a', 'Provider A'),
    { name: 'untested', provider: 'provider-a', providerLabel: 'Provider A' },
    verifiedModel('selected', 'provider-b', 'Provider B'),
    verifiedModel('offline', 'provider-b', 'Provider B', 'unavailable'),
  ]

  try {
    await act(async () => root.render(React.createElement(ModelPicker, {
      open: true,
      modelOptions,
      selectedModel: 'selected',
      selectedModelProviderId: 'provider-b',
      onClose: () => {},
      onSelect: () => {},
      onManage: () => {},
    })))
    await act(async () => document.querySelector('[data-testid="model-picker-model-row"]').click())
    const groups = [...document.querySelectorAll('[data-testid="model-picker-group"]')]
    const options = [...document.querySelectorAll('[data-testid="model-picker-option"]')]
    assert.deepEqual(groups.map((group) => group.firstElementChild.textContent.trim()), ['Provider A', 'Provider B'])
    assert.deepEqual(options.map((option) => option.dataset.modelName), ['first', 'untested', 'selected', 'offline'])
    assert.equal(options[1].disabled, false)
    assert.equal(options[3].disabled, true)
    assert.equal(document.querySelector('[data-testid="model-picker-group-toggle"]'), null)
    assert.equal(document.querySelector('[data-testid="model-picker-more"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('model picker keeps unavailable catalog states compact and actionable', async () => {
  const { dom, createRoot } = await installDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  let managed = 0
  let retried = 0

  function Harness({ kind }) {
    const [open, setOpen] = useState(true)
    return React.createElement(ModelPicker, {
      open,
      modelOptions: [],
      modelReadiness: { kind, canSend: false },
      selectedModel: '',
      onClose: () => setOpen(false),
      onManage: () => { managed += 1 },
      onRetry: () => { retried += 1 },
    })
  }

  try {
    await act(async () => root.render(React.createElement(Harness, { kind: 'error' })))
    const state = document.querySelector('[data-testid="model-picker-state-error"]')
    assert.ok(state)
    assert.equal(state.querySelector('p'), null)
    assert.equal(document.querySelector('[data-testid="model-picker-model-row"]'), null)
    const retry = state.querySelector('[aria-label="重新读取"]')
    await act(async () => retry.click())
    assert.equal(retried, 1)
    await act(async () => document.querySelector('[data-testid="model-picker-manage"]').click())
    assert.equal(managed, 1)
    assert.equal(document.querySelector('[data-testid="model-picker-panel"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('Escape and outside pointer close the picker and restore trigger focus', async () => {
  const { dom, createRoot } = await installDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)

  function Harness() {
    const [open, setOpen] = useState(false)
    return React.createElement(ModelPicker, {
      open,
      modelOptions: [verifiedModel('alpha', 'primary', 'Primary')],
      selectedModel: 'alpha',
      selectedModelProviderId: 'primary',
      onOpen: () => setOpen(true),
      onClose: () => setOpen(false),
      onSelect: () => {},
      onManage: () => {},
    })
  }

  try {
    await act(async () => root.render(React.createElement(Harness)))
    const trigger = rootElement.querySelector('[data-testid="model-picker-trigger"]')
    await act(async () => trigger.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    await flushFocus()
    assert.ok(document.querySelector('[data-testid="model-picker-model-row"]'))
    await act(async () => document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await flushFocus()
    assert.equal(document.querySelector('[data-testid="model-picker-panel"]'), null)
    assert.equal(document.activeElement, trigger)

    await act(async () => trigger.click())
    await act(async () => document.body.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true })))
    assert.equal(document.querySelector('[data-testid="model-picker-panel"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('loading readiness renders neutral muted styling instead of error red', async () => {
  const { dom, createRoot } = await installDom()
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await act(async () => root.render(React.createElement(ModelPicker, {
      open: false,
      modelOptions: [],
      modelReadiness: { kind: 'loading', canSend: false },
      selectedModel: '',
      onClose: () => {},
      onSelect: () => {},
      onManage: () => {},
    })))
    const trigger = rootElement.querySelector('[data-testid="model-picker-trigger"]')
    assert.ok(trigger.classList.contains('text-ink-fade'))
    assert.equal(trigger.classList.contains('text-danger'), false)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
