import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractObjectiveRequirements,
  reconcileSemanticReviewVerdict,
  verifyRequirementEvidenceCoverage,
} from '../server/services/semanticGoalAcceptance.js'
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
