import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./fixtures/sideEffectTurnCrash.mjs', import.meta.url))

async function runWorker(root, phase, boundary, scenario = '') {
  const child = fork(fixture, [phase, boundary, scenario], {
    cwd: root,
    execArgv: [],
    // No provider credentials, runtime config, or real user paths are inherited.
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      APP_DATA_DIR: root, APP_DB_PATH: path.join(root, 'app.db'),
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, GUGO_HOME: root,
      TMPDIR: root, TMP: root, TEMP: root,
      ARTIFACT_DIR: path.join(root, 'artifacts'), YMA_TEST_DEFAULT_OUTPUT_DIR: root,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => { output = (output + chunk).slice(-8_000) })
  }
  let killedAtBoundary = false
  child.once('message', (message) => {
    if (phase === 'crash' && message === boundary) killedAtBoundary = child.kill('SIGKILL')
  })
  let timedOut = false
  const deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 30_000)
  try {
    const [code, signal] = await once(child, 'close')
    const diagnostic = `${phase}/${boundary}: ${code ?? signal}\n${output}`
    assert.equal(timedOut, false, diagnostic)
    assert.equal(killedAtBoundary, phase === 'crash', diagnostic)
    assert.deepEqual([code, signal], phase === 'crash' ? [null, 'SIGKILL'] : [0, null], diagnostic)
  } finally {
    clearTimeout(deadline)
  }
}

test('matched-restart-persisted-turn: finish only the two remaining changes after a committed write and SIGKILL', async t => {
  const root = mkdtempSync(path.join(process.env.APP_DATA_DIR, 'matched-restart-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const read = name => readFileSync(path.join(root, name), 'utf8')
  await runWorker(root, 'crash', 'committed', 'three-changes')
  assert.equal(read('effect.log'), 'one local effect\n')
  for (const file of ['second.log', 'third.log']) assert.throws(() => read(file), { code: 'ENOENT' })
  await runWorker(root, 'recover', 'committed', 'three-changes')
  assert.equal(read('effect.log'), 'one local effect\n')
  assert.equal(read('second.log'), 'two\n')
  assert.equal(read('third.log'), 'three\n')
})

for (const [boundary, title] of [
  ['committed', 'Turn recovery reuses a committed tool result after SIGKILL before the result checkpoint'],
  ['executing', 'Turn recovery blocks an unrecorded tool outcome after SIGKILL without repeating the write'],
]) {
  test(title, async (t) => {
    const root = mkdtempSync(path.join(process.env.APP_DATA_DIR, 'side-effect-crash-'))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const marker = path.join(root, 'effect.log')
    await runWorker(root, 'crash', boundary)
    assert.equal(readFileSync(marker, 'utf8'), 'one local effect\n')
    await runWorker(root, 'recover', boundary)
    assert.equal(readFileSync(marker, 'utf8'), 'one local effect\n', 'the replacement must not append again')
  })
}
