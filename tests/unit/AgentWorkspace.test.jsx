import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createRef } from 'react'
import SessionResults from '../../src/pages/ChatSplit/outcomes/SessionResults.jsx'
import SubagentCard from '../../src/components/SubagentCard.jsx'
import ChatMessages from '../../src/pages/ChatSplit/ChatMessages.jsx'
import NewConversationWelcome from '../../src/pages/ChatSplit/chatMessages/NewConversationWelcome.jsx'
import ConversationFinder, { FindDialog } from '../../src/pages/ChatSplit/chatMessages/ConversationFinder.jsx'
import { findConversationMessages } from '../../src/pages/ChatSplit/chatMessages/findConversationMessages.js'
import IncompleteTaskNotice from '../../src/pages/ChatSplit/chatMessages/messageRow/IncompleteTaskNotice.jsx'
import TaskProgressTable from '../../src/pages/ChatSplit/chatMessages/messageRow/TaskProgressTable.jsx'
import { translateKey } from '../../src/i18n/translations.js'

async function setup(context) {
  const { window } = new JSDOM('<div id="mount"></div>', { url: 'http://localhost/' })
  Object.assign(globalThis, {
    window, document: window.document, HTMLElement: window.HTMLElement, SVGElement: window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
  })
  // React selects the input-event implementation when the client is imported.
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('#mount'))
  context.after(async () => {
    await act(async () => root.unmount())
    window.close()
  })
  return { render: view => act(async () => root.render(view)), get: selector => document.querySelector(selector) }
}

test('switching task families retains project context and user edits', async context => {
  const { render, get } = await setup(context)
  let draft = 'Keep this requirement.'
  const insert = update => { draft = update(draft) }
  await render(<NewConversationWelcome workspacePath="D:/project" onPromptSelect={insert} />)
  assert.ok(get('[data-starter="codeReview"]'))
  await act(async () => get('.welcome-switch button').click())
  await act(async () => get('[data-starter="research"]').click())
  const changed = draft
  assert.ok(changed.startsWith('Keep this requirement.\n\n'))
  await act(async () => get('[data-starter="research"]').click())
  assert.equal(draft, changed)
  assert.match(get('[data-testid="welcome-project"]').textContent, /project/u)
})

test('project history previews only matching work and preserves the draft when bringing the brief forward', async context => {
  const { render, get } = await setup(context)
  const handoff = { workspacePath: 'D:/Code/Alpha', agentId: 'a', id: 'last', title: 'Test build',
    todos: [{ status: 'in_progress', content: 'Check the export' }],
    messages: [{ role: 'assistant', content: 'PRIVATE_HISTORY', meta: { failed: true } }] }
  const history = { sessions: [handoff, { ...handoff, id: 'other', workspacePath: 'D:/Code/Beta' }],
    userId: 'owner', ownerScope: 'host-owner', agentId: 'a', open: () => assert.fail('unsaved draft') }
  const draft = 'My draft'
  const updates = []
  const view = data => <NewConversationWelcome draft={draft} workspacePath="d:/code/Alpha/" projectHistory={data}
    onPromptSelect={update => updates.push(update(draft))} />
  await render(view(history))
  await act(async () => get('[data-testid="project-history-open"]').click())
  assert.equal(document.querySelectorAll('[role=dialog] option').length, 1)
  const text = get('[data-testid="project-history-preview"]').textContent
  assert.match(text, /Check the export/)
  assert.doesNotMatch(text, /PRIVATE_HISTORY/)
  assert.equal(get('footer button').disabled, true)
  assert.equal(get('footer button').textContent, '打开原会话')
  assert.equal(updates.length, 0)
  await act(async () => get('[data-testid="project-history-insert"]').click())
  assert.deepEqual(updates, [draft + '\n\n' + text])
  await render(view({ ...history, sessions: [{ ...handoff, messages: [{ role: 'assistant', meta: { serverRecoveryBlocked: true } }] }] }))
  await act(async () => get('[data-testid="project-history-open"]').click())
  assert.equal(get('[data-testid="project-history-insert"]'), null)
  await render(view({ ...history, ownerScope: null }))
  assert.equal(get('[role=dialog]'), null)
})

