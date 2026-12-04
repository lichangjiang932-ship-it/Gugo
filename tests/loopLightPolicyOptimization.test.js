import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  resolveEndpointProfile,
  resolveEnvLoopPolicyMode,
  resolveLoopPolicyMode,
} = await import('../server/utils/endpointProfile.js')
const {
  DEFAULT_READ_CONCURRENCY,
  JOB_READ_CONCURRENCY,
  MAX_READ_CONCURRENCY,
  normalizeLoopPolicyMode,
  resolveReadConcurrency,
} = await import('../server/services/loop/heuristics/constants.js')
const {
  selectChatToolSpecs,
  STABLE_LIGHT_CORE_TOOL_NAMES,
} = await import('../server/services/chatToolSelection.js')
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { trustedInternalLoopPrincipal } = await import('../server/services/loop/internalExecutionPrincipal.js')
const {
  applyRollingToolResultBudget,
  calibrateTokenEstimate,
} = await import('../server/services/contextCompactionMetrics.js')
const { compactForModel } = await import('../server/services/contextCompactionExecution.js')
const { normalizeTurnFailure } = await import('../server/services/turnTerminalProjection.js')
const { modelRequestOutcomeUnknown } = await import('../server/adapters/modelRequestOutcome.js')
const { prepareOutboundMessages } = await import('../server/adapters/outboundMessagePipeline.js')
const { editFileTool, writeFileTool } = await import('../server/adapters/fsFileTools.js')

const INTERNAL_APPROVAL_PRINCIPAL = trustedInternalLoopPrincipal()

function spec(name) {
  const value = SERVER_TOOL_SPECS.find((item) => item?.function?.name === name)
  assert.ok(value, `missing tool spec: ${name}`)
  return value
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
}

test('endpointProfile: cloud tool-capable defaults to light, local/no-tools defaults to guided, overrides win', () => {
  const cloud = resolveEndpointProfile({ baseUrl: 'https://api.anthropic.com', modelName: 'claude-sonnet-4-5' })
  assert.equal(cloud.loopPolicyMode, 'light')

  const local = resolveEndpointProfile({ baseUrl: 'http://127.0.0.1:11434/v1', modelName: 'qwen2.5:7b' })
  assert.equal(local.loopPolicyMode, 'guided')

  const noToolsCloud = resolveEndpointProfile({
    baseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4o',
    overrides: { supportsTools: false },
  })
  assert.equal(noToolsCloud.loopPolicyMode, 'guided')

  const envForced = resolveEndpointProfile({
    baseUrl: 'https://api.anthropic.com',
    modelName: 'claude-sonnet-4-5',
    env: { GUGO_LOOP_POLICY: 'guided' },
  })
  assert.equal(envForced.loopPolicyMode, 'guided')

  const overrideWins = resolveEndpointProfile({
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelName: 'qwen2.5:32b',
    env: { GUGO_LOOP_POLICY: 'guided' },
    overrides: { loopPolicyMode: 'light' },
  })
  assert.equal(overrideWins.loopPolicyMode, 'light')

  assert.equal(resolveLoopPolicyMode({ isLocal: false, supportsTools: true, env: { GUGO_LOOP_POLICY: 'invalid' } }), 'light')
  assert.equal(normalizeLoopPolicyMode(undefined, { GUGO_LOOP_POLICY: 'light' }), 'light')
  assert.equal(normalizeLoopPolicyMode('invalid', {}), 'guided')
})

test('resolveReadConcurrency defaults to 8 and clamps GUGO_READ_CONCURRENCY safely', () => {
  assert.equal(DEFAULT_READ_CONCURRENCY, 8)
  assert.equal(JOB_READ_CONCURRENCY >= 1 && JOB_READ_CONCURRENCY <= MAX_READ_CONCURRENCY, true)
  assert.equal(resolveReadConcurrency({}), 8)
  assert.equal(resolveReadConcurrency({ GUGO_READ_CONCURRENCY: '12' }), 12)
  assert.equal(resolveReadConcurrency({ GUGO_READ_CONCURRENCY: '999' }), MAX_READ_CONCURRENCY)
  assert.equal(resolveReadConcurrency({ GUGO_READ_CONCURRENCY: '0' }), 8)
  assert.equal(resolveReadConcurrency({ GUGO_READ_CONCURRENCY: 'nope' }), 8)
})

