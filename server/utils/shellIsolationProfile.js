import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DOCKER_IMAGE_RE = /^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/u
const VALID_MODES = new Set(['host', 'os', 'auto', 'docker'])

export const DEFAULT_WINDOWS_JOB_MAX_PROCESSES = 64
export const DEFAULT_WINDOWS_JOB_MAX_MEMORY_MB = 2048
export const DEFAULT_POSIX_MAX_VIRTUAL_MEMORY_MB = 2048
export const DEFAULT_POSIX_MAX_FILE_SIZE_MB = 256

function clampInteger(raw, fallback, min, max) {
  if (raw == null || String(raw).trim() === '') return fallback
  const parsed = Number.parseInt(String(raw).trim(), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function resolveExecutableFile(candidates, fsModule = fs) {
  for (const candidate of candidates) {
    const configured = String(candidate || '').trim()
    if (!configured || !path.isAbsolute(configured)) continue
    try {
      const resolved = fsModule.realpathSync(configured)
      if (!fsModule.statSync(resolved).isFile()) continue
      fsModule.accessSync(resolved, fsModule.constants.X_OK)
      return resolved
    } catch { /* try next candidate */ }
  }
  return null
}

/**
 * Default to 'auto' so local shell execution automatically selects Docker when
 * pinned, or native OS containment (macOS Seatbelt, Linux Bubblewrap, Windows
 * Job Objects, or POSIX rlimits) without requiring manual opt-in.
 */
export function resolveShellSandboxMode(env = process.env) {
  return String(env.SHELL_SANDBOX_MODE || 'auto').trim().toLowerCase()
}

export function isValidShellSandboxMode(mode) {
  return VALID_MODES.has(String(mode || '').trim().toLowerCase())
}

export function resolveShellNetworkAllowed(env = process.env) {
  const configured = String(env.SHELL_SANDBOX_NETWORK || 'deny').trim().toLowerCase()
  return configured === 'allow' || configured === '1' || configured === 'true'
}

/**
 * Determine whether the sandbox mounts the workspace read-only (:ro) or
 * read-write (:rw). Defaults to 'auto', which mounts :ro when the conservative
 * command classifier marks the command read-only, and :rw otherwise.
 */
export function resolveShellWorkspaceAccess(env = process.env, { isReadOnly = false } = {}) {
  const configured = String(env.SHELL_SANDBOX_WORKSPACE_ACCESS || 'auto').trim().toLowerCase()
  if (configured === 'ro' || configured === 'read_only' || configured === 'readonly') return 'ro'
  if (configured === 'rw' || configured === 'read_write' || configured === 'readwrite') return 'rw'
  return isReadOnly === true ? 'ro' : 'rw'
}

/**
 * Non-throwing check used by SHELL_SANDBOX_MODE=auto to decide whether a valid
 * local Docker sandbox configuration is available before falling back to OS
 * kernel containment.
 */
export function canAutoSelectDockerSandbox(env = process.env, { fsModule = fs } = {}) {
  const configuredBin = String(env.SHELL_SANDBOX_DOCKER_BIN || '').trim()
  const configuredImage = String(env.SHELL_SANDBOX_DOCKER_IMAGE || '').trim()
  if (!configuredBin || !path.isAbsolute(configuredBin) || !configuredImage) return false
  const requireDigest = String(env.SHELL_REQUIRE_OS_ISOLATION || '') === '1'
  if (!DOCKER_IMAGE_RE.test(configuredImage) || /:latest$/iu.test(configuredImage)) return false
  if (requireDigest && !/@sha256:[a-f0-9]{64}$/u.test(configuredImage)) return false
  return Boolean(resolveExecutableFile([configuredBin], fsModule))
}

/**
 * Kernel-enforced Windows Job Object containment applied to non-Docker shell
 * commands by default on Windows (opt out only via SHELL_JOB_LIMITS=0).
 */
export function resolveWindowsJobContainment(env = process.env, { platform = process.platform } = {}) {
  if (platform !== 'win32') return null
  if (String(env.SHELL_JOB_LIMITS ?? '1').trim() === '0') return null
  const maxActiveProcesses = clampInteger(
    env.SHELL_JOB_MAX_PROCESSES,
    DEFAULT_WINDOWS_JOB_MAX_PROCESSES,
    2,
    512,
  )
  const maxMemoryMb = clampInteger(
    env.SHELL_JOB_MAX_MEMORY_MB,
    DEFAULT_WINDOWS_JOB_MAX_MEMORY_MB,
    64,
    16_384,
  )
  const restrictUi = String(env.SHELL_JOB_RESTRICT_UI ?? '1').trim() !== '0'
  return Object.freeze({
    backend: 'windows-job-object',
    maxActiveProcesses,
    maxMemoryMb,
    maxMemoryBytes: maxMemoryMb * 1024 * 1024,
    restrictUi,
    filesystemIsolated: false,
    networkIsolated: false,
  })
}

/**
 * Kernel-enforced POSIX rlimit containment (core dump disable + bounded file
 * size / address space) used when running non-Docker shells in 'os' or 'auto'
 * mode on Linux/macOS (or when SHELL_POSIX_RLIMITS=1).
 */
export function resolvePosixRlimitContainment(env = process.env, { platform = process.platform } = {}) {
  if (platform === 'win32') return null
  const mode = resolveShellSandboxMode(env)
  const explicit = String(env.SHELL_POSIX_RLIMITS ?? '').trim()
  if (explicit === '0') return null
  if (explicit !== '1' && mode !== 'os' && mode !== 'auto') return null
  const maxMemoryMb = clampInteger(
    env.SHELL_POSIX_MAX_MEMORY_MB,
    DEFAULT_POSIX_MAX_VIRTUAL_MEMORY_MB,
    128,
    16_384,
  )
  const maxFileSizeMb = clampInteger(
    env.SHELL_POSIX_MAX_FILE_SIZE_MB,
    DEFAULT_POSIX_MAX_FILE_SIZE_MB,
    16,
    4096,
  )
  return Object.freeze({
    backend: 'posix-rlimit',
    disableCoreDumps: true,
    maxMemoryMb,
    maxFileSizeMb,
  })
}

/**
 * Wrap a POSIX /bin/sh command under ulimit bounds without interpolating the
 * user command into the wrapper script (passed strictly as positional $1).
 */
export function buildPosixRlimitShellArgs(command, limits) {
  if (!limits) return ['-c', String(command)]
  const fileBlocks = Math.max(1, Math.floor(limits.maxFileSizeMb * 2048))
  const memoryKb = Math.max(1024, Math.floor(limits.maxMemoryMb * 1024))
  const preamble = [
    'ulimit -c 0 2>/dev/null || true',
    `ulimit -f ${fileBlocks} 2>/dev/null || true`,
    `ulimit -v ${memoryKb} 2>/dev/null || true`,
    'exec /bin/sh -c "$1"',
  ].join('; ')
  return ['-c', preamble, 'gugo-os-sandbox', String(command)]
}

function escapeSbplPath(value) {
  return String(value || '')
    .replace(/[\r\n\0]/gu, '')
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
}

/**
 * Native macOS Apple Seatbelt (`sandbox-exec`) containment confining writes to
 * workspaceRoot + tempDir (or tempDir only in :ro mode) and denying network
 * access unless SHELL_SANDBOX_NETWORK=allow.
 */
export function resolveMacOsSeatbeltContainment(env = process.env, {
  platform = process.platform,
  fsModule = fs,
  workspaceAccess = 'rw',
} = {}) {
  if (platform !== 'darwin') return null
  const mode = resolveShellSandboxMode(env)
  if (mode !== 'os' && mode !== 'auto') return null
  if (String(env.SHELL_OS_SANDBOX ?? '1').trim() === '0') return null
  const binary = resolveExecutableFile(
    [env.SHELL_SANDBOX_SEATBELT_BIN, '/usr/bin/sandbox-exec'],
    fsModule,
  )
  if (!binary) return null
  const allowNetwork = resolveShellNetworkAllowed(env)
  return Object.freeze({
    backend: 'macos-seatbelt',
    binary,
    workspaceAccess: workspaceAccess === 'ro' ? 'ro' : 'rw',
    filesystemIsolated: true,
    networkIsolated: !allowNetwork,
  })
}

export function buildMacOsSeatbeltProfile({
  workspaceRoot,
  tempDir = os.tmpdir(),
  workspaceAccess = 'rw',
  allowNetwork = false,
} = {}) {
  const safeRoot = escapeSbplPath(workspaceRoot)
  const safeTmp = escapeSbplPath(tempDir || '/tmp')
  const rules = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork signal sysctl-read mach-lookup ipc-posix-shm)',
    '(allow file-read*)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${safeTmp}") (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/tty"))`,
  ]
  if (workspaceAccess === 'rw' && safeRoot) {
    rules.push(`(allow file-write* (subpath "${safeRoot}"))`)
  }
  rules.push(allowNetwork ? '(allow network*)' : '(deny network*)')
  return rules.join('\n')
}