test('planner cancellation is inert and confirmation creates only a reviewable draft', async context => {
  const { render, get } = await setup(context)
  const draft = 'Review the release notes.'
  const updates = []
  await render(<NewConversationWelcome draft={draft} onPromptSelect={fn => updates.push(fn(draft))} />)
  const open = () => act(async () => get('[data-testid="task-brief-open"]').click())
  await open()
  assert.equal(get('[name=objective]').value, draft)
  await act(async () => get('[role=dialog] header button').click())
  assert.equal(updates.length, 0)
  await open()
  await act(async () => get('[value=planOnly]').click())
  await act(async () => get('[type=submit]').click())
  assert.equal(updates.length, 1)
  assert.ok(updates[0].endsWith(translateKey('welcome.planOnlyInstruction', 'zh')))
  assert.equal(updates[0].split(draft).length, 2)
  assert.equal(get('[role=dialog]'), null)
})

test('conversation search is literal and excludes hidden tool, system and failure payloads', () => {
  const list = [
    { role: 'system', content: 'private' },
    { role: 'user', content: [{ text: '中国 [a.*]' }] },
    { role: 'assistant', content: 'private', meta: { failed: true, serverPartialText: '' } },
    { role: 'assistant', content: '[link](https://example.org/private) [A.*]', meta: { toolCalls: [{ output: 'private' }] } },
    { role: 'tool', content: 'private' },
  ]
  assert.deepEqual(findConversationMessages(list, 'private'), [])
  assert.deepEqual(findConversationMessages(list, '[a.*]').map(hit => hit.index), [3, 1])
  assert.equal(findConversationMessages(list, '[a.*]', 'user')[0].index, 1)
  assert.equal(findConversationMessages(list, '国')[0].match, '国')
  assert.equal(findConversationMessages(list, '   ').length, 0)
})

test('Ctrl+F reaches an assistant answer outside the mounted window', async context => {
  const { render, get } = await setup(context)
  const revealMessage = createRef()
  const messages = Array.from({ length: 100 }, (_, index) => ({
    id: `m${index}`, role: index % 2 ? 'assistant' : 'user', content: index === 1 ? 'Earliest reply' : `Entry ${index}`,
  }))
  let target
  window.HTMLElement.prototype.scrollIntoView = function () { target = this.dataset.chatMessageIndex }
  await render(<>
    <ConversationFinder messages={messages} onReveal={index => revealMessage.current(index)} />
    <ChatMessages messages={messages} revealMessage={revealMessage} />
  </>)
  assert.equal(get('[data-chat-message-index="1"]'), null)
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true })))
  const input = get('input[type=search]')
  assert.ok(input)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'earliest')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(get('mark')?.textContent, 'Earliest')
  await act(async () => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  assert.equal(document.activeElement, get('mark').closest('button'))
  await act(async () => document.activeElement.click())
  assert.equal(target, '1')
  assert.ok(get('[data-chat-message-index="1"]'))
  assert.equal(get('[role=dialog]'), null)
})