test('selectChatToolSpecs(light): mounts stable orthogonal core toolset and preserves read-only/tool-free gates', () => {
  const catalog = [
    'search_tools', 'load_skill', 'request_clarification', 'request_directory', 'set_deliverables',
    'read_file', 'list_directory', 'grep_code', 'write_file', 'edit_file', 'apply_patch', 'patch_file',
    'bash_exec', 'run_command', 'run_test', 'git_status', 'git_diff', 'lsp', 'Agent', 'manage_todos',
    'web_search', 'fetch_url', 'create_pptx',
  ].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))

  const turnA = selectChatToolSpecs({
    userPrompt: '看看这个仓库的架构',
    specs: catalog,
    loopPolicyMode: 'light',
  }).map((s) => s.function.name)

  const turnB = selectChatToolSpecs({
    userPrompt: 'Help me investigate the login timeout',
    specs: catalog,
    loopPolicyMode: 'light',
  }).map((s) => s.function.name)

  // Stable across turns for Prompt Cache prefix hits.
  assert.deepEqual(turnA, turnB)
  // Core orthogonal operators present.
  for (const core of ['read_file', 'edit_file', 'apply_patch', 'write_file', 'bash_exec', 'grep_code', 'git_status', 'lsp', 'Agent', 'manage_todos']) {
    assert.ok(STABLE_LIGHT_CORE_TOOL_NAMES.has(core), `missing core tool: ${core}`)
    assert.ok(turnA.includes(core), `expected ${core} in light core selection`)
  }
  // Redundant overlapping aliases omitted from initial light prefix.
  assert.equal(turnA.includes('run_command'), false)
  assert.equal(turnA.includes('run_test'), false)
  assert.equal(turnA.includes('patch_file'), false)

  // Security boundaries still win: explicit read-only strips mutating tools.
  const readOnly = selectChatToolSpecs({
    userPrompt: '只读分析，不要修改任何文件',
    specs: catalog,
    loopPolicyMode: 'light',
  }).map((s) => s.function.name)
  assert.equal(readOnly.includes('write_file'), false)
  assert.equal(readOnly.includes('bash_exec'), false)
  assert.ok(readOnly.includes('read_file'))

  // Explicit tool-free request still returns empty tool list.
  const toolFree = selectChatToolSpecs({
    userPrompt: 'Do not use any tools, just answer directly: what is 2+2?',
    specs: catalog,
    loopPolicyMode: 'light',
  })
  assert.deepEqual(toolFree, [])
})

test('runToolsLoop(light): allows deep multi-round exploration without premature probe blocking', async () => {
  let modelCalls = 0
  const executed = []
  let sawConvergenceMarkerBefore10 = false

  const result = await runToolsLoop({
    approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
    loopPolicyMode: 'light',
    job: {
      id: 'light-policy-exploration-job',
      userId: null,
      origin: 'chat',
      prompt: 'Inspect the repository and update src/app.js.',
    },
    step: { id: 'light-policy-exploration-step', kind: 'chat' },
    messages: [{ role: 'user', content: 'Inspect the repository and update src/app.js.' }],
    intentMode: 'execute',
    toolSpecs: [spec('read_file'), spec('write_file'), spec('bash_exec')],
    maxIters: 10,
    enableToolHooks: false,
    runModel: async ({ messages }) => {
      modelCalls += 1
      const systemText = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n')
      if (modelCalls <= 5 && systemText.includes('[EXECUTION CONVERGENCE REQUIRED]')) {
        sawConvergenceMarkerBefore10 = true
      }
      const probeCommands = ['node -v', 'python --version', 'npm list --depth=0', 'where node']
      if (modelCalls <= 4) {
        return {
          content: '',
          toolCalls: [toolCall(`probe-${modelCalls}`, 'bash_exec', {
            command: probeCommands[modelCalls - 1],
          })],
        }
      }
      if (modelCalls === 5) {
        return {
          content: '',
          toolCalls: [toolCall('write-app', 'write_file', {
            path: 'src/app.js',
            content: 'export const ok = true\n',
          })],
        }
      }
      if (modelCalls === 6) {
        return {
          content: '',
          toolCalls: [toolCall('verify-app', 'read_file', { path: 'src/app.js' })],
        }
      }
      return { content: 'Updated src/app.js and verified.', toolCalls: [] }
    },
    executeTool: async ({ name, args }) => {
      executed.push(`${name}:${args.path || args.command}`)
      if (name === 'bash_exec') return { ok: true, exitCode: 0, stdout: 'v22.0.0\n', stderr: '' }
      if (name === 'write_file') return { ok: true, path: args.path, bytes: args.content.length }
      if (name === 'read_file') return { ok: true, path: args.path, content: 'export const ok = true\n' }
      return { ok: true }
    },
  })

  assert.equal(sawConvergenceMarkerBefore10, false)
  assert.equal(Boolean(result.incomplete), false)
  assert.equal(result.text, 'Updated src/app.js and verified.')
  assert.equal(executed.filter((item) => item.startsWith('bash_exec:')).length, 4)
})

