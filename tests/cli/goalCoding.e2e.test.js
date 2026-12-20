import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { FINAL_ANSWER_EVIDENCE_REVIEW_MARKER } from '../../server/services/loop/finalAnswerEvidenceReview.js'
import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { respondToModelCatalog } from './helpers/modelCatalog.js'
import {
  ARTIFACT_FIXTURE_COMMAND_TIMEOUT_MS, CLI_PATH, MODEL_NAME, NETWORK_GUARD,
  isolatedEnvironment, modelReply, seedProvider,
} from './helpers/artifactCompletionHarness.js'

const runProcess = promisify(execFile)
const SESSION = 'goal-coding-e2e'
const OBJECTIVE = 'Canonicalize labels consistently across the normalization and key modules.'
const TEST_FILE = 'labels.test.mjs'
const TEST_ARGS = ['--test', '--test-reporter=tap', TEST_FILE]
const COMMAND = ['node', ...TEST_ARGS].join(' ')
const FINAL = 'Updated both label modules and verified the regression tests.'
const FIXTURE = [
  { path: 'normalize.mjs', source: 'export const normalizeLabel = (label) => label.trim()\r\n',
    old_string: 'label.trim()', new_string: 'label.trim().toLowerCase()' },
  { path: 'label-key.mjs', source: 'import { normalizeLabel } from \'./normalize.mjs\'\r\nexport const labelKey = (label) => `label/${label}`\r\n',
    old_string: '${label}', new_string: '${normalizeLabel(label)}' },
]
const PROJECT_TEST = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "import { normalizeLabel } from './normalize.mjs'",
  "import { labelKey } from './label-key.mjs'",
  "test('normalizes mixed case', () => assert.equal(normalizeLabel('  BlUe  '), 'blue'))",
  "test('uses canonical labels in keys', () => assert.equal(labelKey('  GrEeN  '), 'label/green'))",
  "test('preserves canonical keys', () => assert.equal(labelKey('plain'), 'label/plain'))",
  '',
].join('\r\n')
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const moduleUrl = (file) => JSON.stringify(new URL(`../../${file}`, import.meta.url).href)

