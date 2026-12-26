import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocx, createPdf, createXlsx } from '../server/services/artifactGen.js'
import { executeGeneratedArtifactTool } from '../server/services/loop/heuristics/generatedArtifactExecutor.js'
import { getDefaultToolDispatch } from '../server/services/toolDispatchCapabilities.js'
import { knownFailedSideEffectOutcome } from '../server/services/loop/runtimeToolStop.js'
import { parseModelProviderResponse } from '../server/adapters/modelProviderResponse.js'
import { modelProviderResponseEvents } from '../server/adapters/modelNonStreaming.js'
import { callBackgroundModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'
import {
  isLocalMutationCall,
  isReadOnlyNodeProbeCall,
  isReadOnlyPackageProbeCommand,
  isReadOnlyPythonVerificationCall,
} from '../server/services/loop/heuristics/mutationClassification.js'
import { runLoopWithStreamTimeoutRecovery } from '../server/services/turnStreamTimeoutRecovery.js'

test('createDocx, createXlsx, and createPdf mark pre-write validation failures as known failed', async () => {
  const failures = [
    () => createDocx({ title: 'Empty', paragraphs: [] }),
    () => createXlsx({ title: 'Empty', sheets: [] }),
    () => createPdf({
      title: 'Invalid image',
      blocks: [{ type: 'paragraph', text: 'Body' }],
      images: [{ path: '' }],
    }),
    () => executeGeneratedArtifactTool({
      toolDispatch: getDefaultToolDispatch(),
      name: 'create_docx',
      args: { title: 'Invalid image', paragraphs: [{ text: 'Body' }], images: [{ path: '' }] },
      job: { id: 'job-docx', userId: null },
      step: { id: 'step-docx' },
    }),
    () => executeGeneratedArtifactTool({
      toolDispatch: getDefaultToolDispatch(),
      name: 'create_xlsx',
      args: { title: 'Invalid image', sheets: [{ name: 'S1', rows: [['a']] }], images: [{ path: '' }] },
      job: { id: 'job-xlsx', userId: null },
      step: { id: 'step-xlsx' },
    }),
    () => executeGeneratedArtifactTool({
      toolDispatch: getDefaultToolDispatch(),
      name: 'create_pdf',
      args: { title: 'Invalid image', blocks: [{ type: 'paragraph', text: 'Body' }], images: [{ path: '' }] },
      job: { id: 'job-pdf', userId: null },
      step: { id: 'step-pdf' },
    }),
  ]

  for (const invoke of failures) {
    let caught = null
    try {
      await invoke()
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error, 'expected pre-write validation failure')
    const proof = knownFailedSideEffectOutcome(caught)
    assert.ok(proof, `pre-write failure must carry known-failed proof: ${caught.message}`)
    assert.equal(proof.ok, false)
  }
})

test('non-streaming and JSON-fallback model responses preserve reasoning_content for OpenAI-compatible models', async () => {
  const payload = {
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: '',
        reasoning_content: 'Need to inspect package.json before replying.',
        tool_calls: [{
          id: 'call_reason_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"package.json"}' },
        }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  }

  const parsed = parseModelProviderResponse(payload, { kind: 'openai-compatible' })
  assert.equal(parsed.reasoning, 'Need to inspect package.json before replying.')

  const plainParsed = parseModelProviderResponse({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  }, { kind: 'openai-compatible' })
  assert.equal('reasoning' in plainParsed, false)

  const events = [...modelProviderResponseEvents(payload, { kind: 'openai-compatible' })]
  const reasoningEvent = events.find((event) => event.type === 'reasoning')
  assert.deepEqual(reasoningEvent, {
    type: 'reasoning',
    delta: 'Need to inspect package.json before replying.',
  })

  const background = await callBackgroundModelWithTools({
    messages: [{ role: 'user', content: 'check package.json' }],
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    }],
    env: {
      MODEL_BASE_URL: 'http://127.0.0.1:11434/v1',
      MODEL_API_KEY: 'test-key',
      MODEL_NAME: 'deepseek-reasoner',
    },
    fetchImpl: async () => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  assert.equal(background.reasoning, 'Need to inspect package.json before replying.')
  assert.equal(background.toolCalls.length, 1)
})

test('calling a deferred authorized tool before search_tools attaches an activation hint', async () => {
  const searchSpec = {
    type: 'function',
    function: {
      name: 'search_tools',
      description: 'Search deferred tools',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  }
  const deferredSpec = {
    type: 'function',
    function: {
      name: 'bash_exec',
      description: 'Run shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  }

  let turn = 0
  const toolOutcomes = []
  const result = await runToolLoop({
    job: { id: 'job-deferred-hint', prompt: 'explain available tools', locale: 'zh' },
    step: { id: 'step-deferred-hint' },
    messages: [{ role: 'user', content: 'explain available tools' }],
    toolSpecs: [searchSpec],
    fallbackToolSpecs: [searchSpec, deferredSpec],
    runModel: async () => {
      turn += 1
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'call_deferred', type: 'function', function: { name: 'bash_exec', arguments: '{"command":"dir"}' } },
            { id: 'call_unknown', type: 'function', function: { name: 'nonexistent_tool', arguments: '{}' } },
          ],
          finishReason: 'tool_calls',
        }
      }
      return { content: 'done', toolCalls: [], finishReason: 'stop' }
    },
    onToolCompleted: ({ call, result: toolResult }) => {
      toolOutcomes.push({ toolName: call?.name, result: toolResult })
    },
  })

  assert.equal(result.text, 'done')
  const deferredOutcome = toolOutcomes.find((entry) => entry.toolName === 'bash_exec')
  assert.equal(deferredOutcome?.result?.code, 'unknown_tool')
  assert.equal(deferredOutcome?.result?.deferredTool, true)
  assert.match(String(deferredOutcome?.result?.hint || ''), /search_tools/u)

  const unknownOutcome = toolOutcomes.find((entry) => entry.toolName === 'nonexistent_tool')
  assert.equal(unknownOutcome?.result?.code, 'unknown_tool')
  assert.equal(unknownOutcome?.result?.deferredTool, undefined)
})

