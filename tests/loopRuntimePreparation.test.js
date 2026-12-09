import assert from 'node:assert/strict'
import test from 'node:test'

import { createUser } from '../server/db.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnArtifact } from '../server/services/turnArtifactStore.js'
import { createLoopContext } from '../server/services/loop/context.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopHeuristics.js'
import {
  consumePreparedToolsLoopTerminalOutcome,
  executePreparedToolsLoop,
  prepareToolsLoopRuntime,
  runToolsLoopCore,
  usePreparedToolsLoopRuntime,
} from '../server/services/loop/runtime.js'

function runtimeContext(text = 'prepared loop complete', overrides = {}) {
  return createLoopContext({
    job: {
      id: 'prepared-loop-runtime',
      userId: 'prepared-loop-user',
      origin: 'job',
      prompt: 'Answer once.',
    },
    step: { id: 'prepared-loop-step', kind: 'chat' },
    messages: [{ role: 'user', content: 'Answer once.' }],
    toolSpecs: [],
    maxIters: 1,
    runModel: async () => ({ content: text, toolCalls: [] }),
    ...overrides,
  })
}

function hasCode(code) {
  return (error) => {
    assert.equal(error?.code, code)
    assert.equal(error?.retryable, false)
    return true
  }
}

test('prepared Tools Loop runtime is opaque and executes the initialized state once', async () => {
  const context = runtimeContext()
  const prepared = await prepareToolsLoopRuntime(context)

  assert.equal(Object.isFrozen(prepared), true)
  assert.equal(Object.getPrototypeOf(prepared), null)
  assert.deepEqual(Reflect.ownKeys(prepared), [])
  const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
  assert.deepEqual(terminal, { terminal: false })
  assert.equal(Object.isFrozen(terminal), true)
  assert.equal(usePreparedToolsLoopRuntime(prepared, (state) => {
    assert.strictEqual(state.context, context)
    assert.equal(state.iter, 0)
    assert.equal(state.maxIters, 1)
    assert.equal(state.iteration, null)
    return 'initialized'
  }), 'initialized')

  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'prepared loop complete')
  await assert.rejects(
    executePreparedToolsLoop(prepared),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
  assert.throws(
    () => usePreparedToolsLoopRuntime(prepared, () => {}),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
})

test('prepared Tools Loop runtime rejects forged handles and reentrant consumption', async () => {
  const forged = Object.freeze(Object.create(null))
  assert.throws(
    () => consumePreparedToolsLoopTerminalOutcome(forged),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )
  await assert.rejects(
    executePreparedToolsLoop(forged),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )
  assert.throws(
    () => usePreparedToolsLoopRuntime(forged, null),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_INVALID'),
  )

  const prepared = await prepareToolsLoopRuntime(runtimeContext('reentrant guard complete'))
  assert.throws(
    () => usePreparedToolsLoopRuntime(prepared, () => {
      usePreparedToolsLoopRuntime(prepared, () => {})
    }),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
  assert.throws(
    () => usePreparedToolsLoopRuntime(prepared, null),
    hasCode('TOOLS_LOOP_RUNTIME_OPERATION_INVALID'),
  )
  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'reentrant guard complete')
})

test('runToolsLoopCore composes preparation and one-shot execution', async () => {
  const result = await runToolsLoopCore(runtimeContext('composed loop complete'))
  assert.equal(result.text, 'composed loop complete')
})

test('prepared execution preserves an initialization-phase terminal outcome', async () => {
  let modelCalls = 0
  const restoredText = '已恢复终止结果。'
  const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'already completed' }],
        toolCalls: [],
        artifactIds: [],
        iterations: 2,
        final: {
          text: restoredText,
          incomplete: true,
          iterations: 2,
        },
      },
    }),
    runModel: async () => {
      modelCalls += 1
      return { content: 'unexpected model result', toolCalls: [] }
    },
  }))

  const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
  assert.equal(Object.isFrozen(terminal), true)
  assert.deepEqual(Reflect.ownKeys(terminal), ['terminal', 'value'])
  assert.equal(terminal.terminal, true)
  const result = await terminal.value
  assert.equal(result.text, restoredText)
  assert.equal(result.resumed, true)
  assert.equal(result.iterations, 2)
  assert.equal(modelCalls, 0)
  await assert.rejects(
    executePreparedToolsLoop(prepared),
    hasCode('TOOLS_LOOP_RUNTIME_PREPARED_STALE'),
  )
})

