import assert from 'node:assert/strict'
import test from 'node:test'
import { computeSessionStats } from '../src/lib/sessionStats.js'

const assistant = (meta) => ({ role: 'assistant', meta })

function observation(overrides = {}) {
  return {
    version: 1, stage: 'completed', requestId: 'request-1', physicalAttempt: 1,
    modelName: 'observed-model', providerId: 'observed-provider',
    configuredModelName: 'other-model', configuredProviderId: 'other-provider', configRevision: 1,
    contextWindow: 1000, inputEstimatedTokens: 450, inputTokens: 500, retainedEstimatedTokens: 700,
    ...overrides,
  }
}

test('session statistics use the latest valid request input and never count retained or estimated context in usage', () => {
  const stats = computeSessionStats([
    assistant({ modelContextUsage: observation() }),
    assistant({ modelContextUsage: observation({ requestId: 'latest', stage: 'prepared', inputTokens: null, inputEstimatedTokens: 0 }) }),
    assistant({ modelContextUsage: observation({ stage: 'retained', inputTokens: null, inputEstimatedTokens: null }) }),
    assistant({ modelContextUsage: observation({ inputTokens: true }), modelUsage: { promptTokens: 23 } }),
  ])

  assert.equal(stats.latestContext.turnIndex, 2)
  assert.equal(stats.latestContext.modelName, 'observed-model')
  assert.equal(stats.latestContext.inputTokens, null)
  assert.equal(stats.latestContext.inputEstimatedTokens, 0)
  assert.equal(stats.latestContext.contextWindow, 1000)
  assert.equal(stats.totalInputTokens, 23)
  assert.equal(stats.totalOutputTokens, null)
})

test('request composition counters require exact request and physical-attempt identity', () => {
  const wire = {
    version: 1, stage: 'wire', comparisonScope: 'same_owner_endpoint_model_config', prefixKind: 'leading_instructions',
    available: true, truncated: false, bodyBytes: 12000, ownerScopeFingerprint: null, endpointFingerprint: null,
    modelFingerprint: null, configFingerprint: null, bodyFingerprint: null, prefixFingerprint: null, toolsFingerprint: null,
    identityComparable: false, prefixBlocks: 2, messageCount: 6, toolCount: 0,
  }
  const meta = { modelContextUsage: observation(), modelWireDiagnostics: wire, modelPhysicalAttempt: 1, modelRequestId: 'request-1' }
  const latest = (overrides) => computeSessionStats([assistant({ ...meta, ...overrides })]).latestContext
  assert.deepEqual(latest({}).wireCounts, { messages: 6, toolDefinitions: 0 })
  assert.equal(latest({ modelPhysicalAttempt: 2 }).wireCounts, null)
  assert.equal(latest({ modelRequestId: null }).wireCounts, null)
  assert.equal(latest({ modelWireDiagnostics: { ...wire, truncated: true } }).wireCounts, null)
  assert.equal(latest({ modelWireDiagnostics: { ...wire, messageCount: '6' } }).wireCounts, null)
})

test('reported totals choose one usage source per turn and count real zero toward field coverage', () => {
  const stats = computeSessionStats([
    assistant({ turnModelUsage: { promptTokens: 20, cacheHitTokens: 0 }, modelUsage: { promptTokens: 15, completionTokens: 99, cacheHitTokens: 8 } }),
    assistant({ turnModelUsage: { promptTokens: false }, modelUsage: { promptTokens: 30, completionTokens: 0, cacheHitTokens: 12 } }),
    assistant({ modelUsage: { promptTokens: 0, completionTokens: '', cacheHitTokens: 1 } }),
    assistant({ modelContextUsage: observation(), modelUsage: { promptTokens: null, cacheHitTokens: false } }),
  ])

  assert.equal(stats.totalInputTokens, 50)
  assert.equal(stats.totalOutputTokens, 0)
  assert.equal(stats.totalCacheHitTokens, 12)
  assert.deepEqual(stats.turns.map(({ usageSource, outputTokens, cacheHitTokens }) => [usageSource, outputTokens, cacheHitTokens]), [
    ['turn', null, 0], ['legacy', 0, 12], ['legacy', null, null], [null, null, null],
  ])
  assert.deepEqual(stats.coverage, { turnUsage: 1, legacyUsage: 2, input: 3, output: 1, cache: 2, duration: 0, firstReply: 0 })
  assert.equal(computeSessionStats([null, assistant({})]).totalInputTokens, null)
  assert.equal(computeSessionStats(null).latestContext, null)
})