test('applyRollingToolResultBudget preserves coding/shell diagnostics when folding older tool results', () => {
  const largeStderr = `${'noise '.repeat(400)}\nTypeError: cannot read properties of undefined (reading 'id') at ledger.js:42`
  const largeFile = `${'export const line = 1\n'.repeat(200)}`
  const messages = [
    { role: 'user', content: 'Fix the failing test.' },
    { role: 'assistant', content: '', tool_calls: [toolCall('call-1', 'bash_exec', { command: 'npm test' })] },
    {
      role: 'tool',
      tool_call_id: 'call-1',
      name: 'bash_exec',
      content: JSON.stringify({
        ok: false,
        command: 'npm test',
        exitCode: 1,
        stderr: largeStderr,
        logPath: '.logs/npm-test.log',
      }),
    },
    { role: 'assistant', content: '', tool_calls: [toolCall('call-2', 'edit_file', { path: 'src/ledger.js' })] },
    {
      role: 'tool',
      tool_call_id: 'call-2',
      name: 'edit_file',
      content: JSON.stringify({
        ok: true,
        path: 'src/ledger.js',
        replacedCount: 1,
        bytes: 4096,
        content: largeFile,
      }),
    },
    { role: 'assistant', content: '', tool_calls: [toolCall('call-3', 'read_file', { path: 'src/ledger.js' })] },
    {
      role: 'tool',
      tool_call_id: 'call-3',
      name: 'read_file',
      content: JSON.stringify({ ok: true, path: 'src/ledger.js', content: 'latest verbatim content' }),
    },
  ]

  const rolled = applyRollingToolResultBudget(messages, { maxTokens: 120 })
  assert.equal(rolled.compactedCount, 2)

  const compactedShell = JSON.parse(rolled.messages[2].content)
  assert.equal(compactedShell.contextCompacted, true)
  assert.equal(compactedShell.command, 'npm test')
  assert.equal(compactedShell.exitCode, 1)
  assert.equal(compactedShell.logPath, '.logs/npm-test.log')
  assert.match(compactedShell.stderrTail, /ledger\.js:42/)

  const compactedEdit = JSON.parse(rolled.messages[4].content)
  assert.equal(compactedEdit.contextCompacted, true)
  assert.equal(compactedEdit.path, 'src/ledger.js')
  assert.equal(compactedEdit.replacedCount, 1)
  assert.equal(compactedEdit.bytes, 4096)

  // Latest batch remains verbatim.
  assert.match(rolled.messages[6].content, /latest verbatim content/)
})

test('calibrateTokenEstimate scales smoothly with provider usage, clamps outliers, and ignores implausible under-reports', () => {
  assert.equal(calibrateTokenEstimate(1000), 1000)
  assert.equal(calibrateTokenEstimate(1000, { observedInputTokens: 1500, observedEstimatedTokens: 1000 }), 1500)
  // Clamped at upper bound 2.5x
  assert.equal(calibrateTokenEstimate(1000, { observedInputTokens: 9000, observedEstimatedTokens: 1000 }), 2500)
  // Plausible downward calibration clamps at lower bound 0.5x
  assert.equal(calibrateTokenEstimate(1000, { observedInputTokens: 400, observedEstimatedTokens: 1000 }), 500)
  // Implausible under-reports (<0.35x, e.g. cached-only or stubbed prompt_tokens) fall back to conservative estimate
  assert.equal(calibrateTokenEstimate(1000, { observedInputTokens: 100, observedEstimatedTokens: 1000 }), 1000)
  assert.equal(calibrateTokenEstimate(0, { observedInputTokens: 1500, observedEstimatedTokens: 1000 }), 0)
})

