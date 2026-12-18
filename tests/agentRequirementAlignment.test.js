import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { parseAgentReportSections } from '../shared/agentReportSections.js'
import { hasExplicitArtifactRequest, isArtifactRevisionRequest } from '../shared/artifactIntent.js'
import { buildSessionDeliverablesContextBlock, expandStoredMessages } from '../server/services/turnMessageContext.js'
import { extractCompactionState } from '../server/services/compactionService.js'
import { latestPriorTurnOutcome } from '../server/services/loop/runtimeState.js'
import { buildRuntimeCapabilityBlock } from '../server/services/runtimeCapabilities.js'
import { requestClarificationTool } from '../server/utils/agenticTools.js'
import { shouldInheritExecutionIntent } from '../server/services/chatToolSelection.js'
import { shouldRequirePdfLayoutVerification } from '../server/services/loop/heuristics/capabilityChecks.js'
import { resetManualRetryVerificationBudget } from '../server/services/turnFailedRetryPolicy.js'
import { getToolMetadata } from '../server/utils/toolSchemaCatalog.js'

test('priorTurnOutcome preserves structured incompleteReason, missingRequirements, failedChecks, and blocked state', () => {
  const expanded = expandStoredMessages([
    { id: 'u1', role: 'user', content: '生成 PPT' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      modelContext: {
        turnId: 't1',
        turnEvidence: true,
        evidenceState: 'blocked',
        error: {
          code: 'TURN_INCOMPLETE',
          incompleteReason: 'post_mutation_verification_missing',
          missingRequirements: ['verified_local_file'],
          nextAction: 'verify_output',
          taskVerification: {
            checks: [
              { name: 'pptx_check', status: 'failed', summary: 'missing slide 4' },
              { kind: 'test', commandScope: 'npm test', status: 'failed', diagnostic: '2 failed' },
              { name: 'syntax', status: 'passed' },
            ],
          },
        },
        verifiedLocalFiles: [{ id: 'v1', path: path.resolve('work', 'deck.pptx'), filename: 'deck.pptx' }],
      },
    },
    { id: 'u2', role: 'user', content: '继续' },
  ])
  const parsed = latestPriorTurnOutcome(expanded)
  assert.ok(parsed)
  assert.equal(parsed.state, 'blocked')
  assert.equal(parsed.error.incompleteReason, 'post_mutation_verification_missing')
  assert.deepEqual(parsed.error.missingRequirements, ['verified_local_file'])
  assert.equal(parsed.error.nextAction, 'verify_output')
  assert.equal(parsed.error.failedChecks.length, 2)
  assert.equal(parsed.error.failedChecks[0].name, 'pptx_check')
  assert.deepEqual(parsed.error.failedChecks[1], { name: 'npm test', status: 'failed', summary: '2 failed' })
  assert.match(parsed.error.message, /post_mutation_verification_missing/)
})

test('buildSessionDeliverablesContextBlock summarizes unique verified and retained files newest-first', () => {
  const planPath = path.resolve('work', 'plan.docx')
  const deckPath = path.resolve('work', 'deck.pptx')
  const block = buildSessionDeliverablesContextBlock([
    {
      role: 'assistant',
      modelContext: {
        verifiedLocalFiles: [{ id: 'f1', path: planPath, filename: 'plan.docx' }],
      },
    },
    {
      role: 'assistant',
      modelContext: {
        verifiedLocalFiles: [{ id: 'f2', path: deckPath, filename: 'deck.pptx' }],
        retainedLocalFiles: [{ id: 'f1-ret', path: planPath, filename: 'plan.docx' }],
      },
    },
  ])
  assert.ok(block)
  assert.equal(block.role, 'system')
  assert.match(block.content, /\[SESSION DELIVERABLES\]/)
  const entries = block.content.split('\n').filter((line) => line.startsWith('- '))
  assert.deepEqual(entries, [
    `- deck.pptx: ${deckPath} (verified)`,
    `- plan.docx: ${planPath} (retained, verification pending)`,
  ])
})

