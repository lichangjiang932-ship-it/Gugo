import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// The disclosure store is a SQLite table, so the module must be imported after a
// data directory is in place.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-tool-disclosure-'))
process.env.APP_DATA_DIR = dir

const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { getBuiltinSpec } = await import('../server/services/toolRegistry.js')
const {
  readSessionToolDisclosures,
  writeSessionToolDisclosures,
} = await import('../server/services/sessionToolDisclosureStore.js')
const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')

const SEARCH_TOOLS = getBuiltinSpec('search_tools')
const SLACK_SEND = SERVER_TOOL_SPECS.find((spec) => spec?.function?.name === 'slack_send_message')

// The disclosure table references users(id), so the session has to belong to a
// real user row — exactly as it does in production.
const USER = issueTestSession({ email: 'tool-disclosure@example.com' }).userId
const SESSION = 'disclosure-session'

function call(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function job(id) {
  return {
    id,
    userId: USER,
    sessionId: SESSION,
    origin: 'chat',
    prompt: 'Notify the team through the available connected app.',
    userPrompt: 'Notify the team through the available connected app.',
  }
}

test.after(() => {
  try { closeDb() } catch { /* already closed */ }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a light turn reads one scoped disclosure snapshot and writes through the injected store', async () => {
  const scope = { userId: USER, sessionId: 'injected-session' }
  const reads = []
  const writes = []
  const sessionToolDisclosures = {
    read(input) {
      reads.push(input)
      return ['slack_send_message']
    },
    write(input) {
      writes.push(input)
      return input.names
    },
  }
  const turn = { ...job('injected-turn'), ...scope }
  let visible
  await runToolsLoop({
    job: turn,
    step: { id: turn.id, kind: 'chat' },
    messages: [{ role: 'user', content: turn.prompt }],
    toolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    fallbackToolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    loopPolicyMode: 'light',
    sessionToolDisclosures,
    enableToolHooks: false,
    maxIters: 2,
    runModel: async ({ tools }) => {
      visible = tools.map(spec => spec.function.name)
      return { content: 'Hello.', toolCalls: [] }
    },
    executeTool: async () => assert.fail('no tool execution expected'),
  })
  assert.deepEqual(reads, [scope])
  assert.equal(writes.length, 1)
  const { names, ...writtenScope } = writes[0]
  assert.deepEqual(writtenScope, scope)
  assert.ok(names.includes('slack_send_message'))
  assert.ok(visible.includes('slack_send_message'))
  assert.deepEqual(readSessionToolDisclosures(scope), [])
})

test('a tool activated mid-turn stays disclosed for the next turn', async () => {
  // Turn 1: the tool is not in the mounted set; the model finds it with
  // search_tools, so it was genuinely shown and must not be hidden again.
  let turnOneCalls = 0
  const turnOne = await runToolsLoop({
    job: job('disclosure-turn-1'),
    step: { id: 'disclosure-turn-1', kind: 'chat' },
    messages: [{ role: 'user', content: 'Notify the team through the available connected app.' }],
    toolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    fallbackToolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    maxIters: 5,
    enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'disclosure-approved' }),
    saveCheckpoint: async () => true,
    runModel: async () => {
      turnOneCalls += 1
      if (turnOneCalls === 1) {
        return { content: '', toolCalls: [call('search-slack', 'search_tools', {
          query: 'send a Slack team message', limit: 4,
        })] }
      }
      if (turnOneCalls === 2) {
        // Do the work the request asked for: the turn needs real execution
        // evidence before it may complete.
        return { content: '', toolCalls: [call('send-slack', 'slack_send_message', {
          channelId: 'team', text: 'Build completed.',
        })] }
      }
      return { content: 'The connected-app action completed.', toolCalls: [] }
    },
    executeTool: async ({ name }) => (name === 'search_tools'
      ? { ok: true, query: 'send a Slack team message' }
      : { ok: true, messageId: 'message-1' }),
  })
  assert.equal(turnOne.text, 'The connected-app action completed.')

  // The turn-start union only records what the selector chose; the activation
  // happened afterwards. Without the finalize-time write this row would not
  // contain the tool and the next turn would have to discover it again.
  const disclosed = readSessionToolDisclosures({ userId: USER, sessionId: SESSION })
  assert.ok(disclosed.includes('slack_send_message'), `expected slack_send_message in ${JSON.stringify(disclosed)}`)

  // Turn 2: the same request must carry the tool on its FIRST model call, with no
  // second discovery round.
  let turnTwoTools = null
  let turnTwoCalls = 0
  const turnTwo = await runToolsLoop({
    job: {
      id: 'disclosure-turn-2',
      userId: USER,
      sessionId: SESSION,
      origin: 'chat',
      prompt: 'Notify the team that the build completed.',
      userPrompt: 'Notify the team that the build completed.',
    },
    step: { id: 'disclosure-turn-2', kind: 'chat' },
    messages: [{ role: 'user', content: 'Notify the team that the build completed.' }],
    toolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    fallbackToolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    maxIters: 3,
    enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'disclosure-approved-2' }),
    saveCheckpoint: async () => true,
    runModel: async ({ tools }) => {
      turnTwoCalls += 1
      turnTwoTools ||= tools.map((spec) => spec.function.name)
      if (turnTwoCalls === 1) {
        return { content: '', toolCalls: [call('send-slack-2', 'slack_send_message', {
          channelId: 'team', text: 'Build completed.',
        })] }
      }
      return { content: 'Nothing else to do.', toolCalls: [] }
    },
    executeTool: async () => ({ ok: true, messageId: 'message-2' }),
  })
  assert.equal(turnTwo.text, 'Nothing else to do.')
  assert.ok(turnTwoTools.includes('slack_send_message'), `turn two mounted ${JSON.stringify(turnTwoTools)}`)
})

