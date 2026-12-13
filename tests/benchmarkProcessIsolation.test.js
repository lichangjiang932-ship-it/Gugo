import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { benchmarkDeadlineSource, runGugoHeadlessTask, spawnCaptured } from '../benchmarks/shared/runGugoTask.mjs'

import { extractGugoTurnTelemetry, parseJsonlEvents } from '../benchmarks/shared/benchmarkTelemetry.mjs'
import { parseRunArgs } from '../bin/yma-cli.js'
import { parseCliRuntimeArgs } from '../bin/cli/runtimeSelection.js'

const FAKE_KEY = 'synthetic-benchmark-key-not-issued'

const phaseEvent = (phase, iteration, createdAt, fields = {}, turnId = 'turn-one') => ({
  type: 'model.phase', turnId, createdAt, payload: { phase, iteration, ...fields },
})

const heartbeat = (phase, elapsedMs, idleMs, fields = {}) => ({
  phase, elapsedMs, idleMs, ...fields,
})

function observedWindow(lastObservedPhase, lastObservedElapsedMs, {
  firstObservedProgressMs = null, maxObservedInitialWaitMs = 0, maxObservedIdleMs = null,
} = {}) {
  return { lastObservedPhase, lastObservedElapsedMs, firstObservedProgressMs, maxObservedInitialWaitMs, maxObservedIdleMs }
}

test('benchmark model timing separates heartbeat clocks from observed wire preparations', () => {
  const first = { modelRequestId: FAKE_KEY, physicalAttempt: 1 }
  const second = { modelRequestId: FAKE_KEY, physicalAttempt: 2 }
  const emit = (createdAt, { phase, ...payload }) => phaseEvent(phase, 0, createdAt, payload)
  const timing = extractGugoTurnTelemetry([
    phaseEvent('started', 0, 1000),
    emit(1100, heartbeat('waiting_first_token', 0, 0)),
    phaseEvent('wire_prepared', 0, 1101, first),
    phaseEvent('wire_prepared', 0, 1101, first),
    emit(16100, heartbeat('waiting_first_token', 15000, 15000)),
    phaseEvent('wire_prepared', 0, 16200, second),
    emit(18000, heartbeat('tool_arguments', 16900, 0, { toolCallId: FAKE_KEY })),
    emit(34000, heartbeat('idle', 32900, 16000)),
    emit(34100, heartbeat('waiting_first_token', 0, 0)),
    phaseEvent('wire_prepared', 0, 34200, { modelRequestId: 'compatible-preparation', physicalAttempt: 1 }),
    emit(34300, heartbeat('streaming', 200, 0)),
    phaseEvent('completed', 0, 35000, { error: FAKE_KEY, modelRequestId: 'compatible-preparation', physicalAttempt: 1 }),
  ]).modelRequestTimings
  assert.deepEqual(timing, [{
    requestOrdinal: 1, iteration: 0, outcome: 'completed', phaseDurationMs: 34000, wirePreparationsObserved: 3,
    heartbeatWindows: [observedWindow('idle', 32900, { firstObservedProgressMs: 16900, maxObservedInitialWaitMs: 15000, maxObservedIdleMs: 16000 }),
      observedWindow('streaming', 200, { firstObservedProgressMs: 200 })],
  }])
  assert.ok(!JSON.stringify(timing).includes(FAKE_KEY))
  assert.ok(!JSON.stringify(timing).includes('compatible-preparation'))
})

