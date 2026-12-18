import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeUsageEvents } from '../server/services/localUsageReportService.js'

const event = (turnId, sequence, type, payload = {}, opt = {}) =>
  ({ userId: 'u', sessionId: 's', turnId, sequence, createdAt: 1000 * sequence, type, payload, ...opt })
const phase = (turnId, modelName, seq = 2, extra = {}) => event(turnId, seq, 'model.phase', {
  phase: 'completed', modelName, reportedModel: 'model-actual', modelRequestId: 'id-' + turnId + seq, physicalAttempt: 1,
  usage: { promptTokens: 100, completionTokens: 20, cacheHitTokens: 70, cacheMissTokens: 30, costUsd: 0.002 },
  ...extra,
})
test('quality attributes a terminal once, preserves time, model source and usage completeness', () => {
  const p = phase('one', 'group/example')
  const data = summarizeUsageEvents([
    event('one', 1, 'turn.started'), p, p, event('one', 3, 'turn.paused'), event('one', 5, 'turn.completed'),
    event('two', 1, 'turn.started'), phase('two', 'group/example'), event('two', 4, 'turn.failed', { code: 'REASONING_RUNAWAY' }),
    event('three', 1, 'turn.started'), phase('three', 'group/example'), event('three', 5, 'turn.cancelled'),
    event('four', 1, 'turn.started'), phase('four', 'group/example'), event('four', 5, 'turn.paused'),
  ].reverse())
  const row = data.byModel[0].quality
  assert.deepEqual([row.finished, row.completed, row.excluded, row.reasoningStops], [2,1,2,1])
  assert.equal(row.avgDurationMs, 3500)
  assert.equal(row.completionRate, 50)
  assert.equal(row.costUsd, 0.008)
  assert.deepEqual(row.reportedModels, ['model-actual'])
  assert.equal(data.byModel[0].cacheCoverage.hitRatePercent, 70)
})
test('mixed, partial and unknown routes do not invent successes or free usage', () => {
  const data = summarizeUsageEvents([phase('one','a'), phase('one','b',3), event('one',5,'turn.completed'),
    phase('two','a',2,{reportedModel: 'not valid?', usage: { promptTokens: 0 }}), event('two',5,'turn.completed')])
  const a = data.byModel.find(x => x.modelName === 'a').quality
  assert.equal(a.finished, 1)
  assert.equal(a.avgDurationMs, null)
  assert.equal(a.costUsd, null)
  assert.equal(data.byModel.find(x => x.modelName === 'b').quality.completionRate, null)
  assert.equal(data.qualityCoverage.mixed, 1)
})
