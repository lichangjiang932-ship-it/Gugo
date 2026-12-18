import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { renderHtmlFileToPng } from '../server/services/windowsVisualRenderer.js'
import { normalizeToolError } from '../server/utils/toolCallErrors.js'

const PNG = createCanvas(1280, 800).toBuffer('image/png')
const EDGE_BREAKPOINT = 0x80000003
const CHROMIUM_PATH = path.join('private-browser-directory', 'msedge.exe')
const INPUT_PATH = path.join('private-input-directory', 'result.html')
const PRIVATE_STDERR = 'this-browser-log-must-not-be-exposed'

function fakeBrowser(run, chromiumPath = CHROMIUM_PATH) {
  const state = { calls: 0, outPath: '' }
  return {
    state,
    dependencies: {
      detectRenderers: async () => ({ chromiumPath }),
      execBrowser: async (file, args, options) => {
        state.calls += 1
        state.outPath = args.find((arg) => arg.startsWith('--screenshot=')).slice('--screenshot='.length)
        assert.equal(file, chromiumPath)
        assert.ok(args.includes('--enable-logging=stderr'))
        assert.equal(options.timeout, 30_000)
        assert.equal(options.shell, false)
        assert.equal(options.windowsHide, true)
        const profile = path.join(path.dirname(state.outPath), 'profile')
        assert.ok(args.includes('--user-data-dir=' + profile))
        fs.mkdirSync(profile, { recursive: true })
        fs.writeFileSync(path.join(profile, 'fixture'), 'temporary browser state')
        return run(state.outPath)
      },
    },
  }
}

function publicError(code, message) {
  return (error) => {
    const receipt = normalizeToolError(error)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.retryable, false)
    assert.equal(receipt.code, code)
    assert.match(receipt.error, message)
    assert.doesNotMatch(receipt.error, /private-browser-directory|private-input-directory|this-browser-log-must-not-be-exposed/u)
    assert.doesNotMatch(JSON.stringify(receipt), /private-browser-directory|private-input-directory|this-browser-log-must-not-be-exposed/u)
    assert.equal(error.stdout, undefined)
    assert.equal(error.stderr, undefined)
    assert.equal(error.cause, undefined)
    return true
  }
}

function assertCleaned(state) {
  assert.equal(state.calls, 1)
  assert.ok(state.outPath)
  assert.equal(fs.existsSync(path.dirname(state.outPath)), false)
}

test('HTML render accepts PNG and cleans its temporary profile on success', async () => {
  const screenshot = createCanvas(900, 700).toBuffer('image/png')
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, screenshot)
    return { stderr: 'non-error browser warning' }
  })
  const result = await renderHtmlFileToPng({ inputPath: INPUT_PATH, width: 900, height: 700 }, dependencies)
  assert.deepEqual(result.buffer, screenshot)
  assert.equal(result.browserExitCode, undefined)
  assert.equal(result.renderer, 'msedge.exe')
  assert.equal(result.width, 900)
  assert.equal(result.height, 700)
  assertCleaned(state)
})

function exitAfterWrite(outPath, { buffer = PNG, details = {}, receipt, consoleLine = '' } = {}) {
  fs.writeFileSync(outPath, buffer)
  const written = receipt ?? (buffer.length + ' bytes written to file ' + outPath)
  throw Object.assign(new Error(PRIVATE_STDERR), {
    code: EDGE_BREAKPOINT,
    stderr: [PRIVATE_STDERR, consoleLine, written, ''].join('\r\n'),
    ...details,
  })
}

test('Edge breakpoint after confirmed screenshot write returns the decoded PNG and safe exit code once', async () => {
  for (const code of [EDGE_BREAKPOINT, -2147483645]) {
    const { state, dependencies } = fakeBrowser((outPath) => exitAfterWrite(outPath, { details: { code } }))
    const result = await renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies)
    assert.deepEqual(result.buffer, PNG)
    assert.equal(result.browserExitCode, code)
    assert.equal(result.renderer, 'msedge.exe')
    assert.equal(result.stderr, undefined)
    assertCleaned(state)
  }
})

