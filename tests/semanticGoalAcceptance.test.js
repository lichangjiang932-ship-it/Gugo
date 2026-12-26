import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractObjectiveRequirements,
  reconcileSemanticReviewVerdict,
  verifyRequirementEvidenceCoverage,
} from '../server/services/semanticGoalAcceptance.js'
import { evaluateTaskAcceptance } from '../server/services/jobTaskAcceptance.js'
import { createTaskReviewer } from '../server/services/taskReviewer.js'
import {
  auditFinalAnswerClaims,
  buildFinalAnswerEvidenceSnapshot,
} from '../server/services/loop/finalAnswerEvidenceReview.js'

test('extractObjectiveRequirements classifies test checks, deliverables, error codes, preserve rules, and behaviors', () => {
  const reqs = extractObjectiveRequirements(
    '1. Fix parser error handling to emit ERR_FRAME_TRUNCATED\n2. Produce summary in docs/report.md\n3. Preserve existing CSV exports\n4. Ensure npm test passes',
    ['npm test passes', 'docs/report.md exists'],
  )
  assert.ok(reqs.length >= 4)
  assert.equal(reqs[0].id, 'R1')
  assert.equal(reqs[0].kind, 'test_check')
  assert.equal(reqs[1].kind, 'deliverable')
  assert.deepEqual(reqs[1].fileTargets, ['docs/report.md'])
  assert.ok(reqs.some((r) => r.kind === 'error_code' && r.errorCodes.includes('ERR_FRAME_TRUNCATED')))
  assert.ok(reqs.some((r) => r.kind === 'preserve'))
})

test('test evidence is specific to its family and a zero count cannot erase a later failing suite', () => {
  const reqs = extractObjectiveRequirements('', ['npm test passes', 'lint passes'])
  const failed = { tool: 'run_test', succeeded: false }
  const lint = { tool: 'bash_exec', arguments: JSON.stringify({ command: 'npm run lint' }), succeeded: true }
  const statuses = toolEvidence => verifyRequirementEvidenceCoverage(reqs, { toolEvidence }).coverage.map(entry => entry.status)
  assert.deepEqual(statuses([failed, lint]), ['contradicted', 'verified'])
  assert.deepEqual(statuses([lint]), ['unverified', 'verified'])
  assert.deepEqual(statuses([failed, lint, { ...failed, succeeded: true }]), ['verified', 'verified'])
  const mixed = ['Suite A: 0 failed. Suite B: 3 failed', 'A failed: 0, B failed: 2']
  for (const text of mixed) {
    const result = verifyRequirementEvidenceCoverage(reqs, { evidence: [text] })
    assert.equal(result.coverage[0].status, 'contradicted')
  }
})

test('preserve constraints see git porcelain, renames and both sides of unified patches', () => {
  const reqs = extractObjectiveRequirements('', ['Do not modify src/a.js'])
  for (const [tool, result] of [['git_status', ' M src/a.js'], ['git_status', 'R  src/a.js -> src/b.js'],
    ['git_diff', '--- a/src/a.js\n+++ /dev/null'], ['git_diff', JSON.stringify({ diff: '--- /dev/null\n+++ b/src/a.js' })]]) {
    const { coverage } = verifyRequirementEvidenceCoverage(reqs, { toolEvidence: [{ tool, result, succeeded: true }] })
    assert.equal(coverage[0].status, 'contradicted', result)
  }
})

test('a repeated pass claim requires a matching test receipt even when lint succeeded', () => {
  for (const toolEvidence of [[], [{ tool: 'bash_exec', arguments: 'npm run lint', succeeded: true }]]) {
    for (const answer of ['所有测试已通过。', '测试全过。', 'All tests passed.']) {
      const audit = auditFinalAnswerClaims(answer, { execution: { mutationExecutionObserved: true }, toolEvidence })
      assert.equal(audit.hardContradiction, true, answer)
    }
  }
})

test('verifyRequirementEvidenceCoverage rejects stale and foreign-scope evidence records', () => {
  const reqs = extractObjectiveRequirements('', ['npm test passes', 'docs/report.md exists'])
  const cov = verifyRequirementEvidenceCoverage(reqs, {
    expectedScope: { jobId: 'job-current', sessionId: 'sess-current' },
    evidence: [
      { jobId: 'job-other', summary: 'npm test: pass' },
      { jobId: 'job-current', stale: true, summary: 'npm test: pass' },
    ],
    taskVerification: {
      checks: [{ jobId: 'job-current', kind: 'test', status: 'failed' }],
    },
    artifactIds: [],
    verifiedLocalFiles: [],
  })
  assert.equal(cov.summary.rejectedForeignOrStale, 2)
  assert.equal(cov.coverage[0].status, 'contradicted')
  assert.equal(cov.coverage[1].status, 'contradicted')
})

