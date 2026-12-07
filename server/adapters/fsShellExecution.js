import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  isProtectedExecutionEnvKey,
  sanitizeChildEnv,
} from '../utils/sensitiveEnv.js'
import {
  infrastructureFailureFields,
  processExecutionBoundaryFailure,
} from '../utils/processExecutionFailure.js'
import {
  buildCodeExecutionEnv,
  codeExecutionFailureHint,
  inferCodeExecutionOutputPaths,
} from '../utils/codeExecutionRuntime.js'
import { runProcessWithGroup } from '../utils/processGroup.js'
import { bashLimiter } from '../utils/rateLimiter.js'
import { writeToolAudit } from '../utils/audit.js'
import { checkBashCommandDanger, isReadOnlyShellCommand } from '../utils/bashGuard.js'
import { checkShellNetworkPolicy } from '../utils/shellPolicy.js'
import {
  buildLinuxBubblewrapShellArgs,
  buildMacOsSeatbeltShellArgs,
  buildPosixRlimitShellArgs,
  resolveLinuxBubblewrapContainment,
  resolveMacOsSeatbeltContainment,
  resolvePosixRlimitContainment,
  resolveShellSandboxMode,
  resolveShellWorkspaceAccess,
  resolveWindowsJobContainment,
} from '../utils/shellIsolationProfile.js'
import { runShellSessionCommand } from '../services/shellSessionStore.js'
import {
  SHELL_DEFAULT_TIMEOUT_MS,
  SHELL_MAX_ENV_KEYS,
  SHELL_MAX_OUTPUT,
  SHELL_MAX_TIMEOUT_MS,
  assertToolPermitted,
  badReq,
  effectivePermissionToolName,
  resolveShellCwdForCommand,
} from './fsShellSupport.js'
import {
  cleanupDockerShellSandbox,
  resolveDockerShellSandbox,
} from './shellDockerSandbox.js'
import {
  assertShellCommandPathsAuthorized,
  prepareExpectedOutputs,
  verifyExpectedOutputs,
} from './fsShellOutputVerification.js'

function createShellOutputLogPath() {
  const dataRoot = path.resolve(process.env.APP_DATA_DIR || path.join(process.cwd(), 'server-data'))
  return path.join(
    dataRoot,
    'tool-logs',
    `command-${Date.now()}-${randomBytes(8).toString('hex')}.log`,
  )
}

function normalizeShellEnvKeys(value) {
  if (value == null) return []
  if (!Array.isArray(value)) {
    const error = badReq('env_keys 必须是环境变量名称数组')
    error.code = 'SHELL_ENV_KEYS_INVALID'
    throw error
  }
  if (value.length > SHELL_MAX_ENV_KEYS) {
    const error = badReq(`env_keys 最多允许 ${SHELL_MAX_ENV_KEYS} 项`, 413)
    error.code = 'SHELL_ENV_KEYS_LIMIT'
    throw error
  }
  const keys = []
  for (const rawKey of value) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      const error = badReq(`无效的环境变量名称: ${String(rawKey ?? '')}`)
      error.code = 'SHELL_ENV_KEY_INVALID'
      throw error
    }
    if (isProtectedExecutionEnvKey(key)) {
      const error = badReq(`环境变量 ${key} 属于 Gugo 服务凭据或运行时注入变量，禁止注入工作区命令`, 403)
      error.code = 'SHELL_ENV_KEY_PROTECTED'
      throw error
    }
    if (process.env[key] == null) {
      const error = badReq(`宿主环境变量不存在: ${key}`)
      error.code = 'SHELL_ENV_KEY_NOT_FOUND'
      throw error
    }
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

function requestedEnvValues(keys) {
  return [...new Set(keys
    .map((key) => String(process.env[key] || ''))
    .filter(Boolean))]
}

function normalizeShellSession(value) {
  const session = value == null || value === '' ? 'new' : String(value).trim().toLowerCase()
  if (session === 'new' || session === 'reuse') return session
  const error = badReq('session 必须是 new 或 reuse')
  error.code = 'SHELL_SESSION_INVALID'
  throw error
}

function displayShellCwd(resolvedCwd, currentCwd) {
  if (resolvedCwd.source !== 'workspace') return currentCwd
  return path.relative(resolvedCwd.rootPath, currentCwd).split(path.sep).join('/')
}

function redactSensitiveValues(value, secrets) {
  let output = String(value ?? '')
  for (const secret of secrets) output = output.split(secret).join('[REDACTED]')
  return output
}

