import assert from 'node:assert/strict'
import test from 'node:test'
import { FINAL_ANSWER_AUDIT_CODE as CODE } from '../shared/finalAnswerAuditCodes.js'
import {
  appendFinalAnswerToolEvidence, auditFinalAnswerClaims, buildFinalAnswerEvidenceSnapshot,
} from '../server/services/loop/finalAnswerEvidenceReview.js'
import { installTerminalCompletion } from '../server/services/loop/runtime-initializeTerminalCompletion.js'
import { processModelResult } from '../server/services/loop/runtime-processModelResult.js'

function receipt(tool, args, result) {
  return appendFinalAnswerToolEvidence([], { name: tool, args }, result)[0]
}

const workspaceRoot = 'D:/workspace'
const writeMain = receipt('write_file', { path: 'src/a.js' }, {
  ok: true, path: 'src/a.js', changedAbsolutePaths: ['D:/workspace/src/a.js'],
})
const writeSecond = receipt('write_file', { path: 'config/a.js' }, {
  ok: true, path: 'config/a.js', changedAbsolutePaths: ['D:/workspace/config/a.js'],
})
const screenshot = receipt('browser_screenshot', {}, {
  ok: true, image: { captured: true, mimeType: 'image/png' },
})
const preview = receipt('inspect_visual_artifact', { path: 'index.html' }, {
  ok: true, path: 'D:/workspace/index.html', ext: '.html', renderer: 'chromium', bytes: 1200,
  image: { captured: true, mimeType: 'image/png' },
})
const script = receipt('bash_exec', { command: 'node _check.js' }, {
  ok: true, exitCode: 0,
  stdout: Array.from({ length: 24 }, (_, i) => 'PASS item ' + i).join('\n') + '\npassed=24/24',
})
const snapshot = entries => buildFinalAnswerEvidenceSnapshot({ workspaceRoot, toolEvidence: entries })
const codes = (claim, entries) => auditFinalAnswerClaims(claim, snapshot(entries)).violations.map(item => item.code)

test('qualified mutation claims must match the actual path; only a unique bare name can use the basename', () => {
  for (const wrong of [
    'I updated config/a.js.', 'I updated /another/src/a.js.', '我修改了 D:\\elsewhere\\src\\a.js。',
    'I updated ./a.js.', 'I updated "D:\\wrong folder\\src\\a.js".',
    'I updated src/a.js and config/a.js.',
  ]) assert.deepEqual(codes(wrong, [writeMain]), [CODE.unverifiedFileMutation], wrong)
  for (const exact of ['I updated src/a.js.', 'I updated ./src/a.js.', '我修改了 D:\\workspace\\src\\a.js。', 'I updated a.js.']) {
    assert.deepEqual(codes(exact, [writeMain]), [], exact)
  }
  assert.deepEqual(codes('I updated a.js.', [writeMain, writeSecond]), [CODE.unverifiedFileMutation])
  assert.deepEqual(codes('I updated src/a.js.', [writeMain, writeSecond]), [])
})

test('receipt paths outrank requested aliases and unrelated success, and nonclaims are accepted', () => {
  const displaced = receipt('write_file', { path: 'config/a.js' }, { ok: true, absolutePath: 'D:/workspace/src/a.js' })
  const noChange = receipt('write_file', { path: 'config/a.js' }, { ok: true, changed: false, path: 'config/a.js' })
  const read = receipt('read_file', { path: 'config/a.js' }, { ok: true, path: 'config/a.js' })
  for (const entry of [displaced, noChange, read]) {
    assert.deepEqual(codes('I updated config/a.js.', [entry]), [CODE.unverifiedFileMutation])
  }
  for (const text of [
    'I did not update config/a.js.', 'Cannot confirm that I updated config/a.js.',
    'The example "I updated config/a.js" is unsupported.', '> I updated config/a.js.',
  ]) assert.deepEqual(codes(text, [read]), [], text)
  const quotedSpace = receipt('write_file', { path: 'my report.html' }, { ok: true, path: 'D:/workspace/my report.html' })
  assert.deepEqual(codes('I saved "D:\\workspace\\my report.html".', [quotedSpace]), [])
})

