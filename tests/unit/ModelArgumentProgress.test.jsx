import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import ActivityStream from '../../src/pages/ChatSplit/chatMessages/ActivityStream.jsx'
import LiveElapsed from '../../src/components/LiveElapsed.jsx'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'

function render(meta, language = 'en') {
  const previousWindow = globalThis.window
  const hadWindow = Object.hasOwn(globalThis, 'window')
  globalThis.window = { localStorage: { getItem: (key) => key === 'lang' ? language : null } }
  try {
    return renderToStaticMarkup(<I18nProvider><ActivityStream msg={{ meta }} /></I18nProvider>)
  } finally {
    if (hadWindow) globalThis.window = previousWindow
    else delete globalThis.window
  }
}

test('large PPT argument generation shows concise preparation status without noisy character counters', () => {
  const meta = {
    streaming: true, reasoning: 'never reveal this reasoning',
    modelActivity: { kind: 'tool_arguments', phase: 'tool_arguments', toolName: 'create_pptx', toolArgumentsChars: 12345 },
  }
  const markup = render(meta)
  assert.match(markup, /Preparing arguments for Create PowerPoint/)
  assert.doesNotMatch(markup, /12,345|characters received|the tool has not run yet/)
  assert.doesNotMatch(markup, /never reveal this reasoning|tool-call-step|still running/)
  assert.match(render(meta, 'zh'), /正在为「生成 PPT」生成参数/)
  assert.doesNotMatch(render(meta, 'zh'), /12,345|个字符/)
})

test('an idle stream reports quiet duration without noisy character counters or claiming new work', () => {
  const markup = render({
    streaming: true,
    modelActivity: { kind: 'model', phase: 'idle', toolName: 'create_pptx', toolArgumentsChars: 9000, idleMs: 37000 },
  })
  // It names the call it is partway through, and still claims no new work.
  assert.match(markup, /Partway through the arguments for Create PowerPoint; the model has paused/)
  assert.doesNotMatch(markup, /Preparing arguments/)
  assert.doesNotMatch(markup, /9,000|characters received/)
  assert.match(markup, /No new content for 37 seconds/)
  assert.doesNotMatch(markup, /still running|Completed/)
})

test('unknown connection state does not present stale argument counters as current execution facts', () => {
  const markup = render({
    streaming: true, serverConnectionState: 'reconnecting',
    modelActivity: { kind: 'tool_arguments', phase: 'tool_arguments', toolArgumentsChars: 9000 },
  })
  assert.match(markup, /Reconnecting/)
  assert.doesNotMatch(markup, /the tool has not run yet|9,000/)
})

test('elapsed clock uses the recorded start and does not reset to zero on remount', () => {
  const originalNow = Date.now
  Date.now = () => 100000
  try {
    assert.match(renderToStaticMarkup(<LiveElapsed startedAt={39000} />), /1:01/)
    assert.match(renderToStaticMarkup(<LiveElapsed startedAt={100001} />), /&lt;1s/)
    assert.match(renderToStaticMarkup(<LiveElapsed startedAt={null} />), /&lt;1s/)
  } finally { Date.now = originalNow }
})

test('a completed answer cannot keep an active retry notice from an earlier attempt', () => {
  const markup = render({ streaming: false, reasoning: 'private reasoning', modelFallback: { kind: 'retry', attempt: 2 } })
  assert.match(markup, /Thought through/)
  assert.doesNotMatch(markup, /Retrying model|private reasoning/)
})

test('draft scratchpad phases keep useful public progress without exposing internal argument prose', () => {
  const phases = [
    { kind: 'tool_arguments', phase: 'tool_arguments' },
    { kind: 'tool_call_ready', phase: 'tool_call_ready' },
    { kind: 'model', phase: 'idle', idleMs: 8400 },
  ]
  for (const phase of phases) {
    const meta = {
      streaming: true,
      modelActivity: { ...phase, toolName: 'draft_text', toolArgumentsChars: 6543 },
    }
    const english = render(meta)
    const chinese = render(meta, 'zh')
    assert.match(english, /role="status".*aria-live="polite"/u)
    assert.doesNotMatch(english, /Draft text|Preparing arguments|Partway through the arguments|6,543|draft_text/u)
    assert.doesNotMatch(chinese, /\u6682\u5b58\u8349\u7a3f|\u751f\u6210\u53c2\u6570|6,543|draft_text/u)
    if (phase.phase === 'idle') {
      assert.match(english, /No new content for 8 seconds/u)
    } else {
      assert.match(english, /Continuing the task/u)
      assert.match(chinese, /\u6b63\u5728\u7ee7\u7eed\u5904\u7406/u)
    }
  }
})

test('draft presentation does not mask connection or retry notices', () => {
  const markup = render({
    streaming: true,
    serverConnectionState: 'reconnecting',
    modelActivity: { kind: 'model', phase: 'idle', toolName: 'draft_text', idleMs: 8400 },
    modelFallback: { kind: 'retry', attempt: 2, reason: 'stream_timeout' },
  })
  assert.match(markup, /Reconnecting/u)
  assert.match(markup, /Retrying model/u)
  assert.doesNotMatch(markup, /No new content|Draft text|Continuing the task/u)
})