test('benchmark model timing keeps incomplete, cross-iteration, and identity-mismatched evidence unknown', () => {
  const events = [
    phaseEvent('started', 3, 1000),
    phaseEvent('waiting_first_token', 3, 1020, { elapsedMs: 0, idleMs: 0 }),
    phaseEvent('streaming', 3, 1030, { elapsedMs: 10, idleMs: 0 }, 'foreign-turn'),
    phaseEvent('streaming', 4, 1030, { elapsedMs: 10, idleMs: 0 }),
    phaseEvent('tool_arguments', 3, 1040, { elapsedMs: '20', idleMs: 0 }),
    { type: 'reasoning.delta', turnId: 'turn-one', createdAt: 1040, payload: { iteration: 3, text: FAKE_KEY } },
    phaseEvent('wire_prepared', 3, 1050, { modelRequestId: 'earlier-request', physicalAttempt: 1 }),
    { type: 'turn.attempt', turnId: 'turn-one', createdAt: 1060 },
    phaseEvent('started', 3, 1100),
    phaseEvent('completed', 3, 1110, { modelRequestId: 'earlier-request', physicalAttempt: 1 }),
    phaseEvent('wire_prepared', 3, 1150, { modelRequestId: 'next-request', physicalAttempt: 1 }),
    phaseEvent('completed', 3, 1200, { modelRequestId: 'wrong-request', physicalAttempt: 1 }),
    phaseEvent('failed', 3, 1090, { error: FAKE_KEY }),
    phaseEvent('started', 3, 1300),
    phaseEvent('waiting_first_token', 3, 1320, { elapsedMs: 0, idleMs: 0 }),
    phaseEvent('waiting_first_token', 3, 16320, { elapsedMs: 15000, idleMs: 15000 }),
    { type: 'turn.cancelled', turnId: 'turn-one', createdAt: 17000 },
    phaseEvent('completed', 3, 17100),
  ]
  const timing = extractGugoTurnTelemetry(events).modelRequestTimings
  assert.deepEqual(timing, [
    { requestOrdinal: 1, iteration: 3, outcome: 'unobserved', phaseDurationMs: null, wirePreparationsObserved: 1,
      heartbeatWindows: [observedWindow('waiting_first_token', 0)] },
    { requestOrdinal: 2, iteration: 3, outcome: 'failed', phaseDurationMs: null, wirePreparationsObserved: 1, heartbeatWindows: [] },
    { requestOrdinal: 3, iteration: 3, outcome: 'unobserved', phaseDurationMs: null, wirePreparationsObserved: 0,
      heartbeatWindows: [observedWindow('waiting_first_token', 15000, { maxObservedInitialWaitMs: 15000 })] },
  ])
  assert.ok(!JSON.stringify(timing).includes(FAKE_KEY))
})

test('benchmark distinguishes a real file change receipt from failures, no-ops, and final delivery', () => {
  const turn = 'receipt-turn'
  const event = (type, createdAt, payload = {}, turnId = turn) => ({ type, turnId, createdAt, payload })
  const started = (createdAt, iteration) => event('model.phase', createdAt, { phase: 'started', iteration })
  const complete = (createdAt, name, result, fields = {}, turnId = turn) => event('tool.completed', createdAt,
    { name, result, ...fields }, turnId)
  const change = { ok: true, sha256: 'a'.repeat(64), changedAbsolutePaths: [`/fixture/${FAKE_KEY}`] }
  const telemetry = extractGugoTurnTelemetry([
    event('turn.started', 1000), started(1030, 0),
    complete(1090, 'edit_file', change, {}, 'different-turn'),
    complete(1100, 'edit_file', { ...change, ok: false }),
    complete(1200, 'write_file', { ...change, executed: false }, { error: { code: 'APPROVAL_REQUIRED', message: FAKE_KEY } }),
    complete(1220, 'edit_file', { ...change, changedAbsolutePaths: [] }),
    complete(1230, 'edit_file', { ...change, changed: false }),
    complete(1240, 'read_file', change),
    complete(1250, 'write_file', change), started(1500, 1),
    complete(1750, 'edit_file', change), started(1900, 2),
    event('turn.cancelled', 2200), started(2400, 3), complete(2500, 'edit_file', change),
  ])
  assert.equal(telemetry.toolFailures, 2)
  assert.deepEqual(telemetry.fileMutationTiming, {
    receiptsObserved: 2, firstReceiptSinceTurnStartMs: 250, lastReceiptSinceTurnStartMs: 750,
    modelStartsAfterLastReceipt: 1, terminalAfterLastReceiptMs: 450,
  })
  assert.ok(!JSON.stringify(telemetry.fileMutationTiming).includes(FAKE_KEY))
  assert.deepEqual(extractGugoTurnTelemetry([event('turn.started', 1000), complete(1100, 'write_file', change)]).fileMutationTiming,
    { receiptsObserved: 1, firstReceiptSinceTurnStartMs: 100, lastReceiptSinceTurnStartMs: 100,
      modelStartsAfterLastReceipt: 0, terminalAfterLastReceiptMs: null })
  assert.equal(extractGugoTurnTelemetry([complete(1100, 'write_file', change)]).fileMutationTiming, null)
})