test('inline Python read-only inspection allows glob/listdir/ZipFile reads while blocking zip mutations', () => {
  const readOnlyCommands = [
    `python -c "import zipfile,glob,re; f=glob.glob('*.docx'); print(f)"`,
    `python -c "import os; print(os.listdir('.'))"`,
    `python -c "import zipfile; z=zipfile.ZipFile('report.docx'); print(z.namelist())"`,
    `python -c "from pathlib import Path; print(list(Path('.').glob('*.pptx')))"`,
  ]
  for (const command of readOnlyCommands) {
    const call = { name: 'bash_exec', args: { command, expected_outputs: [] } }
    assert.equal(isReadOnlyPythonVerificationCall(call), true, `should be read-only: ${command}`)
    assert.equal(isLocalMutationCall(call), false, `must not be classified as mutation: ${command}`)
  }

  const mutatingCommands = [
    `python -c "import zipfile; z=zipfile.ZipFile('report.docx', 'w'); z.writestr('a.txt', 'x')"`,
    `python -c "import zipfile; zipfile.ZipFile('report.docx', mode='a')"`,
    `python -c "import zipfile; zipfile.ZipFile('report.docx').extractall('out')"`,
    `python -c "import zipfile; zipfile.ZipFile('report.docx').extract('word/document.xml', 'out')"`,
  ]
  for (const command of mutatingCommands) {
    const call = { name: 'bash_exec', args: { command, expected_outputs: [] } }
    assert.equal(isReadOnlyPythonVerificationCall(call), false, `must reject mutating zip script: ${command}`)
    assert.equal(isLocalMutationCall(call), true, `must classify zip write/extract as mutation: ${command}`)
  }
})

test('read-only runtime environment probes are never misclassified as workspace mutations', () => {
  const safeProbes = [
    `python -c "import pptx; print('python-pptx', pptx.__version__)"`,
    `node -e "try{const p=require('pptxgenjs');console.log('pptxgenjs',require('pptxgenjs/package.json').version)}catch(e){console.log('NO pptxgenjs')}"`,
    `npm ls pptxgenjs --depth=0 2>nul`,
    `pip show python-pptx`,
  ]
  for (const command of safeProbes) {
    const call = { name: 'bash_exec', args: { command, expected_outputs: [] } }
    assert.equal(isLocalMutationCall(call), false, `probe must be read-only: ${command}`)
  }
  assert.equal(isReadOnlyNodeProbeCall({
    name: 'bash_exec',
    args: { command: `node -e "console.log(process.versions.node)"`, expected_outputs: [] },
  }), true)
  assert.equal(isReadOnlyPackageProbeCommand({
    name: 'bash_exec',
    args: { command: `npm ls pptxgenjs --depth=0 2>nul`, expected_outputs: [] },
  }), true)

  const unsafeCommands = [
    `node -e "require('fs').writeFileSync('out.txt', 'hi')"`,
    `node -e "require('child_process').execSync('echo hi > out.txt')"`,
    `npm ls pptxgenjs > out.txt`,
  ]
  for (const command of unsafeCommands) {
    const call = { name: 'bash_exec', args: { command, expected_outputs: [] } }
    assert.equal(isLocalMutationCall(call), true, `mutating command must remain tracked: ${command}`)
  }
})

test('stream recovery emits a concise retry reason on model.failover events', async () => {
  const failoverEvents = []
  let calls = 0
  const result = await runLoopWithStreamTimeoutRecovery({
    maxAttempts: 2,
    retryBaseDelayMs: 0,
    modelName: 'mimo-v2.6-flash',
    state: { checkpointIterations: 1, latestCheckpointSequence: 10, lastStreamEventSequence: 12, confirmedStreamedAssistantText: '' },
    emitter: async (type, payload) => {
      if (type === 'model.failover') failoverEvents.push(payload)
    },
    runOnce: async () => {
      calls += 1
      if (calls === 1) {
        return { incomplete: true, code: 'REASONING_RUNAWAY', reason: 'reasoning_runaway', text: '' }
      }
      return { text: 'done', incomplete: false }
    },
  })
  assert.equal(result.text, 'done')
  assert.equal(failoverEvents.length, 1)
  assert.equal(failoverEvents[0].kind, 'retry')
  assert.equal(failoverEvents[0].reason, 'reasoning_runaway')
})
