import path from 'node:path'
import {
  CONNECTOR_WRITE_TOOL_NAMES,
} from '../../../../shared/connectorWriteTools.js'
import {
  getToolMetadata,
} from '../../../utils/toolSchemaCatalog.js'
import {
  isFileArtifactTool,
} from '../../artifactIntent.js'
import {
  isSubstantiveToolCall,
} from '../../../utils/toolCallHarness.js'
import {
  isCommandExecutionTool,
} from './htmlArtifactInput.js'
import {
  LOCAL_MUTATION_TOOLS,
  PDF_LAYOUT_VALIDATOR_COMMAND,
  POWERSHELL_MUTATION_COMMAND,
  POWERSHELL_READ_ONLY_COMMAND,
  PROJECT_SCOPE_TARGET,
  PYTHON_INLINE_MUTATION,
  PYTHON_INLINE_READ_EVIDENCE,
  PYTHON_PATH_OPEN_MUTATION,
  PYTHON_PRINT_FILE_MUTATION,
  VERIFICATION_TOOLS,
} from './constants.js'
import {
  isTaskVerificationCommand,
} from '../taskVerificationCheckScope.js'
import { isWindowsCmdInspectionChain } from './windowsCmdInspection.js'

export function hasInlinePythonMutation(code) {
  return PYTHON_INLINE_MUTATION.test(code)
    || PYTHON_PATH_OPEN_MUTATION.test(code)
    || PYTHON_PRINT_FILE_MUTATION.test(code)
}

export function inlinePythonCode(call) {
  if (!isCommandExecutionTool(call)) return ''
  if (Array.isArray(call?.args?.expected_outputs) && call.args.expected_outputs.length > 0) return ''
  const source = String(call?.args?.command || '').trim()
  const match = source.match(/^(?:(?:"[^"]*(?:python(?:3)?|py)(?:\.exe)?")|(?:[^\s"]*[\\/])?(?:python(?:3)?|py)(?:\.exe)?)(?:\s+(?!-c\b)-[^\s]+)*\s+-c\s+([\s\S]+)$/i)
  if (!match) return ''
  const rawCode = String(match[1] || '').trim()
  const quote = rawCode[0]
  if (!['"', "'"].includes(quote) || rawCode.at(-1) !== quote) return ''
  return rawCode.slice(1, -1)
}

export function isReadOnlyPythonVerificationCall(call) {
  const code = inlinePythonCode(call)
  return Boolean(code)
    && PYTHON_INLINE_READ_EVIDENCE.test(code)
    && !hasInlinePythonMutation(code)
}

const NODE_INLINE_READ_PROBE = /(?:\brequire(?:\.resolve)?\s*\(|\bprocess\.versions?\b)/
const NODE_INLINE_UNSAFE_OR_MUTATION = /(?:\b(?:fs|node:fs|child_process|node:child_process|worker_threads|vm|http|https|net|dgram|tls|fetch|eval|Function)\b|\b(?:writeFile|appendFile|mkdir|rmdir|rm|unlink|rename|copyFile|chmod|chown|truncate|open|createWriteStream|exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\b)/i

export function isReadOnlyNodeProbeCall(call) {
  if (!isCommandExecutionTool(call)) return false
  if (Array.isArray(call?.args?.expected_outputs) && call.args.expected_outputs.length > 0) return false
  const source = String(call?.args?.command || '').trim()
  const match = source.match(/^(?:(?:"[^"]*node(?:\.exe)?")|(?:[^\s"]*[\\/])?node(?:\.exe)?)(?:\s+(?:--input-type=[^\s]+|-p|--print))*\s+(?:-e|--eval)\s+([\s\S]+)$/i)
  if (!match) return false
  const rawCode = String(match[1] || '').trim()
  const quote = rawCode[0]
  if (!['"', "'"].includes(quote) || rawCode.at(-1) !== quote) return false
  const code = rawCode.slice(1, -1)
  return Boolean(code) && NODE_INLINE_READ_PROBE.test(code) && !NODE_INLINE_UNSAFE_OR_MUTATION.test(code)
}