test('extractCompactionState captures patch_file, changedPaths, artifact outputs, and prior turn outcomes', () => {
  const state = extractCompactionState([
    {
      role: 'system',
      content: '[PRIOR TURN OUTCOME]\n{"state":"failed","error":{"incompleteReason":"tool_failed"},"verifiedLocalFiles":[{"path":"D:\\\\work\\\\prior.docx"}]}\nDetails.',
    },
    {
      role: 'assistant',
      content: 'Working on files.',
      tool_calls: [
        { id: 'c1', function: { name: 'patch_file', arguments: JSON.stringify({ path: 'src/app.js' }) } },
        { id: 'c2', function: { name: 'create_pptx', arguments: '{}' } },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'c1',
      name: 'patch_file',
      content: JSON.stringify({ ok: true, changedPaths: ['src/app.js'] }),
    },
    {
      role: 'tool',
      tool_call_id: 'c2',
      name: 'create_pptx',
      content: JSON.stringify({ ok: true, artifacts: [{ localPath: 'D:\\work\\slides.pptx', filename: 'slides.pptx' }] }),
    },
  ])
  assert.ok(state.files.includes('src/app.js'))
  assert.ok(state.files.includes('D:\\work\\slides.pptx'))
  assert.ok(state.files.includes('D:\\work\\prior.docx'))
  assert.equal(state.priorOutcomes.length, 1)
})

test('parseAgentReportSections strips accidental leading mood tags while preserving report text', () => {
  const plain = parseAgentReportSections('<mood>\nVibe: focused\n</mood>\n\n已完成修改。')
  assert.equal(plain.report, '已完成修改。')
  assert.doesNotMatch(plain.report, /<mood>/)

  const marked = parseAgentReportSections('<mood>Vibe: calm</mood>\n【任务完成报告】\n结果已就绪。')
  assert.equal(marked.reportFound, true)
  assert.equal(marked.report, '结果已就绪。')
})

test('requestClarificationTool accepts structured option objects and runtimeCapabilities lists deferred tools', () => {
  const result = requestClarificationTool({
    question: '希望输出哪种版本？',
    why: '两种格式排版差异较大',
    options: [
      { label: '精简版', description: '10 页以内', recommended: true },
      '详尽版（含附录）',
    ],
  })
  assert.equal(result.paused, true)
  assert.deepEqual(result.clarification.options, [
    '(Recommended) 精简版 — 10 页以内',
    '详尽版（含附录）',
  ])

  const block = buildRuntimeCapabilityBlock({
    toolSpecs: [
      { function: { name: 'read_file' } },
      { function: { name: 'search_tools' } },
      { function: { name: 'request_clarification' } },
      { function: { name: 'manage_todos' } },
    ],
    deferredToolSpecs: [
      { function: { name: 'browser_navigate' } },
      { function: { name: 'pdf_text' } },
    ],
  })
  assert.match(block, /Available deferred tools \(activate via search_tools\): browser_navigate, pdf_text/)
  assert.match(block, /select:<tool_name>/)
  assert.match(block, /Clarification:/)
})

test('artifact intent, natural Chinese follow-ups, PDF code guard, retry reset, and manage_todos metadata work coherently', () => {
  assert.equal(hasExplicitArtifactRequest('Create a presentation for Q3', 'pptx'), true)
  assert.equal(hasExplicitArtifactRequest('Turn this into a deck', 'pptx'), true)
  assert.equal(hasExplicitArtifactRequest('帮我做个表格导出', 'xlsx'), true)

  for (const followUp of ['不够好', '再改一下', '再改改', '不行', '重写']) {
    assert.equal(shouldInheritExecutionIntent(followUp, '修改 src/app.js 修复排序 bug'), true, followUp)
    assert.equal(isArtifactRevisionRequest(followUp, { hasPriorArtifact: true }), true, followUp)
  }

  assert.equal(shouldRequirePdfLayoutVerification('Fix the PDF export bug in src/export.js and save the changes'), false)
  assert.equal(shouldRequirePdfLayoutVerification('Fill the IELTS Writing Task 1 form in template.pdf and save output.pdf'), true)

  const reset = resetManualRetryVerificationBudget({
    loopGuard: { consecutiveErrors: 5, repeatedCallStreak: 3, failedTools: { bash_exec: 4 }, maxRepeatedCalls: 2 },
    completionGuards: { mutationVerificationRetries: 2 },
  })
  assert.equal(reset.loopGuard.consecutiveErrors, 0)
  assert.equal(reset.loopGuard.repeatedCallStreak, 0)
  assert.deepEqual(reset.loopGuard.failedTools, {})
  assert.equal(reset.completionGuards.mutationVerificationRetries, 0)

  const todoMeta = getToolMetadata('manage_todos')
  assert.equal(todoMeta.isDestructive, false)
  assert.equal(todoMeta.requiredApproval, false)
  assert.equal(todoMeta.isReadOnly, true)
})