test('runToolsLoop(light): completes directly after write_file without forced post-mutation re-read nanny loop', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-light-write-verify-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    let modelCalls = 0
    let sawPostMutationGuard = false

    const result = await runToolsLoop({
      approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
      loopPolicyMode: 'light',
      job: {
        id: 'light-policy-no-reread-job',
        userId: null,
        origin: 'chat',
        prompt: 'Update src/config.js to export timeout=30.',
      },
      step: { id: 'light-policy-no-reread-step', kind: 'chat' },
      messages: [{ role: 'user', content: 'Update src/config.js to export timeout=30.' }],
      intentMode: 'execute',
      toolSpecs: [spec('read_file'), spec('write_file'), spec('edit_file'), spec('bash_exec')],
      maxIters: 5,
      enableToolHooks: false,
      runModel: async ({ messages }) => {
        modelCalls += 1
        const systemText = messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n')
        if (systemText.includes('[POST-MUTATION VERIFICATION REQUIRED]')) {
          sawPostMutationGuard = true
        }
        if (modelCalls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('write-config', 'write_file', {
              path: 'src/config.js',
              content: 'export const timeout = 30\n',
            })],
          }
        }
        return { content: 'Updated src/config.js with timeout=30.', toolCalls: [] }
      },
      executeTool: async ({ name, args }) => {
        if (name === 'write_file') return writeFileTool(args)
        return { ok: true }
      },
    })

    assert.equal(sawPostMutationGuard, false)
    assert.equal(modelCalls, 2)
    assert.equal(Boolean(result.incomplete), false)
    assert.equal(result.text, 'Updated src/config.js with timeout=30.')
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('runToolsLoop(light): passes loopPolicyMode into chat tool selection for stable orthogonal tool prefix', async () => {
  let observedToolNames = []
  const catalog = [
    'search_tools', 'load_skill', 'request_clarification', 'request_directory', 'set_deliverables',
    'read_file', 'list_directory', 'grep_code', 'write_file', 'edit_file', 'apply_patch', 'patch_file',
    'bash_exec', 'run_command', 'run_test', 'git_status', 'git_diff', 'Agent', 'manage_todos', 'web_search',
  ].map((name) => spec(name))

  const result = await runToolsLoop({
    approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
    loopPolicyMode: 'light',
    job: {
      id: 'light-policy-tool-prefix-job',
      userId: null,
      origin: 'chat',
      prompt: '介绍一下 HTTP 缓存头的工作原理',
    },
    step: { id: 'light-policy-tool-prefix-step', kind: 'chat' },
    messages: [{ role: 'user', content: '介绍一下 HTTP 缓存头的工作原理' }],
    toolSpecs: catalog,
    maxIters: 3,
    enableToolHooks: false,
    runModel: async ({ tools }) => {
      observedToolNames = (tools || []).map((t) => t?.function?.name).filter(Boolean)
      return { content: 'Done.', toolCalls: [] }
    },
    executeTool: async () => ({ ok: true }),
  })

  assert.equal(result.text, 'Done.')
  assert.ok(observedToolNames.includes('bash_exec'))
  assert.ok(observedToolNames.includes('edit_file'))
  assert.ok(observedToolNames.includes('write_file'))
  assert.equal(observedToolNames.includes('run_command'), false)
  assert.equal(observedToolNames.includes('patch_file'), false)
})

test('compactForModel uses observedUsage to calibrate compaction trigger against real provider tokens', async () => {
  const messages = [
    { role: 'user', content: 'a'.repeat(1200) },
    { role: 'assistant', content: 'b'.repeat(1200) },
    { role: 'user', content: 'c'.repeat(1200) },
  ]
  const uncalibrated = await compactForModel({
    messages,
    tools: [],
    contextWindow: 2000,
    semanticSummary: 'off',
  })
  const calibrated = await compactForModel({
    messages,
    tools: [],
    contextWindow: 2000,
    semanticSummary: 'off',
    observedUsage: { observedInputTokens: 2000, observedEstimatedTokens: 1000 },
  })

  assert.equal(uncalibrated.compacted, false)
  assert.equal(calibrated.compacted, true)
  assert.ok(calibrated.estimatedTokens > uncalibrated.estimatedTokens)
})

