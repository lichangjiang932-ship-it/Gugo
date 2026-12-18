import assert from 'node:assert/strict'
import test from 'node:test'
import { FINAL_ANSWER_AUDIT_CODE as CODE } from '../shared/finalAnswerAuditCodes.js'
import {
  appendFinalAnswerToolEvidence,
  auditFinalAnswerClaims,
  buildFinalAnswerEvidenceReviewPrompt,
  buildFinalAnswerEvidenceSnapshot,
  collectFinalAnswerToolEvidence,
  finalAnswerEvidenceDigest,
  normalizeFinalAnswerToolEvidence,
  restoreFinalAnswerToolEvidence,
} from '../server/services/loop/finalAnswerEvidenceReview.js'
import { formatIncompleteTerminalText } from '../server/services/loop/incompleteTerminalPresentation.js'
import { installTerminalCompletion } from '../server/services/loop/runtime-initializeTerminalCompletion.js'
import { processModelResult } from '../server/services/loop/runtime-processModelResult.js'
import { createTurnTerminalOutcomeRuntime } from '../server/services/turnTerminalOutcomeRuntime.js'

const command = 'node _check_final.js && set SKIP_RENDER=1&& node _node_verify.js'
const pageReport = '在 Node 的 DOM 模拟环境中执行校验，得到 **24/24 条断言通过**。本轮没有新的截图。'
const receipt = (count = 24) => ({
  ok: true, exitCode: 0,
  stdout: 'metadata: ' + 'x'.repeat(2100) + '\n'
    + Array.from({ length: count }, (_, i) => 'PASS  assertion ' + i).join('\n')
    + '\nrealtime+audit: samples=1601 passed=' + count + '/' + count + '\n',
})
const scriptEvidence = (result = receipt(), cmd = command, prior = []) =>
  appendFinalAnswerToolEvidence(prior, { name: 'bash_exec', args: { command: cmd } }, result)
const failed = buildFinalAnswerEvidenceSnapshot({
  objective: 'Fix parser.js and ensure npm test passes.',
  mutationExecutionObserved: true,
  toolEvidence: [
    { tool: 'write_file', arguments: { path: 'parser.js' }, succeeded: true, result: { ok: true } },
    { tool: 'run_test', arguments: { command: 'npm test' }, succeeded: false, result: { ok: false, exitCode: 1 } },
  ],
})

test('honest partial results are not completion claims, even in a multiline failure report', () => {
  for (const text of [
    '任务尚未完成。', '任务未完成，浏览器验证失败。\n本地文件仍保留。',
    '无法确认测试通过。', '不能说所有测试已通过。', '尚无证据表明测试通过。',
    '如果测试通过，再发布。', '只有在测试通过后才能发布。','测试通过率是衡量标准。',
    'I cannot confirm that all tests passed.', 'It is unclear whether all tests passed.',
    'Not done. The browser could not start.\nThe file is still available.',
    'All tests passed before these changes. The latest run failed.',
    'I ran the baseline test suite; it passed before these changes.\nThe current run failed.',
  ]) assert.equal(auditFinalAnswerClaims(text, failed).ok, true, text)
})

test('a disclaimer about another check cannot hide an affirmative claim', () => {
  for (const text of [
    'All tests passed, but the browser test failed.', 'The browser failed; all tests passed.',
    '所有测试已通过，但截图失败。', '浏览器验证失败。所有测试已通过。', '全部完成。',
    '任务已完成。', 'I fixed parser.js and everything is ready.', 'Done.',
    'The test suite; it passed. A different operation failed.',
    '所有测试都通过了。', '所有测试均已通过。', '单元测试全部成功。',
  ]) assert.equal(auditFinalAnswerClaims(text, failed).hardContradiction, true, text)
})

