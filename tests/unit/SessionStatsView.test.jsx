import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider, useT } from '../../src/i18n/I18nProvider.jsx'
import SessionStatsView from '../../src/pages/ChatSplit/SessionStatsView.jsx'

function LocalizedStats(props) {
  const { t } = useT()
  return <SessionStatsView {...props} t={t} />
}

function mountStats(context, lang, fetch = async () => { throw new Error('Unexpected fetch') }) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  dom.window.localStorage.setItem('lang', lang)
  const restore = Object.fromEntries(['window', 'document', 'HTMLElement', 'SVGElement', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']
    .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true, fetch })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, value] of Object.entries(restore)) {
      if (value) Object.defineProperty(globalThis, key, value)
      else delete globalThis[key]
    }
  })
  return {
    render: (props) => act(async () => root.render(<I18nProvider><LocalizedStats {...props} /></I18nProvider>)),
    findSection: (title) => [...document.querySelectorAll('section')].find((node) => node.querySelector('h3')?.textContent === title),
    click: (selector) => act(async () => document.querySelector(selector).click()),
  }
}

function metric(region, label) {
  return [...region.querySelectorAll('dt')].find((item) => item.textContent === label)?.nextElementSibling?.textContent
}

const sampleContext = {
  version: 1, stage: 'completed', requestId: 'request', physicalAttempt: 1,
  modelName: 'observed-model', providerId: 'observed-provider', configuredModelName: null, configuredProviderId: null,
  configRevision: null, contextWindow: 1000, inputEstimatedTokens: 375, inputTokens: 500, retainedEstimatedTokens: 600,
}

const zeroToolWire = {
  version: 1, stage: 'wire', comparisonScope: 'same_owner_endpoint_model_config', prefixKind: 'leading_instructions',
  available: true, truncated: false, bodyBytes: 1200, ownerScopeFingerprint: null, endpointFingerprint: null,
  modelFingerprint: null, configFingerprint: null, bodyFingerprint: null, prefixFingerprint: null, toolsFingerprint: null,
  identityComparable: false, prefixBlocks: 1, messageCount: 2, toolCount: 0,
}

const assistant = (meta, id = 'message') => ({ id, role: 'assistant', meta })

function json(value) {
  return { ok: true, json: async () => value }
}

test('statistics show observed request input separately from partial recorded session totals', async (context) => {
  const view = mountStats(context, 'zh')
  await view.render({ messages: [
    assistant({ modelContextUsage: sampleContext, modelUsage: { promptTokens: 500, completionTokens: 88 },
      turnModelUsage: { promptTokens: 700, cacheHitTokens: 0 },
      turnStartedAt: 1000, turnCompletedAt: 1200, modelTiming: { version: 1, startedAt: 1100, firstPublicAt: 1100 },
      toolCalls: [{ name: 'read_file', status: 'error' }] }),
    assistant({}, 'later'),
  ] })

  const latest = view.findSection('最近记录的请求上下文')
  assert.match(latest.textContent, /observed-model/)
  assert.equal(metric(latest, '已报告输入'), '500')
  assert.equal(metric(latest, '宿主估算输入'), '375')
  assert.equal(metric(latest, '输入占记录窗口'), '50%')
  assert.doesNotMatch(latest.textContent, /600|700/)
  assert.equal(latest.querySelector('.lc-stacked > div').style.width, '50%', 'request meter shows occupancy without inferred components')
  const usage = view.findSection('会话已报告用量')
  assert.equal(metric(usage, '输入 Token'), '700')
  assert.equal(metric(usage, '输出 Token'), '未记录')
  assert.equal(metric(usage, '缓存读取 Token'), '0')
  assert.match(usage.textContent, /1\s*\/\s*2/)
  assert.ok(usage.querySelector('.lc-donut svg'), 'Token Stats renders dsh-context SVG donut')
  const timing = view.findSection('会话计时')
  assert.equal(metric(timing, '累计记录用时'), '200 毫秒')
  assert.equal(metric(timing, '平均首段回复'), '0 毫秒')
  assert.ok(timing.querySelector('.lc-donut svg'), 'Timing Stats renders dsh-context SVG donut')
  const contextStats = view.findSection('上下文统计')
  assert.ok(contextStats, 'Context Stats card is rendered')
  const toolChips = contextStats.querySelector('[data-testid="dsh-tool-chips"]')
  assert.match(toolChips.textContent, /read_file/)
  assert.match(toolChips.textContent, /1/)
  assert.ok(document.querySelector('[data-testid="dsh-timeline-chart"]'), 'Context Timeline chart is rendered')
  assert.ok(document.querySelector('[data-testid="dsh-turn-inspector"]'), 'Turn Inspector is rendered')
})