test('restored terminal checkpoints follow the current runtime locale', async (t) => {
  const cases = [
    {
      locale: 'en',
      restoredText: '任务尚未完成。请重试。',
      expected: /The task is incomplete/i,
      rejected: /[\u3400-\u9fff]/u,
    },
    {
      locale: 'zh',
      restoredText: 'The task is incomplete. Retry to continue.',
      expected: /任务尚未完成/u,
      rejected: /The task is incomplete/i,
    },
  ]

  for (const scenario of cases) {
    await t.test(scenario.locale, async () => {
      let modelCalls = 0
      const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
        job: {
          id: `restored-terminal-${scenario.locale}`,
          userId: `restored-terminal-${scenario.locale}-user`,
          origin: 'job',
          locale: scenario.locale,
          prompt: 'Answer once.',
        },
        loadCheckpoint: async () => ({
          state: {
            messages: [{ role: 'user', content: 'already completed' }],
            toolCalls: [],
            artifactIds: [],
            iterations: 2,
            final: {
              text: scenario.restoredText,
              incomplete: true,
              reason: 'legacy_incomplete',
              iterations: 2,
            },
          },
        }),
        runModel: async () => {
          modelCalls += 1
          return { content: 'unexpected model result', toolCalls: [] }
        },
      }))

      const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
      assert.equal(terminal.terminal, true)
      const result = await terminal.value
      assert.match(result.text, scenario.expected)
      assert.doesNotMatch(result.text, scenario.rejected)
      assert.equal(result.resumed, true)
      assert.equal(modelCalls, 0)
    })
  }
})

test('restored clarification prose follows the current runtime locale', async (t) => {
  const cases = [
    {
      locale: 'en',
      restoredText: '请提供缺少的范围。',
      expected: /More information is required/i,
      rejected: /[\u3400-\u9fff]/u,
    },
    {
      locale: 'zh',
      restoredText: 'Please provide the missing scope.',
      expected: /需要你补充信息/u,
      rejected: /Please provide the missing scope/i,
    },
  ]

  for (const scenario of cases) {
    await t.test(scenario.locale, async () => {
      const prepared = await prepareToolsLoopRuntime(runtimeContext('must not run', {
        job: {
          id: `restored-clarification-${scenario.locale}`,
          userId: `restored-clarification-${scenario.locale}-user`,
          origin: 'job',
          locale: scenario.locale,
          prompt: 'Answer once.',
        },
        loadCheckpoint: async () => ({
          state: {
            messages: [{ role: 'user', content: 'already paused' }],
            toolCalls: [],
            artifactIds: [],
            iterations: 2,
            final: {
              text: scenario.restoredText,
              paused: true,
              iterations: 2,
              clarification: {
                question: scenario.restoredText,
                message: scenario.restoredText,
                why: scenario.restoredText,
                blocker_kind: 'missing_info',
                options: ['npm run test'],
              },
            },
          },
        }),
      }))

      const terminal = consumePreparedToolsLoopTerminalOutcome(prepared)
      assert.equal(terminal.terminal, true)
      const result = await terminal.value
      assert.match(result.text, scenario.expected)
      assert.match(result.clarification.question, scenario.expected)
      assert.match(result.clarification.message, scenario.expected)
      assert.equal(result.clarification.why, '')
      assert.deepEqual(result.clarification.options, ['npm run test'])
      assert.doesNotMatch(result.text, scenario.rejected)
      assert.equal(result.resumed, true)
    })
  }
})