test('normalizeTurnFailure surfaces bounded balance, context-limit, and unloaded-model errors while preserving generic TURN_FAILED semantics', () => {
  const err402 = Object.assign(new Error('Insufficient account balance'), { status: 402 })
  const normalized = normalizeTurnFailure(err402)
  assert.equal(normalized.code, 'MODEL_INSUFFICIENT_BALANCE')
  assert.equal(normalized.status, 402)

  assert.equal(normalizeTurnFailure(Object.assign(new Error('maximum context length exceeded'), { status: 400 })).code, 'MODEL_CONTEXT_LIMIT')
  assert.equal(normalizeTurnFailure(Object.assign(new Error('No models loaded.'), { status: 400 })).code, 'MODEL_NOT_LOADED')
  assert.equal(normalizeTurnFailure(Object.assign(new Error('Unauthorized'), { status: 401 })).code, 'TURN_FAILED')
  assert.equal(normalizeTurnFailure(Object.assign(new Error('Bad Gateway'), { status: 502 })).code, 'TURN_FAILED')
})

test('modelRequestOutcomeUnknown treats definite pre-send failures as not_sent, handles 429 rate-limit vs quota, and keeps socket resets conservative', () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
    const preSendError = Object.assign(new Error('connect failed'), { code })
    const preOutcome = modelRequestOutcomeUnknown(preSendError, {
      modelRequestId: `mr-pre-${code}`,
      phase: 'request',
      responseReceived: false,
    })
    assert.equal(preOutcome.modelRequestOutcome, 'not_sent')
    assert.notEqual(preOutcome.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
  }

  for (const code of ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET']) {
    const postSendReset = Object.assign(new Error('socket hang up'), { code })
    const unknownOutcome = modelRequestOutcomeUnknown(postSendReset, {
      modelRequestId: `mr-reset-${code}`,
      phase: 'request',
      responseReceived: false,
    })
    assert.equal(unknownOutcome.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(unknownOutcome.unsafeToReplay, true)
  }

  const plain429 = Object.assign(new Error('Too Many Requests - 请求过于频繁'), { status: 429, fromUpstream: true })
  const rateOutcome = modelRequestOutcomeUnknown(plain429, {
    modelRequestId: 'mr-plain-429',
    phase: 'response',
    responseReceived: true,
  })
  assert.equal(rateOutcome, plain429)
  assert.equal(rateOutcome.modelRequestOutcome, 'rejected')

  const quota429 = Object.assign(new Error('账户余额不足'), { status: 429, fromUpstream: true })
  const quotaOutcome = modelRequestOutcomeUnknown(quota429, {
    modelRequestId: 'mr-quota-429',
    phase: 'response',
    responseReceived: true,
  })
  assert.equal(quotaOutcome, quota429)
  assert.equal(quotaOutcome.retryable, false)
  assert.equal(quotaOutcome.modelRequestOutcome, 'failed')

  const midStreamReset = Object.assign(new Error('stream reset'), { code: 'ECONNRESET' })
  const streamOutcome = modelRequestOutcomeUnknown(midStreamReset, {
    modelRequestId: 'mr-stream-reset',
    phase: 'stream',
    responseReceived: true,
  })
  assert.equal(streamOutcome.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
  assert.equal(streamOutcome.unsafeToReplay, true)
})

test('prepareOutboundMessages backfills empty reasoning_content on active thinking-mode tool turns', () => {
  const out = prepareOutboundMessages({
    retainReasoning: true,
    messages: [
      { role: 'user', content: 'Generate the report' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Step 1: inspect directory',
        tool_calls: [toolCall('c1', 'list_directory', { path: '.' })],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('c2', 'write_file', { path: 'out.txt', content: 'hi' })],
      },
      { role: 'tool', tool_call_id: 'c2', content: '{"ok":true}' },
    ],
  })
  assert.equal(out[1].reasoning_content, 'Step 1: inspect directory')
  assert.equal(out[3].reasoning_content, '')
})