test('pure chat shows zero wire tool definitions without candidate tool shares and keeps request evidence stable', async (context) => {
  const view = mountStats(context, 'en')
  const request = assistant({ modelContextUsage: sampleContext, modelWireDiagnostics: zeroToolWire,
    modelRequestId: 'request', modelPhysicalAttempt: 1, turnModelUsage: { promptTokens: 700, completionTokens: 55, costUsd: 0.02 } })
  const candidates = { systemTokens: 1, toolSpecTokens: 100_000 }
  await view.render({ messages: [request], contextUsage: candidates })
  const latest = view.findSection('Latest recorded request context')
  assert.match(latest.textContent, /2 messages and 0 tool definitions/)
  assert.match(latest.textContent, /Token breakdown was not recorded/)
  assert.equal(latest.querySelector('.lc-legend'), null)
  assert.doesNotMatch(latest.textContent, /Tool Schemas|99\./)
  const observed = latest.textContent
  await view.render({ messages: [request, { role: 'user', content: 'later message'.repeat(1000) }],
    contextUsage: { toolSpecTokens: 1 }, selectedModel: 'selected-later' })
  assert.equal(latest.textContent, observed)

  const stats = view.findSection('Context Stats')
  assert.match(stats.textContent, /Current Agent usageNot recorded/)
  assert.doesNotMatch(stats.textContent, /755|0\.02/)
  const usage = view.findSection('Reported session usage')
  assert.equal(metric(usage, 'Host-estimated cost'), (0.02).toLocaleString(undefined, { style: 'currency', currency: 'USD' }))
})

