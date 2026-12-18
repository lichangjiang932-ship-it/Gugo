import assert from 'node:assert/strict'
import test from 'node:test'

import { FINAL_ANSWER_AUDIT_CODE as CODE } from '../shared/finalAnswerAuditCodes.js'
import {
  appendFinalAnswerToolEvidence, auditFinalAnswerClaims, buildFinalAnswerEvidenceSnapshot,
} from '../server/services/loop/finalAnswerEvidenceReview.js'
import { installTerminalCompletion } from '../server/services/loop/runtime-initializeTerminalCompletion.js'
import { processModelResult } from '../server/services/loop/runtime-processModelResult.js'

const skip = 'set SKIP_RENDER=1&& node _node_verify.js'
const render = 'node _node_verify.js'
const logicReport = 'Node DOM simulation: 24/24 assertions passed. Real browser verification failed.'
const browserFailure = { ok: false, exitCode: 1, code: 'BROWSER_LAUNCH_FAILED', stderr: 'Browser could not start.' }
const body = 'x'.repeat(2200) + '\n'
  + Array.from({ length: 24 }, (_, n) => 'PASS assertion ' + n).join('\n')
  + '\npassed=24/24\n'
const positive = { ok: true, exitCode: 0, stdout: body }
const audit = (text, entries) => auditFinalAnswerClaims(text, buildFinalAnswerEvidenceSnapshot({ toolEvidence: entries }))
const codes = (text, entries) => audit(text, entries).violations.map(issue => issue.code)

function shell(evidence, command, result, args = {}) {
  return appendFinalAnswerToolEvidence(evidence, { name: 'bash_exec', args: { ...args, command } }, result)
}

test('a real-browser launch failure is not a rerun of the earlier successful Node checks', () => {
  const before = shell([], skip, positive)
  const withBrowserFailure = shell(before, render, browserFailure)
  assert.equal(withBrowserFailure[0].scriptAssertions.count, 24)
  assert.match(withBrowserFailure[0].result, /\.\.\.\[truncated\]$/u)
  assert.equal(audit(logicReport, withBrowserFailure).ok, true)
  assert.equal(audit('浏览器未能启动；Node DOM 验证中 24/24 条断言通过。', withBrowserFailure).ok, true)
  assert.deepEqual(codes('Browser verification passed.', withBrowserFailure), [CODE.visualVerificationMissing])
  assert.deepEqual(codes('24/24 real browser assertions passed.', withBrowserFailure), [CODE.visualVerificationMissing])
})

test('same-profile failures supersede; successful profiles of one script are not two scripts', () => {
  const both = shell(shell([], skip, positive), render, positive)
  assert.equal(audit(logicReport, both).ok, true)
  assert.equal(audit('Node script: 24/24 assertions passed.', both).ok, true)
  const failedAssertion = { ok: true, exitCode: 0, stdout: body, passed: false }
  const failedSkip = shell(both, skip, failedAssertion)
  assert.deepEqual(codes(logicReport, failedSkip), [CODE.scopedAssertionCountMismatch])
  assert.deepEqual(codes(logicReport, shell(shell([], skip, positive), skip,
    { ok: false, exitCode: 1, stdout: 'FAIL assertion 0' })),
  [CODE.scopedAssertionCountMismatch])
  assert.deepEqual(codes('Node script: 24/24 assertions passed.', shell(both, 'node another.js', positive)),
    [CODE.scopedAssertionCountMismatch])
  assert.equal(audit('Node _node_verify.js: 24/24 assertions passed.', shell(both, 'node another.js', positive)).ok, true)
  assert.deepEqual(codes(logicReport, shell(shell([], render, positive), render, browserFailure)),
    [CODE.scopedAssertionCountMismatch])
})