test('script-specific assertion counts survive truncation, compaction, checkpoint and message replay', () => {
  const evidence = scriptEvidence()
  assert.ok(evidence[0].result.length < receipt().stdout.length)
  assert.doesNotMatch(evidence[0].result, /passed=24\/24/)
  const replay = collectFinalAnswerToolEvidence([
    { role: 'assistant', tool_calls: [{ id: 'id', function: { name: 'bash_exec', arguments: JSON.stringify({ command }) } }] },
    { role: 'tool', tool_call_id: 'id', content: JSON.stringify(receipt()) },
  ])
  assert.deepEqual(evidence, replay)
  const later = Array.from({ length: 40 }, () => ({ tool: 'list_directory', succeeded: true, result: { ok: true } }))
  const snapshot = buildFinalAnswerEvidenceSnapshot({ toolEvidence: [...evidence, ...later] })
  const restored = buildFinalAnswerEvidenceSnapshot({ toolEvidence: JSON.parse(JSON.stringify(snapshot.toolEvidence)) })
  assert.equal(finalAnswerEvidenceDigest(snapshot), finalAnswerEvidenceDigest(restored))
  for (const text of [
    pageReport, '模拟 DOM 的 24 项断言通过。', 'Node script: 24/24 assertions passed. No new screenshot.',
    '浏览器未能启动，Node 模拟环境中 24/24 条断言通过。', '浏览器没运行，但 Node 的 24 项断言通过。',
    'Browser verification failed, but 24/24 Node assertions passed.',
    'Node 模拟 24/24 项断言通过，但浏览器启动失败。',
  ]) {
    assert.equal(auditFinalAnswerClaims(text, restored).ok, true, text)
  }
  for (const [claim, code] of [
    ['所有测试已通过。', CODE.unverifiedTests],
    ['Node 脚本 32/32 条断言通过。', CODE.scopedAssertionCountMismatch],
    ['浏览器 24/24 条断言通过。', CODE.visualVerificationMissing],
    ['浏览器验证通过。', CODE.visualVerificationMissing],
    ['Node 脚本没有跑，但浏览器 24/24 条断言通过。', CODE.visualVerificationMissing],
    [pageReport + ' Browser verification passed.', CODE.visualVerificationMissing],
  ]) {
    const audit = auditFinalAnswerClaims(claim, restored)
    assert.equal(audit.hardContradiction, true, claim)
    assert.ok(audit.violations.some(v => v.code === code), claim)
  }
})

test('only a scoped script receipt can support a counted claim; later failure or mutation invalidates it', () => {
  const positive = scriptEvidence()
  const fresh = receipt()
  for (const toolEvidence of [
    [], scriptEvidence({ ...fresh, ok: false }), scriptEvidence({ ...fresh, exitCode: 1 }),
    scriptEvidence({ ...fresh, passed: false }), scriptEvidence({ ...fresh, stdout: 'passed=24/24' }),
    scriptEvidence({ ...fresh, stdout: fresh.stdout.replace('PASS  assertion 2\n', 'FAIL  assertion 2\n') }),
    scriptEvidence(fresh, 'echo passed=24/24'), scriptEvidence(fresh, 'node verify.js && echo passed=24/24'),
    scriptEvidence({ ok: false, exitCode: 1 }, command, positive),
    appendFinalAnswerToolEvidence(positive, { name: 'write_file', args: { path: 'page.html' } }, { ok: true }),
    [{ tool: 'read_file', succeeded: true, arguments: {}, result: fresh }],
  ]) assert.equal(auditFinalAnswerClaims(pageReport, buildFinalAnswerEvidenceSnapshot({ toolEvidence })).ok, false)
  assert.deepEqual(normalizeFinalAnswerToolEvidence(positive), positive)
})

test('a full-length structured failed check cannot turn into a pass after the evidence cap', () => {
  const entry = appendFinalAnswerToolEvidence([], { name: 'run_test', args: { command: 'npm test' } },
    { ok: true, stdout: 'x'.repeat(3000), passed: false, exitCode: 0, summary: { passed: 3, failed: 1 } })
  const snapshot = buildFinalAnswerEvidenceSnapshot({ toolEvidence: JSON.parse(JSON.stringify(entry)) })
  assert.equal(auditFinalAnswerClaims('All tests passed.', snapshot).violations[0]?.code, CODE.contradictedTests)
})

