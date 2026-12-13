import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { renderToStaticMarkup } from 'react-dom/server'

import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import ActivityStream from '../../src/pages/ChatSplit/chatMessages/ActivityStream.jsx'
import { reduceMessageState } from '../../src/store/reducers/messageReducer.js'

function render(msg, language = 'en') {
  const previousWindow = globalThis.window
  const hadWindow = Object.hasOwn(globalThis, 'window')
  const storage = {
    getItem: (key) => key === 'lang' ? language : null,
    setItem: () => {},
  }
  globalThis.window = { localStorage: storage }
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <ActivityStream msg={msg} />
      </I18nProvider>,
    )
  } finally {
    if (hadWindow) globalThis.window = previousWindow
    else delete globalThis.window
  }
}

test('readiness shows the tool being prepared without creating a tool trace', () => {
  const markup = render({
    meta: {
      streaming: true,
      modelActivity: { kind: 'tool_call_ready', toolName: 'bash_exec' },
      toolCalls: [],
    },
  })
  assert.match(markup, /data-testid="model-activity"/)
  assert.match(markup, /Run command/)
})

test('pure reasoning keeps a compact status and never exposes raw text', () => {
  const markup = render({
    content: '',
    meta: { streaming: true, reasoning: 'secret chain of thought', modelActivity: { kind: 'reasoning', phase: 'streaming' } },
  })
  assert.match(markup, /role="status"/)
  assert.match(markup, /data-testid="live-elapsed"/)
  assert.match(markup, /&lt;1s/)
  assert.doesNotMatch(markup, />0s</)
  assert.match(markup, /thinking and drafting/)
  assert.doesNotMatch(markup, /secret chain of thought/)

  const withTiming = render({
    content: '',
    meta: {
      streaming: true,
      reasoning: 'secret chain of thought',
      modelActivity: { kind: 'reasoning', phase: 'streaming', startedAt: 1000 },
      modelTiming: { version: 1, startedAt: 1000, firstProgressAt: 1200, firstPublicAt: null },
    },
  }, 'zh')
  assert.match(withTiming, /模型正在思考并撰写回复/)
  assert.doesNotMatch(withTiming, /已收到模型进展|secret chain of thought/)
})

test('the 1:00 model activity clock is centered without changing the state row alignment', (context) => {
  context.mock.method(Date, 'now', () => 61_000)
  const markup = render({ meta: {
    streaming: true,
    modelActivity: { kind: 'model', phase: 'idle', idleMs: 2000, startedAt: 1000 },
  } })
  const dom = new JSDOM(markup)
  context.after(() => dom.window.close())
  const { document, getComputedStyle } = dom.window
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../../src/index.css', import.meta.url), 'utf8')
    .replace(/^@import .*;$/gm, '')
  document.head.append(style)
  const row = document.querySelector('[data-testid="model-activity"]')
  const clock = row.querySelector('[data-testid="live-elapsed"]')
  assert.equal(clock.textContent, '1:00')
  assert.equal(getComputedStyle(row).alignItems, 'flex-start')
  assert.equal(getComputedStyle(clock).alignSelf, 'center')
})

test('drafting a reply is distinct from receiving one, including later tool rounds', () => {
  const msg = { content: 'Earlier narration', meta: { streaming: true, reasoning: 'PRIVATE_REASONING',
    modelActivity: { kind: 'responding', phase: 'streaming' },
    modelTiming: { version: 1, startedAt: 1000, firstProgressAt: 1200, firstPublicAt: null } } }
  const waiting = render(msg)
  assert.match(waiting, /Generating a reply…/)
  assert.doesNotMatch(waiting, /Receiving model output|public output|PRIVATE_REASONING/)
  const localized = render(msg, 'zh')
  assert.match(localized, /正在生成回复…/)
  assert.doesNotMatch(localized, /公开输出|PRIVATE_REASONING/)
  const receiving = render({ ...msg, meta: { ...msg.meta, modelTiming: { ...msg.meta.modelTiming, firstPublicAt: 1600 } } })
  assert.match(receiving, /Receiving model output/)
})

