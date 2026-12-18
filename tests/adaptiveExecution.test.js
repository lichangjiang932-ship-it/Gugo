import test from 'node:test'
import assert from 'node:assert/strict'
import { createJobBudget } from '../server/utils/jobBudget.js'
import { fitEvaluationRequest } from '../server/services/loop/evaluationBudget.js'
import { adaptiveStepWindow, configuredStepLimit } from '../server/services/loop/adaptiveStepWindow.js'
import { missingRequestedCheck } from '../server/services/loop/requestedProjectCheck.js'

const plan = { tool: 'edit_file', chars: 16000, groundedEdit: true }
const large = { contextWindow: 65536, remainingContext: 50000, maxModelTokens: 100000, modelTokens: 20000,
  modelCalls: 2, maxModelCalls: 10, toolResults: 3 }
test('adaptive window preserves explicit caps, avoids another soft stop on the last call and reserves output', () => {
  assert.equal(adaptiveStepWindow(plan, null, {}, {}), 16000)
  assert.ok(adaptiveStepWindow(plan, null, large, {}) > 16000)
  assert.ok(adaptiveStepWindow(plan, null, { ...large, modelTokens: 96500 }, {}) < 16000)
  assert.equal(adaptiveStepWindow(plan, null, large, { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS:'16000' }), 16000)
  assert.equal(adaptiveStepWindow(plan, { tool:'edit_file', repetition:true }, large, {}), 16000)
  assert.ok(adaptiveStepWindow({ tool:'read_file', chars:16000 }, null, large, {}) < 16000)
  assert.ok(adaptiveStepWindow(plan, null, { ...large, modelCalls:9 }, {}) <= 16000)
  assert.ok(adaptiveStepWindow(plan, null, large, { MODEL_EXECUTION_REASONING_MAX_CHARS: '20000' }) < 20000)
})

test('evaluation preflight counts cache reads and refuses over-budget wrapups before sending', () => {
  const budget = createJobBudget({ maxModelCalls: 2, maxModelTokens: 10000, countCachedInput: true })
  budget.consumeModelCall()
  budget.trackModelUsage({ promptTokens: 7000, cacheHitTokens: 6200, completionTokens: 500 })
  assert.equal(budget.snapshot().modelTokens, 7500)
  const ample = createJobBudget({ maxModelTokens: 85000 })
  const req = { messages: [{ role: 'user', content: 'test' }], tools: [] }
  assert.equal(fitEvaluationRequest({ budget }, req, {}), req)
  const env = { GUGO_LIVE_EVAL:'1', GUGO_EVAL_METER:'gross' }
  const first = fitEvaluationRequest({ budget: ample }, req, env)
  ample.trackModelUsage({ promptTokens: 6000, completionTokens: 1000 })
  assert.equal(fitEvaluationRequest({ budget: ample }, req, env).maxTokens, first.maxTokens)
  const fitted = fitEvaluationRequest({ budget }, req, env)
  assert.ok(fitted.maxTokens > 0 && fitted.maxTokens < 2500)
  assert.equal(fitEvaluationRequest({ budget }, { ...req, maxTokens:120 }, env).maxTokens, 120)
  budget.consumeModelCall()
  assert.throws(() => fitEvaluationRequest({ budget }, req, env), { code: 'MODEL_BUDGET_EXCEEDED' })
  const restored = { status:'completed', evalOutputCap:fitted.maxTokens }
  assert.equal(fitEvaluationRequest({ budget, restoredModelInvocation:restored }, req, env).maxTokens, fitted.maxTokens)
})

test('explicit project checks cannot be settled by readback, another directory, a targeted script or an earlier epoch', () => {
  let verified = []
  const state = { job: { origin: 'chat' }, executionIntentText: 'Fix the total and run npm test.',
    mutationExecutionObserved: true, executionScope: { projectDirectory: '/app' },
    taskWork: { snapshot: () => ({ taskVerificationRepair: { mutationEpoch: 3, verified } }) } }
  const good = { kind:'test', cwd:'/app', coverage:'cwd', verifierFamily:'package-script:npm:test', verifiedEpoch:3 }
  assert.equal(missingRequestedCheck(state), 'test')
  for (const override of [{cwd:'/other'}, {coverage:'targeted'}, {verifierFamily:'package-script:pnpm:test'}, {verifiedEpoch:2}]) {
    verified = [{ ...good, ...override }]
    assert.equal(missingRequestedCheck(state), 'test')
  }
  verified = [good]
  assert.equal(missingRequestedCheck(state), null)
  verified = []
  for (const executionIntentText of ['Do not run npm test.', 'Tell me how to run npm test', '只修改，不要运行 npm test', 'Run npm test -- foo.test.js']) {
    assert.equal(missingRequestedCheck({ ...state, executionIntentText }), null)
  }
  assert.equal(missingRequestedCheck({ ...state, executionIntentText:'修改后运行 npm run lint。' }), 'lint')
  assert.equal(missingRequestedCheck({ ...state, toolsConfig: { hostVerificationHandoff:'project_tests_by_host', allowed:['read_file','edit_file'] } }), null)
})

test('planning does not impose a stream cutoff by default and operator overrides stay explicit', () => {
  for (const chars of [8000, 12000, 32000, 64000, 80000]) {
    const step = { ...plan, chars }
    assert.equal(configuredStepLimit({}, step, null, {}), undefined)
    assert.equal(configuredStepLimit({}, step, null, { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '0' }), undefined)
    assert.equal(configuredStepLimit({}, step, null, { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '23000' }), 23000)
  }
})
