import fs from 'node:fs'
import path from 'node:path'
import { projectVerificationFields } from '../../../utils/processExecutionFailure.js'
import {
  isCommandExecutionTool,
} from './capabilityChecks.js'
import {
  PROJECT_SCOPE_TARGET,
} from './constants.js'
import {
  taskVerificationScopes,
} from '../taskVerificationCheckScope.js'
import {
  clearWorkspaceScopedMutationTargets,
  isReadOnlyPowerShellVerificationCall,
  normalizeMutationTarget,
  powerShellCommandScript,
  targetIsWithinDirectory,
  targetsMatch,
} from './mutationClassification.js'
import { diffWorkspaceFsBaseline, isUnchangedFromWorkspaceGitBaseline } from '../workspaceFsBaseline.js'

export function readResultCanVerifyMutation(result, call = null) {
  if (result?.truncated === true || Number(result?.offset ?? call?.args?.offset ?? 0) > 0) return false
  const hasRange = result?.totalLines !== undefined || result?.returnedLines !== undefined
  if (hasRange && (!Number.isSafeInteger(result.totalLines)
    || !Number.isSafeInteger(result.returnedLines)
    || result.totalLines < 0 || result.returnedLines !== result.totalLines)) return false
  if (!hasRange && Number(call?.args?.limit || 0) > 0) return false
  const extractionStatus = String(result?.extractionStatus || '').trim().toLowerCase()
  if (extractionStatus) {
    const target = String(result?.path || '').trim().toLowerCase()
    const officeResult = /\.(?:docx|pptx|xlsx)$/u.test(target)
      || /openxmlformats-officedocument/u.test(String(result?.mimeType || '').toLowerCase())
    return extractionStatus === 'text' && (!officeResult || result?.formatValidated === true)
  }
  return true
}

export function decodeGitQuotedPath(raw) {
  const text = String(raw || '').trim()
  if (!text || !text.includes('\\')) return text
  const isQuoted = text.length >= 2 && text.startsWith('"') && text.endsWith('"')
  if (!isQuoted && (/^[A-Za-z]:\\/.test(text) || !/\\[0-7]{3}/.test(text))) {
    return text
  }
  const inner = isQuoted ? text.slice(1, -1) : text
  const bytes = []
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8))
        i += 3
        continue
      }
      if (isQuoted) {
        const next = inner[i + 1]
        const map = { '"': 0x22, '\\': 0x5c, n: 0x0a, r: 0x0d, t: 0x09 }
        if (Object.hasOwn(map, next)) {
          bytes.push(map[next])
          i += 1
          continue
        }
      }
    }
    const encoded = Buffer.from(ch, 'utf8')
    for (const b of encoded) bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

export function addVerificationTarget(targets, value) {
  const rawCandidate = value && typeof value === 'object'
    ? value.path || value.file || value.filePath || value.filename
    : value
  // Only diff headers have synthetic a/ and b/ prefixes. A file tool's
  // path can legitimately start with either directory.
  const target = normalizeMutationTarget(rawCandidate)
  if (target && target !== '/dev/null') targets.add(target)
}