test('completed reasoning keeps a compact safe summary without exposing raw text', () => {
  const markup = render({
    content: 'Final answer.',
    meta: { streaming: false, reasoning: 'private reasoning payload' },
  })
  assert.match(markup, /data-state="complete"/)
  assert.match(markup, /Thought through/)
  assert.doesNotMatch(markup, /private reasoning payload/)
  assert.doesNotMatch(markup, /data-testid="live-elapsed"/)
})

test('model heartbeat phases explain cold start and temporary stream idle', () => {
  const waiting = render({
    meta: { streaming: true, modelActivity: { kind: 'model', phase: 'waiting_first_token' } },
  })
  assert.match(waiting, /Thinking…/)
  assert.doesNotMatch(waiting, /Request sent|first model output/)

  const idle = render({
    meta: { streaming: true, modelActivity: { kind: 'model', phase: 'idle' } },
  })
  assert.match(idle, /Waiting for the model to continue/)
  assert.doesNotMatch(idle, /still running/)
})

test('semantic compaction and its degraded fallback are visible without exposing summary contents', () => {
  const compacting = render({ meta: { streaming: true, modelActivity: { kind: 'model', phase: 'compacting' } } })
  assert.match(compacting, /Compacting the conversation/)
  const fallback = render({ meta: { streaming: true, modelActivity: { kind: 'model', phase: 'compaction_fallback' } } })
  assert.match(fallback, /mechanical summary/)
  const localized = render({ meta: { streaming: true, modelActivity: { kind: 'model', phase: 'compacting' } } }, 'zh')
  assert.match(localized, /正在压缩长对话/)
})

test('running tool activity is rendered only by the durable tool timeline', () => {
  const markup = render({
    meta: {
      streaming: true,
      toolCalls: [
        { id: 'read-1', name: 'read_file', arguments: '{"path":"D:/work/a.js"}', status: 'success' },
        { id: 'bash-1', name: 'bash_exec', arguments: '{"command":"npm test"}', status: 'running', liveOutput: 'PASS\n2 passing' },
      ],
    },
  })
  assert.equal(markup, '')
})

test('completed tool details are not duplicated while the model continues', () => {
  const markup = render({
    meta: {
      streaming: true,
      toolCalls: [
        { id: 'bad-1', name: 'bash_exec', arguments: '{"command":"npm test"}', status: 'error' },
      ],
    },
  })
  assert.match(markup, /data-testid="model-activity"/)
  assert.doesNotMatch(markup, /npm test/)
})

test('provider fallback renders a retry/switch notice line', () => {
  const failover = render({
    meta: { streaming: true, modelFallback: { kind: 'failover', from: 'primary', to: 'backup', modelName: 'm1' } },
  })
  assert.match(failover, /data-testid="model-fallback"/)
  assert.match(failover, /Switched model provider/)
  assert.match(failover, /backup/)

  const retry = render({
    meta: { streaming: true, modelFallback: { kind: 'retry', attempt: 3, modelName: 'm1', reason: 'reasoning_runaway' } },
  })
  assert.match(retry, /data-testid="model-fallback"/)
  assert.match(retry, /Retrying model/)
  assert.match(retry, /\(3\)/)
  assert.match(retry, /reasoning limit/)
})

