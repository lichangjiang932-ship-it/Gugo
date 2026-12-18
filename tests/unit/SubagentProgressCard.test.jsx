import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { JSDOM } from 'jsdom'

import SubagentCard from '../../src/components/SubagentCard.jsx'
import { toolCallsFromContext } from '../../src/lib/turnClient/sessionSnapshotToolTrace.js'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'

test('completed serial teams keep member lanes and output, and a completed solo retains its result', async t => {
  const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/' })
  const globals = ['window', 'document', 'HTMLElement', 'SVGElement', 'IS_REACT_ACT_ENVIRONMENT']
  const before = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('app'))
  t.after(async () => {
    await act(async () => root.unmount())
    window.close()
    for (const name of globals) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name])
      else delete globalThis[name]
    }
  })

  const runs = ['planning output', 'impl output', 'review output'].map((result, index) => ({
    status: 'completed', description: result, result, dependsOn: index ? [index] : [],
  }))
  const step = () => document.querySelector('[data-testid=tool-call-step]')
  const lanes = () => [...document.querySelectorAll('[data-testid=subagent-member-lane]')]
  const render = result => act(async () => {
    root.render(<SubagentCard call={{ id: 'fixture', status: 'success', arguments: {}, result }} />)
  })
  await render({ parallel: false, runs })
  assert.equal(step().dataset.executionMode, 'serial')
  assert.equal(lanes().length, 3)
  assert.match(step().querySelector('.chat-tool-label').textContent, /3\s*\/\s*3/u)
  assert.deepEqual(lanes().map(lane => lane.querySelector('pre').textContent), runs.map(run => run.result))

  await render({ parallel: true, runs })
  assert.equal(step().dataset.executionMode, 'parallel')
  assert.equal(lanes().length, 3)

  await render({ parallel: false, runs: [{ status: 'completed', result: 'solo output' }] })
  assert.equal(step().dataset.executionMode, 'solo')
  assert.equal(lanes().length, 0)
  assert.match(step().querySelector('.chat-tool-details-row').textContent, /solo output/u)
})

async function mountAgentCard(t) {
  const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/' })
  const globals = ['window', 'document', 'HTMLElement', 'SVGElement', 'IS_REACT_ACT_ENVIRONMENT']
  const before = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.setItem('lang', 'en')
  const { createRoot } = await import('react-dom/client')
  const element = document.getElementById('app')
  const root = createRoot(element)
  t.after(async () => {
    await act(async () => root.unmount())
    window.close()
    for (const name of globals) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name])
      else delete globalThis[name]
    }
  })
  return {
    element,
    render: ({ result, args = { workflow: 'delivery_cycle' }, status = 'success' }) =>
      act(async () => root.render(<I18nProvider><SubagentCard call={{
        id: 'typed-fixture',
        name: 'Agent',
        status,
        arguments: JSON.stringify(args),
        result: typeof result === 'string' ? result : JSON.stringify(result),
      }} /></I18nProvider>)),
  }
}

