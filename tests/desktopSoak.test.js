import assert from 'node:assert/strict'
import test from 'node:test'
import {
  recordChatMemory, countRecordedSamples, waitForChat, checkZoom, createChatReport,
} from '../scripts/desktop-soak-probe.cjs'
import { isCompleteStream, startSoakStream } from '../scripts/desktop-soak-stream.mjs'

test('a stale zoom acknowledgement needs a visible reply at the requested renderer scale', async t => {
  const changes = []
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const zoom = { previous: 1, factor: 1.1, ratio: 2.2 }
  const view = {
    getZoomFactor: () => zoom.factor,
    setZoomFactor: factor => changes.push(factor),
    async executeJavaScript() {
      now += 1000
      return { rows: 80, tail: true, visible: true, ratio: changes.length ? zoom.ratio : 2 }
    },
  }
  const state = await waitForChat(view, false, zoom)
  assert.equal(state.reapplied, true)
  assert.deepEqual(changes, [1, 1.1])
  assert.equal((await waitForChat(view, false, zoom)).reapplied, false)
  view.executeJavaScript = async () => {
    now += 8000
    return { rows: 80, tail: true, visible: true, ratio: 2 }
  }
  await assert.rejects(waitForChat(view, false, zoom), /Long chat did not render/)
  assert.deepEqual(changes, [1, 1.1, 1, 1.1])
})

function zoomFixture(t) {
  const report = createChatReport(false)
  const changes = []
  let now = 0
  let factor = 1
  t.mock.method(Date, 'now', () => now)
  t.mock.method(performance, 'now', () => now)
  const memory = async () => { now += 5000 }
  async function run(...frames) {
    const view = {
      getZoomFactor: () => factor,
      setZoomFactor(value) {
        factor = value
        changes.push(value)
      },
      async executeJavaScript() {
        const [elapsed, ratio, visible = true, tail = true] = frames.shift()
        now += elapsed
        return { rows: 80, ratio, visible, tail }
      },
    }
    await checkZoom(view, memory, report)
    assert.equal(frames.length, 0)
  }
  return { report, changes, run }
}

test('zoom timings retain raw round trips and exclude retries on either leg from the clean mean', async t => {
  const { report, changes, run } = zoomFixture(t)
  const chat = report.longChat
  await run([5, 2], [10, 2.2], [20, 2])
  assert.equal(report.zoomReapplications, 0)
  assert.equal(chat.meanCleanZoomRoundTripMs, 30)
  await run([5, 2], [1000, 2], [15, 2.2], [25, 2])
  assert.deepEqual(changes.splice(0), [1.1, 1, 1.1, 1, 1.1, 1])
  assert.equal(report.zoomReapplications, 1)
  assert.equal(chat.reappliedZoomChecks, 1)
  await run([5, 2], [20, 2.2], [1000, 2.2], [30, 2])
  assert.deepEqual(changes, [1.1, 1, 1.1, 1])
  await run([5, 2], [20, 2.2, false], [10, 2.2], [10, 2, true, false], [20, 2])
  assert.equal(report.zoomReapplications, 2)
  assert.equal(chat.reappliedZoomChecks, 2)
  assert.equal(chat.zoomChecks, 4)
  assert.equal(chat.totalZoomRoundTripMs, 2180)
  assert.equal(chat.maxZoomRoundTripMs, 1050)
  assert.equal(chat.meanZoomRoundTripMs, 545)
  assert.equal(chat.cleanZoomChecks, 2)
  assert.equal(chat.totalCleanZoomRoundTripMs, 90)
  assert.equal(chat.meanCleanZoomRoundTripMs, 45)
  assert.equal(chat.zoomRatio, 1.1)
  assert.equal(chat.renderedRows, 80)
})

test('two reapplications in one round trip leave no clean latency sample', async t => {
  const { report, changes, run } = zoomFixture(t)
  const chat = report.longChat
  assert.equal(report.zoomReapplications, 0)
  assert.equal(chat.zoomChecks, 0)
  assert.equal(chat.reappliedZoomChecks, 0)
  assert.equal(chat.cleanZoomChecks, 0)
  assert.equal(chat.totalZoomRoundTripMs, null)
  assert.equal(chat.maxZoomRoundTripMs, null)
  assert.equal(chat.meanZoomRoundTripMs, null)
  assert.equal(chat.totalCleanZoomRoundTripMs, null)
  assert.equal(chat.meanCleanZoomRoundTripMs, null)
  await run([5, 2], [1000, 2], [10, 2.2], [1000, 2.2], [20, 2])
  assert.deepEqual(changes, [1.1, 1, 1.1, 1, 1.1, 1])
  assert.equal(report.zoomReapplications, 2)
  assert.equal(chat.reappliedZoomChecks, 1)
  assert.equal(chat.zoomChecks, 1)
  assert.equal(chat.totalZoomRoundTripMs, 2030)
  assert.equal(chat.maxZoomRoundTripMs, 2030)
  assert.equal(chat.meanZoomRoundTripMs, 2030)
  assert.equal(chat.cleanZoomChecks, 0)
  assert.equal(chat.totalCleanZoomRoundTripMs, null)
  assert.equal(chat.meanCleanZoomRoundTripMs, null)
})

