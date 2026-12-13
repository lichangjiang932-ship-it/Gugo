import assert from 'node:assert/strict'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { cmdRun, main, parseRunArgs } from '../../bin/yma-cli.js'
import { resolveCommandHelp } from '../../bin/cli/commandHelp.js'
import { startInteractiveSession } from '../../bin/cli/interactiveSession.js'
import { createAttachmentQueue } from '../../bin/cli/interactiveAttachmentQueue.js'
import { startHeadlessWithAttachments } from '../../server/services/headlessAttachmentStart.js'
import { runHeadlessTurn } from '../../server/services/headlessTurnRuntime.js'
import { HOST_PROJECT_TESTS_MODE } from '../../shared/turnToolAllowlist.js'

function capture() {
  let text = ''
  return { stream: new Writable({ write(chunk, _encoding, done) { text += chunk; done() } }), text: () => text }
}

test('resume with attachments fails during parsing, before stdin/file/runtime I/O', async () => {
  for (const flag of ['--file', '--image']) {
    assert.throws(() => parseRunArgs(['--resume', 'persisted', flag, 'does-not-exist']), { code: 'CLI_RESUME_ATTACHMENT_CONFLICT' })
    const io = capture()
    const code = await cmdRun(['--resume', 'persisted', flag, 'does-not-exist'], {
      stdin: { isTTY: false, [Symbol.asyncIterator]() { assert.fail('must not read stdin') } }, stdout: io.stream, stderr: io.stream,
      runTurn: async () => assert.fail('must not start runtime'),
    })
    assert.equal(code, 2)
    assert.match(io.text(), /CLI_RESUME_ATTACHMENT_CONFLICT/u)
  }
})

test('attachment-only run forwards bounded requests, never file content or invented resume input', async () => {
  const io = capture()
  let submitted
  const code = await cmdRun(['--file', 'content.txt', '--image', 'picture.png'], {
    stdin: Readable.from([]), stdout: io.stream, stderr: io.stream,
    runTurn: async (input) => { submitted = input; return { status: 'completed', exitCode: 0 } },
  })
  assert.equal(code, 0)
  assert.equal(submitted.prompt, '')
  assert.deepEqual(submitted.attachmentRequests, [{ path: 'content.txt', kind: 'auto' }, { path: 'picture.png', kind: 'image' }])
  assert.equal(Object.hasOwn(submitted, 'files'), false)
})

test('run parses a bounded tool allowlist and chat explicitly rejects the run-only flag', async () => {
  const longest = 'a'.repeat(128)
  assert.deepEqual(parseRunArgs(['--allow-tools', `read_file,${longest},read_file`]).allowedTools, ['read_file', longest])
  assert.deepEqual(parseRunArgs(['--allow-tools=--fixture-tool']).allowedTools, ['--fixture-tool'])
  assert.equal(parseRunArgs(['--', '--allow-tools', 'literal']).prompt, '--allow-tools literal')
  assert.equal(Object.hasOwn(parseRunArgs(['prompt']), 'allowedTools'), false)
  assert.equal(parseRunArgs(['--allow-tools', Array(256).fill('read_file').join(',')]).allowedTools.length, 1)
  for (const invalid of ['read_file,', ',read_file', 'read_file,,write_file', 'read file', 'read/*', `${longest}a`,
    Array(257).fill('read_file').join(',')]) {
    assert.throws(() => parseRunArgs(['--allow-tools', invalid]), { code: 'CLI_ALLOW_TOOLS_INVALID', exitCode: 2 })
  }
  for (const flags of [['--allow-tools'], ['--allow-tools='], ['--allow-tools', '   ']]) {
    assert.throws(() => parseRunArgs(flags), { code: 'CLI_OPTION_VALUE_REQUIRED', exitCode: 2 })
  }
  assert.throws(() => parseRunArgs(['--allow-tools=read_file', '--allow-tools', 'write_file']), { code: 'CLI_OPTION_DUPLICATE' })
  for (const args of [['chat', '--allow-tools', 'read_file'], ['i', '--allow-tools=read_file'],
    ['chat', '--help', '--allow-tools=read_file']]) {
    await assert.rejects(main(args), { code: 'CLI_CHAT_ALLOW_TOOLS_UNSUPPORTED', exitCode: 2 })
  }
  assert.match(resolveCommandHelp(['run', '--help'], { parseRunArgs }), /--allow-tools narrows already authorized tools/u)
})