test('delivery-cycle card separates successful execution from typed acceptance and keeps old records unverified', async t => {
  const { element, render } = await mountAgentCard(t)
  const notice = () => element.querySelector('[data-testid=subagent-delivery-acceptance]')
  const label = () => element.querySelector('.chat-tool-label').textContent
  const batchOutcome = { total: 3, completed: 3, states: ['completed', 'completed', 'completed'] }
  const runs = batchOutcome.states.map((status, index) => ({ status, result: 'stage ' + (index + 1) }))
  const acceptance = (status, reason) => ({ version: 1, status, reason })
  const valid = acceptance('pending_review', 'verified_receipt_missing')
  await render({ result: { ok: true, runs, deliveryAcceptance: valid } })
  assert.equal(label(), 'Execution · 3/3 complete')
  assert.equal(notice()?.dataset.acceptanceStatus, 'pending_review')
  assert.match(notice().textContent, /Delivery not verified.*Independent evidence/u)
  assert.doesNotMatch(element.textContent, /3\/3 succeeded/u)

  // Compact receipts can be rendered without complete prose or arguments.
  await render({ args: {}, result: { batchOutcome, deliveryAcceptance: valid } })
  assert.equal(label(), 'Execution · 3/3 complete')
  assert.equal(notice()?.dataset.acceptanceStatus, 'pending_review')

  await render({ args: {}, result: { truncated: true, deliveryAcceptance: valid } })
  assert.equal(label(), 'Subtask execution', 'missing member breakdown must not invent a total')
  assert.equal(notice()?.dataset.acceptanceStatus, 'pending_review')

  const failures = [
    ['stage_incomplete', /A required subtask did not finish/u],
    ['side_effect_outcome_unknown', /An operation has an unknown outcome/u],
    ['cancelled', /Execution was cancelled/u],
  ]
  for (const [reason, details] of failures) {
    await render({
      status: reason === 'cancelled' ? 'cancelled' : 'error',
      result: { runs, deliveryAcceptance: acceptance('blocked', reason) },
    })
    assert.equal(notice()?.dataset.acceptanceStatus, 'blocked')
    assert.match(notice().textContent, /Delivery blocked/u)
    assert.match(notice().textContent, details)
  }
  for (const invalid of [
    undefined,
    { version: 1 },
    { ...valid, version: 2 },
    acceptance('accepted', 'verified_receipt_missing'),
    acceptance('pending_review', 'stage_incomplete'),
    acceptance('blocked', 'unknown-secret-failure'),
  ]) {
    await render({ result: { ok: true, runs, deliveryAcceptance: invalid } })
    assert.equal(notice()?.dataset.acceptanceStatus, 'unreported')
    assert.match(notice().textContent, /no usable delivery acceptance receipt/u)
    assert.doesNotMatch(notice().textContent, /unknown-secret-failure/u)
  }
  await render({ status: 'running', result: { runs, deliveryAcceptance: valid } })
  assert.equal(notice(), null, 'running transport is not a final delivery result')
  await render({ args: { workflow: 'parallel_review' }, result: { ok: true, runs, deliveryAcceptance: valid } })
  assert.equal(notice(), null, 'a receipt cannot reclassify an explicit different workflow')
  await render({ args: {}, result: { ok: true, runs } })
  assert.equal(notice(), null, 'ordinary Agent runs keep their existing status layout')
})

test('legacy broken Agent receipts never become successful or expose raw recovery data', async t => {
  const { element, render } = await mountAgentCard(t)
  const broken = '{"ok":false,"runs":[{"worktree":{"patch":"PRIVATE_PATCH\n[tool result truncated: 12000 chars total]\nPRIVATE_ID"}}]}'
  const preview = JSON.stringify({ ok: true, truncated: true, preview: 'PRIVATE_PATCH' })
  for (const content of [broken, preview]) {
    const [saved] = toolCallsFromContext({ toolTrace: [
      { role: 'assistant', tool_calls: [{ id: 'broken', function: { name: 'Agent', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'broken', content },
    ] })
    assert.equal(saved.status, 'error')
    assert.equal(saved.errorCode, 'tool_result_unavailable')
    assert.doesNotMatch(saved.result, /PRIVATE_/u)
    await render({ args: {}, result: content })
    assert.doesNotMatch(element.textContent, /PRIVATE_|tool result truncated/u)
  }
})

test('typed worktree handoff describes retention and base without leaking private refs, paths, or raw receipts', async t => {
  const { element, render } = await mountAgentCard(t)
  const notice = () => element.querySelector('[data-testid=subagent-worktree-handoff]')
  const makeWorktree = (status, changes = {}) => ({
    isolated: true,
    repoRoot: 'C:\\private-repository',
    delivery: {
      status, applied: false, patchPath: 'C:\\private-patch', ref: 'refs/private-handoff/hidden', ...changes,
    },
    base: { kind: 'committed_head', parentDirty: true, commit: 'hidden-full-base-commit' },
    patch: 'private-raw-patch',
  })
  const labels = {
    retained_patch: /retained as a patch/u, retained_worktree: /retained for review/u,
    no_changes: /No isolated changes to hand off/u, unavailable: /could not be confirmed/u,
  }
  for (const [status, label] of Object.entries(labels)) {
    await render({ args: {}, result: { runs: [{ status: 'completed', worktree: makeWorktree(status) }] } })
    assert.equal(notice()?.dataset.handoffStatus, status)
    assert.match(notice().textContent, label)
    assert.match(notice().textContent, /Not applied to the main workspace/u)
    assert.match(notice().textContent, /without uncommitted parent changes/u)
    assert.doesNotMatch(element.textContent, /private-repository|private-patch|private-handoff|private-raw-patch|hidden-full-base-commit/u)
    assert.equal(notice().querySelector('button,a'), null)
  }
  for (const worktree of [makeWorktree('invented-status'), makeWorktree('retained_patch', { applied: true })]) {
    await render({ args: {}, result: { runs: [{ status: 'completed', worktree }] } })
    assert.equal(notice(), null)
    assert.doesNotMatch(element.textContent, /private-raw-patch|invented-status/u)
  }
})