test('benchmark times unified patch writes without counting deleted or preview paths', () => {
  const turnId = 'patch-receipt-turn'
  const event = (type, createdAt, payload = {}) => ({ type, turnId, createdAt, payload })
  const done = (at, name, result, args) => event('tool.completed', at, { name, args, result: { ok: true, ...result } })
  const absolute = path.resolve('fixture', FAKE_KEY)
  const mutation = { writtenAbsolutePaths: [absolute], changedAbsolutePaths: [absolute] }
  const telemetry = extractGugoTurnTelemetry([
    event('turn.started', 1000),
    done(1050, 'apply_patch', { ...mutation, dry_run: true }),
    done(1100, 'apply_patch', { ...mutation, writtenAbsolutePaths: [] }),
    done(1150, 'apply_patch', { changedAbsolutePaths: [absolute] }),
    done(1170, 'patch_file', { changedAbsolutePaths: [absolute], sha256: 'a'.repeat(64) }, { patch: 'fixture' }),
    done(1200, 'apply_patch', mutation),
    done(1400, 'patch_file', mutation, { patch: 'fixture' }),
    event('model.phase', 1500, { phase: 'started', iteration: 2 }),
    event('turn.completed', 1750),
  ])
  assert.deepEqual(telemetry.fileMutationTiming, { receiptsObserved: 2, firstReceiptSinceTurnStartMs: 200,
    lastReceiptSinceTurnStartMs: 400, modelStartsAfterLastReceipt: 1, terminalAfterLastReceiptMs: 350 })
  assert.ok(!JSON.stringify(telemetry.fileMutationTiming).includes(FAKE_KEY))
})

test('benchmark counts matched file exploration before the first real write without exposing inputs', () => {
  const turnId = 'file-exploration'
  let sequence = 0
  const event = (type, payload = {}, owner = turnId) => ({
    type, turnId: owner, sequence: sequence++, payload, createdAt: 1000 + sequence,
  })
  const call = (toolCallId, name, args) => event('tool.call', { toolCallId, name, args })
  const done = (toolCallId, name, result, error = null) => event('tool.completed', { toolCallId, name, result, error })
  const search = { ok: true, searched_path: `src/${FAKE_KEY}`, matches: [], truncated: false }
  const read = { ok: true, absolutePath: path.resolve('src', FAKE_KEY), offset: 0, returnedLines: 5,
    sha256: 'a'.repeat(64), hasMore: true, content: FAKE_KEY }
  const events = [event('turn.started')]
  const pair = (id, name, args, result, error) => events.push(call(id, name, args), done(id, name, result, error))
  pair('s1', 'grep_code', { pattern: FAKE_KEY, max_results: 5 }, search)
  pair('s2', 'grep_code', { pattern: FAKE_KEY, max_results: 10 }, search)
  events.push(events.at(-1)) // replay, not a second completion
  pair('r1', 'read_file', { path: FAKE_KEY }, read)
  pair('r2', 'read_file', { path: FAKE_KEY, offset: 5 }, { ...read, offset: 5 })
  pair('bad', 'read_file', { path: FAKE_KEY }, { ok: false }, { code: 'denied' })
  pair('clip', 'grep_code', { pattern: FAKE_KEY }, { ...search, truncated: true })
  events.push(call('missing', 'read_file', { path: FAKE_KEY }))
  events.push(event('tool.completed', { toolCallId: 'missing', name: 'read_file', result: read }, 'other-turn'))
  events.push(done('no-write', 'edit_file', { ok: true, changed: false }))
  events.push(done('write', 'edit_file', { ok: true, sha256: 'f'.repeat(64), changedAbsolutePaths: [read.absolutePath] }))
  events.push(done('missing', 'read_file', read), event('turn.completed'))
  const observation = extractGugoTurnTelemetry(events).fileExploration
  assert.deepEqual(observation, { boundary: 'first_observed_file_write', observedCalls: 7,
    distinctObservations: 3, repeatedObservations: 1, failedCalls: 1, inconclusiveCalls: 1, unresolvedCalls: 1 })
  assert.doesNotMatch(JSON.stringify(observation), new RegExp(FAKE_KEY, 'u'))
  assert.equal(extractGugoTurnTelemetry(events, { stdoutTruncated: true }).fileExploration, null)
})