test('a write receipt cannot hide a script exception on abnormal Edge exit', async () => {
  const { state, dependencies } = fakeBrowser((outPath) => exitAfterWrite(outPath, {
    consoleLine: '[234:567:890:INFO:CONSOLE:18] "Uncaught (in promise) ReferenceError: ' + PRIVATE_STDERR + '"',
  }))
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_SCRIPT_ERROR', /uncaught ReferenceError at line 18/u))
  assertCleaned(state)
})

test('Edge recovery requires the exact file and byte count from a standalone browser write receipt', async () => {
  for (const receipt of [
    (file) => PNG.length + ' bytes written to file ' + file + '.other',
    (file) => (PNG.length + 1) + ' bytes written to file ' + file,
    (file) => '[INFO:CONSOLE:1] "' + PNG.length + ' bytes written to file ' + file + '"',
  ]) {
    const { state, dependencies } = fakeBrowser((outPath) => exitAfterWrite(outPath, { receipt: receipt(outPath) }))
    await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
      publicError('HTML_RENDER_BROWSER_EXIT', /exit code 2147483651/u))
    assertCleaned(state)
  }
})

test('a confirmed PNG never overrides other browser exits, kills, overflow or abort', async () => {
  for (const [browser, details, code] of [
    ['chrome.exe', {}, 'HTML_RENDER_BROWSER_EXIT'],
    ['msedge.exe', { code: 1 }, 'HTML_RENDER_BROWSER_EXIT'],
    ['msedge.exe', { signal: 'SIGTERM' }, 'HTML_RENDER_BROWSER_EXIT'],
    ['msedge.exe', { killed: true }, 'HTML_RENDER_BROWSER_TIMEOUT'],
    ['msedge.exe', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'HTML_RENDER_BROWSER_OUTPUT_LIMIT'],
    ['msedge.exe', { name: 'AbortError' }, 'ABORT_ERR'],
  ]) {
    const { state, dependencies } = fakeBrowser((outPath) => exitAfterWrite(outPath, { details }), browser)
    await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies), publicError(code, /./u))
    assertCleaned(state)
  }
})

test('native browser crash rejects a written PNG without confirmation and exposes only the safe exit code', async () => {
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, PNG)
    throw Object.assign(new Error('private-input-directory ' + PRIVATE_STDERR), {
      code: 2147483651,
      stderr: PRIVATE_STDERR,
    })
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_BROWSER_EXIT', /msedge\.exe.*exit code 2147483651.*screenshot file was written.*not accepted/u))
  assertCleaned(state)
})

test('native timeout, spawn denial, and diagnostic output overflow are not confused with process exit', async () => {
  for (const [details, code, message] of [
    [{ code: null, killed: true, signal: 'SIGTERM' }, 'HTML_RENDER_BROWSER_TIMEOUT', /30 seconds/u],
    [{ code: 'EACCES' }, 'HTML_RENDER_BROWSER_UNAVAILABLE', /launch not permitted/u],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'HTML_RENDER_BROWSER_OUTPUT_LIMIT', /diagnostic output limit/u],
  ]) {
    const { state, dependencies } = fakeBrowser(() => {
      throw Object.assign(new Error(PRIVATE_STDERR), { ...details, stderr: PRIVATE_STDERR })
    })
    await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies), publicError(code, message))
    assertCleaned(state)
  }
})

test('browser detection and scratch creation failures are sanitized before launch', async (t) => {
  const { state, dependencies } = fakeBrowser(() => assert.fail('unexpected launch'))
  const fail = async () => { throw new Error(PRIVATE_STDERR) }
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, { ...dependencies, detectRenderers: fail }),
    publicError('HTML_RENDER_BROWSER_UNAVAILABLE', /browser detection/u))
  t.mock.method(fs.promises, 'mkdtemp', fail)
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_SCRATCH_FAILED', /could not be created/u))
  assert.equal(state.calls, 0)
})

test('unreadable output is distinct from a missing or corrupt PNG', async () => {
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.mkdirSync(outPath)
    return { stderr: PRIVATE_STDERR }
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_OUTPUT_UNREADABLE', /could not be read/u))
  assertCleaned(state)
})