function redactProcessOutput(result, secrets) {
  if (!secrets.length) return result
  return {
    ...result,
    stdout: redactSensitiveValues(result?.stdout, secrets),
    stderr: redactSensitiveValues(result?.stderr, secrets),
    ...(result?.error ? { error: redactSensitiveValues(result.error, secrets) } : {}),
    sensitiveOutputRedacted: true,
  }
}

function auditExecution(userId, args, status, durationMs) {
  if (!userId) return
  writeToolAudit({
    userId,
    origin: 'bash',
    toolName: 'bash_exec',
    args,
    status,
    ...(durationMs == null ? {} : { durationMs }),
  })
}

function dockerCleanupRequired(result) {
  return result?.aborted === true
    || result?.timedOut === true
    || result?.killed === true
    || result?.processTreeCleanupFailed === true
    || result?.processIsolationFailed === true
    || result?.processStartFailed === true
    || result?.code !== 0
}

async function applyDockerCleanup(result, sandbox, cleanupDockerShellSandboxFn) {
  if (!sandbox || !dockerCleanupRequired(result)) return result
  let cleanup
  try {
    cleanup = await cleanupDockerShellSandboxFn(sandbox)
  } catch (error) {
    cleanup = { ok: false, error: error?.message || String(error) }
  }
  if (cleanup?.ok === true) return result
  return {
    ...result,
    processTreeCleanupFailed: true,
    dockerCleanupFailed: true,
    dockerCleanupError: String(cleanup?.error || 'Docker container cleanup failed.').slice(0, 1_000),
  }
}

function buildShellExecutionMetadata({
  result,
  sensitiveEnvValues,
  durationMs,
  executionCwd,
  sessionMode,
  isolation,
  workspaceAccess,
  osContainment,
}) {
  return {
    durationMs,
    // This is the host-validated directory before this command, not the
    // display-relative path or the persistent shell's location after `cd`.
    ...(executionCwd ? { executionCwd } : {}),
    ...(isolation ? { isolation } : {}),
    ...(workspaceAccess ? { workspaceAccess } : {}),
    ...(osContainment ? { osContainment } : {}),
    ...(sessionMode === 'reuse' ? {
      session: 'reuse',
      ...(result.sessionRecovered ? { sessionRecovered: true } : {}),
    } : {}),
    ...(result.truncated ? {
      truncated: true,
      totalOutputBytes: result.totalOutputBytes,
      ...(result.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}),
      outputNotice: result.fullOutputPath
        ? '输出过长，已保留尾部；完整日志已写入 fullOutputPath。'
        : sensitiveEnvValues.length > 0
          ? '输出过长，已保留并脱敏尾部；为避免凭据写入磁盘，完整日志未落盘。'
          : '输出过长，已保留尾部；完整日志写入失败。',
    } : {}),
    ...(result.sensitiveOutputRedacted ? { sensitiveOutputRedacted: true } : {}),
    ...(result.outputLogError ? { outputLogError: result.outputLogError } : {}),
  }
}