test('task acceptance requires current receipts for the actual deliverable path', () => {
  const path = 'docs/report.md'
  const write = { tool: 'write_file', succeeded: true, arguments: { path }, result: { ok: true, path } }
  const evaluate = (toolEvidence, verifiedLocalFiles = []) => evaluateTaskAcceptance({
    job: { id: 'current', sessionId: 'session' },
    step: { input: { acceptance: [path + ' exists'] } },
    text: '<task_evaluation>{"verdict":"pass","evidence":["done"]}</task_evaluation>',
    toolEvidence, verifiedLocalFiles,
  }).verdict
  assert.equal(evaluate([], [{ jobId: 'other', path }]), 'fixable')
  assert.equal(evaluate([], [{ path, invalidated: true }]), 'fixable')
  assert.equal(evaluate([{ ...write, stale: true }]), 'fixable')
  assert.equal(evaluate([{ ...write, sessionId: 'other' }]), 'fixable')
  assert.equal(evaluate([{ ...write, result: { ok: true, path: 'other.md' } }]), 'fixable')
  assert.equal(evaluate([{ ...write, result: { ok: false, path } }]), 'fixable')
  assert.equal(evaluate([{ ...write, result: { executed: false, path } }]), 'fixable')
  const deletion = { tool: 'apply_patch', succeeded: true, result: { changes: [{ op: 'delete', path }] } }
  assert.equal(evaluate([write, deletion], [path]), 'fixable')
  assert.equal(evaluate([], ['archive/docs/report.md']), 'fixable')
  const unrelated = { ...deletion, result: { changes: [{ op: 'delete', path: 'report.md' }] } }
  assert.equal(evaluate([write, unrelated]), 'pass')
  assert.equal(evaluate([deletion, write], [path]), 'pass')
  assert.equal(evaluate([write]), 'pass')
  assert.equal(evaluate([], [path]), 'pass')
})

test('patch previews, deletes and moves distinguish touched paths from surviving files', () => {
  const path = 'docs/report.md'
  const movedTo = 'docs/final.md'
  const requirements = extractObjectiveRequirements('', [path + ' exists', movedTo + ' exists', 'Do not modify ' + path])
  const statuses = (...toolEvidence) => verifyRequirementEvidenceCoverage(requirements, { toolEvidence })
    .coverage.map(item => item.status)
  const patch = (change, dry_run = false) => ({
    tool: 'apply_patch', succeeded: true,
    result: JSON.stringify({ ok: true, dry_run, changes: [change], changedPaths: change.movedTo ? [path, movedTo] : [path] }),
  })
  const add = patch({ op: 'add', path })
  const remove = patch({ op: 'delete', path })
  const move = patch({ op: 'update', path, movedTo })
  assert.deepEqual(statuses(patch({ op: 'add', path }, true)), ['contradicted', 'contradicted', 'unverified'])
  assert.deepEqual(statuses(add, remove), ['contradicted', 'contradicted', 'contradicted'])
  assert.deepEqual(statuses(add, move), ['contradicted', 'verified', 'contradicted'])
  assert.deepEqual(statuses(remove, add), ['verified', 'contradicted', 'contradicted'])
})

test('out-of-scope tool checks cannot replace a current failure', () => {
  const reqs = extractObjectiveRequirements('', ['npm test passes'])
  const result = verifyRequirementEvidenceCoverage(reqs, {
    expectedScope: { turnId: 'current' },
    toolEvidence: [
      { tool: 'run_test', succeeded: false, turnId: 'current' },
      { tool: 'run_test', succeeded: true, turnId: 'previous' },
    ],
    verifiedLocalFiles: [{ path: 'a.md', stale: true }],
  })
  assert.equal(result.coverage[0].status, 'contradicted')
  assert.equal(result.summary.rejectedForeignOrStale, 2)
})