test('benchmark stops file exploration at a content-changing Shell receipt, not a timestamp-only update', () => {
  const turnId = 'shell-write'
  const event = (type, sequence, payload = {}) => ({ type, turnId, sequence, payload, createdAt: 1000 + sequence })
  const absolutePath = path.resolve('fixture', FAKE_KEY)
  const done = (sequence, output) => event('tool.completed', sequence, { name: 'bash_exec',
    result: { ok: true, verifiedOutputs: [{ type: 'file', absolutePath, ...output }] } })
  const observation = extractGugoTurnTelemetry([
    event('turn.started', 0), done(1, { status: 'modified', mtimeChanged: true }),
    event('tool.call', 2, { name: 'read_file', toolCallId: 'earlier' }),
    done(3, { status: 'created' }),
    event('tool.call', 4, { name: 'read_file', toolCallId: 'later' }), event('turn.completed', 5),
  ])
  assert.equal(observation.fileExploration.boundary, 'first_observed_file_write')
  assert.equal(observation.fileExploration.observedCalls, 1)
  assert.equal(observation.fileExploration.unresolvedCalls, 1)
  assert.equal(observation.fileMutationTiming.firstReceiptSinceTurnStartMs, 3)
})

test('benchmark records only fixed final-audit codes from the failed attempt', () => {
  const diagnostic = (code, at, turnId = 'turn-one') => phaseEvent('final_answer_claim_rejected', 2, at, { error: code }, turnId)
  const terminal = { type: 'turn.failed', turnId: 'turn-one', createdAt: 1250,
    payload: { error: { code: 'FINAL_ANSWER_EVIDENCE_CONTRADICTION' } } }
  const events = [
    diagnostic('unverified_file_mutation_claim', 1000),
    { type: 'turn.attempt', turnId: 'turn-one', createdAt: 1050 },
    diagnostic('semantic_objective_check_contradiction', 1060),
    phaseEvent('started', 2, 1070), // prior refusal may have deferred for steering within the same attempt
    diagnostic('unverified_file_mutation_claim', 1080, 'foreign-turn'),
    diagnostic('unverified_test_pass_claim', 1100), diagnostic('unverified_test_pass_claim', 1100),
    diagnostic(FAKE_KEY, 1120), terminal, diagnostic('unverified_file_mutation_claim', 1300),
  ]
  assert.deepEqual(extractGugoTurnTelemetry(events).finalAnswerAuditCodes, ['unverified_test_pass_claim'])
  assert.equal(extractGugoTurnTelemetry([terminal]).finalAnswerAuditCodes, null)
  assert.equal(extractGugoTurnTelemetry(events, { stdoutTruncated: true }).finalAnswerAuditCodes, null)
})

test('line-limited benchmark JSONL cannot certify an earlier failure diagnosis', () => {
  const diagnostic = phaseEvent('final_answer_claim_rejected', 0, 1000, { error: 'unverified_test_pass_claim' })
  const priorTerminal = { type: 'turn.failed', turnId: 'turn-one', createdAt: 1010,
    payload: { code: 'FINAL_ANSWER_EVIDENCE_CONTRADICTION' } }
  const laterTerminal = { type: 'turn.completed', turnId: 'turn-one', createdAt: 2000 }
  const atLimit = `${JSON.stringify(diagnostic)}\n${JSON.stringify(priorTerminal)}\n${'diagnostic\n'.repeat(99_998)}`
  assert.equal(parseJsonlEvents(atLimit).lineLimitReached, false)
  const { events, lineLimitReached } = parseJsonlEvents(`${atLimit}${JSON.stringify(laterTerminal)}\n`)
  assert.equal(lineLimitReached, true)
  assert.deepEqual(events.map(event => event.type), ['model.phase', 'turn.failed'])
  assert.equal(extractGugoTurnTelemetry(events, { stdoutTruncated: lineLimitReached }).finalAnswerAuditCodes, null)
})