test('a declined discovered action still records the schema already offered to the model', async () => {
  const sessionId = 'disclosure-declined'
  let requests = 0
  const offered = []
  const result = await runToolsLoop({
    job: { ...job('declined-turn'), sessionId }, step: { id: 'declined-step', kind: 'chat' },
    messages: [{ role: 'user', content: 'Notify the team through the available connected app.' }],
    toolSpecs: [SEARCH_TOOLS, SLACK_SEND], fallbackToolSpecs: [SEARCH_TOOLS, SLACK_SEND], maxIters: 4, enableToolHooks: false, saveCheckpoint: async () => true,
    requestToolApproval: async ({ toolName, args }) => toolName === 'search_tools' ? { proceed: true, args, approvalId: 'fixture-search' } : { proceed: false, denied: true, reason: 'Synthetic refusal' },
    runModel: async ({ tools }) => { offered.push(tools.map(spec => spec.function.name)); return ++requests === 1
      ? { content: '', toolCalls: [call('find-declined', 'search_tools', { query: 'send a Slack team message', limit: 4 })] }
      : { content: '', toolCalls: [call('declined-send', 'slack_send_message', { channelId: 'fixture', text: 'fixture' })] } },
    executeTool: async ({ name }) => { assert.equal(name, 'search_tools', 'refused write must not execute'); return { ok: true } },
  })
  assert.equal(offered[0].includes('slack_send_message'), false)
  assert.equal(offered[1].includes('slack_send_message'), true)
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'approval_denied')
  assert.ok(readSessionToolDisclosures({ userId: USER, sessionId }).includes('slack_send_message'))
})

test('explicit read-only intent wins over old disclosed writers, without deleting their history', async () => {
  const sessionId = 'disclosure-readonly'
  writeSessionToolDisclosures({ userId: USER, sessionId, names: ['write_file', 'bash_exec'] })
  assert.deepEqual(readSessionToolDisclosures({ userId: USER, sessionId }), ['bash_exec', 'write_file'])
  let visible = []
  const prompt = '只读分析当前目录，不要修改文件，也不要执行命令。'
  await runToolsLoop({ job: { ...job('readonly-turn'), sessionId, prompt, userPrompt: prompt }, step: { id: 'readonly-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    toolSpecs: SERVER_TOOL_SPECS, fallbackToolSpecs: SERVER_TOOL_SPECS, intentMode: 'answer', maxIters: 2, enableToolHooks: false, saveCheckpoint: async () => true,
    runModel: async ({ tools }) => { visible = tools.map(spec => spec.function.name); return { content: 'Read-only fixture response.', toolCalls: [] } },
    executeTool: async () => assert.fail('read-only fixture must not execute anything'),
  })
  assert.equal(visible.includes('write_file'), false)
  assert.equal(visible.includes('bash_exec'), false)
  assert.ok(visible.includes('read_file'))
  assert.ok(readSessionToolDisclosures({ userId: USER, sessionId }).includes('write_file'))
})

test('disclosure cannot recreate a configured-away tool, and plan mode cannot restore a writer', async () => {
  for (const plan of [false, true]) {
    const sessionId = 'disclosure-config-'+plan
    writeSessionToolDisclosures({ userId: USER, sessionId, names: ['slack_send_message', 'write_file', 'bash_exec'] })
    const source = plan ? SERVER_TOOL_SPECS : [SEARCH_TOOLS]
    let visible = []
    await runToolsLoop({ job: { ...job('config-'+plan), sessionId, prompt: 'Say hello.', userPrompt: 'Say hello.' }, step: { id: 'step-'+plan, kind: 'chat' },
      messages: [{ role: 'user', content: 'Say hello.' }], toolSpecs: source, fallbackToolSpecs: source, intentMode: plan ? 'answer' : 'auto', approvalMode: plan ? 'plan' : 'normal',
      maxIters: 2, enableToolHooks: false, saveCheckpoint: async () => true,
      runModel: async ({ tools }) => { visible = tools.map(spec => spec.function.name); return { content: 'Hello.', toolCalls: [] } }, executeTool: async () => assert.fail('no execution expected'),
    })
    for (const name of ['slack_send_message', 'write_file', 'bash_exec']) assert.equal(visible.includes(name), false, name)
  }
})

test('a session without a session id keeps working and records nothing', async () => {
  const anonymous = await runToolsLoop({
    job: { id: 'disclosure-anon', userId: USER, origin: 'chat', prompt: 'Say hello.', userPrompt: 'Say hello.' },
    step: { id: 'disclosure-anon', kind: 'chat' },
    messages: [{ role: 'user', content: 'Say hello.' }],
    toolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    fallbackToolSpecs: [SEARCH_TOOLS, SLACK_SEND],
    maxIters: 2,
    enableToolHooks: false,
    saveCheckpoint: async () => true,
    runModel: async () => ({ content: 'Hello.', toolCalls: [] }),
    executeTool: async () => assert.fail('no tool call expected'),
  })
  // No session id means no row to write; the turn still completes normally.
  assert.equal(anonymous.text, 'Hello.')
  assert.deepEqual(readSessionToolDisclosures({ userId: USER, sessionId: '' }), [])
})

test('the disclosure write unions with what the turn-start selector already recorded', () => {
  writeSessionToolDisclosures({ userId: USER, sessionId: 'union-session', names: ['read_file', 'bash_exec'] })
  writeSessionToolDisclosures({
    userId: USER,
    sessionId: 'union-session',
    names: ['read_file', 'bash_exec', 'git_diff'],
  })
  assert.deepEqual(
    readSessionToolDisclosures({ userId: USER, sessionId: 'union-session' }),
    ['bash_exec', 'git_diff', 'read_file'],
  )
})