test('run tool allowlist conflicts with resume before stdin or runtime startup', async () => {
  const io = capture()
  const args = ['--resume', 'persisted', '--allow-tools', 'read_file']
  assert.throws(() => parseRunArgs(args), { code: 'CLI_RESUME_ALLOW_TOOLS_CONFLICT', exitCode: 2 })
  const code = await cmdRun(args, {
    stdin: { isTTY: false, [Symbol.asyncIterator]() { assert.fail('must not read stdin') } }, stdout: io.stream, stderr: io.stream,
    runTurn: async () => assert.fail('must not start runtime'),
  })
  assert.equal(code, 2)
  assert.match(io.text(), /CLI_RESUME_ALLOW_TOOLS_CONFLICT/u)
})

test('headless rejects invalid allowlists and resume overrides before configuring a workspace', async () => {
  const dependencies = { configureWorkspace: () => assert.fail('must not start runtime') }
  for (const allowedTools of [[], null, 'read_file', [null], Array(1), ['read_file,write_file'], Array(257).fill('read_file')]) {
    await assert.rejects(runHeadlessTurn({ prompt: 'fixture', allowedTools }, dependencies), { code: 'CLI_ALLOW_TOOLS_INVALID', exitCode: 2 })
  }
  await assert.rejects(runHeadlessTurn({ resumeTurnId: 'persisted', allowedTools: ['read_file'] }, dependencies),
    { code: 'CLI_RESUME_ALLOW_TOOLS_CONFLICT', exitCode: 2 })
})

test('host project tests are an explicit run-only boolean with a restricted file allowlist', async () => {
  const flag = '--host-project-tests'
  const scope = '--allow-tools=read_file,edit_file'
  assert.equal(parseRunArgs([scope, flag]).hostProjectTests, true)
  assert.equal(Object.hasOwn(parseRunArgs([scope]), 'hostProjectTests'), false)
  assert.equal(parseRunArgs(['--', flag]).prompt, flag)
  assert.throws(() => parseRunArgs([`${flag}=true`, scope]), { code: 'CLI_OPTION_VALUE_REQUIRED', exitCode: 2 })
  assert.throws(() => parseRunArgs([flag, scope, flag]), { code: 'CLI_OPTION_DUPLICATE', exitCode: 2 })
  for (const args of [[], ['--allow-tools=edit_file'], ['--allow-tools=read_file,manage_todos'],
    ['--allow-tools=read_file,edit_file,bash_exec'], ['--allow-tools=read_file,edit_file,custom_edit']]) {
    assert.throws(() => parseRunArgs([flag, ...args]), { code: 'CLI_HOST_PROJECT_TESTS_SCOPE_INVALID', exitCode: 2 })
  }
  for (const args of [['chat', flag], ['i', flag], ['chat', flag, '--help']]) {
    await assert.rejects(main(args), { code: 'CLI_CHAT_HOST_PROJECT_TESTS_UNSUPPORTED', exitCode: 2 })
  }
  assert.match(resolveCommandHelp(['run', scope, flag, '--help'], { parseRunArgs }), /--host-project-tests .*host/u)
  assert.doesNotMatch(resolveCommandHelp(['chat', '--help'], { parseRunArgs }), /--host-project-tests/u)
})

test('existing edit paths require a closed file-tool scope and cannot be overridden on resume', () => {
  const scope = '--allow-tools=read_file,edit_file,list_directory'
  const flag = '--edit-existing-paths=src/second.js,src/first.js'
  const cwd = ['--cwd', '.']
  assert.deepEqual(parseRunArgs([...cwd, scope, flag, 'fixture']).editExistingPaths, ['src/first.js', 'src/second.js'])
  assert.throws(() => parseRunArgs([scope, flag, 'fixture']), { code: 'CLI_EDIT_PATH_SCOPE_INVALID' })
  assert.throws(() => parseRunArgs([...cwd, flag, 'fixture']), { code: 'CLI_EDIT_PATH_SCOPE_INVALID' })
  for (const outside of ['bash_exec', 'write_file', 'apply_patch', 'Agent', 'request_directory']) {
    assert.throws(() => parseRunArgs([...cwd, `${scope},${outside}`, flag, 'fixture']), { code: 'CLI_EDIT_PATH_SCOPE_INVALID' })
  }
  for (const invalid of ['../test.js', 'src/../main.js', '/absolute.js', 'C:/absolute.js', './file.js', 'src/AUX.js', 'src/link.js:stream', '.git/config']) {
    assert.throws(() => parseRunArgs([...cwd, scope, `--edit-existing-paths=${invalid}`]), { code: 'CLI_EDIT_PATHS_INVALID' })
  }
  assert.throws(() => parseRunArgs(['--resume', 'old', flag]), { code: 'CLI_RESUME_EDIT_PATHS_CONFLICT' })
  assert.throws(() => parseRunArgs([flag, scope], { command: 'chat' }), { code: 'CLI_CHAT_EDIT_PATHS_UNSUPPORTED' })
})

