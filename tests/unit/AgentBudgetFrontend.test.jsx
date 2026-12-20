import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useReducer, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { createSlashCommandRegistry } from '../../src/lib/slashCommandRegistry.js'
import { registerUtilitySlashCommands } from '../../src/lib/slashCoreCommands.js'
import useAgentBudget from '../../src/pages/ChatSplit/useAgentBudget.js'
import useSlashCommandExecution from '../../src/pages/ChatSplit/useSlashCommandExecution.js'
import { reduceSessionLifecycleState } from '../../src/store/reducers/sessionLifecycleReducer.js'

function reply(effort = 'high', summary = 'model=M effort=high context 200k (2.5%)', levels = ['low', 'high']) {
  return Response.json({
    ok: true, model: 'M', effort, effortLevels: levels, source: 'session',
    plan: {
      budgetSummary: summary, maxTokens: 8192, estimatedInputTokens: 4900,
      remainingTokens: 191004, thinkingParams: { thinking: { type: 'adaptive' } },
    },
  })
}

async function mount(t, respond) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const originals = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const root = createRoot(document.querySelector('#root'))
  t.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key])
      else delete globalThis[key]
    }
  })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new URL(url, 'http://localhost')
    assert.equal(request.pathname, '/api/agent/budget')
    assert.equal(options.headers['Accept-Language'], 'zh')
    const body = options.body && JSON.parse(options.body)
    const params = body || Object.fromEntries(request.searchParams)
    requests.push({ method: options.method || 'GET', params, signal: options.signal })
    return respond(params, requests.length)
  })
  const registry = createSlashCommandRegistry({ storage: null })
  registerUtilitySlashCommands(registry, { lang: 'zh' })
  let execute
  let dismiss
  function Harness({ activeSessionId, isGenerating, provider = 'P & Q', version = 0 }) {
    const [draft, dispatch] = useReducer(reduceSessionLifecycleState, {})
    const state = { ...draft, activeSessionId, newDraftVersion: version }
    const stateRef = useRef(state)
    stateRef.current = state
    const budget = useAgentBudget({ state, dispatch, modelName: 'M', modelProviderId: provider, lang: 'zh' })
    dismiss = budget.dismiss
    execute = useSlashCommandExecution({
      dispatch, stateRef, isGenerating, slashRegistry: registry, runBudgetCommand: budget.runBudgetCommand,
      setInput() {}, setSlashInlinePanel() {}, setWorkbenchMessage: assert.fail,
    })
    return <div>{budget.summary} {budget.detail}</div>
  }
  const render = props => act(async () => { root.render(<Harness {...props} />) })
  await render({})
  return {
    requests, render, text: () => document.body.textContent,
    dismiss: () => act(async () => dismiss()),
    run: (name, args) => act(async () => { await execute(registry.getCommand(name), args) }),
  }
}

test('budget commands display the server plan and validate levels before writing to a reserved draft', async t => {
  const ui = await mount(t, params => params.effort ? reply(params.effort, 'saved') : reply())
  assert.equal(ui.requests.length, 0)
  assert.equal(ui.text().trim(), '')
  await ui.run('budget')
  assert.deepEqual(ui.requests[0].params, { sessionId: '', modelName: 'M', modelProviderId: 'P & Q' })
  assert.match(ui.text(), /context 200k \(2.5%\)/)
  assert.match(ui.text(), /8192.*4900.*191004.*adaptive/)
  await ui.dismiss()
  assert.equal(ui.text().trim(), '')
  await ui.run('effort')
  assert.doesNotMatch(ui.text(), /model=/)
  assert.match(ui.text(), /high.*low, high/)
  await ui.run('effort', 'ultra')
  assert.match(ui.text(), /档位无效.*low, high/)
  assert.ok(ui.requests.every(request => request.method === 'GET'))
  await ui.run('effort', ' LOW ')
  const posts = ui.requests.filter(request => request.method === 'POST')
  assert.equal(posts.length, 1)
  const { sessionId } = posts[0].params
  assert.ok(sessionId)
  assert.deepEqual(posts[0].params, { sessionId, modelName: 'M', modelProviderId: 'P & Q', effort: 'low' })
  assert.match(ui.text(), /当前档位 low/)
  await ui.render({ activeSessionId: sessionId })
  assert.equal(ui.requests.at(-1).params.sessionId, sessionId)
  assert.doesNotMatch(ui.text(), /当前档位/)
})

test('generation and session changes keep the composer clear without automatic budget requests', async t => {
  const ui = await mount(t, () => reply())
  await ui.render({ activeSessionId: 's', provider: 'other', isGenerating: true })
  assert.equal(ui.text().trim(), '')
  await ui.render({ activeSessionId: 's', provider: 'other', isGenerating: false })
  assert.equal(ui.requests.length, 0)
  await ui.run('budget')
  await ui.render({ activeSessionId: 'next' })
  assert.equal(ui.text().trim(), '')
  assert.equal(ui.requests.length, 1)
})

test('unsupported levels and API errors are visible without submitting a turn', async t => {
  const ui = await mount(t, (_, index) => index === 1 ? reply('', 'plain', []) : Response.json({ ok: false, error: 'offline' }))
  await ui.run('effort', 'high')
  assert.match(ui.text(), /不支持/)
  await ui.run('budget')
  assert.match(ui.text(), /offline/)
  assert.ok(ui.requests.every(request => request.method === 'GET'))
})
