import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { translateKey } from '../../src/i18n/translations.js'
import { buildChatFailureMessage, getVisibleModelErrorMessage } from '../../src/lib/chatFlowGuards.js'
import { createTurnFailureError } from '../../src/lib/turnClient/turnFailurePayload.js'
import { normalizeServerSessionSnapshot } from '../../src/lib/turnClient/sessionSnapshot.js'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'
import { normalizeServerTurnFailure, terminalFailureEvidenceMeta } from '../../src/pages/ChatSplit/serverTurnFailure.js'
import MessageRow from '../../src/pages/ChatSplit/chatMessages/MessageRow.jsx'
import { buildIncompleteTaskPresentation } from '../../src/pages/ChatSplit/chatMessages/messageRow/incompleteTaskPresentation.js'

const code = 'FINAL_ANSWER_EVIDENCE_CONTRADICTION'
const incompleteReason = 'final_answer_evidence_contradiction'
const generic = 'grounded_verification_evidence'
const translate = (lang) => (key, values = {}) => translateKey(key, lang)
  .replace(/\{(\w+)\}/gu, (match, name) => values[name] ?? match)

function historyView(context) {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  context.mock.method(globalThis, 'fetch', () => assert.fail('reading diagnostics must stay local'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  return async (modelContext, content, lang = 'zh') => {
    const [msg] = normalizeServerSessionSnapshot({ complete: true, messages: [{
      id: 'history:assistant', role: 'assistant', createdAt: 1, content,
      modelContext: { turnId: 'history', turnEvidence: true, evidenceState: 'failed', ...modelContext },
    }] }).messages
    await act(async () => root.render(<MessageRow msg={msg} rowKey={msg.id} lang={lang} t={translate(lang)} />))
    return document.getElementById('root')
  }
}

test('a saved step stop shows the actual model budget and next action once', async context => {
  const render = historyView(context)
  const detail = 'model=test effort=high max_tokens=24576 type=reasoning_step_budget limit_chars=32000\n请执行 /effort low，再继续未完成的步骤。'
  const row = await render({ error: { code: 'REASONING_RUNAWAY' }, incompleteReason: 'reasoning_runaway',
    missingRequirements: ['bounded_model_response', 'reasoning_step_budget', 'reasoning_recovery_spent'] }, detail, 'zh')
  assert.equal(row.textContent.split('max_tokens=24576').length, 2)
  assert.match(row.textContent, /limit_chars=32000/)
  assert.match(row.textContent, /\/effort low/)
  assert.doesNotMatch(row.textContent, /机会已用完|\/compact/)
})

test('budget stops show one explanation on reload, including legacy truncated records', async context => {
  const render = historyView(context)
  for (const [reason, content, expected, lang] of [
    ['reasoning_exhausted', '推理已用完本次输出预算，尚未生成正文。', '推理已用完本次输出预算，尚未生成正文。', 'zh'],
    ['model_output_truncated', '推理耗尽了输出预算。model=test effort=low max_tokens=100。请使用 /compact 后重试。', '推理耗尽了输出预算。', 'zh'],
    ['model_output_truncated', 'Output was truncated. model=test effort=low max_tokens=100. Try /compact.', 'Output was truncated.', 'en'],
    ['reasoning_exhausted', 'REASONING_EXHAUSTED', 'Reasoning exhausted the output budget.', 'en'],
    ['reasoning_exhausted', '', '推理耗尽了输出预算。', 'zh'],
    ['model_output_truncated', '', '输出达到长度上限。', 'zh'],
  ]) {
    const row = await render({ error: { code: 'AGENT_BUDGET_EXHAUSTED' }, incompleteReason: reason }, content, lang)
    assert.equal(row.querySelectorAll('[role="alert"]').length, 1)
    assert.ok(row.querySelector('[role="alert"]').textContent.includes(expected))
    assert.equal(row.textContent.split(expected).length, 2)
    assert.doesNotMatch(row.textContent, /MODEL_OUTPUT_TRUNCATED|REASONING_EXHAUSTED|AGENT_BUDGET_EXHAUSTED|\/compact|遇到问题/u)
  }
  const partial = '已完成第一步，第二步还需核对。'
  const row = await render({ error: { code: 'TURN_INCOMPLETE' }, incompleteReason: 'model_output_truncated' }, partial)
  assert.equal(row.querySelector('.chat-markdown')?.textContent, partial)
  assert.match(row.querySelector('[role="alert"]').textContent, /输出达到长度上限/u)
})

test('expanding a compact historical warning reveals the precise cause and keeps partial text', async context => {
  const render = historyView(context)
  const partial = '已写入示例文件。'
  const row = await render({
    error: { code: 'TURN_INCOMPLETE', retryable: false },
    incompleteReason: 'post_mutation_verification_missing',
    missingRequirements: ['mutation_readback', 'diff_or_project_check'],
  }, partial)
  assert.equal(row.querySelectorAll('[role="alert"]').length, 1)
  assert.equal(row.querySelector('.chat-markdown')?.textContent, partial)
  const details = row.querySelector('details[data-testid="incomplete-task-details"]')
  assert.equal(details.open, false)
  await act(async () => details.querySelector('summary').click())
  assert.equal(details.open, true)
  assert.ok(details.textContent.includes(translateKey('chatMessages.incompleteReasonMutationVerification', 'zh')))
})

test('the compact summary names only the outstanding verification without opening diagnostics', async context => {
  const render = historyView(context)
  for (const lang of ['zh', 'en']) {
    for (const [requirement, label] of [
      ['mutation_readback', 'incompleteRequirementReadback'],
      ['deletion_verification', 'incompleteRequirementDeletion'],
      ['diff_or_project_check', 'incompleteRequirementProjectCheck'],
    ]) {
      const row = await render({
        error: { code: 'TURN_INCOMPLETE', retryable: true },
        incompleteReason: 'post_mutation_verification_missing',
        missingRequirements: [requirement],
      }, '', lang)
      const alerts = row.querySelectorAll('[role="alert"]')
      assert.equal(alerts.length, 1)
      assert.ok(alerts[0].textContent.includes(translateKey('chatMessages.' + label, lang)), alerts[0].textContent)
      assert.equal(alerts[0].textContent.includes(requirement), false)
    }
  }
})

test('historical recovery failures show the cause alongside the partial reply and the next step in both languages', async context => {
  const render = historyView(context)
  const partial = 'Saved the first result.'
  for (const lang of ['zh', 'en']) {
    for (const error of [
      { code: 'TURN_MODEL_BINDING_DRIFT' },
      { code: 'TURN_RECOVERY_DEAD_LETTER', incompleteReason: 'recovery_attempts_exhausted',
        recovery: { errorCode: 'TURN_MODEL_BINDING_DRIFT', errorMessage: 'PRIVATE_DEBUG' } },
    ]) {
      const row = await render({ error }, partial, lang)
      const reason = translateKey('errors.executionModelChanged', lang)
      assert.equal(row.querySelector('.chat-markdown')?.textContent, partial)
      assert.ok(row.querySelector('[role="alert"]')?.textContent.includes(reason))
      assert.equal(row.textContent.split(reason).length, 2)
      const details = row.querySelector('[data-testid="incomplete-task-details"]')
      assert.ok(details?.textContent.includes(translateKey('errors.reviewRecoveryContext', lang)))
      assert.doesNotMatch(row.textContent, /PRIVATE_DEBUG|TURN_MODEL_BINDING_DRIFT|重试任务|Retry task/u)
    }
  }
})

test('historical evidence can carry the public diagnosis outside the error object', async context => {
  const render = historyView(context)
  const row = await render({
    evidenceState: 'incomplete', incompleteReason,
    missingRequirements: [generic, 'contradicted_test_pass_claim', 'private_label'],
  }, translateKey('errors.legacyEvidenceStop', 'en'))
  assert.ok(row.querySelector('[role="alert"]')?.textContent.includes(translateKey('errors.testResultContradiction', 'zh')))
  assert.doesNotMatch(row.textContent, /private_label|draft answer|CLAIM/iu)
})

test('a restored provider error is localized separately from authored partial output', async context => {
  const render = historyView(context)
  const partial = 'This is the portion that was received.'
  for (const content of [partial, 'PRIVATE_PROVIDER_ERROR']) {
    const row = await render({ error: { code: 'MODEL_UPSTREAM_ERROR', message: 'PRIVATE_PROVIDER_ERROR' } }, content)
    assert.ok(row.querySelector('[role="alert"]')?.textContent.includes(translateKey('errors.modelUpstreamError', 'zh')))
    assert.equal(row.textContent.split(partial).length, content === partial ? 2 : 1)
    assert.doesNotMatch(row.textContent, /PRIVATE_PROVIDER_ERROR/u)
  }
})

test('failed answer checks keep their precise public cause across transport, resume and language changes', () => {
  const causes = [
    ['contradicted_test_pass_claim', /测试.*未通过/u, /test.*failed/iu],
    ['unverified_test_pass_claim', /测试.*通过.*记录/u, /no .*passing test/iu],
    ['unverified_file_mutation_claim', /文件.*写入/u, /file.*writ/iu],
    ['semantic_objective_check_contradiction', /验收.*未通过/u, /required check.*failed/iu],
    ['scoped_assertion_count_mismatch', /断言.*数量/u, /assertion count/iu],
    ['visual_verification_missing', /画面|渲染/u, /visual|render/iu],
  ]
  for (const [audit, zh, en] of causes) {
    const failure = createTurnFailureError({
      code, incompleteReason, missingRequirements: [generic, audit, 'private_debug_label'],
      error: { code, message: 'private endpoint diagnostic', retryable: false },
    })
    const serverFailure = normalizeServerTurnFailure(failure)
    const msg = { meta: { failed: true, serverFailure } }
    for (const [lang, pattern] of [['zh', zh], ['en', en]]) {
      const t = translate(lang)
      const text = getVisibleModelErrorMessage(failure, t)
      assert.match(text, pattern, audit)
      assert.equal(buildChatFailureMessage(msg, t).trim(), text)
      const card = buildIncompleteTaskPresentation(msg, t)
      assert.equal(card.reason, text)
      assert.equal(card.retryable, false)
      assert.ok(card.missing.length > 0)
      assert.doesNotMatch([text, ...card.missing, card.nextStep].join(' '),
        /private|PRIVATE|CLAIM|VERIFICATION_|errors\.|chatMessages\.|支持当前工具|supports the required tools/iu)
    }
  }
})

test('recovery explains what changed without claiming that a retry is safe or available', () => {
  const causes = [
    ['TURN_EXECUTION_ENVIRONMENT_MISSING', /环境快照/u],
    ['TURN_MODEL_BINDING_DRIFT', /模型/u],
    ['TURN_PERMISSION_CONTEXT_DRIFT', /权限/u],
    ['TURN_POLICY_CONTEXT_DRIFT', /执行策略/u],
    ['TURN_TOOL_CATALOG_DRIFT', /工具列表/u],
    ['TURN_TOOL_IMPLEMENTATION_DRIFT', /工具实现/u],
    ['TURN_RUNTIME_PLUGIN_RELEASE_DRIFT', /插件版本/u],
    ['TURN_RUNTIME_PLUGIN_RELEASE_UNPINNED', /核实.*插件/u],
    ['TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE', /工具版本/u],
    ['PLUGIN_RELEASE_CORRUPT', /插件.*完整性/u],
    ['MODEL_REQUEST_CONTEXT_DRIFT', /模型请求/u],
  ]
  for (const lang of ['zh', 'en']) {
    const t = translate(lang)
    const labels = new Set()
    for (const [cause, pattern] of causes) {
      const direct = getVisibleModelErrorMessage({ code: cause }, t)
      if (lang === 'zh') assert.match(direct, pattern)
      assert.doesNotMatch(direct, /重试任务|Retry task|errors\./iu)
      const wrapped = { code: 'TURN_RECOVERY_BLOCKED', recovery: { error: { code: cause } } }
      assert.equal(getVisibleModelErrorMessage(wrapped, t), direct)
      labels.add(direct)
    }
    assert.equal(labels.size, causes.length)
    const unsafe = { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', cause: { code: 'TURN_POLICY_CONTEXT_DRIFT' } }
    assert.equal(getVisibleModelErrorMessage(unsafe, t), t('errors.turnRecoveryBlocked'))
    assert.doesNotMatch(getVisibleModelErrorMessage({ code: 'UNKNOWN_FAILURE' }, t),
      /支持当前工具|supports the required tools/iu)
  }
})

test('message rows show one precise warning, retain authored partial text and never replay tools', async context => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const requests = []
  context.mock.method(globalThis, 'fetch', async url => { requests.push(url); return Response.json({}) })
  const t = translate('zh')
  async function render(payload) {
    const failure = createTurnFailureError(payload)
    const serverFailure = normalizeServerTurnFailure(failure)
    const meta = { failed: true, serverTurnId: 'turn', serverFailure, ...terminalFailureEvidenceMeta(failure) }
    const msg = { id: 'r', role: 'assistant', content: buildChatFailureMessage({ meta }, t), meta }
    await act(async () => root.render(<MessageRow msg={msg} rowKey="r" generatingMessageId="" lang="zh" t={t} />))
    const alerts = document.querySelectorAll('[data-testid="incomplete-task-notice"]')
    assert.equal(alerts.length, 1)
    assert.equal(document.querySelector('[data-testid="assistant-empty-answer"]'), null)
    assert.doesNotMatch(document.body.textContent, /支持当前工具|遇到问题|PRIVATE_|FINAL_ANSWER|重试任务/u)
    return alerts[0].textContent
  }
  const budgetMessage = '推理耗尽了输出预算，未能生成工具调用。'
  assert.equal(await render({ code: 'AGENT_BUDGET_EXHAUSTED', incompleteReason: 'reasoning_exhausted', partialText: budgetMessage }), budgetMessage)
  assert.equal(document.body.textContent.split(budgetMessage).length, 2)
  const missingRequirements = [generic, 'visual_verification_missing', 'scoped_assertion_count_mismatch']
  for (const meta of [
    { code, incompleteReason, partialText: '' },
    { code },
    { code: 'TURN_INCOMPLETE', incompleteReason, partialText: '' },
  ]) {
    const reason = await render({ ...meta, missingRequirements })
    assert.match(reason, /画面|渲染/u)
    assert.match(document.querySelector('[data-testid="incomplete-task-details"]').textContent, /断言/u)
    assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown'), null)
  }
  const partialText = '已保存文件；真实浏览器尚未完成验证。'
  await render({ code, incompleteReason, missingRequirements, partialText })
  assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown')?.textContent, partialText)
  assert.match(await render({ code, incompleteReason, missingRequirements: [generic], partialText: '' }), /矛盾/u)
  // Older blocked rows can have only the persisted status as content.
  // Changing language must re-localize that status, not present it as authored prose.
  const legacy = translate('en')('errors.legacyContextDrift')
  const blocked = { id: 'blocked', role: 'assistant', content: legacy, meta: {
    serverTurnId: 'blocked', serverRecoveryBlocked: true, serverConnectionState: 'blocked',
    serverFailure: { code: 'TURN_PERMISSION_CONTEXT_DRIFT', retryable: false },
  } }
  await act(async () => root.render(<MessageRow msg={blocked} rowKey="blocked" lang="zh" t={t} />))
  assert.match(document.body.textContent, /权限/u)
  assert.ok(!document.body.textContent.includes(legacy))
  const quote = '引用：' + t('errors.legacyEvidenceStop')
  await render({ code, incompleteReason, missingRequirements, partialText: quote })
  assert.equal(document.querySelector('.chat-assistant-answer .chat-markdown')?.textContent, quote)
  assert.deepEqual(requests, [])
})

test('diagnostics and copyable reports redact credentials without losing public failed-check context', () => {
  const failure = { code, incompleteReason, missingRequirements: [generic, 'contradicted_test_pass_claim'],
    taskVerification: { checks: [{ kind: 'test', status: 'failed',
      commandScope: 'npm test --token=private-command-value', cwd: '.',
      diagnostic: 'Assertion mismatch. Authorization: Bearer private-diagnostic-value' }] } }
  const original = JSON.stringify(failure)
  const value = buildIncompleteTaskPresentation({ meta: { serverFailure: failure } }, translate('en'))
  assert.match(value.verificationChecks[0].diagnostic, /Assertion mismatch/u)
  assert.match(value.verificationChecks[0].scope, /npm test/u)
  assert.doesNotMatch(JSON.stringify(value), /private-command-value|private-diagnostic-value/u)
  assert.equal(JSON.stringify(failure), original)
})

test('a zero-round startup failure has one explanation on reload, including the legacy two-event shape', async context => {
  const render = historyView(context)
  const record = { serverLastSequence: 1, iterations: 0, toolTrace: [] }
  for (const [code, incompleteReason, pattern] of [
    ['TURN_FAILED', 'turn_incomplete', /没有记录到模型请求或工具执行/],
    ['TURN_LOOP_START_FAILED', 'turn_loop_start_failed', /启动执行循环/],
    ['TURN_ENVIRONMENT_SETUP_FAILED', 'turn_environment_setup_failed', /准备执行环境/],
  ]) {
    const row = await render({ ...record, error: { code, incompleteReason, retryable: false } }, '')
    assert.match(row.textContent, pattern)
    assert.doesNotMatch(row.textContent, /未保留更具体|请先核对执行记录/)
  }
})
