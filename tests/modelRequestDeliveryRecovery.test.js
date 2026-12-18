import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createUser } from '../server/db.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnArtifact, listTurnArtifacts } from '../server/services/turnArtifactStore.js'

const scope = {
  userId: 'delivery-recovery-fixture-user',
  sessionId: 'delivery-recovery-fixture-session',
  turnId: 'delivery-recovery-fixture-turn',
}
const artifactId = 'fixture-owned-html'
const filename = 'status.html'
const prompt = 'Create and deliver a downloadable HTML file named status.html.'
const selectedName = ['create_html_app', 'set_deliverables', 'write_file']
const partialToolId = 'fixture-unfinished-tool'
const finalText = 'The downloadable HTML file is ready.'

const toolReply = (id, name, args) => ({
  content: '',
  toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  finishReason: 'tool_calls',
})

function authoritativeCompletion(invocation) {
  return {
    contractVersion: 1,
    source: 'provider',
    outcome: 'completed',
    authoritative: true,
    receipt: { lookupId: 'fixture-terminal-provider-response' },
    verification: {
      modelRequestId: invocation.id,
      idempotencyKey: invocation.idempotencyKey,
      requestFingerprint: invocation.fingerprint,
      providerId: invocation.providerId,
      modelName: invocation.modelName,
      configFingerprint: '',
      physicalAttemptSequence: 0,
      providerCapability: null,
    },
    response: { content: finalText, toolCalls: [], finishReason: 'stop' },
  }
}

test('the same pending delivery restores the exact tool order and preserves its verified HTML after reconciliation', async (t) => {
  createUser({ id: scope.userId, email: 'delivery-recovery-fixture@example.invalid' })
  upsertSession({ id: scope.sessionId, userId: scope.userId, title: 'Isolated delivery recovery fixture' })
  const toolSpecs = SERVER_TOOL_SPECS.filter((spec) => selectedName.includes(spec.function.name))
  const base = {
    job: {
      id: scope.turnId, userId: scope.userId, sessionId: scope.sessionId, origin: 'chat', prompt,
      userPrompt: prompt, modelName: 'fixture-model', modelProviderId: 'fixture-provider', modelConfigRevision: 1,
    },
    step: { id: scope.turnId, kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    maxIters: 8, intentMode: 'execute', enableToolHooks: false, toolSpecs,
    requestToolApproval: ({ args, toolCallId }) => ({ proceed: true, args, approvalId: 'fixture-approved-' + toolCallId }),
  }
  let sends = 0
  let toolExecutions = 0
  let pending
  let terminalToolOrder
  await assert.rejects(() => runToolsLoop({
    ...base,
    saveCheckpoint: async (state, meta) => {
      if (meta.boundary === 'model-request-diagnostics') pending = structuredClone(state)
      return true
    },
    executeTool: async ({ name }) => {
      toolExecutions += 1
      assert.equal(name, 'create_html_app')
      const url = '/api/artifacts/' + filename
      appendTurnArtifact({ ...scope, id: artifactId, type: 'html', title: filename, filename, url })
      return { ok: true, artifactId, filename, url }
    },
    runModel: async ({ modelRequestId, tools }) => {
      sends += 1
      if (sends === 1) return toolReply('make-html', 'create_html_app', {
        title: 'Status', html: '<!doctype html><html><body><main>Ready</main></body></html>',
      })
      if (sends === 2) return toolReply('select-html', 'set_deliverables', { artifact_ids: [artifactId] })
      assert.equal(sends, 3)
      terminalToolOrder = tools.map((tool) => tool.function.name)
      throw Object.assign(new Error('Fixture upstream stream interrupted before final delivery'), {
        code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', modelRequestId,
        retryable: false, unsafeToReplay: true, requiresUserVerification: true,
        transportPhase: 'response', upstreamCode: 'MODEL_UPSTREAM_ERROR',
        partialGeneration: { content: 'The file was prepared.', streamed: true, toolCalls: [{
          id: partialToolId, function: { name: 'write_file', arguments: '{"path":"partial' },
        }] },
      })
    },
  }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
  assert.ok(pending)
  assert.equal(pending.modelInvocation.status, 'in_flight')
  assert.equal(pending.modelInvocation.response, undefined)
  assert.doesNotMatch(JSON.stringify(pending.toolCalls), new RegExp(partialToolId, 'u'))
  assert.deepEqual(pending.artifactIds, [artifactId])
  assert.deepEqual(pending.deliveryArtifactIds, [artifactId])
  assert.deepEqual(pending.completionGuards.artifactProvenance, [
    { artifactId, toolName: 'create_html_app', verified: true },
  ])

  const resumed = {
    ...base,
    loadCheckpoint: async () => structuredClone(pending),
    runModel: async () => {
      sends += 1
      assert.fail('Do not send another RPC for this incomplete, ambiguous request.')
    },
    executeTool: async () => {
      toolExecutions += 1
      assert.fail('Do not dispatch a partial or previously completed tool call.')
    },
  }

  await t.test('ambiguous response without trusted reconciliation still blocks', async () => {
    await assert.rejects(() => runToolsLoop(resumed), {
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', retryable: false, unsafeToReplay: true,
    })
    assert.deepEqual(terminalToolOrder, selectedName)
    assert.deepEqual(pending.compactionCheckpoint.toolOrder, terminalToolOrder)
  })

  await t.test('current catalog membership and same-name schemas must still match', async () => {
    const changedSpec = toolSpecs.map((spec) => (spec.function.name === 'write_file'
      ? { ...spec, function: { ...spec.function, description: 'A genuinely different tool schema.' } } : spec))
    for (const currentSpecs of [changedSpec, toolSpecs.filter((spec) => spec.function.name !== 'write_file')]) {
      await assert.rejects(() => runToolsLoop({
        ...resumed,
        toolSpecs: currentSpecs,
        reconcileModelRequest: async () => assert.fail('Do not reconcile a genuinely changed context.'),
      }), { code: 'MODEL_REQUEST_CONTEXT_DRIFT', unsafeToReplay: true })
    }
  })

  await t.test('foreign response identity cannot reconcile the saved invocation', async () => {
    await assert.rejects(() => runToolsLoop({
      ...resumed,
      reconcileModelRequest: async (invocation) => {
        const completion = authoritativeCompletion(invocation)
        completion.verification.requestFingerprint = '1'.repeat(64)
        return completion
      },
    }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', unsafeToReplay: true })
  })

  await t.test('a verified completed response finishes without repeat work', async () => {
    let reconciled
    const result = await runToolsLoop({
      ...resumed,
      reconcileModelRequest: async (invocation) => {
        assert.equal(invocation.id, pending.modelInvocation.id)
        assert.equal(invocation.fingerprint, pending.modelInvocation.fingerprint)
        return authoritativeCompletion(invocation)
      },
      saveCheckpoint: async (state, meta) => {
        if (meta.boundary === 'model-request-reconciled') reconciled = structuredClone(state)
        return true
      },
    })
    assert.equal(result.incomplete, undefined)
    assert.equal(result.text, finalText)
    assert.equal(reconciled.modelInvocation.status, 'completed')
    assert.equal(reconciled.modelInvocation.id, pending.modelInvocation.id)
    assert.deepEqual(reconciled.completionGuards.artifactProvenance, pending.completionGuards.artifactProvenance)
    assert.deepEqual(result.artifactIds, [artifactId])
    assert.deepEqual(result.deliveryArtifactIds, [artifactId])
    assert.deepEqual(listTurnArtifacts(scope).map(({ id }) => id), [artifactId])
  })

  assert.equal(sends, 3)
  assert.equal(toolExecutions, 1)
})
