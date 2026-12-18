import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import MessageRow from '../../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import { translateKey } from '../../src/i18n/translations.js'

test('assistant acceptance checks expand on success and failure and disappear for legacy messages', async context => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const report = ['passed', 'failed', 'pending', 'skipped'].map(status => ({
    id: status, description: `Check ${status}`, check_type: 'test', status,
  }))
  async function render(id, meta, lang) {
    const msg = { id, role: 'assistant', content: 'Result', meta }
    await act(async () => root.render(<MessageRow key={id} msg={msg} rowKey={id}
      generatingMessageId="" lang={lang} t={key => translateKey(key, lang)} />))
  }
  await render('done', { acceptanceReport: report.slice(0, 1) }, 'en')
  assert.match(document.body.textContent, /Acceptance checks passed 1\/1/)
  await render('failed', { failed: true, acceptanceReport: report }, 'zh')
  const summary = [...document.querySelectorAll('summary')].find(node => node.textContent.includes('验收通过 1/4'))
  const details = summary.closest('details')
  assert.equal(details.open, false)
  summary.click()
  assert.equal(details.open, true)
  assert.deepEqual([...details.querySelectorAll('li')].map(row => row.textContent),
    ['通过Check passed', '未通过Check failed', '待验收Check pending', '已跳过Check skipped'])
  await render('legacy', {}, 'zh')
  assert.doesNotMatch(document.body.textContent, /验收通过/)
})

function addChatStyles(dom) {
  const style = dom.window.document.createElement('style')
  style.textContent = readFileSync(new URL('../../src/index.css', import.meta.url), 'utf8')
    .replace(/^@import .*;$/gm, '')
  dom.window.document.head.append(style)
}
const summary = '任务尚未完全通过验证。已完成的本地修改会保留；请检查后继续。'
test('reasoning stops distinguish stale runtime, short-step exhaustion and loop detection without replay', async context => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const calls = []
  context.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    return Response.json({ ok: true, kernelRevision: 'old', capabilities: { localHtmlPreviewSession: 1 } })
  })
  const msg = { id: 'stalled', role: 'assistant', content: '', meta: {
    failed: true, serverTurnId: 'stalled', serverFailure: { code: 'REASONING_RUNAWAY', incompleteReason: 'reasoning_runaway',
      missingRequirements: ['bounded_model_response', 'reasoning_step_budget', 'reasoning_recovery_spent'] },
  } }
  await act(async () => root.render(<MessageRow msg={msg} rowKey={msg.id} generatingMessageId="" lang="zh" t={key => translateKey(key, 'zh')} />))
  assert.match(document.body.textContent, /重启.*后端/u)
  assert.match(document.body.textContent, /单步/u)
  assert.match(document.body.textContent, /已用完/u)
  assert.doesNotMatch(document.body.textContent, /重复分析|出现重复/u)
  assert.equal(document.body.textContent.split('单步推理').length,2)
  assert.deepEqual(calls, ['/api/health'])
})

