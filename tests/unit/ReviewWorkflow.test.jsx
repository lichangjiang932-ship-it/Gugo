import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import DiffReviewPanel from '../../src/pages/ChatSplit/rightWorkbench/diffReview/DiffReviewPanel.jsx'
import WorkbenchFiles from '../../src/pages/ChatSplit/rightWorkbench/WorkbenchFiles.jsx'
import SubagentCard from '../../src/components/SubagentCard.jsx'
import { publishSessionChanges, resetSessionChangesForTests } from '../../src/lib/sessionChangesFeed.js'
import { translateKey } from '../../src/i18n/translations.js'

const t = (key, vars = {}) => translateKey(key, 'en').replace(/\{(\w+)\}/gu, (_, key) => vars[key])
const byId = name => document.querySelector(`[data-testid="${name}"]`)
const click = name => act(async () => byId(name).click())
function publish(value = 'new') {
  publishSessionChanges({ files: [{ path:'a.js' }, { path:'b.js' }], diffs: {
    'a.js': '@@ -1 +1 @@\n-old\n+' + value + '\n@@ -20 +20 @@\n-before\n+after\n',
    'b.js': '@@ -3 +3 @@\n-previous\n+next\n',
  } })
}
async function setup(ctx) {
  const dom = new JSDOM('<div id="app"></div>', { url:'http://localhost/' })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement, IS_REACT_ACT_ENVIRONMENT:true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('app'))
  ctx.after(async () => { await act(async () => root.unmount()); resetSessionChangesForTests(); window.close() })
  return async view => {
    await act(async () => root.render(view))
    await settle()
  }
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
async function type(input, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles:true }))
  })
}

test('jump by change group, mark reviewed, and invalidate same-count edits without clearing other files', async ctx => {
  const render = await setup(ctx)
  publish()
  await render(<DiffReviewPanel initialTargetMode="session" t={t} />)
  await click('diff-next-change')
  assert.match(document.querySelector('[aria-current=location]').textContent, /new/u)
  await click('diff-next-change')
  assert.match(document.querySelector('[aria-current=location]').textContent, /after/u)
  await click('review-toggle')
  await click('review-next-file')
  await click('review-toggle')
  assert.match(byId('review-navigator').textContent, /Reviewed 2\/2/u)
  await act(async () => publish('replacement'))
  assert.match(byId('review-navigator').textContent, /Reviewed 1\/2/u)
  await click('review-next-file')
  assert.equal(byId('review-toggle').getAttribute('aria-pressed'), 'false')
})

test('new revisions and rejected sends cannot discard or silently retarget a line comment', async ctx => {
  const render = await setup(ctx)
  const sent = []
  publish()
  await render(<DiffReviewPanel initialTargetMode="session" t={t} onSendMessage={text => { sent.push(text); return sent.length > 1 }} />)
  await click('diff-comment-add')
  await settle()
  await type(byId('diff-comment-input'), 'verify totals')
  await act(async () => publish('replacement'))
  assert.ok(byId('diff-new-changes'))
  assert.equal(byId('review-next-file').disabled, true)
  assert.doesNotMatch(byId('diff-rows').textContent, /replacement/u)
  await click('diff-comment-save')
  await click('diff-send-feedback')
  assert.match(byId('diff-inline-comment').textContent, /verify totals/u)
  await click('diff-send-feedback')
  await settle()
  assert.match(sent[0], /a.js:1.*verify totals/u)
  assert.equal(byId('diff-inline-comment'), null)
  assert.match(byId('diff-rows').textContent, /replacement/u)
  await click('diff-team-review')
  assert.match(sent.at(-1), /parallel_review/u)
})

test('file filters intersect with search, and synthesis states show dependency provenance', async ctx => {
  const render = await setup(ctx)
  const artifacts = [
    {id:'1', filename:'draft.md', url:'/api/artifacts/1', verificationPending:true},
    {id:'2', filename:'final.csv', url:'/api/artifacts/2'},
    {id:'3', filename:'input.md', url:'/api/artifacts/3', userAttachment:true},
  ]
  await render(<WorkbenchFiles t={t} artifacts={artifacts} />)
  await type(document.querySelector('input[type=search]'), '.md')
  assert.equal(document.querySelectorAll('[data-testid=workbench-file-row]').length, 2)
  await click('workbench-filter-pending')
  assert.equal(document.querySelectorAll('[data-testid=workbench-file-row]').length, 1)
  assert.match(byId('workbench-file-row').textContent, /draft/u)
  await render(<SubagentCard call={{status:'error', result:{runs:[{ok:true},{ok:false},
    {status:'skipped',synthesis:true,dependsOn:[1,2],blockedBy:[2]}]}}} />)
  assert.match(byId('team-links').textContent, /#2/u)
  assert.doesNotMatch(byId('team-links').textContent, /#1/u)
})