test('restored successful final without a current evidence review re-enters the model loop', async () => {
  let modelCalls = 0
  let reviewPromptObserved = false
  const prepared = await prepareToolsLoopRuntime(runtimeContext('unused', {
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'Apply and verify the requested fix.' }],
        toolCalls: [],
        artifactIds: [],
        iterations: 0,
        completionGuards: {
          executionEvidenceObserved: true,
          mutationExecutionObserved: true,
        },
        final: {
          text: 'stale unreviewed completion',
          iterations: 1,
        },
      },
    }),
    runModel: async ({ messages }) => {
      modelCalls += 1
      reviewPromptObserved = messages.some((message) => (
        String(message?.content || '').includes('[FINAL ANSWER EVIDENCE REVIEW REQUIRED]')
      ))
      return { content: 'reviewed recovery completion', toolCalls: [] }
    },
  }))

  assert.deepEqual(consumePreparedToolsLoopTerminalOutcome(prepared), { terminal: false })
  const result = await executePreparedToolsLoop(prepared)
  assert.equal(result.text, 'reviewed recovery completion')
  assert.equal(modelCalls, 1)
  assert.equal(reviewPromptObserved, true)
})

function unselectedArtifactLoopOptions(suffix) {
  const userId = `prepared-artifact-user-${suffix}`
  const sessionId = `prepared-artifact-session-${suffix}`
  const turnId = `prepared-artifact-turn-${suffix}`
  const artifactId = `prepared-artifact-${suffix}`
  const createDocx = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'create_docx')
  return {
    job: {
      id: turnId,
      userId,
      sessionId,
      origin: 'chat',
      prompt: 'Create and deliver the final Word document.',
      userPrompt: 'Create and deliver the final Word document.',
    },
    step: { id: turnId, kind: 'chat' },
    messages: [{ role: 'user', content: 'Create and deliver the final Word document.' }],
    toolSpecs: [createDocx],
    maxIters: 3,
    loadCheckpoint: async () => ({
      state: {
        messages: [{ role: 'user', content: 'Create and deliver the final Word document.' }],
        toolCalls: [],
        artifactIds: [artifactId],
        iterations: 0,
        completionGuards: {
          activeArtifactTools: ['create_docx'],
          requiredArtifactTools: ['create_docx'],
          artifactProvenance: [{
            artifactId,
            toolName: 'create_docx',
            verified: true,
            artifactType: 'docx',
          }],
          executionEvidenceObserved: true,
          mutationExecutionObserved: true,
        },
        final: {
          text: 'stale completion without deliverable selection',
          iterations: 1,
        },
      },
    }),
  }
}

test('restored successful final with an unselected artifact enters set_deliverables first', async () => {
  let modelCalls = 0
  const forcedToolChoices = []
  const prepared = await prepareToolsLoopRuntime(createLoopContext({
    ...unselectedArtifactLoopOptions('prose'),
    runModel: async ({ toolChoice }) => {
      modelCalls += 1
      forcedToolChoices.push(toolChoice?.function?.name || null)
      return { content: 'completion attempted without selecting the recovered artifact', toolCalls: [] }
    },
  }))

  assert.deepEqual(consumePreparedToolsLoopTerminalOutcome(prepared), { terminal: false })
  const result = await executePreparedToolsLoop(prepared)
  assert.notEqual(result.text, 'stale completion without deliverable selection')
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'deliverable_selection_missing')
  assert.ok(modelCalls > 0)
  assert.deepEqual(forcedToolChoices, Array(modelCalls).fill('set_deliverables'))
})

