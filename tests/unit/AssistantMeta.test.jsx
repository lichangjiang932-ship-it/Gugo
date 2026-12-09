import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import { createTurnEvent } from '../../shared/turnEvents.js'
import { I18nProvider, useT } from '../../src/i18n/I18nProvider.jsx'
import { normalizeServerSessionSnapshot } from '../../src/lib/turnClient/sessionSnapshot.js'
import { dispatchTurnEvent } from '../../src/lib/turnClient/turnEventDispatch.js'
import { AssistantMeta } from '../../src/pages/ChatSplit/chatMessages/messageRow/MetaActions.jsx'
import { reduceMessageState } from '../../src/store/reducers/messageReducer.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

const t = (key, params = {}) => {
  if (key === 'chatMessages.model') return `模型：${params.name}`
  if (key === 'chatMessages.latency') return `${params.value}ms`
  if (key === 'chatMessages.inputTokensCompact') return `上下文 ${params.value} tok`
  if (key === 'chatMessages.cacheHitCompact') return `缓存 ${params.percent}%`
  return key
}

test('AssistantMeta renders compact context tokens and measured cache hit rate when reported', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => root.render(
      <AssistantMeta
        isCurrentStreamingMessage={false}
        lang="zh"
        msg={{
          id: 'm1',
          role: 'assistant',
          content: 'done',
          timestamp: Date.now(),
          meta: {
            type: 'model_reply',
            modelName: 'deepseek-flash',
            latency: 1420,
            modelUsage: {
              promptTokens: 60358,
              cacheHitTokens: 59150,
            },
          },
        }}
        t={t}
      />,
    ))
    assert.equal(document.querySelector('[data-testid="assistant-message-tokens"]')?.textContent, '上下文 60.4k tok')
    assert.equal(document.querySelector('[data-testid="assistant-message-cache-hit"]')?.textContent, '缓存 98%')

    await act(async () => root.render(
      <AssistantMeta
        isCurrentStreamingMessage={false}
        lang="zh"
        msg={{
          id: 'm2',
          role: 'assistant',
          content: 'done',
          timestamp: Date.now(),
          meta: {
            type: 'model_reply',
            modelName: 'mimo-v2.6-flash',
            latency: 900,
            modelContextUsage: {
              inputTokens: 12500,
            },
          },
        }}
        t={t}
      />,
    ))
    assert.equal(document.querySelector('[data-testid="assistant-message-tokens"]')?.textContent, '上下文 12.5k tok')
    assert.equal(document.querySelector('[data-testid="assistant-message-cache-hit"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

function LocalizedAssistantMeta({ msg }) {
  const { lang, t } = useT()
  return <AssistantMeta isCurrentStreamingMessage={msg.meta.streaming} lang={lang} msg={msg} t={t} />
}

function mountTurnMeta(context, lang) {
  const dom = setupDom()
  dom.window.localStorage.setItem('lang', lang)
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  return {
    render: (msg) => act(async () => root.render(<I18nProvider><LocalizedAssistantMeta msg={msg} /></I18nProvider>)),
    read: () => document.querySelector('[data-testid="assistant-turn-usage"]')?.textContent ?? null,
  }
}

test('AssistantMeta shows the same turn totals after stream completion and snapshot reload', async (context) => {
  const view = mountTurnMeta(context, 'zh')
  const timestamp = 10_000
  const message = { id: 'm', role: 'assistant', content: 'done', timestamp,
    meta: { streaming: true, type: 'model_reply', latency: 9999 } }
  const usage = { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
  const turnModelUsage = { promptTokens: 12_000, completionTokens: 400, totalTokens: 12_400 }
  let state = { activeSessionId: 's', sessions: [{ id: 's', messages: [message] }] }
  const emit = (type, sequence, createdAt, payload = {}) => dispatchTurnEvent(createTurnEvent({
    id: `event-${sequence}`, sessionId: 's', turnId: 't', type, sequence, createdAt, payload,
  }), {
    messageTarget: { sessionId: 's', messageId: 'm' },
    dispatch(action) { state = reduceMessageState(state, action) || state },
  })

  await emit('turn.started', 1, timestamp)
  await view.render(state.sessions[0].messages[0])
  assert.equal(view.read(), null)
  await emit('turn.completed', 2, timestamp + 8_200, { text: 'done', usage, turnModelUsage })
  await view.render(state.sessions[0].messages[0])
  assert.equal(view.read(), '本轮已记录 12.4k token · 用时（含等待）8.2 秒')
  assert.doesNotMatch(document.querySelector('[data-testid="assistant-message-meta"]').textContent, /9999 ms/)

  const snapshot = normalizeServerSessionSnapshot({ complete: true, messages: [{
    id: 'm', role: 'assistant', content: 'done', createdAt: timestamp + 8_200,
    modelContext: { turnId: 't', turnStartedAt: timestamp, turnCompletedAt: timestamp + 8_200, usage, turnModelUsage },
  }] })
  await view.render(snapshot.messages[0])
  assert.equal(view.read(), '本轮已记录 12.4k token · 用时（含等待）8.2 秒')
})

test('AssistantMeta renders only available turn measurements and hides unfinished values', async (context) => {
  const view = mountTurnMeta(context, 'en')
  const message = { id: 'm', role: 'assistant', content: 'done', timestamp: 10_000 }
  const usage = { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
  const turnModelUsage = { promptTokens: 200, completionTokens: 56 }
  const render = (meta) => view.render({ ...message, meta })

  await render({ modelUsage: usage, modelContextUsage: { inputTokens: 999 }, latency: 15 })
  assert.equal(view.read(), null, 'last-request and context metrics are not turn measurements')
  await render({ turnModelUsage: { promptTokens: 200 }, turnStartedAt: 2000, turnCompletedAt: 6000 })
  assert.equal(view.read(), 'Elapsed (including waits): 4s')
  await render({ turnModelUsage, turnStartedAt: 6000, turnCompletedAt: 2000 })
  assert.equal(view.read(), 'Recorded this turn: 256 tokens')
  await render({ streaming: true, turnModelUsage, turnStartedAt: 2000, turnCompletedAt: 6000 })
  assert.equal(view.read(), null)
  await render({ paused: true, turnModelUsage, turnStartedAt: 2000, turnCompletedAt: 6000 })
  assert.equal(view.read(), null)
})