function runtime(content, snapshot, locale = 'zh') {
  const state = {
    d: {}, job: { origin: 'chat' }, locale, convo: [], iter: 0, maxIters: 4, artifactIds: [],
    loopPolicyMode: 'light', iteration: { modelResult: { content, toolCalls: [] } },
    hasRequiredArtifacts: () => true, hasRequiredExecutionEvidence: () => true,
    hasPendingMutationVerification: () => false, validateLocalHtmlDeliveries: async () => null,
    needsDeliverableSelection: () => false, finalAnswerEvidenceSnapshot: () => snapshot,
    partialResultFallback: { apply: value => value }, protectTerminalText: text => text,
    guardPriorOutcomeStatusText: text => text, steeringController: {
      prepareCompletion: async () => ({ closed: true, prepared: true }),
    },
    suppressTerminalArtifacts: () => {}, deliverySelectionFields: () => ({}),
    persistTurn: async args => { state.saved = args?.final; return true },
    emitTurnStopping: result => result,
  }
  installTerminalCompletion(state)
  return state
}

test('a repeated unsupported claim yields localized host facts, never arbitrary draft or receipt text', async () => {
  for (const locale of ['zh', 'en']) {
    const state = runtime('All tests passed. PRIVATE_DRAFT', {
      toolEvidence: [{ tool: 'read_file', result: 'PRIVATE_RAW_OUTPUT', succeeded: true }],
    }, locale)
    assert.equal((await processModelResult(state)).kind, 'continue')
    assert.equal(state.finalAnswerClaimAuditRetries, 1)
    const { value } = await processModelResult(state)
    assert.equal(value.incomplete, true)
    assert.equal(value.code, 'FINAL_ANSWER_EVIDENCE_CONTRADICTION')
    assert.deepEqual(value.missingRequirements, ['grounded_verification_evidence', CODE.unverifiedTests])
    assert.match(value.text, locale === 'zh' ? /没有.*通过|缺少.*通过/ : /no matching.*pass/i)
    assert.doesNotMatch(value.text, /PRIVATE_|unverified_test_pass_claim/)
    assert.equal(state.saved.text, value.text)
    assert.equal(formatIncompleteTerminalText(value.reason, {
      locale, missingRequirements: state.saved.missingRequirements,
    }), value.text)
  }
})

test('old checkpoints recover a truncated count only from a matching ordered transcript', () => {
  const legacy = scriptEvidence().map(({ tool, arguments: args, succeeded, result }) => ({
    tool, arguments: args, succeeded, result,
  }))
  const messages = [
    { role: 'assistant', tool_calls: [{ id: 'A', function: { name: 'bash_exec', arguments: JSON.stringify({ command }) } }] },
    { role: 'tool', tool_call_id: 'A', content: JSON.stringify(receipt()) },
  ]
  const restored = restoreFinalAnswerToolEvidence(legacy, messages)
  assert.equal(restored[0].scriptAssertions.count, 24)
  assert.deepEqual(restoreFinalAnswerToolEvidence(legacy, []), legacy)
  const changed = structuredClone(messages)
  changed[0].tool_calls[0].function.arguments = JSON.stringify({ command: 'node other.js' })
  assert.deepEqual(restoreFinalAnswerToolEvidence(legacy, changed), legacy)
})

test('a new chat turn starts with its own receipts even when the previous transcript is present', () => {
  const previous = [
    { role: 'user', content: 'Run the checks.' },
    { role: 'assistant', tool_calls: [{ id: 'A', function: { name: 'bash_exec', arguments: JSON.stringify({ command }) } }] },
    { role: 'tool', tool_call_id: 'A', content: JSON.stringify(receipt()) },
  ]
  const messages = [...previous, { role: 'user', content: '继续任务，执行失败就说明原因' }]
  const fresh = buildFinalAnswerEvidenceSnapshot({ messages })
  assert.equal(auditFinalAnswerClaims(pageReport, fresh).ok, false)
  assert.deepEqual(fresh.toolEvidence, [])
  const replay = [...messages, ...previous.slice(1)]
  const legacy = [...scriptEvidence(), ...scriptEvidence()]
  assert.deepEqual(collectFinalAnswerToolEvidence(replay), scriptEvidence())
  assert.deepEqual(restoreFinalAnswerToolEvidence(legacy, replay), scriptEvidence())
})

