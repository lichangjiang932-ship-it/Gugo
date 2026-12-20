import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { heapFlag, memorySnapshot, monitorDesktopMemory, sampleDesktopMemory } from '../desktop/memory.js'
import { draftDiagnostic } from '../server/services/loop/textDraft.js'

test('desktop samples count Electron and backend once per PID including in-process fallback', () => {
  const main = { pid: 1, rss: 1048576 }
  const backend = { pid: 2, rss: 2097152 }
  const metrics = [1, 2, 3, 3].map(pid => ({ pid, type: 'Tab', memory: { workingSetSize: 1024, peakWorkingSetSize: 2048, privateBytes: 512 } }))
  const report = memorySnapshot(metrics, main, backend, { 3: 'chat' })
  assert.equal(report.totalMiB, 4)
  assert.equal(report.processes.at(-1).peakRssMiB, 2)
  assert.equal(report.processes.at(-1).privateMiB, 0.5)
  assert.deepEqual(report.processes.map(row => row.role), ['backend', 'main', 'chat'])
  const fallback = memorySnapshot([...metrics, { pid: main.pid, type: 'Browser',
    memory: { workingSetSize: 2048, privateBytes: 768, peakWorkingSetSize: 4096 },
  }], main, main)
  assert.equal(fallback.totalMiB, 3)
  assert.equal(fallback.processes[0].role, 'main+backend')
  assert.equal(fallback.processes[0].privateMiB, 0.8)
  assert.equal(fallback.processes[0].peakRssMiB, 4)
  assert.equal(heapFlag({}), '--max-old-space-size=2048')
  assert.equal(heapFlag({ GUGO_DESKTOP_HEAP_MIB: '1024' }), '--max-old-space-size=1024')
})

test('an invalid desktop heap setting warns once without echoing input', t => {
  const warn = t.mock.method(process, 'emitWarning', () => {})
  const defaultFlag = heapFlag({})
  assert.equal(warn.mock.callCount(), 0)
  for (const raw of ['0', '512.5', '8193', 'invalid-setting']) {
    assert.equal(heapFlag({ GUGO_DESKTOP_HEAP_MIB: raw }), defaultFlag)
  }
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(warn.mock.calls[0].arguments[1].code, 'GUGO_INVALID_HEAP_LIMIT')
})

test('draft syntax validation ignores inert scripts and maps the first inline syntax error to its part', () => {
  const first = '<template><script>const =</script></template><script type="application/json">{}</script>\n'
  const second = '<script src="absent.js">let =</script><script type="module">\nconst =</script>'
  const parts = new Map([['head', first], ['body', second]])
  const inspect = text => draftDiagnostic({ name: 'create_html_app' }, text, [...parts.keys()], parts)
  assert.equal(inspect(first), null)
  assert.match(inspect(first + second).error, /output line 3 .*body:2/u)
})

const origin = 'http://127.0.0.1:5180'
function rendererFixture() {
  const app = new EventEmitter()
  const pid = process.pid + 1
  app.getAppMetrics = () => [{ pid, type: 'Tab', memory: { workingSetSize: 1024, peakWorkingSetSize: 2048, privateBytes: 512 } }]
  const view = {
    getOSProcessId: () => pid, isDestroyed: () => false, getURL: () => origin + '/#/chat',
    mainFrame: {}, ipc: new EventEmitter(),
    send(channel, requestId) {
      assert.equal(channel, 'desktop:sample-heap')
      this.ipc.emit('desktop:heap-sample', { senderFrame: {} }, requestId, 1, 1)
      this.ipc.emit('desktop:heap-sample', { senderFrame: this.mainFrame }, requestId, 1024, 2 * 1024 ** 2)
    },
  }
  return { app, pid, view }
}

test('only trusted live renderers contribute V8 heap samples and stale process IDs are ignored', async () => {
  const { app, pid, view } = rendererFixture()
  const sample = async () => (await sampleDesktopMemory(app, origin, { [pid]: 'chat' }, [view], {}))
    .processes.find(row => row.role === 'chat')
  assert.equal((await sample()).heapMiB, 1)
  view.getURL = () => 'https://other.invalid/'
  assert.equal((await sample()).heapMiB, undefined)
  view.getURL = () => origin
  view.send = () => {
    view.getOSProcessId = () => pid + 2
  }
  assert.equal((await sample()).heapMiB, undefined)
  assert.equal(view.ipc.listenerCount('desktop:heap-sample'), 0)
})

test('renderer OOM records reason, code and last known sample even after process exit', async t => {
  const { app, view, pid } = rendererFixture()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-memory-'))
  app.getPath = () => dir
  const windows = () => ({ chat: { isDestroyed: () => false, webContents: view } })
  const monitor = monitorDesktopMemory(app, origin, windows)
  t.after(() => app.emit('will-quit'))
  await monitor.sample({ pid: process.pid + 2, rss: 12345 })
  view.getOSProcessId = () => 0
  app.emit('render-process-gone', {}, view, { reason: 'oom', exitCode: -1, url: 'sensitive-test-url' })
  await monitor.flushed()
  const data = await fs.readFile(path.join(dir, 'memory.jsonl'), 'utf8')
  const crash = JSON.parse(data.trim().split('\n').at(-1))
  assert.equal(crash.reason, 'render-process-gone')
  assert.equal(crash.exitReason, 'oom')
  assert.equal(crash.exitCode, -1)
  assert.equal(crash.lastSample.pid, pid)
  assert.equal(crash.lastSample.heapLimitMiB, 2048)
  assert.doesNotMatch(data, /sensitive-test-url|127\.0\.0\.1/u)
  app.emit('will-quit')
  assert.equal(app.listenerCount('render-process-gone'), 0)
})