export function buildMacOsSeatbeltShellArgs({
  command,
  workspaceRoot,
  tempDir = os.tmpdir(),
  containment,
  posixRlimits = null,
} = {}) {
  const profile = buildMacOsSeatbeltProfile({
    workspaceRoot,
    tempDir,
    workspaceAccess: containment?.workspaceAccess || 'rw',
    allowNetwork: containment?.networkIsolated === false,
  })
  return ['-p', profile, '/bin/sh', ...buildPosixRlimitShellArgs(command, posixRlimits)]
}

/**
 * Native Linux Bubblewrap (`bwrap`) containment with read-only host root,
 * workspace bind (:ro for read-only commands, :rw otherwise), private /tmp,
 * and network namespace isolation (`--unshare-net`) by default.
 */
export function resolveLinuxBubblewrapContainment(env = process.env, {
  platform = process.platform,
  fsModule = fs,
  workspaceAccess = 'rw',
} = {}) {
  if (platform !== 'linux') return null
  const mode = resolveShellSandboxMode(env)
  if (mode !== 'os' && mode !== 'auto') return null
  if (String(env.SHELL_OS_SANDBOX ?? '1').trim() === '0') return null
  const binary = resolveExecutableFile(
    [env.SHELL_SANDBOX_BWRAP_BIN, '/usr/bin/bwrap', '/bin/bwrap'],
    fsModule,
  )
  if (!binary) return null
  const allowNetwork = resolveShellNetworkAllowed(env)
  return Object.freeze({
    backend: 'linux-bubblewrap',
    binary,
    workspaceAccess: workspaceAccess === 'ro' ? 'ro' : 'rw',
    filesystemIsolated: true,
    networkIsolated: !allowNetwork,
  })
}

