import '../../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { respondToModelCatalog } from './helpers/modelCatalog.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { spawnCaptured } from '../../benchmarks/shared/runGugoTask.mjs'
import {
  CLI_PATH, NETWORK_GUARD, MODEL_NAME, isolatedEnvironment, seedProvider,
} from './helpers/artifactCompletionHarness.js'

const boundaryTypes = new Set([
  'turn.completed', 'turn.cancelled', 'turn.failed', 'turn.interrupted', 'turn.blocked', 'turn.paused',
])

function durableBoundary(database) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const checkpoints = db.prepare(`SELECT event_sequence AS sequence,
      json_extract(state_json, '$.modelInvocation.status') AS invocationState,
      json_array_length(state_json, '$.modelInvocation.providerAttempts') AS attempts
      FROM turn_checkpoints`).all().map(row => ({ ...row }))
    const boundaries = db.prepare('SELECT type, sequence, turn_id AS turnId FROM turn_events ORDER BY sequence')
      .all().filter(row => boundaryTypes.has(row.type)).map(row => ({ ...row }))
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM turn_events WHERE type = 'turn.started') AS starts,
      (SELECT COUNT(*) FROM turn_events WHERE type IN ('tool.call','tool.started','tool.completed')) AS toolEvents,
      (SELECT COUNT(*) FROM turn_execution_leases) AS executionLeases,
      (SELECT COUNT(*) FROM model_request_recovery_resolutions) AS verificationRows`).get()
    return { checkpoints, boundaries, ...counts }
  } finally {
    db.close()
  }
}

async function createDisconnectFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gugo-cli-disconnect-resume-'))
  const paths = Object.fromEntries(['workspace', 'data', 'config', 'artifacts', 'tokenHome', 'temp', 'output']
    .map(name => [name, join(root, name)]))
  paths.database = join(paths.data, 'app.db')
  await Promise.all(Object.values(paths).filter(path => path !== paths.database).map(path => mkdir(path)))
  await writeFile(join(paths.config, 'runtime.json'), '{"env":{}}\n')

  const wire = { posts: 0, fullyReceived: 0, unexpected: 0 }
  const server = createServer((request, response) => {
    if (respondToModelCatalog(request, response, MODEL_NAME)) return
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      wire.unexpected += 1
      response.writeHead(404).end()
      return
    }
    wire.posts += 1
    request.resume()
    request.once('end', () => {
      if (request.complete) wire.fullyReceived += 1
      request.socket.destroy()
    })
  })
  t.after(async () => {
    server.closeAllConnections()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const env = { ...isolatedEnvironment(paths, port), WORKSPACE_SHELL_ENABLED: '0', GUGO_HOME: join(paths.tokenHome, '.gugo') }
  const providerId = seedProvider(env, paths, port)

  async function run(args) {
    const result = await spawnCaptured(process.execPath, ['--import', NETWORK_GUARD, CLI_PATH, 'run', ...args,
      '--cwd', paths.workspace, '--timeout', '45000', '--output', 'jsonl'], {
      cwd: paths.workspace, env, timeoutMs: 60_000,
    })
    assert.equal(result.timedOut, false, 'the CLI must exit without a process watchdog')
    assert.equal(result.code, 1, 'an unknown model outcome must not be reported as success')
    assert.equal(result.stdoutTruncated, false)
    assert.doesNotMatch(result.stderr, /CLI-E2E-NETWORK-GUARD|HEADLESS_RUNTIME_SHUTDOWN_FAILED|deadline elapsed/u)
    const events = result.stdout.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
    const cliErrorCodes = events.filter(event => event.type === 'cli.error').map(event => event.error?.code)
    assert.ok(cliErrorCodes.every(code => code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'), 'no deadline or shutdown error may replace the blocked result')
    const boundaries = events.filter(event => boundaryTypes.has(event.type))
    assert.deepEqual(boundaries.map(event => event.type), ['turn.blocked'])
    const blocked = boundaries[0]
    assert.equal(blocked.payload?.code ?? blocked.payload?.error?.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(blocked.payload?.requiresUserVerification, true)
    assert.equal(events.some(event => ['tool.call', 'tool.started', 'tool.completed'].includes(event.type)), false)
    return blocked.turnId
  }

  return { wire, run, providerId, database: paths.database }
}

test('direct CLI exits naturally on restart without replaying a fully received POST', { timeout: 160_000 }, async t => {
  const { wire, run, providerId, database } = await createDisconnectFixture(t)
  const turnId = await run(['Only reply FIXTURE_OK. Do not call tools.', '--mode', 'plan', '--allow-tools', 'read_file',
    '--provider', providerId, '--model', MODEL_NAME])
  assert.ok(turnId)
  assert.deepEqual(wire, { posts: 1, fullyReceived: 1, unexpected: 0 })
  const before = durableBoundary(database)
  assert.deepEqual(before.boundaries.map(({ type, turnId }) => ({ type, turnId })), [{ type: 'turn.blocked', turnId }])
  assert.equal(before.checkpoints.length, 1)
  assert.equal(before.checkpoints[0].invocationState, 'in_flight')
  assert.equal(before.checkpoints[0].attempts, 1)
  assert.ok(before.checkpoints[0].sequence < before.boundaries[0].sequence)
  assert.equal(before.starts, 1)
  assert.equal(before.toolEvents, 0)
  assert.equal(before.verificationRows, 0)
  assert.equal(before.executionLeases, 0)
  assert.equal(await run(['--resume', turnId]), turnId)
  assert.deepEqual(wire, { posts: 1, fullyReceived: 1, unexpected: 0 })
  assert.deepEqual(durableBoundary(database), before)
})
