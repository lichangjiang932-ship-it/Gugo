import { isTrustedNavigation } from './security.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { processMemory } from '../server/utils/processMemory.js'

const MiB = 1024 * 1024
const mib = bytes => Math.round(bytes / MiB * 10) / 10

let warnedHeapLimit = false

export function heapFlag(env = process.env) {
  const raw = env.GUGO_DESKTOP_HEAP_MIB
  const value = Number(raw)
  if (Number.isInteger(value) && value >= 512 && value <= 8192) return '--max-old-space-size=' + value
  if (raw != null && !warnedHeapLimit) {
    warnedHeapLimit = true
    process.emitWarning('GUGO_DESKTOP_HEAP_MIB must be an integer from 512 to 8192 MiB. Using 2048 MiB.', {
      code: 'GUGO_INVALID_HEAP_LIMIT',
    })
  }
  return '--max-old-space-size=2048'
}

// Keep V8's young generation small on desktop. The old-space allowance
// remains independent so long conversations have room for retained data.
export function desktopV8Flags(env = process.env) {
  return [heapFlag(env), '--max-semi-space-size=8']
}

export function memorySnapshot(metrics, main, backend, windows = {}) {
  const processes = new Map()
  for (const { pid, type, memory } of metrics) {
    if (!Number.isInteger(pid) || !Number.isFinite(memory?.workingSetSize)) continue
    processes.set(pid, {
      pid, role: windows[pid] || type, rss: memory.workingSetSize * 1024,
      ...(memory.peakWorkingSetSize > 0 && { peakRss: memory.peakWorkingSetSize * 1024 }),
      ...(memory.privateBytes > 0 && { privateMiB: mib(memory.privateBytes * 1024) }),
    })
  }
  processes.set(main.pid, { ...processes.get(main.pid), ...main, role: 'main' })
  if (backend) {
    const role = backend.pid === main.pid ? 'main+backend' : 'backend'
    processes.set(backend.pid, { ...processes.get(backend.pid), ...backend, role })
  }
  const rows = [...processes.values()].sort((a, b) => b.rss - a.rss)
  return {
    time: Date.now(), totalMiB: mib(rows.reduce((sum, item) => sum + item.rss, 0)),
    processes: rows.map(({ pid, role, rss, peakRss, privateMiB, heapUsed, heapLimit, external, arrayBuffers }) => ({
      pid, role, rssMiB: mib(rss),
      ...(privateMiB != null && { privateMiB }),
      ...(peakRss && { peakRssMiB: mib(peakRss) }),
      ...(heapLimit && { heapMiB: mib(heapUsed), heapLimitMiB: mib(heapLimit),
        externalMiB: mib(external), arrayBuffersMiB: mib(arrayBuffers) }),
    })),
  }
}

// Share a pending read between the desktop sampler and the soak probe.
const pendingProbes = new WeakMap()
let requestSequence = 0

function requestHeap(view, pid) {
  const pending = pendingProbes.get(view)
  if (pending) return pending
  const requestId = ++requestSequence
  const ipc = view.ipc
  const request = new Promise(resolve => {
    function finish(value) {
      clearTimeout(timer)
      ipc.off('desktop:heap-sample', receive)
      resolve(value)
    }
    function receive(event, id, used, limit) {
      if (id !== requestId || view.isDestroyed() || event.senderFrame !== view.mainFrame) return
      if (view.getOSProcessId() !== pid || !Number.isSafeInteger(used) || !Number.isSafeInteger(limit)
        || used < 0 || used > limit || limit <= 0) return
      finish({ pid, heapMiB: mib(used * 1024), heapLimitMiB: mib(limit * 1024), heapSource: 'electron-v8' })
    }
    const timer = setTimeout(finish, 3000)
    ipc.on('desktop:heap-sample', receive)
    try { view.send('desktop:sample-heap', requestId) } catch { finish() }
  }).finally(() => pendingProbes.delete(view))
  pendingProbes.set(view, request)
  return request
}