async function finalizeShellExecution({
  rawResult,
  sensitiveEnvValues,
  startedAt,
  command,
  displayCwd,
  executionCwd,
  sessionMode,
  inheritedEnvKeys,
  expectedTargets,
  inferredTargets,
  timeout,
  userId,
  isolation = null,
  workspaceAccess = null,
  osContainment = null,
}) {
  const result = redactProcessOutput(rawResult, sensitiveEnvValues)
  const durationMs = Date.now() - startedAt
  const auditArgs = {
    command,
    cwd: displayCwd,
    ...(sessionMode === 'reuse' ? { session: 'reuse' } : {}),
    ...(inheritedEnvKeys.length > 0 ? { env_keys: inheritedEnvKeys } : {}),
    ...(expectedTargets.length > 0
      ? { expected_outputs: expectedTargets.map((target) => target.path) }
      : {}),
  }
  const outputVerification = expectedTargets.length > 0
    ? await verifyExpectedOutputs(expectedTargets)
    : null
  const inferredVerification = inferredTargets.length > 0
    ? await verifyExpectedOutputs(inferredTargets)
    : null
  const inferredChanges = inferredVerification?.changedPaths?.length > 0
    ? {
        verifiedOutputs: inferredVerification.verifiedOutputs,
        changedPaths: inferredVerification.changedPaths,
      }
    : null
  const verificationFields = outputVerification || inferredChanges || {}
  const failureHint = codeExecutionFailureHint(command, {
    platform: process.platform,
    stderr: result.stderr,
  })
  const executionMetadata = buildShellExecutionMetadata({
    result,
    sensitiveEnvValues,
    durationMs,
    executionCwd,
    sessionMode,
    isolation,
    workspaceAccess,
    osContainment,
  })
  const boundaryFailure = processExecutionBoundaryFailure(
    result, { cwd: displayCwd, executionMetadata, verificationFields },
  )
  if (boundaryFailure) {
    auditExecution(userId, auditArgs, 'error', durationMs)
    return boundaryFailure
  }
  const common = {
    stdout: result.stdout,
    stderr: result.stderr,
    cwd: displayCwd,
    ...executionMetadata,
    ...verificationFields,
  }
  if (result.sessionBoundaryViolation) {
    auditExecution(userId, auditArgs, 'error', durationMs)
    return {
      ok: false,
      ...infrastructureFailureFields('SHELL_SESSION_BOUNDARY_VIOLATION'),
      error: result.error || '持久 Shell 当前目录越出授权根，会话已重置',
      ...common,
    }
  }
  if (result.aborted) {
    auditExecution(userId, auditArgs, 'cancelled', durationMs)
    return {
      ok: false,
      cancelled: true,
      error: sessionMode === 'reuse' ? '命令已取消，持久 Shell 可继续使用' : '命令已取消，进程组已清理',
      ...common,
      ...(failureHint ? { hint: failureHint } : {}),
    }
  }
  if (result.timedOut) {
    auditExecution(userId, auditArgs, 'timeout', durationMs)
    return {
      ok: false,
      timedOut: true,
      error: sessionMode === 'reuse'
        ? `命令超时(${timeout}ms)，当前命令已中断，持久 Shell 可继续使用`
        : `命令超时(${timeout}ms),进程组已被清理`,
      ...common,
      ...(failureHint ? { hint: failureHint } : {}),
    }
  }
  if (result.sessionCrashed) {
    auditExecution(userId, auditArgs, 'error', durationMs)
    return {
      ok: false,
      ...infrastructureFailureFields('SHELL_SESSION_CRASHED'),
      exitCode: result.code,
      signal: result.signal,
      error: result.error || '持久 Shell 已退出；下次调用将自动重建',
      ...common,
    }
  }
  if (result.code !== 0) {
    auditExecution(userId, auditArgs, 'error', durationMs)
    return {
      ok: false,
      exitCode: result.code,
      signal: result.signal,
      error: `命令退出码 ${result.code}${result.signal ? ` (signal=${result.signal})` : ''}`,
      ...common,
      ...(failureHint ? { hint: failureHint } : {}),
    }
  }
  if (outputVerification?.unverifiedOutputs.length > 0) {
    auditExecution(userId, auditArgs, 'error', durationMs)
    const failures = outputVerification.unverifiedOutputs
      .map((output) => `${output.path} (${output.status})`).join('、')
    return {
      ok: false,
      exitCode: 0,
      code: 'EXPECTED_OUTPUT_VERIFICATION_FAILED',
      verificationFailed: true,
      retryable: true,
      error: `命令退出成功，但 expected_outputs 未创建或未发生变化：${failures}`,
      ...common,
    }
  }
  auditExecution(userId, auditArgs, 'ok', durationMs)
  return { ok: true, exitCode: 0, ...common }
}

function unwrapOuterCmdQuoteEnvelope(command) {
  const trimmed = String(command || '').trim()
  if (trimmed.length < 4 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  const inner = trimmed.slice(1, -1)
  if (!inner.includes('"')) return trimmed
  let quoteCount = 0
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '"') continue
    if (quoteCount % 2 === 0) {
      if (i > 0 && !/[\s=,(]/.test(inner[i - 1])) return trimmed
    } else if (i + 1 < inner.length && !/[\s),;&|<>]/.test(inner[i + 1])) {
      return trimmed
    }
    quoteCount += 1
  }
  return quoteCount > 0 && quoteCount % 2 === 0 ? inner : trimmed
}