function assertProjectTests(status, stdout, passing, diagnostic = stdout) {
  assert.equal(status, passing ? 0 : 1, diagnostic)
  assert.match(stdout, /^# tests 3\r?$/mu, diagnostic)
  assert.match(stdout, passing ? /^# fail 0\r?$/mu : /^# fail 2\r?$/mu, diagnostic)
  assert.match(stdout, /^ok 3 - preserves canonical keys\r?$/mu, diagnostic)
  for (const [number, label] of [[1, 'normalizes mixed case'], [2, 'uses canonical labels in keys']]) {
    assert.ok(stdout.includes(`${passing ? '\nok' : '\nnot ok'} ${number} - ${label}`), diagnostic)
  }
}

function goalActions(workspace, plan) {
  const receipt = (id, name, args, check) => ({ id: `goal-coding-${id}`, name, args, check })
  const commandArgs = { command: COMMAND, cwd: workspace, timeout_ms: ARTIFACT_FIXTURE_COMMAND_TIMEOUT_MS }
  const updateArgs = { plan_id: plan.id, step_id: plan.steps[0].id, status: 'done' }
  const runTests = (id, passing) => receipt(id, 'bash_exec', commandArgs, (result) => {
    assert.deepEqual([result.ok, result.executionCwd], [passing, workspace], JSON.stringify(result))
    assertProjectTests(result.exitCode, result.stdout, passing)
  })
  const edits = FIXTURE.map(({ path, source, old_string, new_string }) => receipt(path, 'edit_file', {
    path, old_string, new_string, expected_sha256: sha256(source),
  }, (result) => {
    assert.deepEqual([result.ok, result.path, result.sha256], [true, path, sha256(source.replace(old_string, new_string))])
  }))
  const readbacks = FIXTURE.map(({ path, source, old_string, new_string }) => receipt(`read-${path}`, 'read_file', { path }, (result) => {
    assert.deepEqual([result.ok, result.path, result.sha256], [true, path, sha256(source.replace(old_string, new_string))])
  }))
  const red = runTests('red', false)
  const green = runTests('green', true)
  return [
    receipt('plan', 'goal_plan_status', {}, (result) => {
      assert.deepEqual([result.ok, result.plan.id, result.plan.status, result.nextStepId], [true, plan.id, 'approved', plan.steps[0].id])
    }),
    red,
    receipt('reject', 'goal_step_update', { ...updateArgs, tool_call_id: red.id }, (result) => {
      assert.deepEqual([result.ok, result.code, result.evidenceCode], [false, 'GOAL_STEP_EVIDENCE_REQUIRED', 'GOAL_EVIDENCE_TOOL_CALL_FAILED'])
    }),
    ...edits,
    ...readbacks,
    green,
    receipt('complete', 'goal_step_update', { ...updateArgs, tool_call_id: green.id }, (result) => {
      // The model receives a compact result; goal show verifies the full evidence below.
      assert.deepEqual([result.ok, result.completed], [true, true])
    }),
  ]
}

function mockProvider() {
  const failures = []
  let actions = []
  let requests = 0
  let reviewed = false
  const server = createServer((req, res) => {
    if (respondToModelCatalog(req, res, MODEL_NAME)) return
    let raw = ''
    req.setEncoding('utf8').on('data', (chunk) => { raw += chunk })
    req.once('end', () => {
      try {
        assert.equal(req.method, 'POST')
        assert.equal(req.url, '/v1/chat/completions')
        assert.equal(req.headers.authorization, undefined, 'the loopback provider needs no credential')
        const body = JSON.parse(raw)
        assert.equal(body.model, MODEL_NAME)
        if (body.messages.some((message) => message.role === 'system'
          && String(message.content).startsWith('Extract durable cross-session memories'))) {
          return modelReply(res, { content: '{"memories":[]}' })
        }
        if (requests === actions.length + 1 && !reviewed && body.messages.some((message) => message.role === 'system'
          && String(message.content).startsWith(FINAL_ANSWER_EVIDENCE_REVIEW_MARKER))) {
          reviewed = true
          return modelReply(res, { content: FINAL })
        }
        assert.ok(actions.length && requests <= actions.length,
          `unexpected model request: ${String(body.messages.findLast((message) => message.role === 'system')?.content).slice(0, 250)}`)
        if (requests === 0) {
          assert.ok(body.messages.some((message) => String(message.content).includes(OBJECTIVE)), 'approved goal must reach the model')
        } else {
          const previous = actions[requests - 1]
          const result = body.messages.findLast((message) => message.role === 'tool' && message.tool_call_id === previous.id)
          assert.ok(result, `mock did not receive the real result of ${previous.id}`)
          previous.check(JSON.parse(result.content), body.messages)
        }
        const action = actions[requests++]
        if (!action) return modelReply(res, { content: FINAL })
        assert.ok(body.tools.some((tool) => tool.function?.name === action.name), `CLI did not advertise ${action.name}`)
        return modelReply(res, { toolCall: action })
      } catch (error) {
        failures.push(error.message)
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: error.message } }))
      }
    })
  })
  return { server, failures, setActions: (value) => { actions = value }, requestCount: () => requests }
}

