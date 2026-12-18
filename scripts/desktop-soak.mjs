import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopSmokeEnvironment } from './smoke-test-desktop-package.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const duration = Number(process.argv[2] ?? 60)
if (!Number.isSafeInteger(duration) || duration < 5 || duration > 86400) throw new Error('Pass a duration of 5–86400 seconds')
const dist = path.resolve(process.argv.slice(3).find(arg => arg !== '--restart') || path.join(root, 'dist'))
await fs.access(path.join(dist, 'index.html'))
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-soak-'))
const shell = path.join(sandbox, 'app')
try {
  for (const name of ['app', 'profile', 'tmp', 'documents', 'workspace', 'artifacts']) await fs.mkdir(path.join(sandbox, name))
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
  await fs.writeFile(path.join(shell, 'package.json'), JSON.stringify({ ...pkg, name: 'gugo-soak', main: 'probe.cjs' }))
  await fs.copyFile(path.join(root, 'scripts/desktop-soak-probe.cjs'), path.join(shell, 'probe.cjs'))
  // Only link the runtime inputs. All database and workspace paths point at the sandbox.
  // The backend computes its application root from the real server entry.
  // A junction for server/ would silently serve the checkout's old dist/.
  await fs.cp(path.join(root, 'server'), path.join(shell, 'server'), { recursive: true })
  for (const name of ['shared', 'src', 'node_modules', 'dist', 'plugins', 'seed', 'skill-packs']) {
    await fs.symlink(name === 'dist' ? dist : await fs.realpath(path.join(root, name)), path.join(shell, name), 'junction')
  }
  const env = createDesktopSmokeEnvironment({ smokeRoot: sandbox, appOutDir: root, port: 1 })
  for (const key of ['SERVER_PORT', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const profile = path.join(sandbox, 'profile')
  const cold = await measure(env, profile)
  const warm = process.argv.includes('--restart') ? await measure(env, profile) : null
  console.log(JSON.stringify(warm ? { cold, warm } : cold, null, 2))
  if (!cold.pass || warm?.pass === false) process.exitCode = 1
} finally {
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
}

async function measure(env, profile) {
  await fs.rm(path.join(sandbox, 'probe.json'), { force: true })
  const child = spawn(createRequire(import.meta.url)('electron'), [shell], {
    cwd: shell, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...env, APPDATA: profile, HOME: profile, USERPROFILE: profile,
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