function resolveLocalShellInvocation({
  sandbox,
  command,
  cwd,
  rootPath,
  isWin,
  env = process.env,
}) {
  const sandboxMode = resolveShellSandboxMode(env)
  const windowsJobLimits = !sandbox ? resolveWindowsJobContainment(env) : null
  const posixRlimits = !sandbox ? resolvePosixRlimitContainment(env) : null
  const workspaceAccess = sandbox?.workspaceAccess
    || (!sandbox && !isWin && (sandboxMode === 'os' || sandboxMode === 'auto')
      ? resolveShellWorkspaceAccess(env, { isReadOnly: isReadOnlyShellCommand(command) })
      : null)
  const seatbelt = !sandbox ? resolveMacOsSeatbeltContainment(env, { workspaceAccess }) : null
  const bwrap = !sandbox && !seatbelt ? resolveLinuxBubblewrapContainment(env, { workspaceAccess }) : null
  const osContainment = seatbelt || bwrap || windowsJobLimits || posixRlimits || null
  const effectiveIsolation = sandbox?.isolation
    || (sandboxMode === 'os' || sandboxMode === 'auto' ? 'os' : null)
  if (sandbox) {
    return {
      shellPath: sandbox.shellPath,
      shellArgs: sandbox.shellArgs,
      windowsJobLimits: null,
      osContainment: null,
      effectiveIsolation,
      workspaceAccess: sandbox.workspaceAccess || null,
    }
  }
  if (seatbelt) {
    return {
      shellPath: seatbelt.binary,
      shellArgs: buildMacOsSeatbeltShellArgs({
        command,
        workspaceRoot: rootPath || cwd,
        containment: seatbelt,
        posixRlimits,
      }),
      windowsJobLimits: null,
      osContainment: seatbelt,
      effectiveIsolation,
      workspaceAccess: seatbelt.workspaceAccess,
    }
  }
  if (bwrap) {
    return {
      shellPath: bwrap.binary,
      shellArgs: buildLinuxBubblewrapShellArgs({
        command,
        cwd,
        workspaceRoot: rootPath || cwd,
        containment: bwrap,
        posixRlimits,
      }),
      windowsJobLimits: null,
      osContainment: bwrap,
      effectiveIsolation,
      workspaceAccess: bwrap.workspaceAccess,
    }
  }
  const winCmd = isWin ? unwrapOuterCmdQuoteEnvelope(command) : command
  return {
    shellPath: isWin ? (env.COMSPEC || 'cmd.exe') : '/bin/sh',
    shellArgs: isWin
      // Wrap in one outer quote pair so `cmd /d /s /c` strips only our wrapper
      // and preserves quoted paths containing spaces or parentheses, while
      // switching the console output code page to UTF-8 (65001) to avoid CP936 mojibake.
      ? ['/d', '/s', '/c', `"chcp 65001 >nul 2>nul & ${winCmd}"`]
      : buildPosixRlimitShellArgs(command, posixRlimits),
    windowsJobLimits,
    osContainment,
    effectiveIsolation,
    workspaceAccess: null,
  }
}

function validateShellExecRequest({ command, session, env_keys, userId, permissionToolName }) {
  assertToolPermitted(userId, effectivePermissionToolName(permissionToolName, 'bash_exec'))
  if (typeof command !== 'string' || !command.trim()) throw badReq('command 必填')
  if (command.length > 10_000) throw badReq('command 过长', 413)
  const sessionMode = normalizeShellSession(session)
  const inheritedEnvKeys = normalizeShellEnvKeys(env_keys)
  const sensitiveEnvValues = requestedEnvValues(inheritedEnvKeys)
  const danger = checkBashCommandDanger(command)
  if (danger) {
    auditExecution(userId, { command }, 'denied')
    throw badReq(`命令被安全策略拦截:${danger.reason}`, 403)
  }
  const networkDenial = checkShellNetworkPolicy(command)
  if (networkDenial) {
    auditExecution(userId, { command }, 'denied')
    throw badReq(`命令被网络策略拦截:${networkDenial.reason}`, 403)
  }
  if (userId && !bashLimiter.tryConsume(userId, 'bash_exec')) {
    auditExecution(userId, { command }, 'denied')
    throw badReq('bash_exec 限流:超过 30 次/分钟,请稍后重试', 429)
  }
  return { sessionMode, inheritedEnvKeys, sensitiveEnvValues }
}

function assertReuseModeSupported({ sandbox, sessionMode, isWin, invocation }) {
  if (sandbox && sessionMode === 'reuse') {
    const error = badReq('Docker-isolated Shell does not support persistent session reuse.', 400)
    error.code = 'SHELL_SANDBOX_SESSION_REUSE_UNSUPPORTED'
    throw error
  }
  const posixContainmentEnforced = !isWin
    && (invocation.osContainment?.kind === 'seatbelt' || invocation.osContainment?.kind === 'bwrap')
  if (sessionMode === 'reuse' && posixContainmentEnforced && resolveShellSandboxMode() === 'os') {
    const error = badReq('OS-sandboxed persistent Shell reuse is not supported on this platform.', 400)
    error.code = 'SHELL_SANDBOX_SESSION_REUSE_UNSUPPORTED'
    throw error
  }
}

