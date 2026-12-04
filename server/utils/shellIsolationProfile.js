import fs from 'node:fs'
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

export function resolveShellSandboxMode(env = process.env) {
  return String(env.SHELL_SANDBOX_MODE || 'host').trim().toLowerCase()
}

export function isValidShellSandboxMode(mode) {
  return VALID_MODES.has(String(mode || '').trim().toLowerCase())
}

/**
 * Determine whether Docker should mount /workspace read-only (:ro) or
 * read-write (:rw). Defaults to 'auto', which mounts :ro when the caller's
 * conservative command classifier marks the command read-only, and :rw otherwise.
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
  try {
    const resolved = fsModule.realpathSync(configuredBin)
    if (!fsModule.statSync(resolved).isFile()) return false
    fsModule.accessSync(resolved, fsModule.constants.X_OK)
    return true
  } catch {
    return false
  }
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
  })
}

/**
 * Kernel-enforced POSIX rlimit containment (core dump disable + bounded file
 * size / address space) used when running non-Docker shells in 'os' or 'auto'
 * fallback mode on Linux/macOS (or when SHELL_POSIX_RLIMITS=1).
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

export function describeShellIsolationProfile(env = process.env, { platform = process.platform } = {}) {
  const mode = resolveShellSandboxMode(env)
  const dockerAutoReady = mode === 'auto' ? canAutoSelectDockerSandbox(env) : false
  const windowsJob = resolveWindowsJobContainment(env, { platform })
  const posixRlimit = resolvePosixRlimitContainment(env, { platform })
  return Object.freeze({
    configuredMode: mode,
    dockerAutoReady,
    workspaceAccessPolicy: String(env.SHELL_SANDBOX_WORKSPACE_ACCESS || 'auto').trim().toLowerCase(),
    kernelContainment: windowsJob || posixRlimit || null,
  })
}
