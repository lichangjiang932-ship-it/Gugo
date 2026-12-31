import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { callStreamingModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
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
  const attempt = invocation.providerAttempts?.at(-1)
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
      providerId: attempt?.providerId || invocation.providerId,
      modelName: attempt?.modelName || invocation.modelName,
      configFingerprint: attempt?.configFingerprint || '',
      physicalAttemptSequence: attempt?.sequence ?? 0,
      providerCapability: attempt?.providerCapability ?? null,
    },
    response: { content: finalText, toolCalls: [], finishReason: 'stop' },
  }
}

test('matched-reasoning-interrupt: reconcile a cut SSE stream and finish the ledger without replay', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matched-ledger-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const input = '[1200,-100,25]'
  fs.writeFileSync(path.join(root, 'entries.json'), input)
  const first = { path: 'balance.json', content: '{"cents":1125}' }
  const second = { path: 'count.json', content: '{"entries":3}' }
  const prompt = 'Repair the ledger balance and entry count, then verify both against the input.'
  const userId = 'matched-ledger-owner'
  const sessionId = 'matched-ledger-session'
  createUser({ id: userId, email: 'matched-ledger-owner@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Ledger repair' })
  const writes = []
  const requests = new Set()
  let checkpoint
  let interruptedId
  let received = ''
  let streamStarts = 0
  const options = {
    job: { id: 'matched-ledger', userId, sessionId, origin: 'chat', prompt, modelName: 'fixture-model', modelProviderId: 'fixture-provider' },
    step: { id: 'matched-ledger', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    toolSpecs: SERVER_TOOL_SPECS.filter(spec => ['write_file', 'read_file'].includes(spec.function.name)),
    intentMode: 'execute', enableToolHooks: false, maxIters: 6,
    requestToolApproval: ({ args, toolCallId }) => ({ proceed: true, args, approvalId: 'ledger-' + toolCallId }),
    saveCheckpoint: async state => { checkpoint = structuredClone(state); return true },
    executeTool: async ({ name, args }) => {
      assert.ok([first.path, second.path].includes(args.path))
      const file = path.join(root, args.path)
      if (name === 'read_file') return { ok: true, path: args.path, content: fs.readFileSync(file, 'utf8') }
      assert.equal(name, 'write_file')
      writes.push(args.path)
      fs.writeFileSync(file, args.content, { flag: 'wx' })
      return { ok: true, path: args.path, bytes: fs.statSync(file).size }
    },
    runModel: async request => {
      assert.ok(request.modelRequestId && !requests.has(request.modelRequestId))
      requests.add(request.modelRequestId)
      assert.ok(requests.size <= 5, 'one shared request budget across both loop invocations')
      if (requests.size === 1) return toolReply('balance', 'write_file', first)
      if (requests.size === 2) return toolReply('verify-balance', 'read_file', { path: first.path })
      if (requests.size === 4) return toolReply('verify-count', 'read_file', { path: second.path })
      if (requests.size === 5) return { content: 'Ledger verified.', toolCalls: [], finishReason: 'stop' }
      interruptedId = request.modelRequestId
      assert.equal(fs.readFileSync(path.join(root, first.path), 'utf8'), first.content)
      return callStreamingModelWithTools({
        ...request,
        env: { MODEL_NAME: 'fixture-model', MODEL_BASE_URL: 'http://127.0.0.1:43101/v1', MODEL_API_KEY: 'offline-unused' },
        onReasoningDelta: delta => { received += delta },
        fetchImpl: async () => {
          assert.equal(++streamStarts, 1)
          const frame = { choices: [{ delta: { reasoning_content: 'Count remaining entries.' } }] }
          let sent = false
          const body = new ReadableStream({
            pull(controller) {
              if (sent) return controller.error(new Error('controlled SSE cutoff'))
              sent = true
              controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
            },
          })
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
        },
      })
    },
  }
  await assert.rejects(runToolsLoop(options), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
  const pending = structuredClone(checkpoint)
  assert.equal(received, 'Count remaining entries.')
  assert.equal(pending.modelInvocation.id, interruptedId)
  assert.equal(pending.modelInvocation.status, 'in_flight')
  assert.equal(pending.modelInvocation.providerAttempts.length, 1)
  assert.ok(pending.messages.some(message => message.role === 'tool' && message.tool_call_id === 'verify-balance'))
  assert.deepEqual(writes, [first.path])
  const resume = { ...options, loadCheckpoint: async () => structuredClone(pending) }
  await assert.rejects(runToolsLoop(resume), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
  assert.equal(requests.size, 3)
  const result = await runToolsLoop({
    ...resume,
    reconcileModelRequest: async invocation => {
      assert.equal(invocation.id, interruptedId)
      assert.equal(invocation.fingerprint, pending.modelInvocation.fingerprint)
      return { ...authoritativeCompletion(invocation), response: toolReply('count', 'write_file', second) }
    },
  })
  assert.equal(result.text, 'Ledger verified.')
  assert.equal(requests.size, 5)
  assert.equal(streamStarts, 1)
  assert.deepEqual(writes, ['balance.json', 'count.json'])
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  assert.equal(read('entries.json'), input)
  const entries = JSON.parse(input)
  assert.deepEqual(JSON.parse(read('balance.json')), { cents: entries.reduce((sum, n) => sum + n, 0) })
  assert.deepEqual(JSON.parse(read('count.json')), { entries: entries.length })
})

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