test('reconcileSemanticReviewVerdict overrides rubber-stamp pass on missing, omitted, or contradicted requirements', () => {
  const reqs = extractObjectiveRequirements('', ['npm test passes', 'docs/report.md exists', 'preserve legacy API'])
  const cov = verifyRequirementEvidenceCoverage(reqs, {
    evidence: ['npm test: pass'],
    verifiedLocalFiles: [{ path: 'D:\\repo\\docs\\report.md' }],
  })

  // Case 1: Reviewer says pass overall, but marks R3 missing -> fail closed to fixable.
  const vetoMissing = reconcileSemanticReviewVerdict({
    verdict: 'pass',
    summary: 'looks good',
    issues: [],
    evidence: ['npm test: pass'],
    requirementVerdicts: [
      { id: 'R1', status: 'satisfied', evidence: 'npm test: pass' },
      { id: 'R2', status: 'satisfied', evidence: 'docs/report.md' },
      { id: 'R3', status: 'missing', reason: 'legacy export was deleted' },
    ],
  }, { requirements: reqs, coverageResult: cov })
  assert.equal(vetoMissing.verdict, 'fixable')
  assert.equal(vetoMissing.source, 'semantic_acceptance_reconciler')
  assert.equal(vetoMissing.semanticAcceptance.overridden, true)
  assert.deepEqual(vetoMissing.semanticAcceptance.missingIds, ['R3'])

  // Case 2: Reviewer omits an explicit acceptance criterion R3 -> fail closed to fixable.
  const vetoOmitted = reconcileSemanticReviewVerdict({
    verdict: 'pass',
    summary: 'mostly good',
    issues: [],
    evidence: ['npm test: pass'],
    requirementVerdicts: [
      { id: 'R1', status: 'satisfied' },
      { id: 'R2', status: 'satisfied' },
    ],
  }, { requirements: reqs, coverageResult: cov })
  assert.equal(vetoOmitted.verdict, 'fixable')
  assert.ok(vetoOmitted.issues.some((issue) => issue.includes('missing_requirement_verdict_R3')))

  // Case 3: Reviewer marks R2 unverifiable -> escalates to blocked.
  const vetoBlocked = reconcileSemanticReviewVerdict({
    verdict: 'pass',
    summary: 'pass',
    issues: [],
    evidence: [],
    requirementVerdicts: [
      { id: 'R1', status: 'satisfied' },
      { id: 'R2', status: 'unverifiable', reason: 'external DB unreachable' },
      { id: 'R3', status: 'satisfied' },
    ],
  }, { requirements: reqs, coverageResult: cov })
  assert.equal(vetoBlocked.verdict, 'blocked')

  // Case 4: All requirements genuinely satisfied with grounded host coverage -> pass survives.
  const cleanPass = reconcileSemanticReviewVerdict({
    verdict: 'pass',
    summary: 'all requirements verified',
    issues: [],
    evidence: ['npm test: pass', 'docs/report.md'],
    requirementVerdicts: [
      { id: 'R1', status: 'satisfied' },
      { id: 'R2', status: 'satisfied' },
      { id: 'R3', status: 'satisfied' },
    ],
  }, { requirements: reqs, coverageResult: cov })
  assert.equal(cleanPass.verdict, 'pass')
  assert.equal(cleanPass.semanticAcceptance.overridden, false)
  assert.equal(cleanPass.semanticAcceptance.satisfiedCount, 3)
})

test('createTaskReviewer passes structured requirements and overrides a sloppy pass when deliverable evidence is missing', async () => {
  let capturedPrompt = ''
  const reviewer = createTaskReviewer({
    reviewerModelName: 'independent-reviewer-v2',
    runReviewerModel: async ({ messages }) => {
      capturedPrompt = messages.map((m) => m.content).join('\n')
      return '<task_evaluation>{"verdict":"pass","summary":"rubber stamp","issues":[],"evidence":["worker said ok"]}</task_evaluation>'
    },
  })

  const rejected = await reviewer({
    job: { id: 'job-1', userId: 'u1', prompt: 'Generate docs/audit.pdf and ensure npm test passes', modelName: 'worker-v1', steps: [] },
    step: { id: 'verify-1', kind: 'verify', input: { acceptance: ['npm test passes', 'docs/audit.pdf exists'] } },
    text: 'All done!',
    evidence: ['npm test: 2 failed'],
    artifactIds: [],
    workerModelName: 'worker-v1',
  })
  assert.match(capturedPrompt, /hostEvidenceCoverage/u)
  assert.match(capturedPrompt, /requirementVerdicts/u)
  assert.equal(rejected.verdict, 'fixable')
  assert.equal(rejected.source, 'semantic_acceptance_reconciler')
  assert.equal(rejected.semanticAcceptance.overridden, true)
  assert.deepEqual(rejected.semanticAcceptance.contradictedIds, ['R1', 'R2'])
})

