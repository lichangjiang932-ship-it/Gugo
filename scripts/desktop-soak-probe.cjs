// This file runs only in the temporary test shell; it is not part of app.asar.
const { app, dialog } = process.versions.electron ? require('electron') : {}
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: wait } = require('node:timers/promises')
const sandbox = path.dirname(__dirname)
const home = path.join(sandbox, 'profile')
const start = Number(process.env.GUGO_SOAK_START)
const duration = Number(process.env.GUGO_SOAK_SECONDS) * 1000
const longChat = process.env.GUGO_SOAK_LONG_CHAT
const marker = process.env.GUGO_SOAK_MARKER
const chunks = Number(process.env.GUGO_SOAK_CHUNKS)
const steadyWindow = process.env.GUGO_SOAK_STEADY === '1'
const verifyStream = process.argv[2] === '--verify-stream'
const sessionId = 'desktop-soak-long-chat'
const messageCount = 512
const report = { mode: 'electron-source', electron: process.versions.electron, pass: false, samples: 0, resizes: 0, crashes: 0 }
const failed = error => { console.error(error); app.exit(1) }

function countRecordedSamples(lines, since) {
  return lines.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row =>
    row.time >= since && Array.isArray(row.processes) && row.processes.some(p => p.role.includes('backend')),
  ).length
}

function recordChatMemory(summary, sample, pid) {
  const chat = sample.processes.find(row => row.pid === pid && row.role === 'chat')
  if (!Number.isFinite(chat?.heapMiB) || chat.heapMiB <= 0 || !Number.isFinite(chat.heapLimitMiB)
    || chat.heapLimitMiB < chat.heapMiB) throw new Error('Chat heap metrics unavailable or invalid')
  summary.peakHeapMiB = Math.max(summary.peakHeapMiB || 0, chat.heapMiB)
  summary.peakRssMiB = Math.max(summary.peakRssMiB || 0, chat.peakRssMiB || 0, chat.rssMiB)
  if (Number.isFinite(chat.privateMiB)) {
    summary.peakPrivateMiB = Math.max(summary.peakPrivateMiB || 0, chat.privateMiB)
  }
}

async function prepareChat() {
  if (!['seed', 'reuse'].includes(longChat) || process.env.APP_DATA_DIR !== sandbox
    || process.env.APP_DB_PATH !== path.join(sandbox, 'app.db') || process.cwd() !== __dirname) {
    throw new Error('Long chat requires the isolated soak database')
  }
  const { closeDb, getDb } = await import('./server/db.js')
  try {
    const { bootstrapAuth } = await import('./server/adapters/authAccount.js')
    const { importLegacySessions } = await import('./server/services/legacySessionImportService.js')
    const { getSessionSnapshot } = await import('./server/services/sessionMessageStore.js')
    const userId = bootstrapAuth().user.id
    if (longChat === 'seed' && !verifyStream) {
      const createdAt = Date.now() - messageCount
      const messages = Array.from({ length: messageCount }, (_, index) => ({
        id: sessionId + '-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'SoakMessage' + (index + 1) + (index % 2
          ? ' **Result**\n\n- The previous request was recorded.\n- Review the changes in the next pass.'
          : ' Summarize the current changes and list the follow-up tasks.'),
        createdAt: createdAt + index,
      }))
      importLegacySessions({ userId, sessions: [{ id: sessionId, title: 'Desktop soak', createdAt, messages }] })
    }
    const snapshot = getSessionSnapshot({ userId, sessionId })
    const turns = (marker && longChat === 'reuse' ? 1 : 0) + Number(verifyStream)
    const expected = messageCount + 2 * turns
    if (snapshot?.totalMessages !== expected || snapshot.messages.length !== expected) {
      throw new Error('Long chat snapshot incomplete')
    }
    if (verifyStream) {
      const { isCompleteStream } = await import('./desktop-soak-stream.mjs')
      const completed = getDb().prepare(`SELECT COUNT(*) AS n FROM turn_events
        WHERE user_id = ? AND session_id = ? AND type = 'turn.completed'`).get(userId, sessionId)
      const answer = snapshot.messages.at(-1)
      if (completed.n !== turns || answer.role !== 'assistant' || !isCompleteStream(answer.content, marker, chunks)) {
        throw new Error('Stream did not commit a completed answer')
      }
    }
  } finally {
    closeDb()
  }
}