export async function bashExecTool({
  command,
  cwd: rawCwd,
  session,
  timeout_ms,
  expected_outputs,
  env_keys,
  userId = null,
  signal = null,
  onOutput = null,
}, {
  permissionToolName = 'bash_exec',
  runProcessWithGroupFn = runProcessWithGroup,
  cleanupDockerShellSandboxFn = cleanupDockerShellSandbox,
} = {}) {
  const { sessionMode, inheritedEnvKeys, sensitiveEnvValues } = validateShellExecRequest({
    command, session, env_keys, userId, permissionToolName,
  })
  const resolvedCwd = resolveShellCwdForCommand(rawCwd, { command, userId })
  const cwd = resolvedCwd.fullPath
  let displayCwd = resolvedCwd.displayPath
  if (!fs.statSync(cwd).isDirectory()) throw badReq('cwd 不是目录')
  const sandbox = resolveDockerShellSandbox({
    command, cwd, rootPath: resolvedCwd.rootPath || cwd, inheritedEnvKeys,
  })
  const isWin = process.platform === 'win32'
  const invocation = resolveLocalShellInvocation({
    sandbox, command, cwd, rootPath: resolvedCwd.rootPath || cwd, isWin,
  })
  assertReuseModeSupported({ sandbox, sessionMode, isWin, invocation })
  let expectedTargets = []
  let inferredTargets = []
  let executionCwd = null
  const prepareExecution = async (effectiveCwd) => {
    if (!fs.statSync(effectiveCwd).isDirectory()) throw badReq('持久 Shell 当前 cwd 不是目录')
    expectedTargets = await prepareExpectedOutputs(expected_outputs, { cwd: effectiveCwd, userId })
    inferredTargets = expectedTargets.length === 0
      ? await prepareExpectedOutputs(inferCodeExecutionOutputPaths(command), { cwd: effectiveCwd, userId })
      : []
    assertShellCommandPathsAuthorized(command, {
      userId,
      cwd: path.resolve(effectiveCwd),
      expectedTargets: [...expectedTargets, ...inferredTargets],
    })
    executionCwd = path.resolve(effectiveCwd)
  }
  const timeout = Math.min(Math.max(Number(timeout_ms) || SHELL_DEFAULT_TIMEOUT_MS, 1000), SHELL_MAX_TIMEOUT_MS)
  const startedAt = Date.now()
  const outputLogPath = sensitiveEnvValues.length > 0 ? null : createShellOutputLogPath()
  let rawResult
  if (sessionMode === 'reuse') {
    rawResult = await runShellSessionCommand({
      userId, rootPath: resolvedCwd.rootPath || cwd, cwd, command,
      env: buildCodeExecutionEnv(sanitizeChildEnv()), timeout, maxBuffer: SHELL_MAX_OUTPUT,
      ...(isWin && invocation.windowsJobLimits ? { jobLimits: invocation.windowsJobLimits } : {}),
      signal, fullOutputPath: outputLogPath, onOutput,
      beforeExecute: async ({ cwd: effectiveCwd }) => {
        await prepareExecution(effectiveCwd)
        return { ephemeralEnv: Object.fromEntries(inheritedEnvKeys.map((key) => [key, process.env[key]])) }
      },
    })
    if (rawResult.currentCwd) displayCwd = displayShellCwd(resolvedCwd, rawResult.currentCwd)
  } else {
    await prepareExecution(cwd)
    rawResult = await runProcessWithGroupFn({
      shellPath: invocation.shellPath, shellArgs: invocation.shellArgs, cwd,
      env: buildCodeExecutionEnv(sanitizeChildEnv({}, { inheritKeys: inheritedEnvKeys })),
      inheritEnvKeys: inheritedEnvKeys, timeout, maxBuffer: SHELL_MAX_OUTPUT, windowsHide: true,
      windowsVerbatimArguments: sandbox?.windowsVerbatimArguments ?? isWin,
      ...(invocation.windowsJobLimits ? { jobLimits: invocation.windowsJobLimits } : {}),
      signal, overflowMode: 'tail', fullOutputPath: outputLogPath, onOutput,
    })
    rawResult = await applyDockerCleanup(rawResult, sandbox, cleanupDockerShellSandboxFn)
  }
  return finalizeShellExecution({
    rawResult, sensitiveEnvValues, startedAt, command, displayCwd, executionCwd, sessionMode,
    inheritedEnvKeys, expectedTargets, inferredTargets, timeout, userId,
    isolation: sessionMode === 'reuse' ? (isWin && invocation.windowsJobLimits ? 'os' : null) : invocation.effectiveIsolation,
    workspaceAccess: sessionMode === 'reuse' ? null : (invocation.workspaceAccess || sandbox?.workspaceAccess || null),
    osContainment: sessionMode === 'reuse' ? (isWin ? invocation.windowsJobLimits : null) : invocation.osContainment,
  })
}