export function diffVerificationTargets(call, result) {
  const diff = String(result?.diff || '').trim()
  if (!diff) return new Set()
  const targets = new Set()
  addVerificationTarget(targets, result?.path || call?.args?.path)
  for (const value of Array.isArray(result?.changedFiles) ? result.changedFiles : []) {
    addVerificationTarget(targets, value)
  }
  for (const value of Array.isArray(result?.changes) ? result.changes : []) {
    addVerificationTarget(targets, value)
  }
  for (const match of diff.matchAll(/^diff --git\s+(?:"?a\/)?(.+?)"?\s+(?:"?b\/)?(.+?)"?$/gm)) {
    addVerificationTarget(targets, decodeGitQuotedPath(match[2] || match[1]))
  }
  for (const match of diff.matchAll(/^\+\+\+\s+(?:"?b\/)?(.+?)"?(?:\t.*)?$/gm)) {
    addVerificationTarget(targets, decodeGitQuotedPath(match[1]))
  }
  return targets
}

export function powerShellVerificationTargets(call, result) {
  if (!isReadOnlyPowerShellVerificationCall(call)) return new Set()
  const script = powerShellCommandScript(call)
  const targets = new Set()
  if (!/\b(?:Get-Content|Select-String)\b/i.test(script)) return targets
  addVerificationTarget(targets, result?.path)
  // Existence/metadata and an unbound digest do not prove that the bytes are
  // the bytes produced by this turn. Binary outputs are cleared only by the
  // host-issued, identity-bound structure-validation receipt below.
  const pathArgument = /\b(?:Get-Content|Select-String)\b[^\r\n;|]{0,240}?(?:-(?:Literal)?Path\s+)(?:"([^"]+)"|'([^']+)'|([^\s;|)]+))/gi
  for (const match of script.matchAll(pathArgument)) {
    addVerificationTarget(targets, match[1] || match[2] || match[3])
  }
  const structuralBinaryExtensions = new Set([
    '.docx', '.pptx', '.xlsx', '.pdf', '.png', '.jpg', '.jpeg', '.webp',
  ])
  for (const target of [...targets]) {
    if (structuralBinaryExtensions.has(path.posix.extname(target.toLowerCase()))) targets.delete(target)
  }
  return targets
}

export function listDirectoryVerificationTargets(call, result) {
  if (result?.ok !== true) return new Set()
  const directory = normalizeMutationTarget(result?.path || call?.args?.path)
  if (!directory) return new Set()
  const targets = new Set()
  for (const entry of Array.isArray(result?.entries) ? result.entries : []) {
    const rawEntry = entry && typeof entry === 'object'
      ? entry.path || entry.name
      : entry
    const normalizedEntry = normalizeMutationTarget(rawEntry)
    if (!normalizedEntry || normalizedEntry === '.' || normalizedEntry === '..') continue
    const target = /^(?:[a-z]:\/|\/)/i.test(normalizedEntry)
      ? normalizedEntry
      : normalizeMutationTarget(`${directory}/${normalizedEntry}`)
    if (target) targets.add(target)
  }
  return targets
}

function leadingChildUnderAncestor(pending, ancestor, scope = {}) {
  if (!targetIsWithinDirectory(pending, ancestor, scope)) return ''
  const normalizedPending = normalizeMutationTarget(pending)
  const normalizedAncestor = normalizeMutationTarget(ancestor)
  if (!normalizedPending || !normalizedAncestor) return ''
  const toAbs = (value) => {
    if (/^(?:[a-z]:\/|\/)/i.test(value)) return value
    const root = normalizeMutationTarget(
      scope.projectDirectory || process.env.WORKSPACE_ROOT?.trim() || process.cwd(),
    )
    return root ? normalizeMutationTarget(path.posix.normalize(value === '.' ? root : `${root}/${value}`)) : value
  }
  const absPending = toAbs(normalizedPending)
  const absAncestor = toAbs(normalizedAncestor)
  const prefix = absAncestor === '/' ? '/' : `${absAncestor}/`
  const remainder = absPending.slice(prefix.length)
  const firstSegment = remainder.split('/')[0]
  if (!firstSegment) return ''
  return absAncestor === '/' ? `/${firstSegment}` : `${absAncestor}/${firstSegment}`
}

export function clearVerifiedDeletionTargets(pendingTargets, call, result, scope = {}) {
  if (!pendingTargets.size || call?.name !== 'list_directory') return false
  // Absence is evidence only when the executor explicitly confirms that the
  // parent or ancestor listing is complete. A limited/truncated listing cannot
  // prove that an omitted target was deleted.
  if (result?.ok !== true || result.truncated !== false || !Array.isArray(result.entries)
    || result.denied || result.cancelled || result.executed === false || result.dryRun || result.dry_run
    || result.requiresUserVerification || (result.total != null && result.total !== result.entries.length)) {
    return false
  }
  const directory = normalizeMutationTarget(result?.path || call?.args?.path)
  if (!directory) return false
  if (result.entries.some(entry => {
    const name = typeof entry === 'string' ? entry : entry?.path || entry?.name
    return typeof name !== 'string' || !name.trim()
  })) return false
  const listedTargets = listDirectoryVerificationTargets(call, result)
  // The executor may have resolved a different directory. Only its actual
  // listing can prove absence, even if the requested path matched a target.
  let cleared = false
  for (const pending of [...pendingTargets]) {
    const normalized = normalizeMutationTarget(pending)
    const separator = normalized.lastIndexOf('/')
    if (!normalized || separator === normalized.length - 1) continue
    const parent = separator < 0
      ? '.'
      : separator === 0
        ? '/'
        : normalized.slice(0, separator)
    if (targetsMatch(parent, directory, scope)) {
      if ([...listedTargets].some((listed) => targetsMatch(normalized, listed, scope))) continue
      pendingTargets.delete(pending)
      cleared = true
      continue
    }
    const leadingChild = leadingChildUnderAncestor(normalized, directory, scope)
    if (!leadingChild) continue
    if ([...listedTargets].some((listed) => targetsMatch(leadingChild, listed, scope))) continue
    pendingTargets.delete(pending)
    cleared = true
  }
  return cleared
}

export function clearExplicitTargetsMatchingEvidence(pendingTargets, evidenceTargets, scope = {}) {
  if (!evidenceTargets.size) return false
  let cleared = false
  for (const pending of [...pendingTargets]) {
    if (pending === PROJECT_SCOPE_TARGET) continue
    if ([...evidenceTargets].some((evidence) => targetsMatch(pending, evidence, scope))) {
      pendingTargets.delete(pending)
      cleared = true
    }
  }
  return cleared
}

/**
 * A diff verifies the files it shows. It never clears the workspace sentinel —
 * the debt a command leaves when nobody can say which files it touched: any
 * non-empty diff would otherwise clear it, including a diff of the agent's own
 * earlier, already verified edit, while the command's real output may be an
 * untracked file a diff cannot show. `git_status` resolves the sentinel.
 */
function clearGitDiffTargets(pendingTargets, call, result, projectDirectory) {
  const root = result?.repositoryRoot ?? result?.executionCwd ?? result?.cwd
    ?? call?.args?.cwd ?? projectDirectory
  if (root && (typeof root !== 'string' || !path.isAbsolute(root))) return false
  return clearExplicitTargetsMatchingEvidence(pendingTargets, diffVerificationTargets(call, result), {
    projectDirectory: root || projectDirectory,
  })
}

function predatesTurn(fullPath, status, turnStartedAt) {
  if (!Number.isSafeInteger(turnStartedAt) || turnStartedAt <= 0 || turnStartedAt > Date.now()
    || !/^(?:\?\?| M|M |MM)$/u.test(status)) return false
  try {
    const stat = fs.lstatSync(fullPath)
    return stat.isFile() && stat.mtimeMs > 0 && stat.ctimeMs > 0
      && Math.max(stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs) < turnStartedAt
  } catch { return false }
}

// Replace an unknown workspace effect with the paths still requiring readback.
function resolveWorkspaceSentinelFromStatus(
  pendingTargets,
  result,
  projectDirectory,
  { workspaceGitBaseline = null, turnStartedAt = null, pendingDeletionTargets = null } = {},
) {
  if (!pendingTargets.has(PROJECT_SCOPE_TARGET) || result?.ok !== true || !Array.isArray(result?.files)
    || result.truncated === true || result.base) return false
  const root = typeof result.root === 'string' && path.isAbsolute(result.root) ? result.root : ''
  if (!root || (projectDirectory && !targetsMatch(root, projectDirectory) && !targetIsWithinDirectory(projectDirectory, root))) return false
  if (result.files.some(file => typeof file?.path !== 'string' || !file.path.trim()
    || path.isAbsolute(file.path) || file.path.split(/[\\/]/u).includes('..'))) return false
  pendingTargets.delete(PROJECT_SCOPE_TARGET)
  const hasMatchingBaseline = Boolean(
    workspaceGitBaseline?.version === 1
      && workspaceGitBaseline.root
      && (targetsMatch(root, workspaceGitBaseline.root) || targetIsWithinDirectory(root, workspaceGitBaseline.root)),
  )
  // Only existing relative targets need alias checks. The full paths returned
  // by this status call already deduplicate in the target set.
  const relativeTargets = [...pendingTargets].filter(target => !path.isAbsolute(target))
  for (const file of result.files) {
    const relative = String(file?.path || '').trim()
    if (!relative) continue
    const fullPath = path.join(root, relative)
    if (projectDirectory && !targetIsWithinDirectory(fullPath, projectDirectory)) continue
    // Legacy turns may lack an inventory. A pre-existing Git modification
    // predating the entire turn is not a reason to read its contents. Never
    // remove an explicit pending target based on timestamps.
    if (!workspaceGitBaseline && predatesTurn(fullPath, file.status, turnStartedAt)) continue
    if (hasMatchingBaseline && isUnchangedFromWorkspaceGitBaseline(
      path.relative(workspaceGitBaseline.root, fullPath), file.status, fullPath, workspaceGitBaseline,
    )) {
      continue
    }
    const target = normalizeMutationTarget(fullPath)
    if (!target || pendingTargets.has(target)
      || relativeTargets.some(pending => targetsMatch(pending, target, { projectDirectory }))) continue
    // A removed path needs confirmation from its parent, never a read of the
    // vanished file. A separately required write must still be satisfied.
    if (pendingDeletionTargets && /^(?: D|D |MD|AD|RD|CD)$/u.test(file.status)) {
      pendingDeletionTargets.add(target)
    } else {
      pendingTargets.add(target)
    }
  }
  return true
}

const STRUCTURAL_ARTIFACT_FORMATS = new Set([
  'docx',
  'pptx',
  'xlsx',
  'pdf',
  'image',
])

/**
 * Clear only the concrete file targets covered by host-issued binary artifact
 * validation receipts. The workspace sentinel and deletion targets are
 * intentionally out of scope: publishing one valid file cannot verify an
 * unrelated mutation or an entire project.
 */
export function clearArtifactValidatedMutationTargets(pendingTargets, receipts, binding = {}) {
  if (!pendingTargets.size || !Array.isArray(receipts) || receipts.length === 0) return false
  const expectedUserId = String(binding.userId || '').trim()
  const expectedSessionId = String(binding.sessionId || '').trim()
  const expectedTurnId = String(binding.turnId || '').trim()
  const expectedJobId = String(binding.jobId || '').trim()
  const expectedStepId = String(binding.stepId || '').trim()
  const chatBinding = Boolean(expectedSessionId || expectedTurnId)
  if (!expectedUserId
    || (chatBinding && (!expectedSessionId || !expectedTurnId))
    || (!chatBinding && !expectedJobId)) return false
  const evidence = new Set()
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== 'object'
      || receipt.verified !== true
      || receipt.verifier !== 'bounded_structure_parser'
      || receipt.verifierVersion !== 1
      || !String(receipt.artifactId || '').trim()
      || String(receipt.userId || '').trim() !== expectedUserId
      || (chatBinding && String(receipt.sessionId || '').trim() !== expectedSessionId)
      || (chatBinding && String(receipt.turnId || '').trim() !== expectedTurnId)
      || (!chatBinding && String(receipt.jobId || '').trim() !== expectedJobId)
      || (!chatBinding && expectedStepId && String(receipt.stepId || '').trim() !== expectedStepId)
      || !STRUCTURAL_ARTIFACT_FORMATS.has(String(receipt.format || '').trim().toLowerCase())
      || !/^[a-f0-9]{64}$/u.test(String(receipt.sha256 || ''))
      || !Number.isSafeInteger(receipt.byteLength)
      || receipt.byteLength <= 0) continue
    const sourcePath = String(receipt.sourcePath || '').trim()
    const artifactPath = String(receipt.artifactPath || '').trim()
    if (!sourcePath || !artifactPath || !path.isAbsolute(sourcePath) || !path.isAbsolute(artifactPath)) continue
    addVerificationTarget(evidence, receipt.path)
    addVerificationTarget(evidence, receipt.declaredPath)
    addVerificationTarget(evidence, sourcePath)
  }
  return clearExplicitTargetsMatchingEvidence(pendingTargets, evidence)
}