test('CLI rejects a host test resume override before reading stdin or loading the runtime', async () => {
  for (const scope of [[], ['--allow-tools=read_file,edit_file']]) {
    const args = ['--resume', 'persisted', '--host-project-tests', ...scope]
    const io = capture()
    const code = await cmdRun(args, {
      stdin: { isTTY: false, [Symbol.asyncIterator]() { assert.fail('must not read stdin') } }, stdout: io.stream, stderr: io.stream,
      runTurn: async () => assert.fail('must not start runtime'),
    })
    assert.equal(code, 2)
    assert.match(io.text(), /CLI_RESUME_HOST_PROJECT_TESTS_CONFLICT/u)
  }
})

test('programmatic headless independently rejects invalid host test options before workspace setup', async () => {
  const dependencies = { configureWorkspace: () => assert.fail('must not start runtime') }
  for (const hostProjectTests of [null, 0, 1, 'true', {}]) {
    await assert.rejects(runHeadlessTurn({ prompt: 'fixture', hostProjectTests }, dependencies),
      { code: 'CLI_HOST_PROJECT_TESTS_INVALID', exitCode: 2 })
  }
  for (const allowedTools of [undefined, ['edit_file'], ['read_file', 'git_diff'], ['read_file', 'edit_file', 'bash_exec']]) {
    await assert.rejects(runHeadlessTurn({ prompt: 'fixture', hostProjectTests: true, allowedTools }, dependencies),
      { code: 'CLI_HOST_PROJECT_TESTS_SCOPE_INVALID', exitCode: 2 })
  }
  for (const hostProjectTests of [true, false]) {
    await assert.rejects(runHeadlessTurn({ resumeTurnId: 'persisted', hostProjectTests, allowedTools: ['read_file', 'edit_file'] }, dependencies),
      { code: 'CLI_RESUME_HOST_PROJECT_TESTS_CONFLICT', exitCode: 2 })
  }
})

test('CLI and programmatic headless forward the tool scope and only explicit host test opt-ins to new turns', async () => {
  const requests = []
  const dependencies = {
    configureWorkspace: () => process.cwd(),
    bootstrapAuth: async () => ({ authenticated: true, mode: 'local', user: { id: 'owner' } }),
    persistenceAdapter: {},
    engine: {
      async startTurn(request) { requests.push(request) },
      async recoverTurn() { assert.fail('must start a new turn') },
      async waitForTurn() {},
      async listEvents({ after }) { return after < 0 ? [{ sequence: 0, type: 'turn.completed', payload: {} }] : [] },
    },
  }
  const io = capture()
  const runCli = (flags, hostProjectTests) => cmdRun(['--mode', 'normal', ...flags, 'fixture'], {
    stdin: Readable.from([]), stdout: io.stream, stderr: io.stream,
    env: {}, runTurn: (input) => {
      assert.equal(Object.hasOwn(input, 'hostProjectTests'), hostProjectTests !== undefined)
      assert.equal(input.hostProjectTests, hostProjectTests)
      return runHeadlessTurn(input, dependencies)
    },
  })
  assert.equal(await runCli(['--allow-tools', 'read_file,write_file,read_file']), 0)
  await runHeadlessTurn({ prompt: 'fixture', allowedTools: ['read_file', 'read_file'], hostProjectTests: false }, dependencies)
  await runHeadlessTurn({ prompt: 'fixture' }, dependencies)
  assert.equal(await runCli(['--host-project-tests', '--allow-tools=read_file,edit_file,read_file'], true), 0)
  await runHeadlessTurn({ prompt: 'fixture', allowedTools: ['read_file', 'apply_patch'], hostProjectTests: true }, dependencies)
  assert.equal(await runCli(['--cwd', '.', '--allow-tools=read_file,edit_file', '--edit-existing-paths=src/main.js']), 0)
  await assert.rejects(runHeadlessTurn({ prompt: 'fixture', allowedTools: ['read_file', 'edit_file'], editExistingPaths: ['src/main.js'] }, dependencies),
    { code: 'CLI_EDIT_PATH_SCOPE_INVALID', exitCode: 2 })
  assert.deepEqual(requests[0].toolsConfig, { allowed: ['read_file', 'write_file'] })
  assert.deepEqual(requests[1].toolsConfig, { allowed: ['read_file'] })
  assert.equal(Object.hasOwn(requests[2], 'toolsConfig'), false)
  assert.deepEqual(requests[3].toolsConfig, { allowed: ['read_file', 'edit_file'], hostVerificationHandoff: HOST_PROJECT_TESTS_MODE })
  assert.deepEqual(requests[4].toolsConfig, { allowed: ['read_file', 'apply_patch'], hostVerificationHandoff: HOST_PROJECT_TESTS_MODE })
  assert.deepEqual(requests[5].toolsConfig, { allowed: ['read_file', 'edit_file'], editExistingPaths: ['src/main.js'] })
})

