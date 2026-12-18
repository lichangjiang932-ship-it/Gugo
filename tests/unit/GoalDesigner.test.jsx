import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import GoalDesigner from '../../src/pages/ChatSplit/goals/GoalDesigner.jsx'
import SlashInlinePanelHost from '../../src/pages/ChatSplit/SlashInlinePanelHost.jsx'

async function setup(context) {
  const dom = new JSDOM('<div id="mount"></div>', { url: 'http://localhost/chat' })
  const { window } = dom
  Object.assign(globalThis, {
    document: window.document, window, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('#mount'))
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) })
    return new Response(JSON.stringify({ ok: true, plan: { id: 'created' } }))
  }
  context.after(async () => {
    await act(async () => root.unmount())
    window.close()
    globalThis.fetch = original
  })
  return { render: view => act(async () => root.render(view)), calls }
}

const byId = id => document.querySelector(`[data-testid="${id}"]`)
const click = button => act(async () => button.click())
const editor = plan => <GoalDesigner sessionId="demo" plan={plan} />
const rows = () => [...document.querySelectorAll('[data-testid=goal-draft-step]')]
const draft = {
  id: 'proposal', objective: 'Publish project', status: 'approved', version: 3, revision: 1,
  steps: [
    { title: 'Optional research' },
    { title: 'Edit files', acceptance: [{ kind: 'file', path: 'README.md' }] },
    { title: 'Verify project', dependsOn: [2] },
  ],
}

test('a rewrite renumbers by stable identities and preserves typed acceptance and approval requirements', async context => {
  const { render, calls } = await setup(context)
  await render(editor(draft))
  await click(byId('goal-designer-open'))
  assert.equal(rows()[1].querySelector('button').disabled, true)
  await click(rows()[0].querySelector('button'))
  assert.equal(rows().length, 2)
  assert.match(rows()[1].querySelector('summary').textContent, /#1/u)
  assert.deepEqual([...byId('goal-stages').children].map(node => node.textContent), ['#1', '#2'])
  assert.equal(calls.length, 0)
  await click(byId('goal-submit'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/goals/rewrite')
  assert.deepEqual(calls[0].body, {
    planId: draft.id, expectedVersion: 3, objective: draft.objective, requireApproval: true,
    steps: [{ ...draft.steps[1], dependsOn: [] }, { title: 'Verify project', acceptance: [], dependsOn: [1] }],
  })
  assert.equal(byId('goal-designer'), null)
})

test('cycles prevent submission, corrections restore the map, and stale revisions cannot overwrite the new plan', async context => {
  const { render, calls } = await setup(context)
  await render(editor(draft))
  await click(byId('goal-designer-open'))
  const check = rows()[1].querySelectorAll('input[type=checkbox]')[1]
  await click(check)
  assert.ok(document.querySelector('[role=alert]'))
  assert.equal(byId('goal-stages'), null)
  assert.equal(byId('goal-submit').disabled, true)
  await click(check)
  assert.ok(byId('goal-stages'))
  assert.equal(byId('goal-submit').disabled, false)
  await render(editor({ ...draft, version: 4 }))
  assert.equal(byId('goal-submit').disabled, true)
  assert.equal(calls.length, 0)
})

test('approval and dependency guards govern slash step actions and the next-step cue', async context => {
  const { render } = await setup(context)
  const plan = { ...draft, steps: [
    { id: 's1', ordinal: 0, title: 'Wait for sample', status: 'blocked', blockedReason: 'Missing draft' },
    { id: 's2', ordinal: 1, title: 'Review sample', status: 'pending', dependsOn: [1] },
    { id: 's3', ordinal: 2, title: 'Prepare layout', status: 'pending' },
  ] }
  globalThis.fetch = async url => new Response(JSON.stringify(url.includes('/list') ? { plans: [plan] } : { plan }))
  await render(<SlashInlinePanelHost panel="goals" todos={[]} sessionId="approved" />)
  assert.match(byId('goal-next-step').textContent, /Prepare layout/)
  assert.match(byId('slash-goals-step-0').textContent, /Missing draft/)
  assert.match(byId('slash-goals-step-1').textContent, /#1/)
  const actions = number => byId('slash-goals-step-' + number).querySelectorAll('button').length
  assert.equal(actions(1), 2)
  assert.equal(actions(2), 3)
  plan.status = 'awaiting_approval'
  await render(<SlashInlinePanelHost panel="goals" todos={[]} sessionId="awaiting" />)
  assert.equal(byId('goal-next-step'), null)
  assert.equal(actions(1), 0)
  assert.equal(actions(2), 0)
})
