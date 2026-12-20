import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import '../scripts/testEnvironment.mjs'
import { closeDb, createUser } from '../server/db.js'
import { bashExecTool } from '../server/adapters/fsShellExecution.js'
import { resolveDockerShellSandbox } from '../server/adapters/shellDockerSandbox.js'
import { grantLocalPath } from '../server/services/localFileAccessService.js'
import { buildRuntimeCapabilityBlock } from '../server/services/runtimeCapabilities.js'
import { effectiveShellIsolation, shellTrustWarning } from '../server/utils/bashGuard.js'
import {
  buildLinuxBubblewrapShellArgs,
  buildMacOsSeatbeltProfile,
  buildMacOsSeatbeltShellArgs,
  buildPosixRlimitShellArgs,
  canAutoSelectDockerSandbox,
  describeShellIsolationProfile,
  resolveLinuxBubblewrapContainment,
  resolveMacOsSeatbeltContainment,
  resolvePosixRlimitContainment,
  resolveShellSandboxMode,
  resolveShellWorkspaceAccess,
  resolveWindowsJobContainment,
} from '../server/utils/shellIsolationProfile.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-shell-os-iso-'))
const cwd = path.join(root, 'workspace')
const dockerBin = path.join(root, process.platform === 'win32' ? 'docker.exe' : 'docker')
const dockerImage = `node@sha256:${'b'.repeat(64)}`
const userId = 'shell-os-isolation-owner'
fs.mkdirSync(cwd)
fs.writeFileSync(dockerBin, 'fixture')
if (process.platform !== 'win32') fs.chmodSync(dockerBin, 0o755)
createUser({ id: userId, email: 'shell-os-iso@example.test' })
grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })

const ENV_KEYS = [
  'AUTH_MODE',
  'LOCAL_CODE_EXECUTION_ENABLED',
  'SHELL_ALLOW_HOST_IN_MULTI_USER',
  'SHELL_JOB_LIMITS',
  'SHELL_JOB_MAX_MEMORY_MB',
  'SHELL_JOB_MAX_PROCESSES',
  'SHELL_JOB_RESTRICT_UI',
  'SHELL_POSIX_MAX_FILE_SIZE_MB',
  'SHELL_POSIX_MAX_MEMORY_MB',
  'SHELL_POSIX_RLIMITS',
  'SHELL_REQUIRE_OS_ISOLATION',
  'SHELL_SANDBOX_DOCKER_BIN',
  'SHELL_SANDBOX_DOCKER_HOST',
  'SHELL_SANDBOX_DOCKER_IMAGE',
  'SHELL_SANDBOX_MODE',
  'SHELL_SANDBOX_WORKSPACE_ACCESS',
  'WORKSPACE_SHELL_ENABLED',
]
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

test.afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