export function isReadOnlyPackageProbeCommand(call) {
  if (!isCommandExecutionTool(call)) return false
  if (Array.isArray(call?.args?.expected_outputs) && call.args.expected_outputs.length > 0) return false
  const withoutNullRedirects = String(call?.args?.command || '')
    .trim()
    .replace(/\d?>&\d+/g, ' ')
    .replace(/\d?>{1,2}\s*(?:"(?:\\\\\.\\)?nul:?"|'(?:\\\\\.\\)?nul:?'|(?:\\\\\.\\)?nul:?|\/dev\/null)(?=$|\s)/gi, ' ')
    .trim()
  if (!withoutNullRedirects || /[<>|;&\r\n^\x60]/.test(withoutNullRedirects)) return false
  return /^(?:(?:npm|pnpm|yarn)(?:\.(?:cmd|exe))?\s+(?:ls|list|why)\b|(?:pip(?:3)?|python(?:3)?\s+-m\s+pip|py\s+-m\s+pip)\s+(?:show|list|check)\b|(?:python(?:3)?|py|node)(?:\.exe)?\s+(?:--version|-V)\s*$)/i.test(withoutNullRedirects)
}

export function powerShellCommandScript(call) {
  if (!isCommandExecutionTool(call)) return ''
  const command = String(call?.args?.command || '').trim()
  if (!/^\s*(?:powershell|pwsh)(?:\.exe)?\b/i.test(command)) return ''
  const commandFlag = command.match(/(?:^|\s)-(?:command|c)\s+([\s\S]+)$/i)
  if (!commandFlag) return ''
  let script = String(commandFlag[1] || '').trim()
  if ((script.startsWith('"') && script.endsWith('"'))
    || (script.startsWith("'") && script.endsWith("'"))) {
    script = script.slice(1, -1).trim()
  }
  return script
}