test('a shell-reported file change invalidates earlier verification across readback and compaction', () => {
  const oldPass = shell([], skip, positive)
  const misleading = shell(oldPass, 'node cleanup.js', {
    ok: true, exitCode: 0, stdout: '{"changedPaths":["pelican-bicycle.html"]}',
  }, { expected_outputs: ['pelican-bicycle.html'] })
  assert.equal(audit(logicReport, misleading).ok, true)
  const changed = shell(oldPass, 'node rewrite.js', {
    ok: false, exitCode: 1, stdout: 'x'.repeat(4000), changedPaths: ['pelican-bicycle.html'],
  })
  assert.equal(changed[1].scriptMutationObserved, true)
  const reads = Array.from({ length: 55 }, (_, n) => ({ tool: 'read_file', succeeded: true,
    arguments: { path: 'file-' + n }, result: { ok: true } }))
  const bounded = buildFinalAnswerEvidenceSnapshot({ toolEvidence: [...changed, ...reads] })
  assert.equal(bounded.toolEvidence.filter(entry => entry.scriptMutationObserved).length, 1)
  assert.equal(bounded.toolEvidence.some(entry => entry.scriptAssertions?.count === 24), true)
  const restored = buildFinalAnswerEvidenceSnapshot({ toolEvidence: JSON.parse(JSON.stringify(bounded.toolEvidence)) })
  assert.deepEqual(codes(logicReport, restored.toolEvidence), [CODE.scopedAssertionCountMismatch])
  assert.equal(audit(logicReport, shell(restored.toolEvidence, skip, positive)).ok, true)

  const write = appendFinalAnswerToolEvidence(oldPass, { name: 'write_file', args: { path: 'pelican-bicycle.html' } },
    { ok: true, path: 'pelican-bicycle.html' })
  assert.deepEqual(codes(logicReport, [...write, ...reads]), [CODE.scopedAssertionCountMismatch])
})

test('neither successful script profiles nor successful screenshots admit a browser behavior claim', () => {
  const both = shell(shell([], skip, positive), render, positive)
  const capture = appendFinalAnswerToolEvidence(both, { name: 'browser_screenshot' },
    { ok: true, image: { captured: true, mimeType: 'image/png' } })
  const rendered = appendFinalAnswerToolEvidence(capture, { name: 'inspect_visual_artifact', args: { path: 'pelican-bicycle.html' } },
    { ok: true, path: 'pelican-bicycle.html', bytes: 100, renderer: 'chromium' })
  assert.equal(audit('Node script: 24/24 assertions passed. I captured a screenshot.', rendered).ok, true)
  for (const text of ['Browser verification passed.', '浏览器功能验收已通过。', 'Node drove a real browser: 24/24 assertions passed.']) {
    assert.deepEqual(codes(text, rendered), [CODE.visualVerificationMissing], text)
  }
})

function terminalState(mode, content, entries) {
  const s = {
    d: {}, job: { origin: 'chat' }, locale: 'en', convo: [], iter: 0, maxIters: 4, artifactIds: [],
    loopPolicyMode: mode, iteration: { modelResult: { content, toolCalls: [] } },
    hasRequiredArtifacts: () => true, hasRequiredExecutionEvidence: () => true,
    hasPendingMutationVerification: () => false, validateLocalHtmlDeliveries: async () => null,
    needsDeliverableSelection: () => false,
    finalAnswerEvidenceSnapshot: () => buildFinalAnswerEvidenceSnapshot({ toolEvidence: entries }),
    requiresFinalAnswerEvidenceReview: () => mode === 'guided',
    hasCurrentFinalAnswerEvidenceReview: () => true,
    partialResultFallback: { apply: value => value }, protectTerminalText: text => text,
    guardPriorOutcomeStatusText: text => text, steeringController: {
      prepareCompletion: async () => ({ closed: true, prepared: true }),
    },
    suppressTerminalArtifacts: () => {}, deliverySelectionFields: () => ({}),
    persistTurn: async args => { s.saved = args?.final; return true },
    emitTurnStopping: result => result,
  }
  installTerminalCompletion(s)
  return s
}

test('light and guided terminal handlers preserve honest scoped evidence, never a broad browser pass', async () => {
  const evidence = shell(shell([], skip, positive), render, browserFailure)
  for (const mode of ['light', 'guided']) {
    const legitimate = terminalState(mode, logicReport, evidence)
    assert.equal((await processModelResult(legitimate)).kind, 'break')
    assert.equal(legitimate.saved.text, logicReport)
    const overclaim = terminalState(mode, logicReport + ' Browser verification passed.', evidence)
    assert.equal((await processModelResult(overclaim)).kind, 'continue')
    const { kind, value } = await processModelResult(overclaim)
    assert.equal(kind, 'return')
    assert.equal(value.incomplete, true)
    assert.ok(value.missingRequirements.includes(CODE.visualVerificationMissing))
  }
})