test.after(() => {
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

test('SHELL_SANDBOX_MODE=auto upgrades to Docker when configured and falls back to OS containment when absent', () => {
  const configuredEnv = {
    SHELL_SANDBOX_MODE: 'auto',
    SHELL_SANDBOX_DOCKER_BIN: dockerBin,
    SHELL_SANDBOX_DOCKER_IMAGE: dockerImage,
  }
  assert.equal(canAutoSelectDockerSandbox(configuredEnv), true)
  assert.equal(effectiveShellIsolation(configuredEnv), 'docker')
  const upgraded = resolveDockerShellSandbox({
    command: 'node ./scripts/check.mjs',
    cwd,
    rootPath: root,
    env: configuredEnv,
  })
  assert.equal(upgraded.isolation, 'docker')
  assert.equal(upgraded.workspaceAccess, 'rw')

  const fallbackEnv = { SHELL_SANDBOX_MODE: 'auto' }
  assert.equal(canAutoSelectDockerSandbox(fallbackEnv), false)
  assert.equal(effectiveShellIsolation(fallbackEnv), 'os')
  assert.equal(resolveDockerShellSandbox({
    command: 'node -v',
    cwd,
    rootPath: root,
    env: fallbackEnv,
  }), null)

  // Fail-closed guarantees remain intact when Docker is unavailable under auto/os modes.
  assert.equal(effectiveShellIsolation({
    SHELL_SANDBOX_MODE: 'auto',
    SHELL_REQUIRE_OS_ISOLATION: '1',
  }), 'unavailable')
  assert.throws(() => resolveDockerShellSandbox({
    command: 'node -v',
    cwd,
    rootPath: root,
    env: { SHELL_SANDBOX_MODE: 'auto', SHELL_REQUIRE_OS_ISOLATION: '1' },
  }), { code: 'SHELL_OS_ISOLATION_REQUIRED' })
  assert.throws(() => resolveDockerShellSandbox({
    command: 'node -v',
    cwd,
    rootPath: root,
    env: { AUTH_MODE: 'multi_user', SHELL_SANDBOX_MODE: 'os' },
  }), { code: 'SHELL_HOST_MULTI_USER_DISABLED' })
})

test('explicit Windows network denial requires a no-network Docker sandbox', { skip: process.platform !== 'win32' }, () => {
  const env = { SHELL_SANDBOX_NETWORK: 'deny', SHELL_SANDBOX_MODE: 'auto' }
  const request = { command: 'node -v', cwd, rootPath: root }
  for (const mode of ['auto', 'os', 'host']) {
    const config = { ...env, SHELL_SANDBOX_MODE: mode }
    assert.equal(effectiveShellIsolation(config), 'unavailable')
    assert.throws(() => resolveDockerShellSandbox({ ...request, env: config }), {
      code: 'SHELL_NETWORK_ISOLATION_REQUIRED', statusCode: 403, retryable: false,
    })
  }
  assert.equal(effectiveShellIsolation({ ...env, SHELL_SANDBOX_NETWORK: 'allow' }), 'os')
  const docker = { ...env, SHELL_SANDBOX_DOCKER_BIN: dockerBin, SHELL_SANDBOX_DOCKER_IMAGE: dockerImage }
  assert.equal(effectiveShellIsolation(docker), 'docker')
  const sandbox = resolveDockerShellSandbox({ ...request, env: docker })
  assert.ok(sandbox.shellArgs.includes('--network=none'))
  assert.equal(sandbox.dockerHost, 'npipe:////./pipe/docker_engine')
})

test('Docker sandbox mounts /workspace:ro automatically for read-only commands and honors explicit ro/rw overrides', () => {
  const baseEnv = {
    SHELL_SANDBOX_MODE: 'docker',
    SHELL_REQUIRE_OS_ISOLATION: '1',
    SHELL_SANDBOX_DOCKER_BIN: dockerBin,
    SHELL_SANDBOX_DOCKER_IMAGE: dockerImage,
  }
  const canonicalRoot = fs.realpathSync(root)

  const readOnly = resolveDockerShellSandbox({
    command: 'git status',
    cwd,
    rootPath: root,
    env: baseEnv,
  })
  assert.equal(readOnly.workspaceAccess, 'ro')
  assert.ok(readOnly.shellArgs.includes(`${canonicalRoot}:/workspace:ro`))
  assert.equal(readOnly.shellArgs.includes(`${canonicalRoot}:/workspace:rw`), false)

  const explicitRo = resolveDockerShellSandbox({
    command: 'node ./scripts/build.mjs',
    cwd,
    rootPath: root,
    env: { ...baseEnv, SHELL_SANDBOX_WORKSPACE_ACCESS: 'ro' },
  })
  assert.equal(explicitRo.workspaceAccess, 'ro')
  assert.ok(explicitRo.shellArgs.includes(`${canonicalRoot}:/workspace:ro`))

  const explicitRw = resolveDockerShellSandbox({
    command: 'git status',
    cwd,
    rootPath: root,
    env: { ...baseEnv, SHELL_SANDBOX_WORKSPACE_ACCESS: 'rw' },
  })
  assert.equal(explicitRw.workspaceAccess, 'rw')
  assert.ok(explicitRw.shellArgs.includes(`${canonicalRoot}:/workspace:rw`))
  assert.equal(resolveShellWorkspaceAccess({}, { isReadOnly: true }), 'ro')
})

test('OS kernel containment profile honestly describes Windows Job Objects and POSIX rlimits', () => {
  const winDefault = resolveWindowsJobContainment({}, { platform: 'win32' })
  assert.equal(winDefault.backend, 'windows-job-object')
  assert.equal(winDefault.maxActiveProcesses, 64)
  assert.equal(winDefault.maxMemoryMb, 2048)
  assert.equal(winDefault.restrictUi, true)
  assert.equal(winDefault.filesystemIsolated, false)
  assert.equal(winDefault.networkIsolated, false)
  assert.equal(resolveWindowsJobContainment({ SHELL_JOB_LIMITS: '0' }, { platform: 'win32' }), null)
  assert.equal(resolveShellSandboxMode({}), 'auto')
  assert.equal(resolveShellSandboxMode({ SHELL_SANDBOX_MODE: 'host' }), 'host')

  const posixOs = resolvePosixRlimitContainment({
    SHELL_SANDBOX_MODE: 'os',
    SHELL_POSIX_MAX_MEMORY_MB: '512',
    SHELL_POSIX_MAX_FILE_SIZE_MB: '64',
  }, { platform: 'linux' })
  assert.deepEqual(posixOs, {
    backend: 'posix-rlimit',
    disableCoreDumps: true,
    maxMemoryMb: 512,
    maxFileSizeMb: 64,
  })
  const wrapped = buildPosixRlimitShellArgs('echo "safe; $(id)"', posixOs)
  assert.equal(wrapped[0], '-c')
  assert.match(wrapped[1], /ulimit -c 0/u)
  assert.match(wrapped[1], /ulimit -f 131072/u)
  assert.match(wrapped[1], /ulimit -v 524288/u)
  assert.match(wrapped[1], /exec \/bin\/sh -c "\$1"/u)
  assert.equal(wrapped[2], 'gugo-os-sandbox')
  assert.equal(wrapped[3], 'echo "safe; $(id)"')

  const warning = shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '1', SHELL_SANDBOX_MODE: 'os' })
  assert.match(warning, /OS 内核约束模式/u)
  assert.match(warning, /SHELL_SANDBOX_MODE=docker/u)
  const capBlock = buildRuntimeCapabilityBlock({
    toolSpecs: [{ type: 'function', function: { name: 'bash_exec', parameters: { type: 'object' } } }],
    shellIsolation: 'os',
  })
  assert.match(capBlock, /OS kernel resource\/UI containment/i)
  assert.match(capBlock, /does not isolate host filesystem or network like Docker/i)

  const profile = describeShellIsolationProfile({ SHELL_SANDBOX_MODE: 'os' }, { platform: 'win32' })
  assert.equal(profile.configuredMode, 'os')
  assert.equal(profile.kernelContainment.backend, 'windows-job-object')
})