async function isolatedFixture(t, { modules = FIXTURE, projectTest = PROJECT_TEST } = {}) {
  const parent = realpathSync(tmpdir())
  const root = mkdtempSync(join(parent, 'gugo-goal-coding-e2e-'))
  const paths = Object.fromEntries(['workspace', 'config', 'data', 'artifacts', 'tokenHome', 'temp', 'output']
    .map((key) => [key, join(root, key)]))
  const provider = mockProvider()
  t.after(async () => {
    provider.server.closeAllConnections()
    await new Promise((done) => provider.server.close(done))
    assert.equal(dirname(realpathSync(root)), parent)
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  for (const directory of Object.values(paths)) mkdirSync(directory)
  paths.database = join(paths.data, 'app.db')
  writeFileSync(join(paths.config, 'runtime.json'), '{"env":{}}', 'utf8')
  for (const { path, source } of modules) writeFileSync(join(paths.workspace, path), source, 'utf8')
  writeFileSync(join(paths.workspace, TEST_FILE), projectTest, 'utf8')
  await new Promise((done, reject) => { provider.server.once('error', reject); provider.server.listen(0, '127.0.0.1', done) })
  const port = provider.server.address().port
  const env = { ...isolatedEnvironment(paths, port), MEMORY_EMBEDDINGS_ENABLED: '0',
    MODEL_CONTEXT_WINDOW: '32768', // Keep this synthetic provider focused on coding, not context compaction.
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(paths.config, 'isolated.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    HOOKS_SHELL_ENABLED: '1', HOOKS_SHELL_ALLOWED_COMMANDS: process.execPath }
  const providerId = seedProvider(env, paths, port)
  const options = { cwd: paths.workspace, env, windowsHide: true, encoding: 'utf8' }
  const runNode = async (args) => {
    const pending = runProcess(process.execPath, ['--import', NETWORK_GUARD, ...args], { ...options, timeout: 55_000 })
    pending.child.stdin.end() // Headless run also reads piped stdin when a positional prompt is supplied.
    const result = await pending.catch((error) => assert.fail(`fixture Node exit=${error.code || error.signal}: ${provider.failures.join('; ')}\n${error.stderr}\n${String(error.stdout).slice(-6000)}`))
    assert.doesNotMatch(result.stderr, /CLI-E2E-NETWORK-GUARD/u)
    return result.stdout
  }
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], { ...options, timeout: 10_000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init', '--quiet', '--template=')
  // Stage a baseline for diffing without creating a commit, hooks or remotes.
  git('add', '--', ...modules.map(({ path }) => path), TEST_FILE)
  const grade = (passing) => {
    const result = spawnSync(process.execPath, ['--import', NETWORK_GUARD, ...TEST_ARGS], { ...options, timeout: 10_000 })
    assert.ifError(result.error)
    assertProjectTests(result.status, result.stdout, passing, result.stdout + result.stderr)
  }
  return { paths, provider, providerId, runNode, git, grade, cli: (...args) => runNode([CLI_PATH, ...args]) }
}

async function authorizeTestCommand(f) {
  // No bypass mode or standing shell grant: this hook approves only the exact
  // command and isolated cwd, with no outputs, env forwarding or session reuse.
  const hookCode = `const { args } = JSON.parse(process.argv[1]);
    const allow = args.command === ${JSON.stringify(COMMAND)} && args.cwd === ${JSON.stringify(f.paths.workspace)}
      && (args.env_keys?.length ?? 0) === 0 && (args.expected_outputs?.length ?? 0) === 0
      && (args.session === undefined || args.session === 'new');
    process.stdout.write(JSON.stringify({ allow, permissionDecision: allow ? 'allow' : 'deny' }));`
  await f.runNode(['--input-type=module', '--eval', `
    const { bootstrapAuth } = await import(${moduleUrl('server/adapters/authAccount.js')})
    const { upsertHook } = await import(${moduleUrl('server/services/hooksService.js')})
    const { closeDb } = await import(${moduleUrl('server/db.js')})
    try {
      const { user } = bootstrapAuth({ env: process.env })
      upsertHook({ userId: user.id, event: 'pre_tool_use', toolPattern: 'bash_exec', kind: 'shell',
        command: [process.execPath, '-e', ${JSON.stringify(hookCode)}], enabled: true, blocking: true, timeoutMs: 5_000 })
    } finally { closeDb() }
  `])
}

function assertDurableToolOrder(f, terminal, completed) {
  const db = new Database(f.paths.database, { readonly: true, fileMustExist: true })
  try {
    const events = db.prepare(`SELECT user_id, type, sequence, payload_json FROM turn_events
      WHERE turn_id = ? AND session_id = ? AND type IN ('tool.completed', 'turn.completed') ORDER BY sequence`)
      .all(terminal.turnId, SESSION)
    assert.deepEqual(events.map((row) => [row.type, row.sequence, JSON.parse(row.payload_json)]),
      [...completed, terminal].map((event) => [event.type, event.sequence, event.payload]))
    const audit = db.prepare(`SELECT tool_name, call_id, stage, status FROM tool_audit
      WHERE user_id = ? AND stage IN ('proposed', 'started', 'finished') ORDER BY id`).all(events[0].user_id)
    const calls = new Set(completed.map((event) => event.payload.toolCallId))
    assert.deepEqual(audit.filter((row) => calls.has(row.call_id)).map((row) => [row.tool_name, row.call_id, row.stage, row.status]),
      completed.flatMap(({ payload }) => ['proposed', 'started', 'finished'].map((stage) => [
        payload.name, payload.toolCallId, stage, stage === 'finished' && !payload.result.ok ? 'error' : 'ok',
      ])))
    const hooks = db.prepare("SELECT status FROM tool_audit WHERE user_id = ? AND origin = 'hook' AND tool_name = 'pre_tool_use:bash_exec' ORDER BY id")
      .all(events[0].user_id)
    assert.deepEqual(hooks.map((row) => row.status), ['ok', 'ok'], 'only the two fixed test commands were authorized')
  } finally { db.close() }
}

test('real CLI rejects failing Goal evidence, edits two source files, and completes only with passing tests', { timeout: 90_000 }, async (t) => {
  const f = await isolatedFixture(t)
  const indexBefore = f.git('ls-files', '--stage')
  f.grade(false)
  const acceptance = [
    ...FIXTURE.map(({ path, source, old_string, new_string }) => ({ kind: 'file', path, sha256: sha256(source.replace(old_string, new_string)) })),
    { kind: 'command', command: COMMAND, cwd: f.paths.workspace, tools: ['bash_exec'] },
  ]
  const draft = JSON.parse(await f.cli('goal', 'create', OBJECTIVE, '--session-id', SESSION,
    '--steps', JSON.stringify([{ title: 'Fix both label modules and pass the project tests', acceptance }])))
  assert.equal(draft.status, 'awaiting_approval')
  const plan = JSON.parse(await f.cli('goal', 'approve', draft.id, '--expect-version', String(draft.version)))
  assert.equal(plan.status, 'approved')
  await authorizeTestCommand(f)
  const actions = goalActions(f.paths.workspace, plan)
  f.provider.setActions(actions)
  const jsonl = await f.cli('run', 'Fix the label bug in normalize.mjs and label-key.mjs, run the tests and verify the Goal.',
    '--session-id', SESSION, '--cwd', f.paths.workspace, '--mode', 'acceptEdits', '--output', 'jsonl',
    '--provider', f.providerId, '--model', MODEL_NAME)
  assert.deepEqual(f.provider.failures, [])
  assert.equal(f.provider.requestCount(), actions.length + 1)
  const events = jsonl.trim().split(/\r?\n/u).map((line) => JSON.parse(line))
  const completed = events.filter((event) => event.type === 'tool.completed')
  assert.deepEqual(completed.map((event) => [event.payload.toolCallId, event.payload.name]), actions.map(({ id, name }) => [id, name]))
  const terminals = events.filter((event) => event.type === 'turn.completed')
  assert.equal(terminals.length, 1)
  const [terminal] = terminals
  assert.ok(isSuccessfulTurnCompletedEvent(terminal))
  assert.equal(terminal.sessionId, SESSION)
  assert.equal(terminal.payload.text, FINAL)
  assert.ok(completed.every((event, index) => event.sequence < (completed[index + 1] || terminal).sequence))
  assert.equal(events.some((event) => ['cli.error', 'approval.required', 'turn.blocked', 'turn.failed', 'turn.resumed'].includes(event.type)), false)
  assertDurableToolOrder(f, terminal, completed)

  const shown = JSON.parse(await f.cli('goal', 'show', plan.id))
  assert.deepEqual([shown.status, shown.steps[0].status, shown.steps[0].evidenceVerified], ['completed', 'done', true])
  const proof = shown.steps[0].evidence
  assert.deepEqual([proof.turnId, proof.toolCallId], [terminal.turnId, actions.at(-2).id])
  const evidenceCalls = actions.filter(({ id, name }) => name === 'edit_file' || id === proof.toolCallId)
  assert.deepEqual(proof.acceptanceEvidence.map(({ toolCallIds }) => toolCallIds), evidenceCalls.map(({ id }) => [id]))
  assert.deepEqual(shown.events.map(({ type }) => type), ['plan.created', 'plan.approved', 'step.status', 'plan.completed'])

  // Independent, local grader: verify the staged baseline and test bytes were
  // untouched, then run the same assertions in a fresh process outside Gugo.
  assert.equal(f.git('ls-files', '--stage'), indexBefore)
  assert.equal(f.git('ls-files', '--others', '--exclude-standard'), '')
  assert.deepEqual(f.git('diff', '--name-only').split(/\r?\n/u).sort(), FIXTURE.map(({ path }) => path).sort())
  assert.equal(readFileSync(join(f.paths.workspace, TEST_FILE), 'utf8'), PROJECT_TEST)
  for (const [index, { path }] of FIXTURE.entries()) {
    const bytes = readFileSync(join(f.paths.workspace, path))
    assert.equal(sha256(bytes), completed[index + 3].payload.result.sha256)
    assert.match(bytes.toString('utf8'), /\r\n$/u, `${path} must retain CRLF`)
  }
  f.grade(true)
  t.diagnostic('Goal audit: failing test -> rejected evidence -> two edits -> passing test -> verified completion; external Node checks: 2 fail / 1 pass before, 3 pass after')
})

test('CLI traces an indirect test, diagnoses its first failure and requests the same check after editing the caller', { timeout: 90_000 }, async t => {
  const modules = [FIXTURE[0], {
    path: 'label-key.mjs',
    source: "import { normalizeLabel as clean } from './normalize.mjs'\nexport const labelKey = value => clean(value).toUpperCase()\n",
    old_string: 'clean(value).toUpperCase()', new_string: 'clean(value)',
  }]
  const projectTest = "import assert from 'node:assert/strict'\nimport { labelKey } from './label-key.mjs'\nassert.equal(labelKey(' BlUe '), 'blue')\n"
  const f = await isolatedFixture(t, { modules, projectTest })
  await authorizeTestCommand(f)
  const actions = []
  function add(name, args, check) {
    actions.push({ id: `indirect-${actions.length}`, name, args, check })
  }
  function hasAdvice(messages, action) {
    return messages.some(message => message.role === 'system' && message.content.startsWith('Current turn progress.')
      && message.content.includes(action))
  }
  add('find_symbol', { name: 'normalizeLabel', path: '.', include_references: true }, result => {
    assert.ok(result.impact.callers.some(site => site.local === 'clean' && site.file === 'label-key.mjs'))
    assert.deepEqual(result.impact.dependentTests, [{ file: TEST_FILE, via: 'label-key.mjs', depth: 1 }])
  })
  for (const [index, { path, source, old_string, new_string }] of modules.entries()) {
    add('read_file', { path }, result => assert.equal(result.sha256, sha256(source)))
    add('edit_file', { path, old_string, new_string, expected_sha256: sha256(source) }, (result, messages) => {
      assert.equal(result.sha256, sha256(source.replace(old_string, new_string)))
      if (index === 1) assert.ok(hasAdvice(messages, 'rerun_check'))
    })
    add('bash_exec', { command: COMMAND, cwd: f.paths.workspace, timeout_ms: ARTIFACT_FIXTURE_COMMAND_TIMEOUT_MS }, (result, messages) => {
      assert.equal(result.exitCode, index === 0 ? 1 : 0)
      assert.equal(hasAdvice(messages, 'diagnose_failure'), index === 0)
    })
  }
  f.provider.setActions(actions)
  const output = await f.cli('run', `Fix normalize.mjs and label-key.mjs. ${OBJECTIVE} Run the label test.`,
    '--session-id', SESSION, '--cwd', f.paths.workspace, '--mode', 'acceptEdits', '--output', 'jsonl',
    '--provider', f.providerId, '--model', MODEL_NAME)
  const events = output.trim().split(/\r?\n/u).map(line => JSON.parse(line))
  assert.deepEqual(f.provider.failures, [])
  assert.ok(events.some(isSuccessfulTurnCompletedEvent))
  const progress = events.filter(event => event.type === 'turn.progress').map(event => event.payload)
  assert.ok(progress.some(item => item.nextAction === 'diagnose_failure' && item.pendingChecks === 1))
  assert.ok(progress.some(item => item.nextAction === 'rerun_check' && item.pendingChecks === 1))
  assert.equal(progress.at(-1).pendingChecks, undefined)
  assert.equal(readFileSync(join(f.paths.workspace, TEST_FILE), 'utf8'), projectTest)
  assert.match(await f.runNode(TEST_ARGS), /^# pass 1\r?$/mu)
})