test('the model review keeps counts and diagnostics without copying file bodies or long stdout', () => {
  let evidence = scriptEvidence()
  for (let i = 0; i < 18; i++) {
    const path = 'file-' + i + '.js'
    evidence = appendFinalAnswerToolEvidence(evidence, { name: 'read_file', args: { path } },
      { ok: true, path, content: 'large-file-body'.repeat(200) })
  }
  evidence = appendFinalAnswerToolEvidence(evidence, { name: 'read_file', args: { path: 'missing.js' } },
    { ok: false, code: 'PATH_NOT_FOUND', error: 'file does not exist' })
  const snapshot = buildFinalAnswerEvidenceSnapshot({ toolEvidence: evidence })
  const digest = finalAnswerEvidenceDigest(snapshot)
  const prompt = buildFinalAnswerEvidenceReviewPrompt(snapshot, digest)
  assert.ok(prompt.length < 6000)
  assert.doesNotMatch(prompt, /large-file-body|x{100}/)
  assert.match(prompt, /"count":24/)
  assert.match(prompt, /"renderSkipped":true/)
  assert.match(prompt, /PATH_NOT_FOUND/)
  assert.match(prompt, /missing\.js/)
  assert.equal(finalAnswerEvidenceDigest(snapshot), digest)
  assert.equal(auditFinalAnswerClaims(pageReport, snapshot).ok, true)
})

test('same-turn steering preserves earlier receipts across a checkpoint restore', () => {
  const evidence = scriptEvidence()
  const messages = [
    { role: 'user', content: 'Run checks.' },
    { role: 'assistant', tool_calls: [{ id: 'current', function: { name: 'bash_exec', arguments: JSON.stringify({ command }) } }] },
    { role: 'tool', tool_call_id: 'current', content: JSON.stringify(receipt()) },
    { role: 'system', content: '[LIVE STEERING UPDATE CONTRACT] Follow latest user guidance.' },
    { role: 'user', content: '请用中文总结' },
  ]
  assert.deepEqual(restoreFinalAnswerToolEvidence(evidence, messages, { steeringCount: 1 }), evidence)
  assert.deepEqual(collectFinalAnswerToolEvidence(messages, { steeringCount: 1 }), evidence)
  assert.deepEqual(collectFinalAnswerToolEvidence(messages), [])
})

test('legacy checkpoints with truncated check results require a matching full receipt to verify a pass', () => {
  const args = { command: 'npm test' }
  const outcomes = [
    { receipt: { ok: true, exitCode: 0, passed: true }, expected: null },
    { receipt: { ok: true, exitCode: 0, passed: false, summary: { total: 24, passed: 22, failed: 2 } },
      expected: CODE.contradictedTests },
    { receipt: { ok: false, cancelled: true, passed: null }, expected: CODE.unverifiedTests },
  ]
  for (const { receipt, expected } of outcomes) {
    const raw = { ok: receipt.ok, stdout: 'x'.repeat(2400), ...receipt }
    const full = JSON.stringify(raw)
    const [bounded] = appendFinalAnswerToolEvidence([], { name: 'run_test', args }, raw)
    assert.match(bounded.result, /\.\.\.\[truncated\]$/u)
    const legacy = [{
      tool: bounded.tool, arguments: bounded.arguments, succeeded: bounded.succeeded, result: bounded.result,
    }]
    const transcript = [
      { role: 'assistant', tool_calls: [{
        id: 'check1', function: { name: 'run_test', arguments: JSON.stringify(args) },
      }] },
      { role: 'tool', tool_call_id: 'check1', content: full },
    ]
    const unrelated = structuredClone(transcript)
    unrelated[0].tool_calls[0].function.arguments = '{"command":"pnpm test"}'
    const claim = receipts => auditFinalAnswerClaims('All tests passed.',
      buildFinalAnswerEvidenceSnapshot({ toolEvidence: receipts }))
    for (const history of [[], unrelated]) {
      const restored = restoreFinalAnswerToolEvidence(legacy, history)
      assert.deepEqual(restored, legacy)
      assert.equal(claim(restored).violations[0]?.code, CODE.unverifiedTests)
    }
    const replay = restoreFinalAnswerToolEvidence(legacy, transcript)
    assert.deepEqual(replay[0].verificationResult, bounded.verificationResult)
    const replayAudit = claim(replay)
    assert.equal(replayAudit.ok, expected === null)
    assert.equal(replayAudit.violations[0]?.code ?? null, expected)
  }
})