test('bash_exec executes under a real Windows Job Object with process, memory, and UI containment limits', {
  skip: process.platform !== 'win32',
}, async () => {
  process.env.LOCAL_CODE_EXECUTION_ENABLED = '1'
  process.env.SHELL_SANDBOX_MODE = 'os'
  process.env.SHELL_JOB_MAX_PROCESSES = '16'
  process.env.SHELL_JOB_MAX_MEMORY_MB = '512'
  process.env.SHELL_JOB_RESTRICT_UI = '1'

  const result = await bashExecTool({
    command: 'node -e "process.stdout.write(\'job-contained-ok\')"',
    cwd,
    userId,
  })
  assert.equal(result.ok, true, result.error || result.stderr)
  assert.equal(result.stdout.trim(), 'job-contained-ok')
  assert.equal(result.isolation, 'os')
  assert.deepEqual(result.osContainment, {
    backend: 'windows-job-object',
    maxActiveProcesses: 16,
    maxMemoryMb: 512,
    maxMemoryBytes: 512 * 1024 * 1024,
    restrictUi: true,
    filesystemIsolated: false,
    networkIsolated: false,
  })

  // Verify the Windows kernel actually enforces ActiveProcessLimit (gate + cmd + node = 3 active processes,
  // so attempting to spawn extra concurrent children under limit=3 must be blocked by the kernel).
  process.env.SHELL_JOB_MAX_PROCESSES = '3'
  const bombCheck = await bashExecTool({
    command: 'node -e "const { spawnSync } = require(\'node:child_process\'); const r = spawnSync(process.execPath, [\'-e\', \'process.exit(0)\']); process.stdout.write(String(r.error?.code || r.status));"',
    cwd,
    userId,
  })
  assert.equal(bombCheck.ok, true, bombCheck.error || bombCheck.stderr)
  assert.notEqual(bombCheck.stdout.trim(), '0', 'Windows Job Object ActiveProcessLimit=3 must block spawning a 4th process')
})