test('benchmark subprocess capture preserves UTF-8 across chunks and marks truncated stdout', async () => {
  const letters = await spawnCaptured(process.execPath, ['-e', `
    const bytes = Buffer.from('甲');
    process.stdout.write(bytes.subarray(0, 1));
    setTimeout(() => process.stdout.end(bytes.subarray(1)), 40);
  `])
  assert.equal(letters.code, 0)
  assert.equal(letters.stdout, '甲')
  assert.equal(letters.stdoutTruncated, false)
  const overBudget = await spawnCaptured(process.execPath, ['-e', 'process.stdout.write("界".repeat(6_000_000))'])
  assert.equal(overBudget.code, 0)
  assert.equal(overBudget.stdoutTruncated, true)
  assert.ok(Buffer.byteLength(overBudget.stdout) <= 16 * 1024 * 1024 + 30)
  const timedOut = await spawnCaptured(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 100 })
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.code, null)
  assert.equal(benchmarkDeadlineSource(timedOut, []), 'benchmark_watchdog')
  const missing = await spawnCaptured(path.join(process.execPath, 'gugo-fixture-does-not-exist'), [])
  assert.notEqual(missing.code, 0)
  assert.match(missing.error, /^(?:ENOENT|ENOTDIR)$/u)
})

async function makeFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-bench-process-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repoRoot = path.join(root, 'fake-cli')
  const workspace = path.join(root, 'task checkout')
  const dataDir = path.join(root, 'attempt data')
  const foreign = path.join(root, 'other instance')
  const modelHome = path.join(root, 'explicit model home')
  await Promise.all([path.join(repoRoot, 'bin'), path.join(workspace, '.gugo'), foreign, modelHome]
    .map(dir => fs.mkdir(dir, { recursive: true })))
  await fs.writeFile(path.join(repoRoot, 'package.json'), '{"type":"module"}\n')
  await fs.writeFile(path.join(workspace, '.gugo', 'runtime.json'), JSON.stringify({
    APP_DB_PATH: path.join(foreign, 'project.db'),
    ARTIFACT_DIR: path.join(foreign, 'project-artifacts'),
    BENCHMARK_PROJECT_CONFIG: 'loaded',
  }))
  await fs.writeFile(path.join(workspace, '.env'), 'BENCHMARK_DOTENV=loaded\n')
  await fs.writeFile(path.join(foreign, 'explicit.json'), '{"BENCHMARK_EXPLICIT_CONFIG":"loaded"}')
  await fs.writeFile(path.join(modelHome, 'settings.yaml'), [
    'llm:', '  providers:', '    fixture-yaml:', '      baseURL: https://fixture.invalid/v1',
    '      models:', '        - id: fixture-yaml-model', '',
  ].join('\n'))
  const hook = path.join(root, 'startup-hook.cjs')
  await fs.writeFile(hook, 'process.env.BENCHMARK_STARTUP_HOOK_RAN = "1"\n')
  await fs.writeFile(path.join(repoRoot, 'bin', 'yma-cli.js'), `
    import { writeSync } from 'node:fs';
    import { resolve } from 'node:path';
    import { parseCliRuntimeArgs, resolveCliRuntimeSelection } from ${JSON.stringify(new URL('../bin/cli/runtimeSelection.js', import.meta.url).href)};
    import { resolveRuntimeStartupEnvironment } from ${JSON.stringify(new URL('../server/utils/runtimeEnv.js', import.meta.url).href)};
    import { resolveModelConfigForModel } from ${JSON.stringify(new URL('../server/adapters/modelProviderConfig.js', import.meta.url).href)};
    const { argv, runtimeDir } = parseCliRuntimeArgs(process.argv.slice(2));
    const { cwd } = resolveCliRuntimeSelection({ runtimeDir });
    const env = resolveRuntimeStartupEnvironment({ cwd });
    const value = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : '';
    const providerId = value('--provider');
    const modelName = value('--model');
    // Never open model configuration outside this fixture, even on a regression.
    const binding = env.GUGO_HOME && resolve(env.GUGO_HOME) === ${JSON.stringify(modelHome)}
      ? resolveModelConfigForModel({ providerId, modelName, env }) : null;
    writeSync(1, JSON.stringify({ type: 'turn.completed', payload: {
      cwd: process.cwd(), runtimeCwd: cwd, workspace: value('--cwd'), command: argv[0],
      data: env.APP_DATA_DIR, db: env.APP_DB_PATH, artifacts: env.ARTIFACT_DIR,
      config: env.APP_CONFIG_PATH ?? null, modelHome: env.GUGO_HOME,
      configLoaded: Boolean(env.BENCHMARK_EXPLICIT_CONFIG || env.BENCHMARK_PROJECT_CONFIG || env.BENCHMARK_DOTENV),
      startupHookRan: Boolean(env.BENCHMARK_STARTUP_HOOK_RAN),
      unselectedKeyLeaked: Boolean(env.GITHUB_TOKEN || env.MODEL_PROVIDER_OTHER_API_KEY),
      foreignStorageOverridePresent: Boolean(env.CREDENTIAL_KEY_PATH || env.GUGO_TURN_PERSISTENCE_MODULE
        || env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_INDEX_FILE),
      workspaceRoot: env.WORKSPACE_ROOT, loopPolicy: env.GUGO_LOOP_POLICY,
      shellPolicy: env.WORKSPACE_SHELL_ENABLED, pureLocal: env.GUGO_PURE_LOCAL_MODE,
      binding: binding && { configured: binding.configured, provider: binding.providerId,
        model: binding.modelName, fixtureKeyPresent: binding.apiKey === ${JSON.stringify(FAKE_KEY)} },
    } }) + '\\n');
  `)
  return { repoRoot, workspace, dataDir, foreign, modelHome, hook }
}