test('timeline does not replace missing reported input with a host estimate or output tokens', async (context) => {
  const view = mountStats(context, 'en')
  const estimated = { ...sampleContext, requestId: 'estimated', stage: 'prepared', inputTokens: null, inputEstimatedTokens: 901 }
  await view.render({ messages: [
    assistant({ turnModelUsage: { promptTokens: 700 } }, 'reported'),
    assistant({ modelUsage: { promptTokens: 0, completionTokens: 33 } }, 'legacy'),
    assistant({ modelContextUsage: estimated }, 'estimated'),
  ] })
  const latest = view.findSection('Latest recorded request context')
  assert.equal(metric(latest, 'Reported input'), 'Not recorded')
  assert.equal(metric(latest, 'Host-estimated input'), '901')
  assert.match(latest.textContent, /Request message and tool definition counts were not recorded/)
  const usage = view.findSection('Reported session usage')
  assert.equal(metric(usage, 'Input tokens'), '700')
  assert.match(usage.textContent, /1 turn totals, 1 last-request-only records/)
  assert.doesNotMatch(usage.textContent, /901/)
  const turns = view.findSection('Turn records')
  assert.match(turns.querySelector('.lc-turn-inspector').textContent, /Input tokens Not recorded/)
  assert.match(turns.querySelector('.lc-bar:nth-of-type(2)').getAttribute('aria-label'), /#2 0/)
  assert.match(turns.querySelector('.lc-bar:nth-of-type(3)').getAttribute('aria-label'), /#3 Not recorded/)
  const delta = [...turns.querySelectorAll('button')].find((button) => button.textContent === 'Input change')
  await act(async () => delta.click())
  assert.equal(turns.querySelector('[data-testid="dsh-timeline-chart"]'), null, 'neither a scope change nor a gap creates a delta')
})

test('signed token deltas use both sides of zero and a lone timed turn has a visible point', async context => {
  const view = mountStats(context, 'zh')
  await view.render({ messages: [
    assistant({ turnModelUsage: { promptTokens: 120 }, latency: 3200 }, 'first'),
    assistant({ turnModelUsage: { promptTokens: 80 } }, 'later'),
    assistant({ turnModelUsage: { promptTokens: 100 } }, 'last'),
  ] })
  assert.ok(document.querySelector('.lc-duration circle'))
  await view.click('.lc-gran button:nth-child(2)')
  const bars = document.querySelectorAll('.lc-bar-stack')
  assert.equal(bars[0].style.top, '50%')
  assert.equal(bars[1].style.bottom, '50%')
  assert.equal(document.querySelector('.lc-axis-mid').textContent, '0')
})

test('explicit server approval denials are not shown as generic execution failures', async (context) => {
  const view = mountStats(context, 'zh')
  const turn = (id, meta) => assistant(meta, id)
  await view.render({ messages: [
    turn('waiting', { pendingToolApprovals: [{ toolCallId: 'tool' }], toolCalls: [{ name: 'write_file', status: 'pending_approval' }] }),
    turn('failed', { failed: true, serverFailure: { code: 'TURN_FAILED' }, toolCalls: [{ name: 'write_file', status: 'error', errorCode: 'approval_denied' }] }),
    turn('code', { failed: true, serverFailure: { code: ' APPROVAL_DENIED ' } }),
    turn('reason', { failed: true, serverFailure: { incompleteReason: 'approval_denied', code: 'TURN_INCOMPLETE' }, toolCalls: [
      { name: 'write_file', status: 'error', errorCode: 'approval_denied' },
      { name: 'read_file', status: 'error', errorCode: 'read_failed' },
    ] }),
  ] })
  const turns = view.findSection('逐轮记录')
  const [reason, code, failure, waiting] = [...turns.querySelectorAll('ol > li')]
  for (const row of [reason, code, turns.querySelector('.lc-turn-inspector')]) {
    assert.match(row.textContent, /审批已拒绝/)
    assert.doesNotMatch(row.textContent, /本轮失败/)
  }
  assert.match(failure.textContent, /本轮失败/)
  assert.doesNotMatch(failure.textContent, /审批已拒绝/)
  assert.doesNotMatch(waiting.textContent, /审批已拒绝|本轮失败/)
  const activity = view.findSection('上下文统计')
  assert.match(activity.textContent, /4 次调用 · 2 次失败/, 'only the matching denied call is excluded from tool failures')
})

test('older requests without a validated context projection show an empty context and bounded turn history', async (context) => {
  const view = mountStats(context, 'en')
  const messages = Array.from({ length: 14 }, (_, i) => assistant(i === 0
    ? { modelContextUsage: { inputTokens: 25_000 }, modelUsage: { promptTokens: 14, completionTokens: 0 } }
    : {}, `message-${i}`))
  await view.render({ messages })
  assert.match(view.findSection('Latest recorded request context').textContent, /No request context was recorded/)
  assert.equal(metric(view.findSection('Reported session usage'), 'Output tokens'), '0')
  const turns = view.findSection('Turn records')
  const turnNumbers = () => [...turns.querySelectorAll('ol > li')].map((row) => row.querySelector('span').textContent)
  assert.equal(turnNumbers()[0], '#14')
  assert.equal(turnNumbers().length, 10)
  assert.ok(!turnNumbers().includes('#1'))
  assert.doesNotMatch(turns.textContent, /Last request only/)
  await act(async () => [...turns.querySelectorAll('button')].find((button) => button.textContent.includes('Show more')).click())
  assert.equal(turnNumbers().at(-1), '#1')
  assert.match(turns.textContent, /Last request only/)
})

test('file list and diff never surface across owner or session switches and undo still requires confirmation', async (context) => {
  const requests = []
  const view = mountStats(context, 'en', (url, options) => new Promise((resolve) => requests.push({ url, options, resolve })))
  const render = (recoveryOwnerScope, sessionId) => view.render({ recoveryOwnerScope, sessionId, messages: [assistant({})] })
  const resolve = (index, payload) => act(async () => requests[index].resolve(json(payload)))
  const list = (file, id) => ({ snapshots: [{ id, filePath: `/fixture/${file}` }] })
  const rowSelector = '[data-testid="stats-snapshot-row"]'
  const diffButton = '[data-testid="stats-snapshot-toggle-diff"]'

  await render('fixture-owner-a', 'shared')
  assert.equal(requests[0].url, '/api/snapshots?sessionId=shared')
  await resolve(0, list('owner-a.txt', 'same-id'))
  assert.match(document.querySelector(rowSelector).textContent, /owner-a.txt/)
  await view.click(diffButton)
  assert.equal(requests[1].url, '/api/snapshots/diff?id=same-id')

  await render('fixture-owner-b', 'shared')
  assert.ok(!document.querySelector(rowSelector), 'old file disappears before the new request resolves')
  assert.equal(requests[2].url, '/api/snapshots?sessionId=shared')
  await render('fixture-owner-b', 'next')
  assert.equal(requests[3].url, '/api/snapshots?sessionId=next')
  await resolve(3, list('current.txt', 'same-id'))
  await resolve(2, list('late-file.txt', 'late-id'))
  await resolve(1, { diff: { lines: [{ type: 'add', text: 'stale diff' }] } })
  assert.match(document.querySelector(rowSelector).textContent, /current.txt/)
  assert.doesNotMatch(document.body.textContent, /owner-a|late-file|stale diff/)
  assert.equal(document.querySelector('[data-testid="stats-snapshot-diff"]'), null)

  await view.click(diffButton)
  await resolve(4, { diff: { additions: 1, deletions: 0, lines: [{ type: 'add', text: 'current diff' }] } })
  assert.match(document.querySelector(rowSelector).textContent, /current diff/)
  await view.click('[data-testid="stats-snapshot-undo"]')
  assert.equal(requests.length, 5)
  await view.click('[data-testid="stats-snapshot-undo-confirm"]')
  assert.equal(requests[5].url, '/api/snapshots/restore')
  assert.deepEqual(JSON.parse(requests[5].options.body), { id: 'same-id' })
  await resolve(5, { action: 'restored' })
  assert.match(document.querySelector(rowSelector).textContent, /File restored/)
})