let tailMarker = marker && longChat === 'reuse' ? 'SoakColdEnd' : 'SoakMessage' + messageCount

async function waitForChat(view, open = false, zoom = null) {
  const started = Date.now()
  const deadline = started + 20000
  const expectedRatio = zoom?.ratio
  let reapplied = false
  let state
  do {
    state = await view.executeJavaScript(`(() => {
      const button = document.querySelector('[data-session-row="${sessionId}"] [data-session-open]')
      if (${open} && button && !button.matches('[aria-current="page"]')) button.click()
      const region = document.querySelector('.chat-scroll-region')
      const rows = region?.querySelectorAll('[data-message-role]')
      const last = rows?.[rows.length - 1]?.querySelector('[data-message-body]')
      // Revisit the newest answer after width changes reflow earlier turns.
      if (last) region.scrollTop = region.scrollHeight
      const rect = last?.getBoundingClientRect()
      const bounds = region?.getBoundingClientRect()
      return {
        found: Boolean(button), rows: rows?.length || 0, ratio: window.devicePixelRatio,
        motion: document.documentElement.dataset.animations,
        transition: region && getComputedStyle(region).transitionProperty,
        tail: last?.innerText.includes(${JSON.stringify(tailMarker)}) || false,
        visible: Boolean(rect?.width && rect.height && rect.bottom > bounds.top && rect.top < bounds.bottom),
      }
    })()`)
    if (state.found) open = false
    const ratioReady = !zoom || Math.abs(state.ratio - expectedRatio) < 0.01
    if (state.rows >= 2 && state.tail && state.visible && ratioReady) {
      return { ...state, reapplied }
    }
    // On Windows the host can acknowledge zoom while the renderer still
    // has the pre-resize scale. Reissue one change within the same deadline.
    if (!ratioReady && !reapplied && Date.now() - started >= 1000) {
      reapplied = true
      view.setZoomFactor(zoom.previous)
      await wait(100)
      view.setZoomFactor(zoom.factor)
    }
    await wait(100)
  } while (Date.now() < deadline)
  throw new Error('Long chat did not render: ' + JSON.stringify({ ...state, expectedRatio, reapplied, zoom: view.getZoomFactor() }))
}