test('resolveEnvLoopPolicyMode resolves light/guided from env or endpoint baseUrl', () => {
  assert.equal(resolveEnvLoopPolicyMode({ env: {} }), undefined)
  assert.equal(resolveEnvLoopPolicyMode({ env: { GUGO_LOOP_POLICY: 'light' } }), 'light')
  assert.equal(resolveEnvLoopPolicyMode({ env: { MODEL_BASE_URL: 'https://api.deepseek.com/v1' }, modelName: 'deepseek-chat' }), 'light')
  assert.equal(resolveEnvLoopPolicyMode({ env: { MODEL_BASE_URL: 'http://127.0.0.1:11434/v1' }, modelName: 'qwen2.5:7b' }), 'guided')
})

test('editFileTool transparently matches LF old_string on Windows CRLF files and reports line numbers on failure', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-edit-ergonomics-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    const crlfFile = path.join(tmpDir, 'sample.txt')
    fs.writeFileSync(crlfFile, 'line one\r\nline two\r\nline three\r\n', 'utf8')
    const edited = await editFileTool({
      path: 'sample.txt',
      old_string: 'line one\nline two',
      new_string: 'line 1\nline 2',
    })
    assert.equal(edited.ok, true)
    assert.equal(edited.replacedCount, 1)
    // Preserves original CRLF line endings on disk.
    assert.equal(fs.readFileSync(crlfFile, 'utf8'), 'line 1\r\nline 2\r\nline three\r\n')

    const multiFile = path.join(tmpDir, 'multi.txt')
    fs.writeFileSync(multiFile, 'alpha\nbeta\nalpha\ngamma\nalpha\n', 'utf8')
    await assert.rejects(
      () => editFileTool({ path: 'multi.txt', old_string: 'alpha', new_string: 'ALPHA' }),
      (error) => /第 1、3、5 行/.test(error.message),
    )

    const missFile = path.join(tmpDir, 'miss.txt')
    fs.writeFileSync(missFile, 'const alpha = 1\n  const targetValue = 42\nconst omega = 3\n', 'utf8')
    await assert.rejects(
      () => editFileTool({ path: 'miss.txt', old_string: 'const targetValue = 42\nconst nope = 0', new_string: 'const targetValue = 99' }),
      (error) => /第 2 行/.test(error.message) && /targetValue/.test(error.message),
    )
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('runToolsLoop(light): allows concise code/command snippet in final coding summary without SOURCE HANDOFF BLOCKED', async () => {
  const prevFs = process.env.WORKSPACE_FS_ENABLED
  const prevRoot = process.env.WORKSPACE_ROOT
  const prevTrusted = process.env.WORKSPACE_SHARED_TRUSTED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-light-handoff-verify-'))
  process.env.WORKSPACE_FS_ENABLED = '1'
  process.env.WORKSPACE_ROOT = tmpDir
  process.env.WORKSPACE_SHARED_TRUSTED = '1'
  try {
    let modelCalls = 0
    let sawSourceHandoffGuard = false

    const result = await runToolsLoop({
      approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
      loopPolicyMode: 'light',
      job: {
        id: 'light-policy-source-handoff-job',
        userId: null,
        origin: 'chat',
        prompt: 'Fix src/app.js so it exports answer = 42.',
      },
      step: { id: 'light-policy-source-handoff-step', kind: 'chat' },
      messages: [{ role: 'user', content: 'Fix src/app.js so it exports answer = 42.' }],
      intentMode: 'execute',
      toolSpecs: [spec('read_file'), spec('write_file'), spec('edit_file'), spec('bash_exec')],
      maxIters: 4,
      enableToolHooks: false,
      runModel: async ({ messages }) => {
        modelCalls += 1
        const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
        if (systemText.includes('[SOURCE HANDOFF BLOCKED]')) sawSourceHandoffGuard = true
        if (modelCalls === 1) {
          return {
            content: '',
            toolCalls: [toolCall('write-app', 'write_file', { path: 'src/app.js', content: 'export const answer = 42\n' })],
          }
        }
        return {
          content: '已修复 `src/app.js`，你可以运行验证：\n```bash\nnpm test\n```',
          toolCalls: [],
        }
      },
      executeTool: async ({ name, args }) => {
        if (name === 'write_file') return writeFileTool(args)
        return { ok: true }
      },
    })

    assert.equal(sawSourceHandoffGuard, false)
    assert.equal(modelCalls, 2)
    assert.match(result.text, /npm test/)
  } finally {
    if (prevFs === undefined) delete process.env.WORKSPACE_FS_ENABLED
    else process.env.WORKSPACE_FS_ENABLED = prevFs
    if (prevRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = prevRoot
    if (prevTrusted === undefined) delete process.env.WORKSPACE_SHARED_TRUSTED
    else process.env.WORKSPACE_SHARED_TRUSTED = prevTrusted
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('six-dimension optimization regressions: light streaming, search_tools cache stability + CJK, deduplicated pptx schema, cache key override, trace latency', async () => {
  const { BUILTIN_ARTIFACT_TOOL_SPECS } = await import('../server/services/builtinArtifactToolSpecs.js')
  const { summarizeTurnTrace } = await import('../server/services/localTurnTraceService.js')
  const { resolveEndpointProfile } = await import('../server/utils/endpointProfile.js')

  // 1. Deduplicated create_pptx schema stays lean (< 15 KB vs previous 24.5 KB)
  assert.ok(JSON.stringify(BUILTIN_ARTIFACT_TOOL_SPECS.create_pptx).length < 15_000)

  // 2. resolveEndpointProfile forwards supportsPromptCacheKey override
  const cacheKeyProfile = resolveEndpointProfile({
    baseUrl: 'https://my-gateway.example.com/v1',
    modelName: 'gpt-4.1',
    overrides: { supportsPromptCacheKey: true },
  })
  assert.equal(cacheKeyProfile.supportsPromptCacheKey, true)

  // 3. summarizeTurnTrace computes per-tool latency and total toolWallMs
  const trace = summarizeTurnTrace([
    { type: 'tool.started', createdAt: 1000, payload: { toolCallId: 'c1', name: 'read_file' } },
    { type: 'tool.completed', createdAt: 1250, payload: { toolCallId: 'c1', name: 'read_file' } },
    { type: 'tool.started', createdAt: 1300, payload: { toolCallId: 'c2', name: 'read_file' } },
    { type: 'tool.completed', createdAt: 1700, payload: { toolCallId: 'c2', name: 'read_file' } },
  ])
  assert.equal(trace.toolWallMs, 650)
  assert.deepEqual(trace.tools, [{ name: 'read_file', calls: 2, failures: 0, totalMs: 650, maxMs: 400 }])

  // 4. light mode streams live deltas on normal chat turns even with core writers mounted, and
  //    search_tools matches CJK queries without mutating leading [RUNTIME CAPABILITIES]
  const liveDeltas = []
  let leadingCapabilitiesIter1 = null
  let leadingCapabilitiesIter2 = null
  let callCount = 0
  const browserShot = {
    type: 'function',
    function: {
      name: 'browser_screenshot',
      description: 'Capture a screenshot of the current browser page.',
      parameters: { type: 'object', properties: {} },
    },
  }
  const result = await runToolsLoop({
    approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
    loopPolicyMode: 'light',
    job: {
      id: 'six-dim-light-stream-and-search',
      userId: null,
      origin: 'chat',
      prompt: '介绍一下如何截取网页截图？',
    },
    step: { id: 'six-dim-step', kind: 'chat' },
    messages: [{ role: 'user', content: '介绍一下如何截取网页截图？' }],
    intentMode: 'auto',
    toolSpecs: [spec('read_file'), spec('write_file'), spec('bash_exec'), spec('search_tools')],
    fallbackToolSpecs: [spec('read_file'), spec('write_file'), spec('bash_exec'), spec('search_tools'), browserShot],
    maxIters: 4,
    enableToolHooks: false,
    onModelDelta: async ({ text }) => { liveDeltas.push(text) },
    runModel: async ({ messages, onTextDelta }) => {
      callCount += 1
      const capMsg = messages.find((m) => m.role === 'system' && String(m.content || '').includes('[RUNTIME CAPABILITIES]'))
      if (callCount === 1) {
        leadingCapabilitiesIter1 = capMsg?.content || ''
        return {
          content: '',
          toolCalls: [toolCall('search-cjk', 'search_tools', { query: '浏览器截图' })],
        }
      }
      leadingCapabilitiesIter2 = capMsg?.content || ''
      await onTextDelta?.('可以')
      await onTextDelta?.('直接截图。')
      return { content: '可以直接截图。', toolCalls: [] }
    },
    executeTool: async ({ name }) => (name === 'search_tools' ? { ok: true } : { ok: true }),
  })
  assert.equal(leadingCapabilitiesIter1, leadingCapabilitiesIter2, 'leading capabilities prefix must remain immutable after search_tools')
  assert.deepEqual(liveDeltas, ['可以', '直接截图。'], 'light mode chat answers should stream live without buffering')
  assert.equal(result.text, '可以直接截图。')
})

test('Wave 2 hardening: repeatCallGuard fires before loopGuard, Agent parallel read-only, find_files core, binary truncation hints', async () => {
  const { getToolMetadata } = await import('../server/utils/toolSchemaCatalog.js')
  const { serializeToolResult } = await import('../server/utils/toolCallResults.js')

  // 1. Read-only sibling Agent calls can run concurrently (maxParallel: 4), while write Agent stays exclusive
  const readOnlyAgentMeta = getToolMetadata('Agent', {
    args: { subagent_type: 'explore', prompt: 'Inspect repository layout' },
  })
  assert.equal(readOnlyAgentMeta.isConcurrencySafe, true)
  assert.equal(readOnlyAgentMeta.executionMode, 'parallel')
  assert.equal(readOnlyAgentMeta.maxParallel, 4)
  const mutatingAgentMeta = getToolMetadata('Agent', {
    args: { subagent_type: 'general', prompt: 'Modify files' },
  })
  assert.equal(mutatingAgentMeta.isConcurrencySafe, false)
  assert.equal(mutatingAgentMeta.executionMode, 'exclusive')

  // 2. find_files stays in core light-mode catalog alongside list_directory/grep_code
  const catalog = ['read_file', 'list_directory', 'find_files', 'grep_code', 'write_file', 'edit_file', 'bash_exec', 'search_tools'].map((name) => spec(name))
  const selected = selectChatToolSpecs({
    userPrompt: '帮我找一下配置文件',
    specs: catalog,
    loopPolicyMode: 'light',
  })
  assert.ok(selected.some((item) => item?.function?.name === 'find_files'))

  // 3. Binary-search serializeToolResult truncates huge output cleanly with offset pagination hint
  const huge = {
    ok: true,
    path: 'src/big.js',
    offset: 0,
    totalLines: 4000,
    returnedLines: 4000,
    content: Array.from({ length: 4000 }, (_, i) => `const line_${i} = "${'a'.repeat(40)}"`).join('\n'),
  }
  const serialized = serializeToolResult(huge, { maxChars: 4000 })
  assert.ok(serialized.length <= 4000)
  const parsed = JSON.parse(serialized)
  assert.equal(parsed.truncated, true)
  assert.ok(typeof parsed.preview === 'string' && parsed.preview.length > 0)
  assert.match(String(parsed.hint || ''), /offset/i)

  // 4. repeatCallGuard fires advisory at repeat #2 (before loopGuard kills at #3)
  let modelCalls = 0
  let sawRepeatAdvisoryOnThirdTurn = false
  const result = await runToolsLoop({
    approvalPrincipal: INTERNAL_APPROVAL_PRINCIPAL,
    loopPolicyMode: 'light',
    job: { id: 'wave2-repeat-guard-job', userId: null, origin: 'chat', prompt: 'Check status' },
    step: { id: 'wave2-repeat-guard-step', kind: 'chat' },
    messages: [{ role: 'user', content: 'Check status' }],
    intentMode: 'execute',
    toolSpecs: [spec('read_file')],
    maxIters: 5,
    enableToolHooks: false,
    runModel: async ({ messages }) => {
      modelCalls += 1
      if (modelCalls <= 2) {
        return {
          content: '',
          toolCalls: [toolCall(`read-${modelCalls}`, 'read_file', { path: 'same.txt' })],
        }
      }
      sawRepeatAdvisoryOnThirdTurn = messages.some(
        (m) => m.role === 'system' && /repeat the same tool call|REPEAT CALL GUARD/i.test(String(m.content || '')),
      )
      return { content: 'Adjusted strategy after advisory.', toolCalls: [] }
    },
    executeTool: async () => ({ ok: true, content: 'unchanged' }),
  })
  assert.equal(sawRepeatAdvisoryOnThirdTurn, true, 'repeatCallGuard should advise at repeat #2 before loopGuard kills at #3')
  assert.equal(result.text, 'Adjusted strategy after advisory.')
})
