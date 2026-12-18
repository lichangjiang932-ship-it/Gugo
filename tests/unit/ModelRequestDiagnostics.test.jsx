import assert from 'node:assert/strict'
import test from 'node:test'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import { translateKey } from '../../src/i18n/translations.js'
import MessageRow from '../../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import { SideEffectRecoveryCard } from '../../src/pages/ChatSplit/chatMessages/messageRow/FailureCards.jsx'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'

const t = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match)
const message = {
  id: 'interrupted-model:assistant', role: 'assistant', content: '', createdAt: 1,
  meta: { failed: true, serverTurnId: 'interrupted-model', serverConnectionState: 'blocked',
    serverRecoveryBlocked: true, serverRecoveryKind: 'model_request_outcome_unknown',
    serverRecoveryModelRequestId: 'mr_interrupted', serverPartialText: '',
    serverFailure: { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', incompleteReason: 'model_request_outcome_unknown',
      missingRequirements: ['operation_outcome_verification'], retryable: false, manualRetryable: true,
      modelRequestDiagnostics: { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', timeoutPhase: 'idle', timeoutMs: 180_000,
        partialContentChars: 0, contentRetained: false, cause: { message: 'SECRET_INTERNAL_DETAILS' } },
    },
  },
}

async function inspect(msg, check) {
  const dom = setupDom()
  const container = document.getElementById('root')
  const root = createRoot(container)
  try {
    await act(async () => root.render(<I18nProvider><MessageRow msg={msg} rowKey={msg.id}
      generatingMessageId="" lang="zh" t={t} /></I18nProvider>))
    check(container)
  } finally { await act(async () => root.unmount()); dom.window.close() }
}

test('a model interruption without local file evidence shows one diagnostic notice instead of duplicate task warnings', async () => {
  await inspect(message, (container) => {
    const notice = container.querySelector('[data-testid="model-request-recovery-blocked"]')
    assert.ok(notice)
    assert.match(notice.textContent, /等待模型输出超时/)
    assert.match(notice.textContent, /180 秒/)
    assert.equal(container.querySelectorAll('[data-testid="assistant-empty-answer"]').length, 0)
    assert.equal(container.querySelector('[data-testid="incomplete-task-notice"]'), null)
    assert.doesNotMatch(container.textContent, /SECRET_INTERNAL_DETAILS|确认上一次模型请求或写入操作/)
    assert.match(notice.querySelector('a').getAttribute('href'), /modelRequestId=mr_interrupted/)
  })
})

test('an unconfirmed short step shows the cause and the exact recovery action without an empty answer', async () => {
  const failure = { ...message.meta.serverFailure, modelRequestDiagnostics: {
    code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_SHORT_STEP_UNCONFIRMED', transportPhase: 'response',
  } }
  await inspect({ ...message, meta: { ...message.meta, serverFailure: failure } }, container => {
    assert.match(container.textContent, /单步推理保护/)
    assert.doesNotMatch(container.textContent, /没有可显示的正文/)
    const link = container.querySelector('[data-testid="model-request-recovery-blocked"] a')
    assert.match(link.getAttribute('href'), /modelRequestId=mr_interrupted/)
  })
})

test('verified file receipts remain visible when the model fails after completed local work', async () => {
  await inspect({ ...message, meta: { ...message.meta, verifiedLocalFiles: [{
    id: 'local-file-verified-result', path: 'D:\\workspace\\result.txt', filename: 'result.txt', size: 10, verifiedAt: 1,
  }] } }, (container) => {
    assert.ok(container.querySelector('[data-testid="model-request-recovery-blocked"]'))
    const receipt = container.querySelector('[data-testid="artifact-open-card"]')
    assert.ok(receipt, 'deduplication must not discard verified local file evidence')
    assert.match(receipt.textContent, /result\.txt/)
    assert.equal(container.querySelector('[data-testid="incomplete-task-notice"]'), null)
    assert.equal(container.querySelector('[data-testid="incomplete-task-missing"]'), null)
  })
})

test('the chat card targets verification of the exact interrupted request without a one-click replay', async () => {
  const dom = setupDom()
  const container = document.getElementById('root')
  const root = createRoot(container)
  try {
    await act(async () => root.render(
      <SideEffectRecoveryCard modelRequest msg={message} sessionId="sess-1" t={t} />,
    ))
    const card = container.querySelector('[data-testid="model-request-recovery-blocked"]')
    assert.ok(card)
    const link = card.querySelector('a')
    assert.match(link.textContent, /核对/)
    const target = new URLSearchParams(link.getAttribute('href').split('?')[1])
    assert.equal(target.get('tab'), 'recovery')
    assert.equal(target.get('sessionId'), 'sess-1')
    assert.equal(target.get('turnId'), 'interrupted-model')
    assert.equal(target.get('modelRequestId'), 'mr_interrupted')
    assert.equal(card.querySelector('button'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('terminal failed model_request_outcome_unknown without file receipts renders a single 502-style red line without bureaucratic breakdown', async () => {
  await inspect({
    ...message,
    content: '我先把这份实习方案转成可编辑的 PPT。',
    meta: {
      ...message.meta,
      serverConnectionState: null,
      serverRecoveryBlocked: false,
      serverPartialText: '我先把这份实习方案转成可编辑的 PPT。',
    },
  }, (container) => {
    const notice = container.querySelector('[data-testid="incomplete-task-notice"]')
    assert.ok(notice)
    assert.equal(notice.classList.contains('text-danger'), true)
    assert.match(notice.textContent, /等待模型输出超时（180 秒无响应）/)
    assert.equal(container.querySelector('[data-testid="incomplete-task-missing"]'), null)
    assert.equal(container.querySelector('[data-testid="incomplete-task-next-step"]'), null)
    assert.doesNotMatch(container.textContent, /MODEL_REQUEST_OUTCOME_UNKNOWN|未完成原因|仍缺少|下一步/)
    assert.match(container.textContent, /我先把这份实习方案转成可编辑的 PPT。/)
  })
})