function resolveWorkspaceSentinelFromNonGitListing(
  pendingTargets,
  call,
  result,
  projectDirectory,
  { workspaceFsBaseline = null } = {},
) {
  if (!pendingTargets.has(PROJECT_SCOPE_TARGET) || result?.ok !== true || result?.truncated === true) return false
  if (!workspaceFsBaseline || !projectDirectory) return false
  const listedPath = String(result?.path || call?.args?.path || '').trim()
  if (!listedPath || (!targetsMatch(listedPath, projectDirectory) && !targetsMatch(path.resolve(projectDirectory, listedPath), projectDirectory))) return false
  const diff = diffWorkspaceFsBaseline(projectDirectory, workspaceFsBaseline)
  if (!diff.ok || diff.changed.length > 64) return false
  pendingTargets.delete(PROJECT_SCOPE_TARGET)
  for (const relative of diff.changed) {
    const target = normalizeMutationTarget(path.join(projectDirectory, relative))
    if (target) pendingTargets.add(target)
  }
  return true
}

export function clearVerifiedMutationTargets(pendingTargets, call, result, options = {}) {
  if (!pendingTargets.size || result?.ok !== true || result.denied || result.executed === false
    || result.cancelled || result.dry_run || result.dryRun || result.requiresUserVerification) return false
  const conflicts = options.contentBinding?.mismatches?.() || []
  if (!conflicts.length || call?.name === 'read_file') {
    return applyVerificationEvidence(pendingTargets, call, result, options)
  }
  // A different readback digest is stronger evidence than a path in a diff,
  // a file listing, or a test that may never exercise this file.
  const eligible = new Set([...pendingTargets].filter(target =>
    !conflicts.some(file => targetsMatch(file, target, options))))
  const remaining = new Set(eligible)
  if (!applyVerificationEvidence(remaining, call, result, options)) return false
  for (const file of eligible) if (!remaining.has(file)) pendingTargets.delete(file)
  for (const file of remaining) pendingTargets.add(file)
  return true
}