test('worker self-review cannot hide negative verdicts or replace a failed host receipt', () => {
  const evaluate = (requirementVerdicts, evidence = []) => evaluateTaskAcceptance({
    job: { id: 'job', prompt: 'Run lint; Run tests' },
    step: { input: { acceptance: ['lint passes', 'npm test passes'] } },
    text: '<task_evaluation>' + JSON.stringify({
      verdict: 'pass', evidence: ['lint passed', 'npm test passed'], requirementVerdicts,
    }) + '</task_evaluation>',
    evidence,
  })
  const first = { id: 'R1', status: 'satisfied' }
  const second = { id: 'R2', status: 'satisfied' }
  const receipts = ['lint passed', 'npm test passed']
  assert.equal(evaluate([first, second, { id: 'r1', status: 'contradicted' }], receipts).verdict, 'fixable')
  assert.equal(evaluate([first, { id: 'R2', status: 'unverifiable' }], receipts).verdict, 'blocked')
  assert.equal(evaluate([first], receipts).verdict, 'fixable')
  assert.equal(evaluate([first, second], ['lint passed']).verdict, 'fixable')
  assert.equal(evaluate([first, second], receipts).verdict, 'pass')
  assert.equal(evaluate(undefined, ['npm test: 0 failed, build: 2 failed']).verdict, 'fixable')
  assert.equal(evaluate(undefined, receipts).verdict, 'pass')
})

test('separate check families retain their own evidence and failures in a multi-step objective', () => {
  const objective = 'Run lint; Run tests; Run build; Run typecheck'
  const requirements = extractObjectiveRequirements(objective, ['lint passes'])
  assert.deepEqual(requirements.map(req => req.text), ['lint passes', 'Run tests', 'Run build', 'Run typecheck'])
  const toolEvidence = [
    { tool: 'bash_exec', arguments: { command: 'npm run lint' }, succeeded: true },
    { tool: 'run_test', succeeded: true },
    { tool: 'bash_exec', arguments: { command: 'npm run build' }, succeeded: false },
  ]
  const { coverage } = verifyRequirementEvidenceCoverage(requirements, { toolEvidence })
  assert.deepEqual(coverage.map(item => item.status), ['verified', 'verified', 'contradicted', 'unverified'])
  const snapshot = buildFinalAnswerEvidenceSnapshot({ objective, mutationExecutionObserved: true, toolEvidence })
  const audit = auditFinalAnswerClaims('Everything is ready.', snapshot)
  assert.ok(audit.violations.some(item => item.code === 'semantic_objective_check_contradiction'))
  for (const prompt of [
    '测试通过；构建成功；类型检查通过',
    '测试通过，构建成功，类型检查通过',
    'Run lint. Run tests. Run build.',
    'Run lint, run tests, then run build',
    'Run lint and run tests and run build',
  ]) {
    assert.deepEqual(extractObjectiveRequirements(prompt).map(req => req.kind),
      ['test_check', 'test_check', 'test_check'], prompt)
  }
  assert.deepEqual(extractObjectiveRequirements('Preserve docs/test.md and docs/build.md')[0].fileTargets,
    ['docs/test.md', 'docs/build.md'])
})