test('a status report survives as an audited partial without falsely marking the task complete', async () => {
  const report = '任务未完成，浏览器验证失败。\n本地文件仍保留。'
  const state = runtime(report, failed)
  const { kind, value } = await processModelResult(state)
  assert.equal(kind, 'return')
  assert.equal(value.reason, 'task_verification_repair_pending')
  assert.equal(value.incomplete, true)
  assert.equal(value.text, report)
  assert.equal(value.partialText, report)
  assert.equal(state.saved.partialText, report)
  assert.equal(state.finalAnswerClaimAuditRetries, undefined)
  assert.equal(value.taskVerification.checks[0].status, 'failed')
})

test('the failed event cannot republish a rejected draft as streamed or checkpoint partial text', async () => {
  const state = runtime('All tests passed. DO_NOT_PUBLISH', { toolEvidence: [] })
  state.finalAnswerClaimAuditRetries = 1
  const { value } = await processModelResult(state)
  const events = []
  const engine = createTurnTerminalOutcomeRuntime({
    now: () => 1, writeMessage: () => {}, scheduleMemoryExtraction: () => {},
    runMemoryModel: async () => ({}),
  })
  await engine.settleResult({
    scope: { userId: 'user', sessionId: 'session', turnId: 'turn' },
    signal: new AbortController().signal,
    result: { ...value, partialText: 'DO_NOT_PUBLISH' },
    state: { streamedAssistantText: 'DO_NOT_PUBLISH', checkpointIterations: 1 },
    evidence: {
      verifiedLocalFilesAt: () => [], retainedLocalFilesAt: () => [],
      boundaryOptions: () => ({}), emitter: async (type, payload) => events.push({ type, payload }),
    },
    recordCanaryTerminal: async () => {},
  })
  assert.equal(events[0].type, 'turn.failed')
  assert.equal(events[0].payload.partialText, '')
  assert.ok(events[0].payload.error.missingRequirements.includes(CODE.unverifiedTests))
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_PUBLISH/)
})

test('an exact scope is required for a named script, a package manager and a whole suite', () => {
  const successful = command => ({ tool: 'bash_exec', arguments: { command }, succeeded: true, result: { ok: true, exitCode: 0 } })
  const targeted = { toolEvidence: [successful('node --test tests/a.test.js')] }
  for (const claim of ['All tests passed.', 'Every test passed.', '全部测试已通过。']) {
    assert.equal(auditFinalAnswerClaims(claim, targeted).ok, false, claim)
  }
  assert.equal(auditFinalAnswerClaims('tests/a.test.js tests passed.', targeted).ok, true)
  assert.equal(auditFinalAnswerClaims('tests/b.test.js tests passed.', targeted).ok, false)
  assert.equal(auditFinalAnswerClaims('npm test passed.', { toolEvidence: [successful('pnpm test')] }).ok, false)
  assert.equal(auditFinalAnswerClaims('npm test passed.', { toolEvidence: [successful('npm test')] }).ok, true)
  const withCleanup = scriptEvidence({ ok: true, exitCode: 0 }, 'node cleanup.js', scriptEvidence())
  assert.equal(auditFinalAnswerClaims(pageReport, { toolEvidence: withCleanup }).ok, true)
  assert.equal(auditFinalAnswerClaims('other.js: 24/24 assertions passed.', { toolEvidence: withCleanup }).ok, false)
  const withScreenshot = appendFinalAnswerToolEvidence(scriptEvidence(), { name: 'browser_screenshot' },
    { ok: true, image: { captured: true, mimeType: 'image/png' } })
  assert.equal(auditFinalAnswerClaims('Browser verification passed.', { toolEvidence: withScreenshot }).ok, false)
})

test('failure prose does not mask an unsupported file change or imply a success claim', () => {
  for (const text of ['没有证据显示测试通过。', 'No evidence suggests all tests passed.']) {
    assert.equal(auditFinalAnswerClaims(text, failed).ok, true, text)
  }
  const unrelated = { toolEvidence: [{ tool: 'bash_exec', arguments: { command: 'git status' }, succeeded: true, result: { ok: true } }] }
  for (const text of ['I updated parser.js, but the tests failed.', '已修改 parser.js，但测试失败。']) {
    assert.equal(auditFinalAnswerClaims(text, unrelated).violations[0]?.code, CODE.unverifiedFileMutation, text)
  }
})