test('retry fallback clears once streaming recovers while provider failover remains visible', () => {
  const initial = {
    activeSessionId: 's1',
    sessions: [{
      id: 's1',
      messages: [{
        id: 'm1',
        role: 'assistant',
        content: '',
        meta: {
          streaming: true,
          modelFallback: { kind: 'retry', attempt: 1, modelName: 'mimo-v2.6-flash', reason: 'reasoning_runaway' },
        },
      }],
    }],
  }
  const waiting = reduceMessageState(initial, {
    type: 'UPDATE_LAST_MESSAGE_META',
    sessionId: 's1',
    messageId: 'm1',
    payload: { modelActivity: { kind: 'model', phase: 'waiting_first_token' } },
  })
  assert.equal(waiting.sessions[0].messages[0].meta.modelFallback?.kind, 'retry')

  const cursorOnly = reduceMessageState(waiting, {
    type: 'UPDATE_LAST_MESSAGE_META',
    sessionId: 's1',
    messageId: 'm1',
    payload: { serverLastSequence: 42 },
  })
  assert.equal(cursorOnly.sessions[0].messages[0].meta.modelFallback?.kind, 'retry')

  const recovered = reduceMessageState(cursorOnly, {
    type: 'APPEND_REASONING_TO_LAST_MESSAGE',
    sessionId: 's1',
    messageId: 'm1',
    payload: 'Next step',
    meta: { modelActivity: { kind: 'reasoning', phase: 'streaming' } },
  })
  assert.equal(recovered.sessions[0].messages[0].meta.modelFallback, null)

  const failover = {
    ...initial,
    sessions: [{
      ...initial.sessions[0],
      messages: [{
        ...initial.sessions[0].messages[0],
        meta: { streaming: true, modelFallback: { kind: 'failover', from: 'a', to: 'b', modelName: 'm2' } },
      }],
    }],
  }
  const failoverAfterStream = reduceMessageState(failover, {
    type: 'APPEND_TO_LAST_MESSAGE',
    sessionId: 's1',
    messageId: 'm1',
    payload: 'hello',
    meta: { modelActivity: { kind: 'responding' } },
  })
  assert.equal(failoverAfterStream.sessions[0].messages[0].meta.modelFallback?.kind, 'failover')
})

test('absent fallback metadata renders no fallback line', () => {
  const markup = render({
    meta: { streaming: true, modelActivity: { kind: 'tool_call_ready', toolName: 'bash_exec' }, toolCalls: [] },
  })
  assert.doesNotMatch(markup, /data-testid="model-fallback"/)
})

test('reconnection status overrides a stale running tool state', () => {
  const markup = render({
    meta: {
      streaming: true,
      serverConnectionState: 'reconnecting',
      modelActivity: { kind: 'model' },
      toolCalls: [{ id: 'bash-1', name: 'bash_exec', status: 'running' }],
    },
  })
  assert.match(markup, /data-testid="model-activity"/)
  assert.match(markup, /Reconnecting/)
})

test('a reply the reader has not received yet is not described as arriving', () => {
  // The model writes its explanation before its first tool call, and that text is
  // held until the call starts — so nothing has reached the reader. Saying
  // "receiving model output" there promises text that is not coming yet, and the
  // reader is left reading it for as long as the model keeps writing.
  const held = render({
    content: '',
    meta: { streaming: true, modelActivity: { kind: 'responding', phase: 'streaming' } },
  })
  assert.match(held, /thinking and drafting/)
  assert.doesNotMatch(held, /Receiving model output/)

  const arrived = render({
    content: 'Here is what I found.',
    meta: { streaming: true, modelActivity: { kind: 'responding', phase: 'streaming' } },
  })
  assert.match(arrived, /Receiving model output/)
})

test('activity status follows the supported UI languages and falls back to English', () => {
  for (const phase of ['tools_scheduled', 'tool_completed', 'batch_completed']) {
    const msg = { meta: { streaming: true, progress: { phase } } }
    assert.match(render(msg, 'zh'), /正在继续处理/u)
    assert.match(render(msg, 'en'), /Continuing the task/u)
  }
  const expected = {
    zh: '模型正在思考并撰写回复，内容就绪后会显示。',
    en: 'The model is thinking and drafting its reply; it appears when it is ready.',
    ja: 'The model is thinking and drafting its reply; it appears when it is ready.',
    ko: 'The model is thinking and drafting its reply; it appears when it is ready.',
    'zh-TW': 'The model is thinking and drafting its reply; it appears when it is ready.',
  }
  for (const [language, copy] of Object.entries(expected)) {
    const markup = render({ meta: { streaming: true, modelActivity: { kind: 'reasoning' } } }, language)
    assert.match(markup, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), language)
  }
})