test('independent review rejects conflicting, foreign and omitted verdicts regardless of order', async () => {
  const review = async (requirementVerdicts, evidence = ['lint passed', 'npm test passed']) => createTaskReviewer({
    reviewerModelName: 'reviewer',
    runReviewerModel: async () => '<task_evaluation>' + JSON.stringify({
      verdict: 'pass', summary: 'ready', evidence: ['lint passed'], requirementVerdicts,
    }) + '</task_evaluation>',
  })({
    job: { id: 'job', userId: 'user', prompt: 'Run lint; Run tests', modelName: 'worker', steps: [] },
    step: { id: 'verify', kind: 'verify', input: { acceptance: [] } },
    evidence, workerModelName: 'worker',
    requireExplicitRequirementVerdicts: true,
  })
  const first = { id: 'R1', status: 'satisfied' }
  const second = { id: 'R2', status: 'satisfied' }
  const failure = { id: 'r1', status: 'contradicted', reason: 'regression' }
  for (const entries of [[first, failure, second], [failure, first, second]]) {
    const result = await review(entries)
    assert.equal(result.verdict, 'fixable')
    assert.deepEqual(result.semanticAcceptance.contradictedIds, ['R1'])
    assert.equal(result.semanticAcceptance.satisfiedCount, 1)
  }
  const omitted = await review([first, { id: 'R99', status: 'satisfied' }])
  assert.equal(omitted.verdict, 'fixable')
  assert.deepEqual(omitted.semanticAcceptance.missingIds, ['R2'])
  assert.equal(omitted.semanticAcceptance.satisfiedCount, 1)
  assert.equal((await review([first, second, { id: 'R1', status: 'unverifiable' }])).verdict, 'blocked')
  assert.equal((await review([first, first, second])).verdict, 'pass')
  const unsupported = await review([first, second], ['lint passed'])
  assert.equal(unsupported.verdict, 'fixable')
  assert.deepEqual(unsupported.semanticAcceptance.missingIds, ['R2'])
  assert.equal(unsupported.semanticAcceptance.satisfiedCount, 1)
  const partial = await review([first])
  assert.equal(partial.verdict, 'fixable')
  assert.deepEqual(partial.semanticAcceptance.missingIds, ['R2'])
  assert.equal((await review([first, second, { id: 'R99', status: 'satisfied' }])).verdict, 'fixable')
  const repeated = Array(35).fill(first)
  assert.equal((await review([...repeated, second, failure])).verdict, 'fixable')
})

test('auditFinalAnswerClaims catches semantic check contradictions against the stated objective', () => {
  const snapshot = buildFinalAnswerEvidenceSnapshot({
    objective: 'Fix the parser bug and ensure npm test passes.',
    mutationExecutionObserved: true,
    toolEvidence: [
      { tool: 'write_file', arguments: '{"path":"parser.js"}', succeeded: true, result: '{"ok":true}' },
      { tool: 'run_test', arguments: '{"command":"npm test"}', succeeded: false, result: '{"ok":false,"exitCode":1}' },
    ],
  })
  const audit = auditFinalAnswerClaims('I fixed parser.js and everything is ready.', snapshot)
  assert.equal(audit.ok, false)
  assert.equal(audit.hardContradiction, true)
  assert.ok(audit.violations.some((v) => v.code === 'semantic_objective_check_contradiction'))
})

test('input filenames in prompts do not trigger false deliverable blocks in auditFinalAnswerClaims while acceptance review still enforces explicit deliverables', () => {
  // 1. Prompt mentions an existing input file (budget.xlsx) without claiming an unverified write:
  //    auditFinalAnswerClaims must NOT force an extra model round for input references.
  const inputRefSnapshot = buildFinalAnswerEvidenceSnapshot({
    objective: '使用已有 budget.xlsx 汇总 Q4 费用趋势并直接回复结论。',
    mutationExecutionObserved: false,
    toolEvidence: [
      { tool: 'read_file', arguments: '{"path":"budget.xlsx"}', succeeded: true, result: '{"ok":true,"content":"Q4: 1200"}' },
    ],
  })
  const inputRefAudit = auditFinalAnswerClaims('根据 budget.xlsx，Q4 总费用为 1200。', inputRefSnapshot)
  assert.equal(inputRefAudit.ok, true)
  assert.equal(inputRefAudit.violations.length, 0)

  // 2. Explicit deliverable requirement in acceptance criteria STILL fails closed when no receipt exists.
  const reqs = extractObjectiveRequirements('生成汇总报告 docs/q4-summary.md', ['docs/q4-summary.md exists'])
  const cov = verifyRequirementEvidenceCoverage(reqs, {
    evidence: ['read_file budget.xlsx ok'],
    artifactIds: [],
    verifiedLocalFiles: [],
  })
  assert.equal(cov.coverage[0].kind, 'deliverable')
  assert.equal(cov.coverage[0].status, 'contradicted')
  const reconciled = reconcileSemanticReviewVerdict({
    verdict: 'pass',
    summary: 'done',
    issues: [],
    evidence: [],
    requirementVerdicts: [{ id: 'R1', status: 'satisfied', evidence: 'created summary' }],
  }, { requirements: reqs, coverageResult: cov })
  assert.equal(reconciled.verdict, 'fixable')
  assert.equal(reconciled.semanticAcceptance.overridden, true)
  assert.deepEqual(reconciled.semanticAcceptance.contradictedIds, ['R1'])
})
