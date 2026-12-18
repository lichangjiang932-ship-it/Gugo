// This file runs only in the temporary test shell; it is not part of app.asar.
const { app, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: wait } = require('node:timers/promises')
const sandbox = path.dirname(__dirname)
const home = path.join(sandbox, 'profile')
const start = Number(process.env.GUGO_SOAK_START)
const duration = Number(process.env.GUGO_SOAK_SECONDS) * 1000
if (!Number.isFinite(start) || !duration || process.env.APP_DATA_DIR !== sandbox) throw new Error('Isolated shell required')
for (const key of ['home', 'appData', 'userData', 'sessionData']) app.setPath(key, home)
app.setPath('documents', path.join(sandbox, 'documents'))
const report = { mode: 'electron-source', electron: process.versions.electron, pass: false, samples: 0, resizes: 0, crashes: 0 }
const failed = error => { console.error(error); app.exit(1) }
dialog.showErrorBox = (_title, message) => failed(message)
app.on('render-process-gone', () => { report.crashes++ })
app.once('browser-window-created', (_, win) => {
  win.once('ready-to-show', () => { report.windowReadyMs = Date.now() - start })
  win.webContents.once('did-finish-load', () => { measure(win).catch(failed) })
})
async function measure(win) {
  const view = win.webContents
  const usable = () => view.executeJavaScript("Boolean(document.querySelector('#root button') && document.querySelector('#root').innerText.trim())")
  while (!await usable()) {
    if (Date.now() - start > 60000) throw new Error('No interactive UI')
    await wait(150)
  }
  report.interactiveMs = Date.now() - start
  const t0 = Date.now()
  const rss = () => Math.round(app.getAppMetrics().reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024)
  report.initialMiB = report.peakMiB = rss()
  do {
    const width = report.samples % 2 ? 1250 : 1060
    win.setSize(width, 760)
    await wait(300)
    if (win.getSize()[0] === width) report.resizes++
    if (!await usable()) throw new Error('Window stopped responding')
    report.samples++
    report.peakMiB = Math.max(report.peakMiB, rss())
    await wait(Math.min(4700, Math.max(0, duration - (Date.now() - t0))))
  } while (Date.now() - t0 < duration)
  report.elapsedMs = Date.now() - t0
  report.endMiB = rss()
  report.pass = report.windowReadyMs > 0 && report.resizes === report.samples && report.crashes === 0 && await usable()
  fs.writeFileSync(path.join(sandbox, 'probe.json'), JSON.stringify(report))
  app.quit()
}
import(pathToFileURL(path.join(process.env.GUGO_SOAK_ROOT, 'desktop/main.js')).href).catch(failed)