test('browser absent, successful exit without a screenshot, and invalid PNG have separate failures', async () => {
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, {
    detectRenderers: async () => ({ chromiumPath: null }),
    execBrowser: async () => assert.fail('No child process should run'),
  }), publicError('HTML_RENDER_BROWSER_UNAVAILABLE', /No local Chromium or Edge/u))

  const absent = fakeBrowser(() => ({ stderr: 'No screenshot artifact' }))
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, absent.dependencies),
    publicError('HTML_RENDER_OUTPUT_MISSING', /without writing a screenshot/u))
  assertCleaned(absent.state)

  const invalid = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, 'invalid data')
    return { stderr: '' }
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, invalid.dependencies),
    publicError('HTML_RENDER_OUTPUT_INVALID', /not a PNG screenshot/u))
  assertCleaned(invalid.state)
})

test('PNG signature alone, truncated data, damaged pixels and a different viewport are rejected', async () => {
  const damaged = Buffer.from(PNG)
  const idat = damaged.indexOf('IDAT')
  assert.ok(idat > 0)
  damaged[idat + 4] ^= 0xff
  for (const buffer of [PNG.subarray(0, 9), PNG.subarray(0, -12), damaged, createCanvas(1, 1).toBuffer('image/png')]) {
    for (const abnormalExit of [false, true]) {
      const { state, dependencies } = fakeBrowser((outPath) => {
        if (abnormalExit) exitAfterWrite(outPath, { buffer })
        fs.writeFileSync(outPath, buffer)
        return { stderr: '' }
      })
      await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
        publicError('HTML_RENDER_OUTPUT_INVALID', /PNG screenshot/u))
      assertCleaned(state)
    }
  }
})

test('a verified console exception is not treated as a pass even with a PNG', async () => {
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, PNG)
    return { stderr: '[123:456:789:INFO:CONSOLE:27] "Uncaught TypeError: ' + PRIVATE_STDERR + '"' }
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_SCRIPT_ERROR', /uncaught TypeError at line 27/u))
  assertCleaned(state)
})

test('explicit cancellation is not classified as timeout and does not expose abort reasons', async () => {
  const controller = new AbortController()
  const { state, dependencies } = fakeBrowser(() => {
    controller.abort(PRIVATE_STDERR)
    throw Object.assign(new Error(PRIVATE_STDERR), { name: 'AbortError', code: 'ABORT_ERR', killed: true })
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH, signal: controller.signal }, dependencies),
    (error) => error.name === 'AbortError' && publicError('ABORT_ERR', /canceled/u)(error))
  assertCleaned(state)
})

test('cancellation before detection or after a successful write cannot launch or accept a screenshot', async () => {
  const canceled = publicError('ABORT_ERR', /canceled/u)
  const controller = new AbortController()
  controller.abort(PRIVATE_STDERR)
  const detectRenderers = () => assert.fail('canceled before detection')
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH, signal: controller.signal }, { detectRenderers }), canceled)

  const during = new AbortController()
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, PNG)
    during.abort(PRIVATE_STDERR)
    return { stderr: '' }
  })
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH, signal: during.signal }, dependencies), canceled)
  assertCleaned(state)
})

function failProfileRemoval(t, state) {
  const remove = fs.promises.rm
  let attempted = false
  t.mock.method(fs.promises, 'rm', async (target, options) => {
    if (state.outPath && target === path.dirname(state.outPath)) {
      attempted = true
      throw Object.assign(new Error(PRIVATE_STDERR), { code: 'EBUSY' })
    }
    return remove(target, options)
  })
  t.after(async () => {
    if (state.outPath) await remove(path.dirname(state.outPath), { recursive: true, force: true })
    assert.equal(attempted, true)
  })
}

test('a cleanup error does not erase the browser failure', async (t) => {
  const { state, dependencies } = fakeBrowser(() => {
    throw Object.assign(new Error(PRIVATE_STDERR), { code: 3 })
  })
  failProfileRemoval(t, state)
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_BROWSER_EXIT', /exit code 3/u))
})

test('cleanup failure after a valid screenshot has its own sanitized error', async (t) => {
  const { state, dependencies } = fakeBrowser((outPath) => {
    fs.writeFileSync(outPath, PNG)
    return { stderr: '' }
  })
  failProfileRemoval(t, state)
  await assert.rejects(renderHtmlFileToPng({ inputPath: INPUT_PATH }, dependencies),
    publicError('HTML_RENDER_CLEANUP_FAILED', /could not be cleaned up/u))
})