async function runFixture(fixture, { env, ...options } = {}) {
  const result = await runGugoHeadlessTask({
    prompt: 'fixture only', timeoutMs: 5_000,
    workspace: fixture.workspace, dataDir: fixture.dataDir, repoRoot: fixture.repoRoot,
    ...options,
    env: { HOME: fixture.foreign, USERPROFILE: fixture.foreign, ...env },
  })
  assert.equal(result.completedCleanly, true, result.execution.stderr)
  assert.ok(!result.execution.stdout.includes(FAKE_KEY))
  return result.terminal.payload
}

test('benchmark subprocess does not accept a terminal observed before the parser line limit', async t => {
  const fixture = await makeFixture(t)
  await fs.writeFile(path.join(fixture.repoRoot, 'bin', 'yma-cli.js'), `
    const terminal = JSON.stringify({ type: 'turn.completed', payload: {} });
    process.stdout.write(terminal + '\\n' + 'diagnostic\\n'.repeat(100_000));
  `)
  const result = await runGugoHeadlessTask({ prompt: 'fixture only', timeoutMs: 5_000,
    workspace: fixture.workspace, dataDir: fixture.dataDir, repoRoot: fixture.repoRoot,
    env: { HOME: fixture.foreign, USERPROFILE: fixture.foreign } })
  assert.equal(result.execution.code, 0)
  assert.equal(result.execution.stdoutTruncated, false)
  assert.equal(result.execution.eventsTruncated, true)
  assert.equal(result.completedCleanly, false)
  assert.equal(result.terminal, null)
  assert.equal(result.telemetry.terminalType, null)
})

test('benchmark forwards an explicit allowlist and host test opt-in before the CLI prompt delimiter', async (t) => {
  const fixture = await makeFixture(t)
  await fs.writeFile(path.join(fixture.repoRoot, 'bin', 'yma-cli.js'), `
    console.log(JSON.stringify({ type: 'turn.completed', payload: { argv: process.argv.slice(2) } }));
  `)
  const defaults = await runFixture(fixture)
  const allowedTools = ['read_file', 'edit_file']
  const { argv } = await runFixture(fixture, { allowedTools })
  const parseSpawnedRun = (args) => {
    const { argv: [command, ...runArgs] } = parseCliRuntimeArgs(args)
    assert.equal(command, 'run')
    const parsed = parseRunArgs(runArgs)
    assert.equal(parsed.prompt, 'fixture only', 'options must not become prompt text')
    return parsed
  }
  const flag = '--allow-tools=read_file,edit_file'
  assert.deepEqual(parseSpawnedRun(argv).allowedTools, allowedTools)
  assert.equal(parseSpawnedRun(defaults.argv).allowedTools, undefined)
  assert.deepEqual(argv.filter(arg => arg !== flag), defaults.argv)

  const hostFlag = '--host-project-tests'
  assert.equal(parseSpawnedRun(defaults.argv).hostProjectTests, undefined)
  assert.equal(parseSpawnedRun(argv).hostProjectTests, undefined)
  const enabled = await runFixture(fixture, { allowedTools, hostProjectTests: true })
  assert.equal(parseSpawnedRun(enabled.argv).hostProjectTests, true)
  assert.deepEqual(enabled.argv.filter(arg => arg !== hostFlag), argv)
  assert.deepEqual(await runFixture(fixture, { allowedTools, hostProjectTests: false }), { argv })
})