function applyVerificationEvidence(
  pendingTargets,
  call,
  result,
  {
    projectDirectory = '',
    projectDirectories = [],
    contentBinding = null,
    workspaceGitBaseline = null,
    workspaceFsBaseline = null,
    turnStartedAt = null,
    pendingDeletionTargets = null,
  } = {},
) {
  if (!pendingTargets.size) return false
  if (call?.name === 'list_directory') {
    // Automatic cleanup inventories verify absence only. Keep the existing
    // listing contract for explicit inventory checks (archives, renames, etc.).
    const evidence = call.verificationRecoveryKey ? new Set() : listDirectoryVerificationTargets(call, result)
    if (result?.ok === true) {
      addVerificationTarget(evidence, result?.path || call?.args?.path)
    }
    // A name in a directory cannot prove which bytes were saved. Compare
    // aliases in the project scope, including relative write receipts.
    for (const target of pendingTargets) {
      if (!contentBinding?.expectedDigest?.(target)) continue
      for (const listed of evidence) {
        if (targetsMatch(target, listed, { projectDirectory })) evidence.delete(listed)
      }
    }
    const clearedExplicit = clearExplicitTargetsMatchingEvidence(
      pendingTargets,
      evidence,
      { projectDirectory },
    )
    const canResolveSentinel = !workspaceGitBaseline
      && Boolean(workspaceFsBaseline)
      && (!contentBinding || contentBinding.readMatches(PROJECT_SCOPE_TARGET, {}))
    const clearedSentinel = canResolveSentinel
      && resolveWorkspaceSentinelFromNonGitListing(pendingTargets, call, result, projectDirectory, { workspaceFsBaseline })
    return clearedExplicit || clearedSentinel
  }
  if (call?.name === 'git_diff') {
    return clearGitDiffTargets(pendingTargets, call, result, projectDirectory)
  }
  if (call?.name === 'git_status') {
    // Status can identify files, but cannot supply a missing committed digest.
    if (contentBinding && !contentBinding.readMatches(PROJECT_SCOPE_TARGET, {})) return false
    return resolveWorkspaceSentinelFromStatus(pendingTargets, result, projectDirectory, {
      workspaceGitBaseline, turnStartedAt, pendingDeletionTargets,
    })
  }
  const projectVerdict = projectVerificationFields(result)
  const deterministicProjectPass = result?.ok === true
    && projectVerdict.verificationVerdict === 'passed'
    && projectVerdict.passed === true
  const clearCoveredProjectTargets = () => {
    if (!deterministicProjectPass) return false
    const scopes = taskVerificationScopes(call, result)
    let cleared = scopes
      .filter((scope) => scope.coverage === 'cwd')
      .reduce((acc, scope) => (
        clearWorkspaceScopedMutationTargets(
          pendingTargets,
          scope.cwd,
          { projectDirectory, projectDirectories,
            preserveWorkspaceSentinel: Boolean(contentBinding && !contentBinding.readMatches(PROJECT_SCOPE_TARGET, {})),
          },
        ) || acc
      ), false)
    for (const scope of scopes) {
      if (scope.coverage !== 'targeted' || !Array.isArray(scope.targetPaths) || scope.targetPaths.length === 0) continue
      const exactFileTargets = new Set()
      for (const rel of scope.targetPaths) {
        if (!/\.[a-z0-9_-]{1,12}$/iu.test(String(rel || ''))) continue
        const scoped = scope.cwd && scope.cwd !== '.' ? `${scope.cwd}/${rel}` : rel
        addVerificationTarget(exactFileTargets, scoped)
        addVerificationTarget(exactFileTargets, rel)
      }
      if (exactFileTargets.size > 0) {
        cleared = clearExplicitTargetsMatchingEvidence(pendingTargets, exactFileTargets, { projectDirectory }) || cleared
      }
    }
    return cleared
  }
  if (call?.name === 'run_project_check' || call?.name === 'run_test') {
    return clearCoveredProjectTargets()
  }
  if (isCommandExecutionTool(call)) {
    const command = String(call?.args?.command || '')
    if (/^git(?:\.exe)?\s+diff\b[^&|;<>`\r\n]*$/iu.test(command.trim())) {
      return clearGitDiffTargets(pendingTargets, call, {
        ...result,
        diff: result?.diff || result?.stdout,
      }, projectDirectory)
    }
    if (taskVerificationScopes(call, result).length > 0) {
      return clearCoveredProjectTargets()
    }
    const powerShellEvidence = powerShellVerificationTargets(call, result)
    if (powerShellEvidence.size > 0) {
      return clearExplicitTargetsMatchingEvidence(pendingTargets, powerShellEvidence)
    }
  }
  if (call?.name === 'read_file') {
    const evidence = new Set()
    if (typeof result.absolutePath === 'string' && path.isAbsolute(result.absolutePath)) {
      addVerificationTarget(evidence, result.absolutePath)
    } else {
      addVerificationTarget(evidence, result?.path || call?.args?.path)
    }
    // Compare using the pending target's own digest, not a spelling from the
    // read call that might not exist as a key in the write receipt.
    const scope = { projectDirectory }
    let cleared = false
    for (const pending of [...pendingTargets]) {
      if (pending === PROJECT_SCOPE_TARGET || ![...evidence].some(value => targetsMatch(pending, value, scope))) continue
      contentBinding?.observeRead?.(pending, result, scope)
      if (!readResultCanVerifyMutation(result, call)) continue
      if (contentBinding && (!contentBinding.readMatches(pending, result)
        || [...evidence].some(value => !contentBinding.readMatches(value, result)))) continue
      pendingTargets.delete(pending)
      cleared = true
    }
    return cleared
  }
  const evidence = new Set()
  addVerificationTarget(evidence, result?.path)
  if (call?.name === 'image_info') {
    addVerificationTarget(evidence, call?.args?.path)
  } else if (call?.name === 'media_probe') {
    addVerificationTarget(evidence, call?.args?.input_path)
  } else if (call?.name === 'pdf_info' || call?.name === 'pdf_text') {
    addVerificationTarget(evidence, call?.args?.path || call?.args?.input)
  } else if (call?.name === 'archive_list') {
    addVerificationTarget(evidence, result?.input)
    addVerificationTarget(evidence, call?.args?.input)
  } else {
    return false
  }
  return clearExplicitTargetsMatchingEvidence(pendingTargets, evidence)
}
