import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { runPdfImageProcess } from '../server/adapters/pdfImageProcess.js'
import { validateGeneratedArtifactImage } from '../server/services/generatedArtifactImageValidation.js'
import { validateGeneratedArtifactPdf } from '../server/services/generatedArtifactPdfValidation.js'
import { GeneratedArtifactFormatError } from '../server/services/generatedArtifactFormatValidationError.js'

function observeWorkers(t) {
  const workers = []
  const events = []
  const launches = channel('child_process')
  const observe = ({ process: child }) => {
    workers.push(child)
    events.push('start')
    child.once('close', () => events.push('close'))
  }
  launches.subscribe(observe)
  t.after(() => launches.unsubscribe(observe))
  return { workers, events }
}

async function samplePdf() {
  const document = await PDFDocument.create()
  document.addPage([64, 32])
  return Buffer.from(await document.save())
}

test('worker IPC keeps a standalone host alive until the final reply and close', async () => {
  const bytes = await samplePdf()
  // Model the interval after the process handle stops keeping the host alive.
  // A large request forces the asynchronous IPC write path on all platforms.
  const worker = new URL('../server/services/generatedArtifactValidationWorker.js', import.meta.url)
  const host = new URL('../server/utils/pdfImageProcess.js', import.meta.url)
  const code = `
    import { channel } from 'node:diagnostics_channel'
    import { withPdfImageWorker } from ${JSON.stringify(host.href)}
    channel('child_process').subscribe(({ process: child }) => child.once('spawn', () => child.unref()))
    const result = await withPdfImageWorker(new URL(${JSON.stringify(worker.href)}), run => run({
      operation: 'validatePdf', args: { padding: 'x'.repeat(1024 * 1024) },
      bytes: Buffer.from('${bytes.toString('base64')}', 'base64'),
    }))
    process.stdout.write(String(result.pageCount))
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout, '1')
})

test('PDF and image jobs share one slot through process close and preserve validation errors', async t => {
  const bytes = await samplePdf()
  const { workers, events } = observeWorkers(t)
  const rendering = runPdfImageProcess(() => ({
    operation: 'render', args: { input: { path: 'sample.pdf' }, dpi: 72 }, bytes,
  }))
  const invalid = assert.rejects(validateGeneratedArtifactImage(Buffer.from('invalid'), 'png'), error => {
    assert.ok(error instanceof GeneratedArtifactFormatError)
    assert.equal(error.code, 'ARTIFACT_FORMAT_IMAGE_INVALID')
    return true
  })
  const [result] = await Promise.all([rendering, invalid])
  assert.deepEqual(events, ['start', 'close', 'start', 'close'])
  assert.ok(workers.every(child => child.exitCode === 0 && child.pid !== process.pid))
  const png = result.pages[0].buffer
  assert.ok(Buffer.isBuffer(png))
  assert.deepEqual(await validateGeneratedArtifactImage(png, 'png'), {
    width: 64, height: 32, pages: 1, decodedBytes: 64 * 32 * 4,
  })
})

test('queued cancellation skips launch, active cancellation reaps the worker and releases the slot', async t => {
  const bytes = await samplePdf()
  const { workers, events } = observeWorkers(t)
  const active = new AbortController()
  const queued = new AbortController()
  const cancelled = { name: 'AbortError', code: 'ABORT_ERR', statusCode: 499, cancelled: true }
  const running = assert.rejects(validateGeneratedArtifactPdf(bytes, active.signal), cancelled)
  const waiting = assert.rejects(validateGeneratedArtifactImage(bytes, 'png', null, queued.signal), cancelled)
  queued.abort()
  await waiting
  assert.deepEqual(events, ['start'])
  active.abort()
  await running
  assert.deepEqual(events, ['start', 'close'])
  assert.ok(workers[0].killed)
  assert.equal((await validateGeneratedArtifactPdf(bytes)).pageCount, 1)
  assert.deepEqual(events, ['start', 'close', 'start', 'close'])
})

test('a worker exiting before its result fails the job and queued input is only read after close', async t => {
  const bytes = await samplePdf()
  const { workers, events } = observeWorkers(t)
  const interrupted = assert.rejects(validateGeneratedArtifactPdf(bytes), { code: 'PDF_IMAGE_WORKER_FAILED' })
  const next = validateGeneratedArtifactPdf(() => {
    assert.deepEqual(events, ['start', 'close'])
    return bytes
  })
  workers[0].kill('SIGKILL')
  await interrupted
  assert.equal((await next).pageCount, 1)
  assert.deepEqual(events, ['start', 'close', 'start', 'close'])
})

test('a stalled native worker is killed at its own deadline before the next job starts', async t => {
  const bytes = await samplePdf()
  const { workers, events } = observeWorkers(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = assert.rejects(validateGeneratedArtifactPdf(bytes), {
    code: 'PDF_IMAGE_WORKER_TIMEOUT', statusCode: 504, timeoutMs: 120_000,
  })
  const next = validateGeneratedArtifactPdf(bytes)
  t.mock.timers.tick(119_999)
  assert.equal(workers[0].killed, false)
  t.mock.timers.tick(1)
  t.mock.timers.reset()
  await stalled
  assert.equal(workers[0].killed, true)
  assert.equal((await next).pageCount, 1)
  assert.deepEqual(events, ['start', 'close', 'start', 'close'])
})

test('separate validation can progress while a tool is running without overlapping two tools', async t => {
  const previous = process.env.GUGO_PDF_IMAGE_WORKERS
  process.env.GUGO_PDF_IMAGE_WORKERS = '2'
  t.after(() => {
    if (previous == null) delete process.env.GUGO_PDF_IMAGE_WORKERS
    else process.env.GUGO_PDF_IMAGE_WORKERS = previous
  })
  const bytes = await samplePdf()
  const { workers } = observeWorkers(t)
  const run = () => runPdfImageProcess(() => ({
    operation: 'render', args: { input: { path: 'sample.pdf' }, dpi: 72 }, bytes,
  }))
  const first = run()
  const second = run()
  const toolCount = workers.length
  const validation = validateGeneratedArtifactPdf(bytes)
  const combined = workers.length
  const [, , result] = await Promise.all([first, second, validation])
  assert.equal(toolCount, 1)
  assert.equal(combined, 2)
  assert.equal(result.pageCount, 1)
  assert.equal(workers.length, 3)
})
