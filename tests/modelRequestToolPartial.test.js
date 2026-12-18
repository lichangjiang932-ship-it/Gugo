import assert from 'node:assert/strict'
import test from 'node:test'
import { callStreamingModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { modelRequestDiagnosticsSchema } from '../shared/modelRequestDiagnosticsSchema.js'
import { normalizePublicModelRequestDiagnostics } from '../shared/turnEventProjection.js'

const PROVIDER_ENV = {
  MODEL_BASE_URL: 'https://partial-outcome.example/v1',
  MODEL_NAME: 'fixture-model',
}
const USER = 'fixture-tool-argument-outcome'
const PROMPT = 'Create the sample file from these test inputs.'
const SECRET_FIXTURE = 'synthetic-raw-argument-only'
const toolSpecs = SERVER_TOOL_SPECS.filter(spec => spec.function.name === 'write_file')
const sse = event => 'data: ' + JSON.stringify(event) + '\n\n'
const frame = delta => ({ choices: [{ delta, finish_reason: null }] })

function unknownToolRequest({ includeArgs = true } = {}) {
  const status = { sends: 0, tools: 0, state: null }
  const partialArgs = '{"path":"sample.txt","content":"' + SECRET_FIXTURE
  const seq = [
    frame({ content: 'Visible fixture progress.' }),
    ...(includeArgs ? [frame({ tool_calls: [{
      index: 0, id: 'fixture-tool', type: 'function',
      function: { name: 'write_file', arguments: partialArgs },
    }] })] : []),
    { error: { message: 'Synthetic upstream response stopped.' } },
  ]
  const loop = runToolsLoop({
    job: { id: 'fixture-outcome', origin: 'chat', userId: USER, prompt: PROMPT, userPrompt: PROMPT },
    step: { id: 'fixture-step', kind: 'chat' },
    intentMode: 'execute',
    messages: [{ role: 'user', content: PROMPT }],
    maxIters: 4, toolSpecs, enableToolHooks: false,
    saveCheckpoint: async (checkpoint) => { status.state = structuredClone(checkpoint); return true },
    executeTool: async () => { status.tools++; assert.fail('No incomplete write may execute.') },
    runModel: request => callStreamingModelWithTools({
      ...request,
      env: PROVIDER_ENV,
      fetchImpl: async () => {
        status.sends++
        assert.equal(status.sends, 1, 'This uncertain request must not be automatically resent.')
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(seq.map(sse).join('')))
            controller.close()
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    }),
  })
  return { loop, status, partialChars: partialArgs.length }
}

test('an upstream error with incomplete write arguments keeps scoped progress and does not run or retry the tool', async () => {
  const { loop, status, partialChars } = unknownToolRequest()
  await assert.rejects(loop, error => {
    assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(error.retryable, false)
    assert.equal(error.unsafeToReplay, true)
    assert.equal(error.requiresUserVerification, true)
    const diagnostics = modelRequestDiagnosticsSchema.parse(error.modelRequestDiagnostics)
    assert.equal(diagnostics.upstreamCode, 'MODEL_UPSTREAM_ERROR')
    assert.equal(diagnostics.transportPhase, 'response')
    assert.equal(diagnostics.timeoutMs, undefined)
    assert.equal(diagnostics.toolArgumentsChars, partialChars)
    assert.doesNotMatch(JSON.stringify(diagnostics), new RegExp(SECRET_FIXTURE, 'u'))
    return true
  })
  assert.equal(status.sends, 1)
  assert.equal(status.tools, 0)
  assert.equal(status.state.modelInvocation.status, 'in_flight')
  assert.equal(status.state.modelInvocation.modelRequestDiagnostics.toolArgumentsChars, partialChars)
  assert.deepEqual(status.state.toolCalls, [])
})

test('an error without tool-argument evidence preserves the previous metadata shape', async () => {
  const { loop, status } = unknownToolRequest({ includeArgs: false })
  await assert.rejects(loop, error => {
    assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    const diagnostics = modelRequestDiagnosticsSchema.parse(error.modelRequestDiagnostics)
    assert.equal(diagnostics.toolArgumentsChars, undefined)
    assert.equal(diagnostics.contentRetained, true)
    return true
  })
  assert.equal(status.sends, 1)
  assert.equal(status.tools, 0)
})

test('public diagnostics reject malformed counts and never include raw tool arguments', () => {
  for (const invalid of [-1, 0, 2_000_001, 1.5, '1289', { raw: SECRET_FIXTURE }]) {
    const output = normalizePublicModelRequestDiagnostics({
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
      toolArgumentsChars: invalid,
      arguments: SECRET_FIXTURE,
    })
    assert.equal(output.toolArgumentsChars, undefined)
    assert.equal(output.arguments, undefined)
  }
})