async function runDeliverableSelectionAttempts(options, attempts, restored = null) {
  const requests = []
  const outcomes = []
  const checkpoints = []
  let dispatches = 0
  const prepared = await prepareToolsLoopRuntime(createLoopContext({
    ...options,
    maxIters: 1,
    ...(restored ? { loadCheckpoint: async () => ({ state: structuredClone(restored) }) } : {}),
    saveCheckpoint: async (state) => { checkpoints.push(structuredClone(state)); return true },
    onToolCompleted: async ({ result }) => { outcomes.push(result.code) },
    executeTool: async () => { dispatches += 1; return { ok: false, code: 'fixture_must_not_dispatch' } },
    runModel: async ({ toolChoice }) => {
      requests.push(toolChoice?.function?.name || toolChoice || null)
      const attempt = attempts[requests.length - 1]
      return attempt ? { content: '', toolCalls: [{ id: attempt.id, type: 'function', function: {
        name: 'set_deliverables', arguments: JSON.stringify(attempt.args),
      } }] } : { content: 'Processing is finished.', toolCalls: [] }
    },
  }))
  const result = await executePreparedToolsLoop(prepared)
  return { requests, outcomes, checkpoints, result, dispatches }
}

test('schema-rejected deliverable attempts consume the two allowed tries even across restart', async () => {
  const options = unselectedArtifactLoopOptions('schema-restart')
  const first = { id: 'invalid-selection-1', args: { artifact_ids: 1 } }
  const second = { id: 'invalid-selection-2', args: { artifact_ids: 2 } }
  const original = await runDeliverableSelectionAttempts(options, [first, second])
  assert.deepEqual(original.outcomes, ['tool_arguments_validation_failed', 'tool_arguments_validation_failed'])
  assert.deepEqual(original.requests, ['set_deliverables', 'set_deliverables'])
  assert.equal(original.dispatches, 0)
  assert.equal(original.result.incomplete, true)
  assert.equal(original.result.reason, 'deliverable_selection_missing')
  assert.deepEqual(original.result.deliveryArtifactIds, [])
  const afterFirst = original.checkpoints.find(({ toolCalls }) => toolCalls?.some((call) => (
    call.id === first.id && call.checkpointStatus === 'completed'
  )))
  assert.equal(afterFirst?.completionGuards?.deliverableSelectionRetries, 1)
  assert.equal(original.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)

  const resumed = await runDeliverableSelectionAttempts(options, [second], afterFirst)
  assert.deepEqual(resumed.requests, ['set_deliverables'], 'only the one unspent attempt remains after restart')
  assert.deepEqual(resumed.outcomes, ['tool_arguments_validation_failed'])
  assert.equal(resumed.dispatches, 0)
  assert.equal(resumed.result.incomplete, true)
  assert.equal(resumed.result.reason, 'deliverable_selection_missing')
  assert.deepEqual(resumed.result.deliveryArtifactIds, [])
  assert.equal(resumed.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)
})

test('a host-rejected selection consumes only one attempt', async () => {
  const attempts = [
    { id: 'wrong-artifact-owner', args: { artifact_ids: ['not-an-owned-artifact'] } },
    { id: 'invalid-selection', args: { artifact_ids: 2 } },
  ]
  const result = await runDeliverableSelectionAttempts(unselectedArtifactLoopOptions('wrong-owner'), attempts)
  assert.deepEqual(result.outcomes, ['deliverable_artifact_scope_mismatch', 'tool_arguments_validation_failed'])
  assert.deepEqual(result.requests, ['set_deliverables', 'set_deliverables'])
  assert.equal(result.dispatches, 0)
  assert.equal(result.result.reason, 'deliverable_selection_missing')
  assert.equal(result.checkpoints.at(-1)?.completionGuards?.deliverableSelectionRetries, 2)
})