async function sendStreamPrompt(view) {
  await view.executeJavaScript(`(() => {
    const input = document.querySelector('[data-testid="chat-composer-surface"] textarea')
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setValue.call(input, ${JSON.stringify('Reply in plain text only. ' + marker)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const sent = await view.executeJavaScript(`(() => {
    const button = document.querySelector('[data-testid="composer-primary-action"][data-primary-action="send"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  if (!sent) throw new Error('Long chat composer unavailable')
  tailMarker = marker
}

async function observeStream(view, started, final = false) {
  const state = await view.executeJavaScript(`(() => {
    const last = document.querySelectorAll('.chat-scroll-region [data-message-role]')
    const row = last[last.length - 1]
    const text = row?.dataset.messageRole === 'assistant' ? row.querySelector('[data-message-body]')?.innerText : ''
    // On restart the previous answer still occupies the tail until React
    // commits the new user message. Only count this request's response.
    const marker = ${JSON.stringify(marker)}
    if (!text?.includes(marker)) return { count: 0, end: false }
    const items = text.match(/\\bitem\\d+\\b/g) || []
    return {
      count: items.length,
      end: text.includes(marker + 'End') && !document.querySelector('[data-primary-action="pause"]')
    }
  })()`)
  const progress = report.stream
  if (state.count > progress.items) {
    progress.firstVisibleMs ??= Date.now() - started
    if (!state.end) progress.intermediateSamples++
    progress.items = state.count
  }
  if (state.end) progress.completedMs ??= Date.now() - started
  if (final && (!state.end || state.count !== chunks || progress.intermediateSamples < 2)) {
    throw new Error('Incomplete stream: ' + JSON.stringify(progress))
  }
  return state.end
}

function createChatReport(reused) {
  return {
    zoomReapplications: 0,
    longChat: {
      messages: messageCount, reused,
      zoomChecks: 0, totalZoomRoundTripMs: null, maxZoomRoundTripMs: null, meanZoomRoundTripMs: null,
      reappliedZoomChecks: 0,
      cleanZoomChecks: 0, totalCleanZoomRoundTripMs: null, meanCleanZoomRoundTripMs: null,
    },
  }
}

async function checkZoom(view, memory, result) {
  const before = await waitForChat(view)
  if (before.motion === 'false' && before.transition !== 'none') {
    throw new Error('Reduced motion left transitions active on the chat viewport: ' + before.transition)
  }
  const factor = view.getZoomFactor()
  const enlarged = factor * 1.1
  let zoomMs
  let restoreStart
  let zoomed
  try {
    const zoomStart = performance.now()
    view.setZoomFactor(enlarged)
    zoomed = await waitForChat(view, false, { previous: factor, factor: enlarged, ratio: before.ratio * 1.1 })
    zoomMs = performance.now() - zoomStart
    await memory()
  } finally {
    restoreStart = performance.now()
    view.setZoomFactor(factor)
  }
  const restored = await waitForChat(view, false, { previous: enlarged, factor, ratio: before.ratio })
  // Time until the tail is visible at each scale. Exclude the IPC memory sample.
  const roundTripMs = Math.round(zoomMs + performance.now() - restoreStart)
  const chat = result.longChat
  chat.zoomRatio = zoomed.ratio / before.ratio
  chat.renderedRows = restored.rows
  chat.zoomChecks++
  chat.maxZoomRoundTripMs = Math.max(chat.maxZoomRoundTripMs ?? 0, roundTripMs)
  chat.totalZoomRoundTripMs = (chat.totalZoomRoundTripMs ?? 0) + roundTripMs
  chat.meanZoomRoundTripMs = chat.totalZoomRoundTripMs / chat.zoomChecks

  // Either leg can add recovery time. Count both operations but exclude the trip only once.
  const reapplications = Number(zoomed.reapplied) + Number(restored.reapplied)
  if (reapplications) {
    result.zoomReapplications += reapplications
    chat.reappliedZoomChecks++
    return
  }
  chat.cleanZoomChecks++
  chat.totalCleanZoomRoundTripMs = (chat.totalCleanZoomRoundTripMs ?? 0) + roundTripMs
  chat.meanCleanZoomRoundTripMs = chat.totalCleanZoomRoundTripMs / chat.cleanZoomChecks
}

async function measure(win) {
  const view = win.webContents
  // Keep the benchmark rendering when the desktop is covered by another window.
  if (marker && !steadyWindow) view.setBackgroundThrottling(false)
  // Reading innerText on #root after each resize forces layout of offscreen
  // history. Check a visible control and verify the active reply separately.
  const usable = () => view.executeJavaScript(`(() => {
    const root = document.getElementById('root')
    return Boolean(root?.textContent.trim() && Array.from(root.querySelectorAll('button'))
      .some(button => button.checkVisibility() && button.getClientRects().length))
  })()`)
  while (!await usable()) {
    if (Date.now() - start > 60000) throw new Error('No interactive UI')
    await wait(150)
  }
  report.interactiveMs = Date.now() - start
  if (longChat) {
    const initialChat = await waitForChat(view, true)
    report.motionEnabled = initialChat.motion === 'true'
    report.longChat.renderedMs = Date.now() - start
  }
  const { sampleDesktopMemory } = await import(pathToFileURL(path.join(process.env.GUGO_SOAK_ROOT, 'desktop/memory.js')).href)
  const origin = new URL(view.getURL()).origin
  const memory = async () => {
    const pid = view.getOSProcessId()
    const roles = { [pid]: 'chat' }
    const sample = await sampleDesktopMemory(app, origin, roles, [view])
    if (!sample.processes.some(row => row.role.includes('backend'))) throw new Error('Backend memory unavailable')
    if (longChat) recordChatMemory(report.longChat, sample, pid)
    if (!report.peak || sample.totalMiB > report.peak.totalMiB) report.peak = sample
    return sample
  }
  report.initial = await memory()
  report.initialMiB = report.initial.totalMiB
  const t0 = Date.now()
  if (marker) {
    report.stream = { items: 0, intermediateSamples: 0, steadyWindow }
    await sendStreamPrompt(view)
    while (!report.stream.items) {
      await observeStream(view, t0)
      if (Date.now() - t0 > 20000) throw new Error('No streamed text appeared')
      if (!report.stream.items) await wait(100)
    }
  }
  do {
    if (steadyWindow) {
      const current = await waitForChat(view)
      report.longChat.renderedRows = current.rows
    } else {
      const width = report.samples % 2 ? 1250 : 1060
      win.setSize(width, 760)
      await wait(300)
      if (longChat) await checkZoom(view, memory, report)
      if (win.getSize()[0] === width) report.resizes++
    }
    if (!await usable()) throw new Error('Window stopped responding')
    report.samples++
    await memory()
    const next = Math.min(Date.now() + 4700, t0 + duration)
    while (Date.now() < next) {
      await wait(Math.min(marker ? 500 : 4700, next - Date.now()))
      if (marker) await observeStream(view, t0)
    }
  } while (Date.now() - t0 < duration)
  if (marker) {
    while (!await observeStream(view, t0) && Date.now() - t0 < duration + 20000) await wait(100)
    await observeStream(view, t0, true)
  }
  report.elapsedMs = Date.now() - t0
  report.end = await memory()
  report.endMiB = report.end.totalMiB
  report.peakMiB = report.peak.totalMiB
  report.growthMiB = Math.round((report.endMiB - report.initialMiB) * 10) / 10
  // Streaming uses the same limits as the idle and long-chat probes.
  report.idleLimitMiB = Number(process.env.GUGO_SOAK_IDLE_MIB || 1024)
  report.growthLimitMiB = Number(process.env.GUGO_SOAK_GROWTH_MIB || 256)
  report.memoryPass = report.peakMiB <= report.idleLimitMiB && report.growthMiB <= report.growthLimitMiB
  // Check the actual rolling file too, so a working probe cannot mask a
  // broken desktop sampler or a wrong profile path.
  report.recordedSamples = countRecordedSamples(fs.readFileSync(path.join(home, 'memory.jsonl'), 'utf8'), start)
  report.memoryPass &&= report.recordedSamples > 0
  const layoutPass = steadyWindow ? report.resizes === 0 && report.samples > 0 : report.resizes === report.samples
  report.pass = report.memoryPass && report.windowReadyMs > 0 && layoutPass && report.crashes === 0 && await usable()
  fs.writeFileSync(path.join(sandbox, 'probe.json'), JSON.stringify(report))
  app.quit()
}
async function launch() {
  if (!Number.isFinite(start) || !duration || process.env.APP_DATA_DIR !== sandbox) throw new Error('Isolated shell required')
  for (const key of ['home', 'appData', 'userData', 'sessionData']) app.setPath(key, home)
  app.setPath('documents', path.join(sandbox, 'documents'))
  dialog.showErrorBox = (_title, message) => failed(message)
  app.on('render-process-gone', () => { report.crashes++ })
  app.once('browser-window-created', (_, win) => {
    win.once('ready-to-show', () => { report.windowReadyMs = Date.now() - start })
    win.webContents.once('did-finish-load', () => { measure(win).catch(failed) })
  })
  if (longChat) Object.assign(report, createChatReport(longChat === 'reuse'))
  await import(pathToFileURL(path.join(process.env.GUGO_SOAK_ROOT, 'desktop/main.js')).href)
}
if (process.versions.electron) launch().catch(failed)
else if (require.main === module && (process.argv[2] === '--prepare-chat' || verifyStream)) {
  prepareChat().catch(error => { console.error(error); process.exitCode = 1 })
}
module.exports = { recordChatMemory, countRecordedSamples, waitForChat, checkZoom, createChatReport }