test('elapsed time prefers turn anchors while first reply uses only the projected request signal', () => {
  const stats = computeSessionStats([
    assistant({ turnStartedAt: 1000, turnCompletedAt: 3000, latency: 15, modelTiming: { version: 1, startedAt: 1200, firstPublicAt: 1600 } }),
    assistant({ latency: 0, modelTiming: { version: 1, startedAt: 1200, firstProgressAt: 1600 } }),
    assistant({ turnStartedAt: 2000, turnCompletedAt: 1000, latency: 999, modelTiming: { version: 1, startedAt: 1200, firstPublicAt: 1000 } }),
    assistant({ paused: true, turnStartedAt: 1000, turnCompletedAt: 1000, latency: 0 }),
    assistant({ streaming: true, latency: 1000, modelTiming: { version: 1, startedAt: 2500, firstPublicAt: 2500 } }),
    assistant({ latency: null }),
  ])

  assert.equal(stats.totalDurationMs, 2000)
  assert.equal(stats.coverage.duration, 2)
  assert.equal(stats.averageFirstReplyMs, 200)
  assert.equal(stats.coverage.firstReply, 2)
  assert.deepEqual(stats.turns.map(({ durationMs, firstReplyMs }) => [durationMs, firstReplyMs]), [
    [2000, 400], [0, null], [null, null], [null, null], [null, 0], [null, null],
  ])
})

test('dsh-context telemetry aggregates IO categories, shell commands, cache hit, TPS, composition, and timeline', () => {
  const stats = computeSessionStats([
    { role: 'user', content: 'Inspect git status and edit app.js' },
    {
      role: 'assistant',
      content: 'Updated app.js after checking git status.',
      meta: {
        modelName: 'deepseek-chat',
        skillId: 'code-review',
        turnModelUsage: { promptTokens: 1000, completionTokens: 200, cacheHitTokens: 800 },
        modelContextUsage: observation({ inputTokens: 1000, contextWindow: 100_000 }),
        turnStartedAt: 1000,
        turnCompletedAt: 4000,
        modelTiming: { version: 1, startedAt: 1000, firstPublicAt: 1500 },
        toolCalls: [
          { name: 'read_file', status: 'success', startedAt: 1600, completedAt: 1900, args: { path: 'app.js' }, result: 'const a = 1' },
          { name: 'edit_file', status: 'success', startedAt: 2000, completedAt: 2200, args: { path: 'app.js' }, result: 'ok' },
          { name: 'bash_exec', status: 'success', startedAt: 2300, completedAt: 2800, args: { command: 'git status --short' }, result: 'M app.js' },
          { name: 'Agent', status: 'success', startedAt: 2900, completedAt: 3100, args: { prompt: 'review' }, result: 'clean' },
        ],
      },
    },
  ], { contextUsage: { systemTokens: 200, toolSpecTokens: 300 } })

  assert.equal(stats.ioCounts.user, 1)
  assert.equal(stats.ioCounts.read, 1)
  assert.equal(stats.ioCounts.write, 1)
  assert.equal(stats.skillLoadCount, 1)
  assert.equal(stats.answerCount, 1)
  assert.equal(stats.commandExecutions.runs, 1)
  assert.deepEqual(stats.commandExecutions.top, [['git', 1]])
  assert.equal(stats.subagentSummary.count, 1)
  assert.equal(stats.cacheHitPercent, 80)
  assert.ok(stats.tps > 0)
  assert.ok(stats.tokenBreakdown.length >= 3)
  assert.ok(stats.timingBreakdown.spans.length >= 2)
  assert.equal(stats.currentComposition.window, 100_000)
  assert.equal(stats.currentComposition.reserve.threshold, 75_000)
  assert.equal(stats.timelinePoints.length, 1)
})