test('valid selection and safe fallback still deliver only the verified artifact owned by this turn', async () => {
  for (const fallback of [false, true]) {
    const options = unselectedArtifactLoopOptions(`verified-${fallback}`)
    const { userId, sessionId, id: turnId } = options.job
    const { state } = await options.loadCheckpoint()
    const [id] = state.artifactIds
    createUser({ id: userId, email: `delivery-${fallback}@example.invalid` })
    upsertSession({ id: sessionId, userId, title: 'Isolated delivery fixture' })
    const filename = `${id}.docx`
    appendTurnArtifact({ id, userId, sessionId, turnId, type: 'docx', title: 'Fixture', filename, url: `/api/artifacts/${filename}` })

    const result = await runDeliverableSelectionAttempts(options, [
      { id: 'invalid-selection-1', args: { artifact_ids: 1 } },
      { id: 'selection-attempt-2', args: { artifact_ids: fallback ? 2 : [id] } },
    ])
    assert.deepEqual(result.result.deliveryArtifactIds, [id])
    assert.notEqual(result.result.incomplete, true)
    assert.deepEqual(result.requests, ['set_deliverables', 'set_deliverables', null])
    assert.deepEqual(result.outcomes, [
      'tool_arguments_validation_failed', fallback ? 'tool_arguments_validation_failed' : undefined,
    ])
    assert.equal(result.dispatches, 0)
    const finalCheckpoint = result.checkpoints.at(-1)
    assert.equal(finalCheckpoint?.completionGuards?.deliverableSelectionRetries, 0)
    assert.deepEqual(finalCheckpoint?.deliveryArtifactIds, [id])
    assert.equal(finalCheckpoint?.final?.text, 'Processing is finished.')
    assert.notEqual(finalCheckpoint?.final?.incomplete, true)

    const beforeAnswer = result.checkpoints.find((state) => state.deliveryArtifactIds?.includes(id)
      && !state.modelInvocation && !state.final)
    assert.ok(beforeAnswer, 'capture the first durable choice before a final model request exists')
    const resumed = await runDeliverableSelectionAttempts(options, [], beforeAnswer)
    assert.deepEqual(resumed.requests, [null], 'exactly one normal final request after restoring the choice')
    assert.deepEqual(resumed.outcomes, [])
    assert.equal(resumed.dispatches, 0)
    assert.notEqual(resumed.result.incomplete, true)
    assert.deepEqual(resumed.result.deliveryArtifactIds, [id])
    assert.deepEqual(resumed.checkpoints.at(-1)?.deliveryArtifactIds, [id])
    assert.equal(beforeAnswer.completionGuards?.deliverableFinalAnswerIteration, beforeAnswer.iterations + 1)

    const inFlight = result.checkpoints.find((state) => state.deliveryArtifactIds?.includes(id)
      && state.modelInvocation?.status === 'in_flight')
    assert.ok(inFlight, 'capture an already-fenced final request from the same run')
    let retried = 0
    await assert.rejects(runToolsLoopCore(createLoopContext({
      ...options,
      maxIters: 1,
      loadCheckpoint: async () => ({ state: structuredClone(inFlight) }),
      runModel: async () => { retried += 1; return { content: 'Must not be requested.', toolCalls: [] } },
    })), (error) => {
      assert.ok(['MODEL_REQUEST_OUTCOME_UNKNOWN', 'MODEL_REQUEST_CONTEXT_DRIFT'].includes(error.code), error.code)
      assert.equal(error.modelRequestId, inFlight.modelInvocation.id, error.stack)
      assert.equal(error.unsafeToReplay, true)
      return true
    })
    assert.equal(retried, 0)

    const legacy = structuredClone(beforeAnswer)
    delete legacy.completionGuards.deliverableFinalAnswerIteration
    const unowned = { ...structuredClone(beforeAnswer), deliveryArtifactIds: ['outside-this-turn'] }
    const distant = structuredClone(beforeAnswer)
    distant.completionGuards.deliverableFinalAnswerIteration += 100
    for (const invalidWindow of [legacy, unowned, distant]) {
      const unavailable = await runDeliverableSelectionAttempts(options, [], invalidWindow)
      assert.deepEqual(unavailable.requests, ['none'], 'no normal answer window without both a valid slot and receipt')
      assert.equal(unavailable.result.incomplete, true)
      assert.equal(unavailable.result.reason, 'iteration_limit_reached')
      assert.deepEqual(unavailable.result.deliveryArtifactIds, [])
    }
    const terminalResult = await runDeliverableSelectionAttempts(options, [], finalCheckpoint)
    assert.deepEqual(terminalResult.requests, [])
    assert.deepEqual(terminalResult.result.deliveryArtifactIds, [id])
  }
})