test('completion failure shows one red summary, keeps each file once, and retains structured diagnostics', async context => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  addChatStyles(dom)
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')), opened = []
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const msg = { id: 'turn:assistant', role: 'assistant', content: '任务尚未完全通过验证。已完成的本地修改会保留；请重试以继续验证。', meta: {
    failed: true, serverTurnId: 'turn', serverFailure: { code: 'TURN_INCOMPLETE', incompleteReason: 'post_mutation_verification_missing', missingRequirements: ['mutation_readback','diff_or_project_check'] },
    verifiedLocalFiles: [{ id: 'ppt', path: 'D:/fixture/讲解.pptx', filename: '讲解.pptx', size: 300 }, { id: 'script', path: 'D:/fixture/make.py', filename: 'make.py', size: 100 }],
  } }
  const original = JSON.stringify(msg)
  const t = key => key === 'chatMessages.replyPartiallyCompleted' ? summary : key
  await act(async () => root.render(<MessageRow msg={msg} rowKey={msg.id} generatingMessageId="" lang="zh" t={t} onOpenArtifact={file => opened.push(file)} />))
  const notice = document.querySelector('[data-testid=incomplete-task-notice]')
  assert.ok(notice?.classList.contains('text-danger'))
  assert.equal(dom.window.getComputedStyle(notice).color, 'var(--color-danger)')
  assert.equal(notice.textContent, summary)
  const details = document.querySelector('[data-testid=incomplete-task-details]')
  assert.ok(details && !details.open)
  assert.ok(details.textContent.includes('chatMessages.incompleteMissingLabel'))
  assert.equal(document.body.textContent.includes('POST_MUTATION_VERIFICATION_MISSING'), false)
  assert.equal(document.querySelector('[data-testid=incomplete-task-missing]') !== null, false)
  assert.equal(document.querySelectorAll('[data-testid=artifact-open-card]').length, 2)
  assert.equal(document.querySelectorAll('[data-testid=incomplete-verified-files]').length, 0)
  await act(async () => document.querySelector('[data-testid=artifact-open-card]').click())
  assert.equal(opened.length, 1)
  assert.equal(JSON.stringify(msg), original)
})

test('structured and legacy generic incomplete statuses are red without recoloring authored output', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  addChatStyles(dom)
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const t = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/gu, (token, name) => values[name] ?? token)
  const render = (content, meta) => act(async () => root.render(<MessageRow
    msg={{ id: 'm', role: 'assistant', content, meta }} rowKey="m" lang="zh" t={t}
  />))
  const notices = () => [...document.querySelectorAll('[data-testid="incomplete-task-notice"][role="alert"]')]
  const color = (element) => dom.window.getComputedStyle(element).color
  const failure = { failed: true, serverFailure: { code: 'TURN_INCOMPLETE' }, serverPartialText: '' }

  for (const code of ['MODEL_RATE_LIMITED', 'MODEL_UPSTREAM_ERROR', 'MODEL_BUDGET_EXCEEDED']) {
    await render('provider failure', { failed: true, serverPartialText: '保留这段流式正文', serverFailure: { code } })
    assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown')?.textContent, '保留这段流式正文', code)
  }
  await render('interrupted', { ...failure, serverPartialText: '已完成第一步', serverFailure: {
    code: 'TURN_INCOMPLETE', incompleteReason: 'iteration_limit_reached',
    taskVerification: { checks: [{ kind: 'test', status: 'failed', commandScope: 'npm test', diagnostic: 'Bad assertion' }] },
  } })
  assert.match(document.querySelector('details[data-testid=incomplete-task-details]').textContent, /npm test.*Bad assertion/u)
  assert.match(document.querySelector('[data-testid=incomplete-task-reason]').textContent, /迭代|轮|步/u)

  await render('old persisted failure', failure)
  assert.deepEqual(notices().map((notice) => notice.textContent), [translateKey('errors.turnIncomplete', 'zh')])
  assert.equal(color(notices()[0]), 'var(--color-danger)')

  await render(summary, { ...failure, serverPartialText: '已经生成部分文件。' })
  assert.deepEqual(notices().map((notice) => notice.textContent), [summary])
  const prose = document.querySelector('.chat-assistant-answer .chat-markdown')
  assert.equal(prose.textContent, '已经生成部分文件。')
  assert.notEqual(color(prose), color(notices()[0]))

  for (const legacy of [summary, translateKey('chatMessages.replyPartiallyCompleted', 'en')]) {
    await render(legacy)
    assert.deepEqual(notices().map((notice) => notice.textContent), [legacy])
    assert.equal(color(notices()[0]), 'var(--color-danger)')
    assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown'), null)
  }

  const normalText = `示例提示：${summary}`
  await render(normalText)
  assert.equal(notices().length, 0)
  assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown').textContent, normalText)
})
