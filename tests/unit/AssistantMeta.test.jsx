import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import { AssistantMeta } from '../../src/pages/ChatSplit/chatMessages/messageRow/MetaActions.jsx'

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