const POWERSHELL_DOTNET_FILE_READ = /^\[System\.IO\.File\]::ReadAll(?:Bytes|Text|Lines)\(\s*(?:'[^'\r\n]*'|"[^"$`\r\n]*")\s*\)(?:\s*\[\s*\d+\s*(?:\.\.\s*\d+)?\s*\])?(?:\s+-join\s+(?:'[^'\r\n]*'|"[^"$`\r\n]*"))?\s*$/i

export function isReadOnlyPowerShellVerificationCall(call) {
  const script = powerShellCommandScript(call)
  if (!script
    || /[;<>`]|&&|\|\||\$\(/.test(script)
    || POWERSHELL_MUTATION_COMMAND.test(script)) {
    return false
  }
  if (POWERSHELL_DOTNET_FILE_READ.test(script)) return true
  const pipeline = script.split('|').map((part) => part.trim()).filter(Boolean)
  if (!pipeline.length || !/^\(?\s*(?:Get-Content|Get-FileHash|Get-ChildItem|Get-Item|Test-Path|Select-String|Compare-Object)\b/i.test(pipeline[0])) {
    return false
  }
  return pipeline.slice(1).every((part) => (
    /^(?:Format-(?:Table|List|Wide)|Select-Object|Sort-Object|Measure-Object)\b/i.test(part)
  )) && POWERSHELL_READ_ONLY_COMMAND.test(script)
}

export function windowsCmdScript(call) {
  if (!isCommandExecutionTool(call)) return ''
  const command = String(call?.args?.command || '').trim()
  const wrapped = command.match(/^cmd(?:\.exe)?\s+(?:(?:\/[dqs])\s+)*\/c\s+([\s\S]+)$/i)
  // `bash_exec` is backed by the native Windows shell on Windows, where a
  // model commonly emits the built-in `dir` directly instead of wrapping it
  // in `cmd /c`. Recognize only that inspection command here; the parser below
  // still rejects redirects to files, expansion and mutating compounds.
  if (!wrapped) return /^dir(?:\s|$)/i.test(command) ? command : ''
  let script = String(wrapped[1] || '').trim()
  if ((script.startsWith('"') && script.endsWith('"'))
    || (script.startsWith("'") && script.endsWith("'"))) {
    script = script.slice(1, -1).trim()
  }
  return script
}

export function isReadOnlyWindowsCmdVerificationCall(call) {
  if (!isCommandExecutionTool(call) || call?.args?.expected_outputs?.length) return false
  const command = call?.args?.command
  // JS trim() also strips characters that cmd can retain in a redirect target.
  if (typeof command !== 'string' || /[^\S \t]/u.test(command)) return false
  const script = windowsCmdScript(call)
  if (isWindowsCmdInspectionChain(script || command)) return true
  if (!script) return false
  // Only null-device / descriptor redirects are harmless. Any remaining
  // redirect, pipe, separator, or escape keeps the conservative mutation path.
  const withoutSafeRedirects = script
    .replace(/\d?>&\d+/g, ' ')
    .replace(/\d?>{1,2}\s*(?:"(?:\\\\\.\\)?nul:?"|'(?:\\\\\.\\)?nul:?'|(?:\\\\\.\\)?nul:?)(?=$|\s)/gi, ' ')
    .trim()
  if (!withoutSafeRedirects
    || /[<>|;\r\n^\x60]/.test(withoutSafeRedirects)
    || /\$\(|%[^%]+%|![^!]+!/.test(withoutSafeRedirects)) return false
  const commands = withoutSafeRedirects.split(/\s*&&\s*/).map((part) => part.trim()).filter(Boolean)
  if (!commands.length || commands.some((part) => /&/.test(part))) return false
  let inspectionObserved = false
  for (const command of commands) {
    if (/^cd(?:\s+\/d)?(?:\s+.+)?$/i.test(command)) continue
    if (/^(?:dir|where|type|findstr)(?:\s|$)/i.test(command)) {
      inspectionObserved = true
      continue
    }
    return false
  }
  return inspectionObserved
}

export function isLocalMutationCall(call, { userId = null } = {}) {
  if (call?.name === 'rewind_files' || call?.name === 'git_rollback') return true
  if (call?.name === 'git_write') {
    return ['checkout', 'pull'].includes(String(call?.args?.action || '').trim().toLowerCase())
  }
  if (LOCAL_MUTATION_TOOLS.has(call?.name)) {
    return !(['apply_patch', 'patch_file'].includes(call?.name) && call?.args?.dry_run === true)
  }
  if (!isCommandExecutionTool(call) || isVerificationCall(call, { userId })) return false
  return getToolMetadata(call.name, { args: call.args, userId }).isReadOnly !== true
}

export function isVerificationCall(call, { userId = null } = {}) {
  if (VERIFICATION_TOOLS.has(call?.name)) return true
  if (!isCommandExecutionTool(call)) return false
  // Declared outputs make the command a mutation contract even when the same
  // shell line also runs tests/lint/build. The executor snapshots and verifies
  // these outputs, so classifying the whole call as read-only would discard the
  // real changedPaths and incorrectly report that no execution occurred.
  if (Array.isArray(call?.args?.expected_outputs) && call.args.expected_outputs.length > 0) {
    return false
  }
  const command = String(call?.args?.command || '')
  const readOnlyGitCommand = /^git(?:\.exe)?\s+(?:status|diff)\b[^&|;<>`\r\n]*$/iu.test(command.trim())
  return isTaskVerificationCommand(command)
    || readOnlyGitCommand
    || PDF_LAYOUT_VALIDATOR_COMMAND.test(command)
    || isReadOnlyPythonVerificationCall(call)
    || isReadOnlyNodeProbeCall(call)
    || isReadOnlyPackageProbeCommand(call)
    || isReadOnlyPowerShellVerificationCall(call)
    || isReadOnlyWindowsCmdVerificationCall(call)
    || getToolMetadata(call.name, { args: call.args, userId }).isReadOnly === true
}

export function isMutationExecutionCall(call, artifactId = null, { userId = null } = {}) {
  if (!isSubstantiveToolCall(call)) return false
  if (artifactId || isFileArtifactTool(call?.name) || CONNECTOR_WRITE_TOOL_NAMES.includes(call?.name)) return true
  if (LOCAL_MUTATION_TOOLS.has(call?.name)) return isLocalMutationCall(call, { userId })
  if (isCommandExecutionTool(call)) return isLocalMutationCall(call, { userId })
  const metadata = getToolMetadata(call?.name, { args: call?.args, userId })
  // Project checks need execution approval. Their success advances the loop
  // only when the verification consumer clears outstanding evidence.
  if (metadata.origin === 'builtin' && VERIFICATION_TOOLS.has(call.name)) return false
  // Dynamic MCP/plugin writes normally use riskClass=external and do not
  // appear in the built-in connector-name list. A successful one is concrete
  // mutation evidence; ignoring it makes the completion guard ask the model
  // to create/send the same external object again.
  return metadata.isReadOnly === false
}

export function isNullMutationTarget(value, platform = process.platform) {
  const candidate = String(value || '').replace(/^["']+|["']+$/g, '').trim()
  if (/^(?:nul:?|\\\\\.\\nul:?|\/dev\/null|\$null)$/i.test(candidate)) return true
  if (platform !== 'win32') return false
  const filename = candidate.replace(/\\/g, '/').split('/').at(-1) || ''
  return /^nul(?::|\..*)?$/i.test(filename)
}

export function normalizeMutationTarget(rawTarget, { platform = process.platform } = {}) {
  let target = String(rawTarget || '').trim()
  if (!target) return ''
  if ((target.startsWith('"') && target.endsWith('"'))
    || (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1).trim()
  }
  if (!target || target.startsWith('-') || target.startsWith('&')) return ''
  // ★ Windows/Unix 空设备是重定向目标,不是真实产出。
  //   `>nul`(cmd) / `>$null`(PowerShell) / `>/dev/null`(sh) 一旦被当成
  //   pending mutation target,就永远无法被读回/差异验证清除 ——
  //   最终会误报 post_mutation_verification_missing,让一个已完成的任务
  //   以「验证缺失」结尾。空设备一律不跟踪。
  if (isNullMutationTarget(target, platform)) return ''
  target = target.replace(/\\/g, '/').replace(/\/+/g, '/')
  while (target.startsWith('./')) target = target.slice(2)
  target = target.replace(/\/(?:\.\/)+/g, '/')
  if (target.endsWith('/.')) target = target.slice(0, -2) || '/'
  if (target.length > 1) target = target.replace(/\/$/, '')
  return target
}

export function targetsMatch(left, right, { projectDirectory = null } = {}) {
  const a = normalizeMutationTarget(left)
  const b = normalizeMutationTarget(right)
  if (!a || !b) return false
  const normalizeCase = (value) => process.platform === 'win32' ? value.toLowerCase() : value
  const comparableA = normalizeCase(a)
  const comparableB = normalizeCase(b)
  if (comparableA === comparableB) return true
  const aAbsolute = /^(?:[a-z]:\/|\/)/i.test(a)
  const bAbsolute = /^(?:[a-z]:\/|\/)/i.test(b)
  if (aAbsolute === bAbsolute) return false
  const absolute = aAbsolute ? comparableA : comparableB
  const relative = aAbsolute ? b : a
  const workspaceRoot = normalizeMutationTarget(
    projectDirectory || process.env.WORKSPACE_ROOT?.trim() || process.cwd(),
  )
  if (!workspaceRoot) return false
  const resolvedRelative = normalizeMutationTarget(path.posix.normalize(
    relative === '.' ? workspaceRoot : `${workspaceRoot}/${relative}`,
  ))
  return absolute === normalizeCase(resolvedRelative)
}

function comparablePath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function resolveComparableTargetPath(rawTarget, projectDirectory = null) {
  const normalized = normalizeMutationTarget(rawTarget)
  if (!normalized) return ''
  if (/^(?:[a-z]:\/|\/)/i.test(normalized)) return comparablePath(normalized)
  const workspaceRoot = normalizeMutationTarget(
    projectDirectory || process.env.WORKSPACE_ROOT?.trim() || process.cwd(),
  )
  if (!workspaceRoot) return comparablePath(normalized)
  const joined = normalized === '.' ? workspaceRoot : `${workspaceRoot}/${normalized}`
  return comparablePath(normalizeMutationTarget(path.posix.normalize(joined)))
}

export function targetIsWithinDirectory(candidate, directory, { projectDirectory = null } = {}) {
  const child = resolveComparableTargetPath(candidate, projectDirectory)
  const parent = resolveComparableTargetPath(directory, projectDirectory)
  if (!child || !parent || child === parent) return false
  return parent === '/' ? child.startsWith('/') : child.startsWith(`${parent}/`)
}

function trustedProjectRoots(projectDirectory = '', projectDirectories = []) {
  const configured = [projectDirectory, ...(Array.isArray(projectDirectories) ? projectDirectories : [])]
    .map(normalizeMutationTarget)
    .filter((root) => /^(?:[a-z]:\/|\/)/iu.test(root))
  if (configured.length === 0) {
    configured.push(normalizeMutationTarget(
      process.env.WORKSPACE_ROOT?.trim() || process.cwd(),
    ))
  }
  return [...new Map(
    configured.filter(Boolean).map((root) => [comparablePath(root), root]),
  ).values()]
}

function projectVerificationScope(rawCwd, {
  projectDirectory = '',
  projectDirectories = [],
} = {}) {
  const cwd = normalizeMutationTarget(rawCwd) || '.'
  const roots = trustedProjectRoots(projectDirectory, projectDirectories)
  const primaryRoot = normalizeMutationTarget(projectDirectory) || roots[0] || ''
  if (!/^(?:[a-z]:\/|\/)/iu.test(cwd)) {
    if (cwd === '..' || cwd.startsWith('../') || !primaryRoot) return null
    return { cwd, root: primaryRoot, primaryRoot }
  }
  const comparableCwd = comparablePath(cwd)
  const root = roots
    .filter((candidate) => {
      const comparableRoot = comparablePath(candidate)
      return comparableCwd === comparableRoot || comparableCwd.startsWith(`${comparableRoot}/`)
    })
    .sort((left, right) => right.length - left.length)[0]
  if (!root) return null
  const comparableRoot = comparablePath(root)
  return {
    cwd: comparableCwd === comparableRoot ? '.' : cwd.slice(root.length + 1),
    root,
    primaryRoot,
  }
}

const PROJECT_SOURCE_EXTENSIONS = new Set([
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.css', '.dart', '.go', '.java', '.js', '.jsx', '.kt', '.kts',
  '.less', '.lua', '.m', '.mm', '.mjs', '.cjs', '.php', '.pl', '.pm',
  '.ps1', '.py', '.pyi', '.r', '.rb', '.rs', '.sass', '.scala', '.scss',
  '.sh', '.sol', '.sql', '.swift', '.toml', '.ts', '.tsx', '.vue', '.svelte',
  '.yaml', '.yml', '.zig',
])

const PROJECT_SOURCE_FILENAMES = new Set([
  'cargo.toml', 'dockerfile', 'gemfile', 'go.mod', 'jsconfig.json',
  'makefile', 'package.json', 'pyproject.toml', 'rakefile', 'tsconfig.json',
])

function isProjectSourceMutationTarget(target) {
  const normalized = normalizeMutationTarget(target)
  if (!normalized) return false
  const filename = normalized.split('/').at(-1)?.toLowerCase() || ''
  if (PROJECT_SOURCE_FILENAMES.has(filename)) return true
  const extensionIndex = filename.lastIndexOf('.')
  return extensionIndex > 0 && PROJECT_SOURCE_EXTENSIONS.has(filename.slice(extensionIndex))
}

function absoluteProjectMutationCovered(target, verificationScope) {
  const root = verificationScope?.root || ''
  if (!root || !isProjectSourceMutationTarget(target)) return false
  const normalizedTarget = normalizeMutationTarget(target)
  const absoluteVerificationCwd = normalizeMutationTarget(
    verificationScope.cwd === '.' ? root : `${root}/${verificationScope.cwd}`,
  )
  if (!normalizedTarget || !absoluteVerificationCwd) return false
  const candidate = comparablePath(normalizedTarget)
  const scope = comparablePath(absoluteVerificationCwd)
  return candidate === scope || candidate.startsWith(`${scope}/`)
}

export function clearWorkspaceScopedMutationTargets(
  pendingTargets,
  rawCwd = '.',
  { projectDirectory = '', projectDirectories = [], preserveWorkspaceSentinel = false } = {},
) {
  const verificationScope = projectVerificationScope(rawCwd, {
    projectDirectory,
    projectDirectories,
  })
  if (!verificationScope) return false
  const verificationCwd = verificationScope.cwd
  let cleared = false
  for (const pending of [...pendingTargets]) {
    if (pending === PROJECT_SCOPE_TARGET) {
      if (!preserveWorkspaceSentinel && verificationCwd === '.'
        && comparablePath(verificationScope.root) === comparablePath(verificationScope.primaryRoot)) {
        pendingTargets.delete(pending)
        cleared = true
      }
      continue
    }
    const normalized = normalizeMutationTarget(pending)
    if (!normalized) continue
    // Project checks validate project-relative source state. An absolute target
    // may be a separately authorized artifact (PDF/PNG/etc.), even when it
    // happens to sit below WORKSPACE_ROOT, so it still needs target-specific
    // read/list/diff evidence before completion.
    if (/^(?:[a-z]:\/|\/)/i.test(normalized)) {
      if (absoluteProjectMutationCovered(normalized, verificationScope)) {
        pendingTargets.delete(pending)
        cleared = true
      }
      continue
    }
    if (comparablePath(verificationScope.root) === comparablePath(verificationScope.primaryRoot)
      && isProjectSourceMutationTarget(normalized)
      && (verificationCwd === '.'
        || normalized === verificationCwd
        || normalized.startsWith(`${verificationCwd}/`))) {
      pendingTargets.delete(pending)
      cleared = true
    }
  }
  return cleared
}

export function shellTargetWithCwd(target, cwd) {
  const normalized = normalizeMutationTarget(target)
  if (!normalized || /^(?:[a-z]:\/|\/)/i.test(normalized)) return normalized
  const normalizedCwd = normalizeMutationTarget(cwd)
  if (!normalizedCwd || normalizedCwd === '.') return normalized
  return normalizeMutationTarget(`${normalizedCwd}/${normalized}`)
}