test('finder searches loaded rows first and reveals current indices after explicit history reads', async context => {
  const { render, get } = await setup(context)
  const requests = []
  const load = full => new Promise(resolve => requests.push({ full, resolve }))
  const jumps = []
  const show = (messages, remaining) => render(
    <FindDialog messages={messages} remaining={remaining} load={load} onClose={() => {}} onReveal={i => jumps.push(i)} />,
  )
  const button = text => [...document.querySelectorAll('button')].find(node => node.textContent === text)
  const type = async text => act(async () => {
    const input = get('input[type=search]')
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const tail = [{ id: 'recent', role: 'user', content: 'recent match' }]
  await show(tail, 80)
  assert.equal(button('查找更早消息'), undefined)
  await type('   ')
  await type('missing')
  assert.equal(requests.length, 0)
  assert.match(get('[role=dialog]').textContent, /80/)
  assert.doesNotMatch(get('[role=dialog]').textContent, /没有匹配的消息/)
  await act(async () => button('查找更早消息').click())
  assert.equal(requests[0].full, false)
  assert.ok(button('查找全部历史').disabled)
  await type('match')
  assert.equal(requests.length, 1)
  await act(async () => requests[0].resolve(true))
  const older = { id: 'old', role: 'assistant', content: 'older match' }
  await show([older, ...tail], 40)
  assert.equal(document.querySelectorAll('mark').length, 2)
  await act(async () => get('mark').closest('button').click())
  assert.deepEqual(jumps, [1])
  await act(async () => button('查找全部历史').click())
  assert.equal(requests[1].full, true)
  await act(async () => requests[1].resolve(false))
  assert.ok(get('[role=alert]'))
  await act(async () => button('查找全部历史').click())
  await act(async () => requests[2].resolve(true))
  const replacement = Array.from({ length: 31 }, (_, i) => ({
    id: 'new-' + i, role: 'user', content: 'replacement ' + i + ' match',
  }))
  await show(replacement, 0)
  assert.equal(button('查找全部历史'), undefined)
  assert.equal(document.querySelectorAll('mark').length, 30)
  await act(async () => button('显示更多结果').click())
  const hits = document.querySelectorAll('mark')
  assert.equal(hits.length, 31)
  await act(async () => hits[30].closest('button').click())
  assert.deepEqual(jumps, [1, 0])
  assert.match(get('mark').parentElement.textContent, /replacement/)
  await type('missing')
  assert.match(get('[role=dialog]').textContent, /没有匹配的消息/)
  assert.equal(requests.length, 3)
  assert.equal(translateKey('chatMessages.findAllHistory', 'en'), 'Search all history')
})

test('team review preserves member numbering and exposes blocked operations without offering replay', async context => {
  const { render, get } = await setup(context)
  const args = { tasks: ['Analyze', 'Edit', 'Review'].map(description => ({ description })) }
  const result = { runs: [{ status: 'completed' }, { status: 'needs_verification' }, { status: 'skipped' }] }
  const call = { name: 'Agent', id: 'batch', status: 'error', arguments: JSON.stringify(args), result: JSON.stringify(result) }
  await render(<SubagentCard call={call} />)
  const count = () => document.querySelectorAll('[data-testid="subagent-member-lane"]').length
  assert.equal(count(), 3)
  assert.match(get('.chat-tool-label').textContent, /1\/3/u)
  assert.ok(get('[data-member-status="needs_verification"]'))
  assert.ok(get('[data-member-status="skipped"]'))
  assert.match(get('[role=status]').textContent, /避免重复执行/u)
  await act(async () => get('[data-testid="team-attention-filter"]').click())
  assert.equal(count(), 2)
  assert.equal(get('.chat-subagent-lane-index').textContent, '#2')
  assert.equal(document.querySelectorAll('button').length, 1)
  await act(async () => get('[data-testid="team-attention-filter"]').click())
  assert.equal(count(), 3)
})

test('results dialog supports filtering, preview, copying a safe manifest, and jumping to the pending turn', async context => {
  const { render, get } = await setup(context)
  const opened = [], revealed = [], copied = []
  window.gugoDesktop = { writeClipboardText: text => copied.push(text) }
  const messages = [
    { role: 'user', id: 'u1', content: 'Build' },
    { role: 'assistant', id: 'a1', meta: {
      serverTurnId: 't1', serverArtifacts: [{ id: 'doc', filename: 'report.pdf', url: '/api/artifacts/doc/download' }],
      serverDeliveryArtifactIds: ['doc'],
    } },
    { role: 'user', id: 'u2', content: 'Update' },
    { role: 'assistant', id: 'a2', meta: {
      serverTurnId: 't2', failed: true, retainedLocalFiles: [{ id: 'r', filename: 'notes.md', path: '/project/notes.md' }],
      toolCalls: [{ name: 'edit_file', status: 'success', result: { ok: true, path: '/project/src/data.js' } }],
      serverFailure: { taskVerification: { checks: [{ status: 'failed', diagnostic: 'PRIVATE_LOG' }] } },
    } },
  ]
  await render(<SessionResults ownerScope='["host","user"]' sessionId="demo" workspacePath="/project" messages={messages}
    onOpenArtifact={ref => opened.push(ref)} onReveal={index => revealed.push(index)} />)
  const open = () => act(async () => get('[data-testid=session-results-open]').click())
  await open()
  assert.equal(document.querySelectorAll('.result-entry').length, 2)
  const input = get('input[type=search]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'NOTES')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(document.querySelectorAll('.result-entry').length, 1)
  await act(async () => get('[data-testid=results-copy]').click())
  assert.match(copied[0], /report.pdf/u)
  assert.match(copied[0], /src\/data.js/u)
  assert.doesNotMatch(copied[0], /PRIVATE_LOG|\/project|\/api|outcome\./u)
  await act(async () => get('.result-record').click())
  assert.equal(opened[0].directFile.verificationPending, true)
  assert.equal(get('[role=dialog]'), null)
  await open()
  await act(async () => get('[data-testid=results-changes]').click())
  assert.match(get('.result-entry').textContent, /src\/data.js/u)
  await act(async () => get('.result-source').click())
  await open()
  await act(async () => get('[data-testid=results-pending]').click())
  assert.deepEqual(revealed, [3, 3])
})

test('repair progress translates known strategies and does not render stale advice after a mutation', async context => {
  const { render, get } = await setup(context)
  const status = () => get('[data-testid=task-progress-row-next]').textContent
  await render(<TaskProgressTable progress={{ nextAction: 'change_hypothesis', repairStrategy: 'compare_regressions' }} />)
  assert.match(status(), /交替|alternating/u)
  await render(<TaskProgressTable progress={{ nextAction: 'rerun_check', repairStrategy: 'compare_regressions' }} />)
  assert.doesNotMatch(status(), /交替|alternating/u)
  assert.match(status(), /复测|fresh check/iu)
})

test('progress represents only observed tool counts, never the overall goal', async context => {
  const { render, get } = await setup(context)
  await render(<TaskProgressTable progress={{ phase: 'tools_scheduled', completed: 1, total: 3, openSteps: 9 }} />)
  assert.equal(get('[role=progressbar]').getAttribute('aria-valuenow'), '1')
  assert.equal(get('[role=progressbar]').getAttribute('aria-valuemax'), '3')
  for (const progress of [{ completed: 1, total: 3 }, { phase: 'tool_completed', completed: 3, total: 1 }]) {
    await render(<TaskProgressTable progress={progress} />)
    assert.equal(get('[role=progressbar]'), null)
  }
})

test('copy diagnostics is explicit and excludes raw server metadata and passed checks', async context => {
  const { render, get } = await setup(context)
  const reports = []
  window.gugoDesktop = { writeClipboardText: text => reports.push(text) }
  const serverFailure = {
    incompleteReason: 'task_verification_repair_exhausted', extra: 'INTERNAL_ONLY',
    taskVerification: { checks: [
      { kind: 'test', status: 'passed', diagnostic: 'HIDDEN_PASS' },
      { kind: 'lint', status: 'failed', diagnostic: 'Line 12', commandScope: 'npm run lint' },
    ] },
  }
  const t = (key, vars = {}) => translateKey(key, 'en').replace(/\{(\w+)\}/gu, (_, name) => vars[name])
  await render(<IncompleteTaskNotice msg={{ meta: { serverFailure } }} t={t} />)
  assert.equal(reports.length, 0)
  await act(async () => get('details button').click())
  assert.match(reports[0], /npm run lint[\s\S]*Line 12/u)
  assert.doesNotMatch(reports[0], /HIDDEN_PASS|INTERNAL_ONLY/u)
  assert.ok(reports[0].includes(translateKey('chatMessages.incompleteNextVerificationExhausted', 'en')))
})