test('benchmark refuses invalid CLI and watchdog budgets before setup or executor dispatch', async t => {
  const fixture = await makeFixture(t)
  const options = { prompt: 'fixture only', workspace: fixture.workspace, dataDir: fixture.dataDir,
    repoRoot: fixture.repoRoot, env: {} }
  let executorCalls = 0
  const executor = () => { executorCalls += 1 }
  for (const timeoutMs of [0, -1, 0.5, '180000', Number.NaN, Infinity, 2_147_468_648]) {
    await assert.rejects(runGugoHeadlessTask({ ...options, timeoutMs, executor }), { code: 'BENCHMARK_DEADLINE_INVALID' })
  }
  assert.equal(executorCalls, 0)
  await assert.rejects(runGugoHeadlessTask({ ...options, timeoutMs: 0 }), { code: 'BENCHMARK_DEADLINE_INVALID' })
  await assert.rejects(fs.stat(fixture.dataDir), { code: 'ENOENT' })
})

test('benchmark forwards only explicitly supplied tool options to an injected executor', async () => {
  const executor = (options) => options
  const defaults = await runGugoHeadlessTask({ executor })
  assert.equal(Object.hasOwn(defaults, 'allowedTools'), false)
  assert.equal(Object.hasOwn(defaults, 'hostProjectTests'), false)
  const allowedTools = Object.freeze(['read_file', 'edit_file'])
  const narrowed = await runGugoHeadlessTask({ executor, allowedTools })
  assert.deepEqual(narrowed, { ...defaults, allowedTools })
  const enabled = await runGugoHeadlessTask({ executor, allowedTools, hostProjectTests: true })
  assert.deepEqual(enabled, { ...narrowed, hostProjectTests: true })
  for (const invalid of [[], ['read_file,edit_file'], Array(1)]) {
    await assert.rejects(runGugoHeadlessTask({ allowedTools: invalid, executor: () => assert.fail('must not run executor') }), TypeError)
  }
  await assert.rejects(runGugoHeadlessTask({ hostProjectTests: 'true', executor: () => assert.fail('must not run executor') }), TypeError)
})

function assertIsolatedPaths(payload, fixture) {
  const { workspace, dataDir } = fixture
  const { command, runtimeCwd, cwd, workspaceRoot, data, db, artifacts, config, configLoaded } = payload
  assert.equal(payload.workspace, workspace)
  assert.deepEqual({ command, runtimeCwd, cwd, workspaceRoot, data, db, artifacts, config, configLoaded }, {
    command: 'run', runtimeCwd: dataDir, cwd: dataDir, workspaceRoot: workspace, data: dataDir,
    db: path.join(dataDir, 'app.db'), artifacts: path.join(dataDir, 'artifacts'), config: null, configLoaded: false,
  })
}

test('benchmark CLI isolates deployment paths and startup hooks without dropping the selected model binding', async (t) => {
  const fixture = await makeFixture(t)
  const { foreign, modelHome, hook } = fixture
  const payload = await runFixture(fixture, {
    provider: 'fixture-env', model: 'fixture-env-model', loopPolicy: 'light',
    env: Object.freeze({
      APP_DATA_DIR: foreign, APP_DB_PATH: path.join(foreign, 'parent.db'),
      ARTIFACT_DIR: path.join(foreign, 'parent-artifacts'), app_config_path: path.join(foreign, 'alias.json'),
      APP_CONFIG_PATH: path.join(foreign, 'explicit.json'), GUGO_RUNTIME_CWD: foreign,
      WORKSPACE_ROOT: foreign, GUGO_CLI_WORKSPACE_ROOT: foreign, GUGO_LOAD_DOTENV: '1',
      CREDENTIAL_KEY_PATH: path.join(foreign, 'vault-key'), GUGO_TURN_PERSISTENCE_MODULE: 'fixture-not-loaded',
      NODE_OPTIONS: `--require="${hook.replaceAll('\\', '/')}"`, GITHUB_TOKEN: 'synthetic-unrelated-token',
      GIT_DIR: path.join(foreign, '.git'), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: path.join(foreign, 'index'),
      WORKSPACE_SHELL_ENABLED: '0', GUGO_PURE_LOCAL_MODE: '1', GUGO_HOME: modelHome,
      MODEL_PROVIDERS: 'fixture-env', MODEL_PROVIDER_FIXTURE_ENV_BASE_URL: 'https://fixture.invalid/v1',
      MODEL_PROVIDER_FIXTURE_ENV_MODELS: 'fixture-env-model', MODEL_PROVIDER_FIXTURE_ENV_API_KEY: FAKE_KEY,
      MODEL_PROVIDER_OTHER_API_KEY: 'synthetic-unselected-key',
    }),
  })
  assertIsolatedPaths(payload, fixture)
  assert.equal(payload.startupHookRan, false)
  assert.equal(payload.unselectedKeyLeaked, false)
  assert.equal(payload.foreignStorageOverridePresent, false)
  assert.equal(payload.modelHome, modelHome)
  assert.equal(payload.loopPolicy, 'light')
  assert.equal(payload.shellPolicy, '0')
  assert.equal(payload.pureLocal, '1')
  assert.deepEqual(payload.binding, { configured: true, provider: 'fixture-env', model: 'fixture-env-model', fixtureKeyPresent: true })
})