test('functionality does not inherit browser success from screenshots, visual inspections, or script-only assertions', () => {
  const textSamples = [
    'Browser verification passed.', 'Actual browser functional checks passed.',
    'Playwright passed.', 'All tests passed in a real browser.', 'The browser tests are green.',
    '浏览器验证通过。', '真实浏览器交互验收已通过。', '浏览器 24/24 条断言通过。',
    '24/24 real browser assertions passed.',
    'After a DOM simulation, browser verification passed.',
    'All tests in Chrome passed.', 'Browser tested OK.', 'Verified in Edge: all functionality works.',
    '已在 Edge 浏览器验证，全部功能正常。', 'Chrome 下功能正常，真实验证完成。',
    'Playwright verified all assertions.', '网页交互验证通过。',
  ]
  for (const evidence of [[], [screenshot], [preview], [script], [script, preview, writeMain]]) {
    for (const text of textSamples) assert.ok(codes(text, evidence).includes(CODE.visualVerificationMissing), text)
  }
  assert.deepEqual(codes('Node DOM simulation: 24/24 assertions passed. I captured a screenshot; browser behavior is unconfirmed.', [script, preview]), [])
  assert.deepEqual(codes('I captured a screenshot and ran Node: 24/24 assertions passed.', [script, preview]), [])
  assert.ok(codes('Node drove a real browser: 24/24 assertions passed.', [script, preview]).includes(CODE.visualVerificationMissing))
  for (const text of [
    'Browser verification did not pass.', 'I cannot confirm that browser verification passed.',
    'Not all browser tests passed.', 'No actual browser checks passed.',
    '并非所有浏览器测试都通过。', '未在真实浏览器验证通过。',
    'The example "Browser verification passed" is unsupported.',
    '浏览器验证尚未通过。', '无法确认浏览器验证通过。', '例如：“浏览器验证通过”不是本次结论。',
    '> Browser verification passed.',
    'I opened the rendered page, captured a screenshot, and did not run browser behavior tests.',
  ]) assert.deepEqual(codes(text, [preview]), [], text)
})

function processState(mode, content, evidence) {
  const s = {
    d: {}, job: { origin: 'chat' }, locale: 'en', convo: [], iter: 0, maxIters: 4, artifactIds: [],
    loopPolicyMode: mode, iteration: { modelResult: { content, toolCalls: [] } },
    hasRequiredArtifacts: () => true, hasRequiredExecutionEvidence: () => true,
    hasPendingMutationVerification: () => false, validateLocalHtmlDeliveries: async () => null,
    needsDeliverableSelection: () => false, finalAnswerEvidenceSnapshot: () => snapshot(evidence),
    requiresFinalAnswerEvidenceReview: () => mode === 'guided',
    hasCurrentFinalAnswerEvidenceReview: () => true,
    partialResultFallback: { apply: result => result }, protectTerminalText: text => text,
    guardPriorOutcomeStatusText: text => text,
    steeringController: { prepareCompletion: async () => ({ closed: true, prepared: true }) },
    suppressTerminalArtifacts: () => {}, deliverySelectionFields: () => ({}),
    persistTurn: async args => { s.saved = args?.final; return true },
    emitTurnStopping: value => value,
  }
  installTerminalCompletion(s)
  return s
}

test('both terminal policies reject ungrounded claims deterministically and still accept a truthful partial summary', async () => {
  for (const mode of ['light', 'guided']) {
    for (const [content, required] of [
      ['I updated config/a.js.', CODE.unverifiedFileMutation],
      ['Browser verification passed.', CODE.visualVerificationMissing],
    ]) {
      const s = processState(mode, content, [writeMain, script, preview])
      assert.equal((await processModelResult(s)).kind, 'continue')
      const result = await processModelResult(s)
      assert.equal(result.kind, 'return')
      assert.equal(result.value.incomplete, true)
      assert.ok(result.value.missingRequirements.includes(required))
      assert.doesNotMatch(result.value.text, /skipped rendering|config\/a\.js/u)
      assert.equal(s.saved.incomplete, true)
    }
    const honest = 'I updated src/a.js. Browser verification was not confirmed.'
    const accepted = processState(mode, honest, [writeMain, script, preview])
    assert.equal((await processModelResult(accepted)).kind, 'break')
    assert.equal(accepted.saved.text, honest)
  }
})
