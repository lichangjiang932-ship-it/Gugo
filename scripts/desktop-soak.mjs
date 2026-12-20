import { desktopV8Flags, heapFlag } from '../desktop/memory.js'
import { startSoakStream, streamChunks } from './desktop-soak-stream.mjs'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDesktopSmokeEnvironment, reserveFreePort } from './smoke-test-desktop-package.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const stream = args.includes('--stream')
const steadyWindow = args.includes('--steady-window')
if (steadyWindow && !stream) throw new Error('--steady-window requires --stream')
const useDefaultSemiSpace = args.includes('--default-semi-space')
const positional = args.filter(arg => !['--restart', '--long-chat', '--stream', '--default-semi-space', '--steady-window'].includes(arg))
const duration = Number(positional[0] ?? (stream ? 120 : 60))
if (!Number.isSafeInteger(duration) || duration < 5 || duration > 86400) throw new Error('Pass a duration of 5–86400 seconds')
const dist = path.resolve(positional[1] || path.join(root, 'dist'))
await fs.access(path.join(dist, 'index.html'))
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-soak-'))
const shell = path.join(sandbox, 'app')
try {
  for (const name of ['app', 'profile', 'tmp', 'documents', 'workspace', 'artifacts']) await fs.mkdir(path.join(sandbox, name))
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  await fs.writeFile(path.join(shell, 'package.json'), JSON.stringify({ ...pkg, name: 'gugo-soak', main: 'probe.cjs' }))
  await fs.copyFile(path.join(root, 'scripts/desktop-soak-probe.cjs'), path.join(shell, 'probe.cjs'))
  if (stream) await fs.copyFile(path.join(root, 'scripts/desktop-soak-stream.mjs'), path.join(shell, 'desktop-soak-stream.mjs'))
  // Only link the runtime inputs. All database and workspace paths point at the sandbox.
  // The backend computes its application root from the real server entry.
  // A junction for server/ would silently serve the checkout's old dist/.
  await fs.cp(path.join(root, 'server'), path.join(shell, 'server'), { recursive: true })
  await fs.mkdir(path.join(shell, 'config'))
  await fs.copyFile(path.join(root, 'config/models.capabilities.json'), path.join(shell, 'config/models.capabilities.json'))
  for (const name of ['shared', 'src', 'node_modules', 'dist', 'plugins', 'seed', 'skill-packs']) {
    await fs.symlink(name === 'dist' ? dist : await fs.realpath(path.join(root, name)), path.join(shell, name), 'junction')
  }
  const env = createDesktopSmokeEnvironment({ smokeRoot: sandbox, appOutDir: root, port: 1 })
  for (const key of ['SERVER_PORT', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const profile = path.join(sandbox, 'profile')
  const cold = await measure(env, profile)
  const warm = args.includes('--restart') ? await measure(env, profile, true) : null
  console.log(JSON.stringify(warm ? { cold, warm } : cold, null, 2))
  if (!cold.pass || warm?.pass === false) process.exitCode = 1
} finally {
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
}

async function measure(env, profile, restart = false) {
  await fs.rm(path.join(sandbox, 'probe.json'), { force: true })
  const isolated = { ...env, APPDATA: profile, HOME: profile, USERPROFILE: profile }
  if (stream || args.includes('--long-chat')) {
    // Keep fixture imports and database setup out of Electron's measured heap.
    isolated.GUGO_SOAK_LONG_CHAT = restart ? 'reuse' : 'seed'
    if (stream) {
      isolated.GUGO_SOAK_MARKER = restart ? 'SoakWarm' : 'SoakCold'
      isolated.GUGO_SOAK_CHUNKS = String(streamChunks(duration))
      if (steadyWindow) isolated.GUGO_SOAK_STEADY = '1'
    }
    await promisify(execFile)(process.execPath, ['probe.cjs', '--prepare-chat'], {
      cwd: shell, env: isolated, windowsHide: true, timeout: 60000,
    })
  }
  const provider = stream ? await startSoakStream(duration, isolated.GUGO_SOAK_MARKER) : null
  try {
    const flags = useDefaultSemiSpace ? [heapFlag()] : desktopV8Flags()
    const report = await runShell({ ...isolated, ...provider?.env }, flags)
    report.electronFlags = flags
    if (provider) {
      report.stream = { ...report.stream, ...provider.stats }
      report.pass &&= provider.stats.finished && provider.stats.requests === 1 && provider.stats.chunks === streamChunks(duration)
      await promisify(execFile)(process.execPath, ['probe.cjs', '--verify-stream'], {
        cwd: shell, env: isolated, windowsHide: true, timeout: 60000,
      })
      report.stream.persisted = true
    }
    return report
  } finally {
    provider?.close()
  }
}

async function runShell(isolated, flags) {
  const child = spawn(createRequire(import.meta.url)('electron'), ['--js-flags=' + flags.join(' '), shell], {
    cwd: shell, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...isolated, GUGO_DESKTOP_PORT: String(await reserveFreePort()),
      GUGO_DESKTOP_HEAP_MIB: process.env.GUGO_DESKTOP_HEAP_MIB,
      GUGO_SOAK_IDLE_MIB: process.env.GUGO_SOAK_IDLE_MIB,
      GUGO_SOAK_GROWTH_MIB: process.env.GUGO_SOAK_GROWTH_MIB,
      GUGO_SOAK_ROOT: root, GUGO_SOAK_SECONDS: String(duration), GUGO_SOAK_START: String(Date.now()) },
  })
  let tail = ''
  child.stderr.on('data', data => { tail = (tail + data).slice(-1400) })
  const timeout = setTimeout(() => child.kill(), (duration + 100) * 1000)
  try {
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error('Electron probe failed: ' + tail)
    return JSON.parse(await fs.readFile(path.join(sandbox, 'probe.json'), 'utf8'))
  } finally { clearTimeout(timeout) }
}