test('macOS Seatbelt and Linux Bubblewrap OS sandboxes confine writes and deny network by default under auto mode', () => {
  const fakeBin = dockerBin
  const darwinContainment = resolveMacOsSeatbeltContainment(
    { SHELL_SANDBOX_SEATBELT_BIN: fakeBin },
    { platform: 'darwin', workspaceAccess: 'rw' },
  )
  assert.equal(darwinContainment.backend, 'macos-seatbelt')
  assert.equal(darwinContainment.filesystemIsolated, true)
  assert.equal(darwinContainment.networkIsolated, true)
  const sbplRw = buildMacOsSeatbeltProfile({
    workspaceRoot: '/Users/dev/project',
    tempDir: '/tmp/gugo',
    workspaceAccess: 'rw',
    allowNetwork: false,
  })
  assert.match(sbplRw, /\(deny default\)/u)
  assert.match(sbplRw, /\(deny file-write\*\)/u)
  assert.match(sbplRw, /\(allow file-write\* \(subpath "\/Users\/dev\/project"\)\)/u)
  assert.match(sbplRw, /\(deny network\*\)/u)
  const sbplRo = buildMacOsSeatbeltProfile({
    workspaceRoot: '/Users/dev/project',
    tempDir: '/tmp/gugo',
    workspaceAccess: 'ro',
    allowNetwork: false,
  })
  assert.doesNotMatch(sbplRo, /\/Users\/dev\/project/u)
  const darwinArgs = buildMacOsSeatbeltShellArgs({
    command: 'ls -la',
    workspaceRoot: '/Users/dev/project',
    containment: darwinContainment,
    posixRlimits: resolvePosixRlimitContainment({}, { platform: 'darwin' }),
  })
  assert.equal(darwinArgs[0], '-p')
  assert.equal(darwinArgs[2], '/bin/sh')
  assert.equal(darwinArgs.at(-1), 'ls -la')

  const linuxRo = resolveLinuxBubblewrapContainment(
    { SHELL_SANDBOX_BWRAP_BIN: fakeBin },
    { platform: 'linux', workspaceAccess: 'ro' },
  )
  assert.equal(linuxRo.backend, 'linux-bubblewrap')
  assert.equal(linuxRo.filesystemIsolated, true)
  assert.equal(linuxRo.networkIsolated, true)
  const bwrapRoArgs = buildLinuxBubblewrapShellArgs({
    command: 'git status',
    cwd: '/srv/app/sub',
    workspaceRoot: '/srv/app',
    containment: linuxRo,
    posixRlimits: resolvePosixRlimitContainment({}, { platform: 'linux' }),
  })
  assert.ok(bwrapRoArgs.includes('--unshare-net'))
  assert.ok(bwrapRoArgs.includes('--ro-bind'))
  assert.equal(bwrapRoArgs.includes('--bind'), false)
  assert.equal(bwrapRoArgs.at(-1), 'git status')

  const linuxNetAllow = resolveLinuxBubblewrapContainment(
    { SHELL_SANDBOX_BWRAP_BIN: fakeBin, SHELL_SANDBOX_NETWORK: 'allow' },
    { platform: 'linux', workspaceAccess: 'rw' },
  )
  assert.equal(linuxNetAllow.networkIsolated, false)
  const bwrapRwArgs = buildLinuxBubblewrapShellArgs({
    command: 'npm test',
    cwd: '/srv/app',
    workspaceRoot: '/srv/app',
    containment: linuxNetAllow,
  })
  assert.equal(bwrapRwArgs.includes('--unshare-net'), false)
  assert.ok(bwrapRwArgs.includes('--bind'))

  const darwinProfile = describeShellIsolationProfile(
    { SHELL_SANDBOX_SEATBELT_BIN: fakeBin },
    { platform: 'darwin' },
  )
  assert.equal(darwinProfile.configuredMode, 'auto')
  assert.equal(darwinProfile.filesystemIsolated, true)
  assert.equal(darwinProfile.networkIsolated, true)
  assert.equal(darwinProfile.kernelContainment.backend, 'macos-seatbelt')
})