export function buildLinuxBubblewrapShellArgs({
  command,
  cwd,
  workspaceRoot,
  containment,
  posixRlimits = null,
} = {}) {
  const root = String(workspaceRoot || cwd || '').trim()
  const workdir = String(cwd || root || '/').trim()
  const bindFlag = containment?.workspaceAccess === 'ro' ? '--ro-bind' : '--bind'
  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-ipc',
    '--unshare-uts',
  ]
  if (containment?.networkIsolated !== false) args.push('--unshare-net')
  args.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp')
  if (root) args.push(bindFlag, root, root)
  args.push('--chdir', workdir, '--', '/bin/sh', ...buildPosixRlimitShellArgs(command, posixRlimits))
  return args
}

export function describeShellIsolationProfile(env = process.env, {
  platform = process.platform,
  fsModule = fs,
} = {}) {
  const mode = resolveShellSandboxMode(env)
  const dockerAutoReady = mode === 'auto' ? canAutoSelectDockerSandbox(env, { fsModule }) : false
  const windowsJob = resolveWindowsJobContainment(env, { platform })
  const seatbelt = resolveMacOsSeatbeltContainment(env, { platform, fsModule })
  const bwrap = resolveLinuxBubblewrapContainment(env, { platform, fsModule })
  const posixRlimit = resolvePosixRlimitContainment(env, { platform })
  const kernelContainment = seatbelt || bwrap || windowsJob || posixRlimit || null
  return Object.freeze({
    configuredMode: mode,
    dockerAutoReady,
    workspaceAccessPolicy: String(env.SHELL_SANDBOX_WORKSPACE_ACCESS || 'auto').trim().toLowerCase(),
    filesystemIsolated: Boolean(dockerAutoReady || mode === 'docker' || kernelContainment?.filesystemIsolated),
    networkIsolated: Boolean(dockerAutoReady || mode === 'docker' || kernelContainment?.networkIsolated),
    kernelContainment,
  })
}