test('chat attachments apply once, are removed on explicit detach/session switch, and never silently disappear', async () => {
  const io = capture()
  const calls = []
  const cwd = process.cwd()
  await startInteractiveSession({ options: { sessionId: 'attachments', cwd, files: ['first.txt'] },
    env: {}, stdout: io.stream, stderr: io.stream, resolveUserId: async () => 'owner', readModelProviders: async () => [],
    lines: ['first', 'second', '/attach "with spaces.txt"', '/attachments', 'third', '/attach removed.txt', '/detach all', 'fourth',
      '/attach scoped.txt', '/new', 'fifth', '/exit'],
    runTurn: async (input) => { calls.push(input); return { status: 'completed', exitCode: 0 } },
  })
  assert.equal(calls.length, 5)
  assert.deepEqual(calls[0].attachmentRequests, [{ path: path.resolve(cwd, 'first.txt'), kind: 'auto' }])
  assert.equal(calls[1].attachmentRequests, undefined)
  assert.equal(calls[2].attachmentRequests[0].path, path.resolve(cwd, 'with spaces.txt'))
  assert.equal(calls[3].attachmentRequests, undefined)
  assert.equal(calls[4].attachmentRequests, undefined)
  assert.match(io.text(), /1\. .*with spaces\.txt/u)
  const queue = createAttachmentQueue({ cwd })
  for (let index = 0; index < 8; index++) queue.handle({ name: '/attach', args: 'file.txt' }, { cwd, stdout: io.stream })
  assert.throws(() => queue.handle({ name: '/attach', args: 'ninth.txt' }, { cwd, stdout: io.stream }), { code: 'CLI_TOO_MANY_ATTACHMENTS' })
})

test('headless start carries only managed IDs and preserves a primary unknown outcome during cleanup failure', async () => {
  let request
  let cleaned = 0
  const runtime = { input: { attachmentRequests: [{ path: 'explicit.txt' }] }, scope: { userId: 'owner', sessionId: 's', turnId: 't' },
    workspace: {}, executionEnv: {}, dependencies: { prepareAttachments: async () => ({ attachments: ['managed-id'], discard: async () => { cleaned++ } }) },
    startTurn: async (value) => { request = value },
  }
  await startHeadlessWithAttachments(runtime, { content: 'read it' })
  assert.deepEqual(request, { content: 'read it', attachments: ['managed-id'] })
  assert.equal(cleaned, 1)
  const primary = Object.assign(new Error('unknown'), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', retryable: false })
  runtime.startTurn = async () => { throw primary }
  runtime.dependencies.prepareAttachments = async () => ({ attachments: ['managed-id'], discard: async () => { throw new Error('cleanup') } })
  await assert.rejects(startHeadlessWithAttachments(runtime, { content: 'read it' }), (error) => (
    error.code === primary.code && error.cause === primary && error.retryable === false && error.errors.length === 2
  ))
})