test('a structured CLI timeout exit does not imply the subprocess watchdog killed the turn', async t => {
  const fixture = await makeFixture(t)
  const cli = path.join(fixture.repoRoot, 'bin', 'yma-cli.js')
  const run = () => runGugoHeadlessTask({ prompt: 'fixture only', timeoutMs: 1_000,
    workspace: fixture.workspace, dataDir: fixture.dataDir, repoRoot: fixture.repoRoot, env: {} })
  const phases = [phaseEvent('started', 0, 1000), phaseEvent('waiting_first_token', 0, 1020, { elapsedMs: 0, idleMs: 0 }),
    phaseEvent('waiting_first_token', 0, 16020, { elapsedMs: 15000, idleMs: 15000 })]
  await fs.writeFile(cli, `
    const timeoutAt = process.argv.indexOf('--timeout');
    if (timeoutAt < 0 || process.argv[timeoutAt + 1] !== '1000') throw new Error('unexpected CLI deadline');
    for (const event of ${JSON.stringify(phases)}) console.log(JSON.stringify(event));
    console.log(JSON.stringify({ type: 'turn.cancelled', payload: { code: 'TURN_CANCELLED' } }));
    console.log(JSON.stringify({ type: 'cli.error', error: { code: 'CLI_RUN_TIMEOUT' } }));
    process.exitCode = 124;
  `)
  const timed = await run()
  assert.equal(timed.execution.code, 124)
  assert.equal(timed.execution.timedOut, false)
  assert.equal(timed.completedCleanly, false)
  assert.equal(timed.telemetry.deadlineSource, 'gugo_cli_deadline')
  assert.deepEqual(timed.telemetry.configuredDeadlines, { cliDeadlineMs: 1_000, processWatchdogMs: 16_000 })
  assert.deepEqual(timed.telemetry.modelRequestTimings, [{
    requestOrdinal: 1, iteration: 0, outcome: 'unobserved', phaseDurationMs: null, wirePreparationsObserved: 0,
    heartbeatWindows: [observedWindow('waiting_first_token', 15000, { maxObservedInitialWaitMs: 15000 })],
  }])
  assert.equal(benchmarkDeadlineSource({ ...timed.execution, stdoutTruncated: true }, timed.events), null)
  await fs.writeFile(cli, `
    console.log(JSON.stringify({ type: 'turn.cancelled', payload: { code: 'TURN_CANCELLED' } }));
    process.exitCode = 124;
  `)
  const uncertain = await run()
  assert.equal(uncertain.telemetry.deadlineSource, null, 'exit code alone is not a trusted timeout receipt')
})

test('benchmark CLI ignores the task runtime config and does not fall back to the real model home', async (t) => {
  const fixture = await makeFixture(t)
  const payload = await runFixture(fixture, {
    env: { App_Db_Path: path.join(fixture.foreign, 'mixed-case.db'), GUGO_LOAD_DOTENV: '1' },
  })
  assertIsolatedPaths(payload, fixture)
  assert.equal(payload.modelHome, path.join(fixture.dataDir, 'model-home'))

  const yaml = await runFixture(fixture, {
    provider: 'fixture-yaml', model: 'fixture-yaml-model', env: { GUGO_HOME: fixture.modelHome },
  })
  assertIsolatedPaths(yaml, fixture)
  assert.deepEqual(yaml.binding, { configured: true, provider: 'fixture-yaml', model: 'fixture-yaml-model', fixtureKeyPresent: false })
})