async function measureRenderer(view, rows, origin) {
  if (view.isDestroyed() || !isTrustedNavigation(view.getURL(), origin)) return
  const pid = view.getOSProcessId()
  const row = rows.find(item => item.pid === pid)
  if (!row) return
  const heap = await requestHeap(view, pid)
  if (heap?.pid === pid && !view.isDestroyed() && view.getOSProcessId() === pid) Object.assign(row, heap)
}

export async function sampleDesktopMemory(app, origin, windows, views = [], suppliedBackend) {
  let backend = suppliedBackend
  if (!backend) {
    const response = await fetch(new URL('/api/health', origin), {
      headers: { 'X-Gugo-Memory': '1' }, signal: AbortSignal.timeout(2000), redirect: 'error',
    }).catch(() => null)
    const body = response?.ok ? await response.json().catch(() => null) : null
    backend = body?.memory
  }
  const available = Number.isSafeInteger(backend?.pid) && backend.pid > 0 && Number.isFinite(backend.rss)
  const snapshot = memorySnapshot(app.getAppMetrics(), processMemory(), available ? backend : null, windows)
  await Promise.allSettled(views.map(view => measureRenderer(view, snapshot.processes, origin)))
  return snapshot
}

// Rolling local samples survive a forced exit. No URLs, prompts or tool data.
export function monitorDesktopMemory(app, origin, windows, child) {
  const file = path.join(app.getPath('userData'), 'memory.jsonl')
  const lastKnown = new WeakMap()
  let writes = Promise.resolve()
  let busy = false

  function record(snapshot) {
    // A crash must not be dropped when an interval probe is still pending.
    writes = writes.then(async () => {
      const stat = await fs.stat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (stat?.size >= MiB) await fs.rename(file, file + '.previous')
      await fs.appendFile(file, JSON.stringify(snapshot) + '\n', { mode: 0o600 })
    }).catch(error => process.emitWarning('Desktop memory logging failed: ' + (error.code || error.name)))
    return writes
  }

  async function sample(backend) {
    if (busy) return
    busy = true
    try {
      const roles = {}
      const views = []
      for (const [role, window] of Object.entries(windows())) {
        if (!window || window.isDestroyed()) continue
        const view = window.webContents
        const pid = view.getOSProcessId()
        if (pid <= 0) continue
        roles[pid] = role
        views.push(view)
        if (lastKnown.get(view)?.pid !== pid) lastKnown.set(view, { pid, role })
      }
      const snapshot = await sampleDesktopMemory(app, origin, roles, views, backend)
      for (const view of views) {
        const row = snapshot.processes.find(item => item.pid === lastKnown.get(view)?.pid)
        if (row) lastKnown.set(view, { ...row, sampledAt: snapshot.time })
      }
      snapshot.reason = backend ? 'turn-end' : 'interval'
      await record(snapshot)
    } catch (error) {
      process.emitWarning('Desktop memory sampling failed: ' + (error.code || error.name))
    } finally { busy = false }
  }

  const onGone = (_event, view, details) => {
    const previous = lastKnown.get(view)
    const role = Object.entries(windows()).find(([, window]) => window && !window.isDestroyed() && window.webContents === view)?.[0]
    if (!role && !previous) return
    lastKnown.delete(view)
    void record({
      time: Date.now(), reason: 'render-process-gone', role: role || previous.role,
      exitReason: details.reason, exitCode: details.exitCode, lastSample: previous,
    })
  }
  const onMessage = data => {
    if (data?.type === 'runtime.memory' && data.memory?.pid === child.pid) void sample(data.memory)
  }
  app.on('render-process-gone', onGone)
  child?.on('message', onMessage)
  const timer = setInterval(sample, 30_000)
  timer.unref()
  app.once('will-quit', () => {
    clearInterval(timer)
    app.off('render-process-gone', onGone)
    child?.off('message', onMessage)
  })
  return { sample, flushed: () => writes }
}