test('persistent renderer mismatch on either leg fails at the original deadline without recording a trip', async t => {
  const { report, changes, run } = zoomFixture(t)
  const initial = structuredClone(report)
  // Stay stale through 19,999 ms and 20,000 ms. A renewed deadline would admit the next frame.
  await assert.rejects(run([5, 2], [1000, 2], [18999, 2], [1, 2], [1, 2.2], [1, 2]),
    /Long chat did not render: .*"expectedRatio":2\.2,"reapplied":true,"zoom":1\.1/)
  assert.equal(Date.now(), 5 + 20000)
  assert.deepEqual(changes.splice(0), [1.1, 1, 1.1, 1])
  assert.deepEqual(report, initial)
  const start = Date.now()
  await assert.rejects(run([5, 2], [10, 2.2], [1000, 2.2], [18999, 2.2], [1, 2.2], [1, 2]),
    /Long chat did not render: .*"expectedRatio":2,"reapplied":true,"zoom":1}/)
  assert.equal(Date.now() - start, 5 + 10 + 5000 + 20000)
  assert.deepEqual(changes, [1.1, 1, 1.1, 1])
  assert.deepEqual(report, initial)
})

test('desktop soak counts only current backend samples in mixed rolling logs', () => {
  const rows = [
    { time: 1, processes: [{ role: 'backend' }] },
    { time: 2, processes: [{ role: 'chat' }] },
    { time: 3, reason: 'render-process-gone', exitReason: 'crashed', exitCode: 1, lastSample: { role: 'chat' } },
    { time: 4, processes: [{ role: 'main+backend' }] },
    { time: 5, processes: [{ role: 'backend' }, { role: 'chat' }] },
  ]
  const log = rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n'
  assert.equal(countRecordedSamples(log, 2), 2)
  assert.equal(countRecordedSamples(log, 6), 0)
  assert.equal(countRecordedSamples(JSON.stringify(rows[2]), 2), 0)
  assert.throws(() => countRecordedSamples(log + '{', 2), SyntaxError)
})

test('long chat requires positive heap readings for the sampled renderer PID', () => {
  const row = { pid: 42, role: 'chat', heapMiB: 32.5, heapLimitMiB: 2144, rssMiB: 130 }
  const sample = { processes: [{ ...row, role: 'backend', pid: 10 }, row] }
  const summary = {}
  recordChatMemory(summary, sample, 42)
  assert.deepEqual(summary, { peakHeapMiB: 32.5, peakRssMiB: 130 })
  for (const pid of [10, 43]) assert.throws(() => recordChatMemory(summary, sample, pid), /Chat heap/)
  for (const key of ['heapMiB', 'heapLimitMiB']) {
    for (const value of [undefined, null, NaN, Infinity, 0, -1, '32']) {
      assert.throws(() => recordChatMemory(summary, { processes: [{ ...row, [key]: value }] }, 42), /Chat heap/)
    }
  }
  assert.throws(() => recordChatMemory(summary, { processes: [{ ...row, heapLimitMiB: 1 }] }, 42), /Chat heap/)
})

test('long chat tracks independent peaks across samples, including transient working sets', () => {
  const summary = {}
  const chat = { role: 'chat', pid: 42, heapLimitMiB: 2072, rssMiB: 115 }
  for (const sample of [
    { heapMiB: 25, privateMiB: 85, peakRssMiB: 220 },
    { heapMiB: 23, privateMiB: 118, peakRssMiB: 240 },
    { heapMiB: 18, privateMiB: 88, peakRssMiB: 252 },
  ]) recordChatMemory(summary, { processes: [{ ...chat, ...sample }] }, 42)
  assert.deepEqual(summary, { peakHeapMiB: 25, peakPrivateMiB: 118, peakRssMiB: 252 })
})

test('stream verification rejects missing, reordered, duplicated or stale output with a valid end marker', () => {
  const text = 'SoakCold\n\nitem1 item2\n\nitem3\n\nSoakColdEnd'
  assert.ok(isCompleteStream(text, 'SoakCold', 3))
  for (const items of ['item1 item3', 'item2 item1 item3', 'item1 item1 item3']) {
    assert.equal(isCompleteStream('SoakCold\n' + items + '\nSoakColdEnd', 'SoakCold', 3), false)
  }
  assert.equal(isCompleteStream(text, 'SoakWarm', 3), false)
  assert.equal(isCompleteStream(text.slice(0, -1), 'SoakCold', 3), false)
})

test('desktop stream is loopback-only and sends a single complete SSE response to its own prompt', async t => {
  const provider = await startSoakStream(0.3, 'SoakCold')
  t.after(() => provider.close())
  const { MODEL_BASE_URL: url, MODEL_NAME: model } = provider.env
  assert.equal(new URL(url).hostname, '127.0.0.1')
  const request = (content, headers = {}) => fetch(url + '/chat/completions', {
    method: 'POST', headers,
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content }] }),
  })
  assert.equal((await request('SoakCold', { authorization: 'fixture' })).status, 403)
  assert.equal((await request('wrong session')).status, 400)
  assert.equal(provider.stats.requests, 0)
  const response = await request('SoakCold')
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const events = (await response.text()).trim().split('\n\n')
  assert.equal(events.pop(), 'data: [DONE]')
  const choices = events.map(line => JSON.parse(line.slice(6)).choices[0])
  assert.equal(choices.pop().finish_reason, 'stop')
  assert.ok(isCompleteStream(choices.map(choice => choice.delta.content).join(''), 'SoakCold', 3))
  assert.equal(provider.stats.finished, true)
  assert.equal(provider.stats.chunks, 3)
  assert.equal((await request('SoakCold')).status, 409)
  assert.equal(provider.stats.requests, 2)
})
