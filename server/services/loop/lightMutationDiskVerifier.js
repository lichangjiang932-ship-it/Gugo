import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isArtifactValidationInterruption, validateGeneratedArtifactFile } from '../generatedArtifactFormatValidation.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { isVerificationCall, targetsMatch } from './heuristics/mutationClassification.js'
import { clearVerifiedMutationTargets } from './heuristics/mutationVerification.js'
import { recoverCleanupTargets } from './runtimeState.js'
import { canVerifyCleanup, forgetVerifiedCleanup } from './existingHtmlDelivery.js'
import { diffWorkspaceFsBaseline, isUnchangedFromWorkspaceGitBaseline } from './workspaceFsBaseline.js'
import { observedPatchFileDigests, PATCH_DIGEST_UNAVAILABLE } from './runtime-recordMutationEvidence.js'

const DIGEST_MUTATION_TOOLS = new Set(['write_file', 'edit_file', 'patch_file', 'apply_patch'])
const SHELL_EXECUTION_TOOLS = new Set(['bash_exec', 'run_command', 'docker_exec'])
const POST_SHELL_VERIFICATION_TOOLS = new Set([
  'read_file', 'inspect_visual_artifact', 'run_project_check', 'run_test',
  'git_diff', 'git_status', 'list_directory', 'pdf_info', 'pdf_text', 'image_info', 'media_probe',
])
const OFFICE_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx'])
const SHA256_RE = /^[0-9a-f]{64}$/iu

function normalizeKey(rawPath, projectDirectory = '') {
  const clean = String(rawPath || '').trim()
  if (!clean) return ''
  const resolved = path.isAbsolute(clean)
    ? path.normalize(clean)
    : (projectDirectory ? path.resolve(projectDirectory, clean) : path.normalize(clean))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function resolveDiskPath(rawTarget, { userId = null, projectDirectory = '', resolveForFileTool } = {}) {
  const clean = String(rawTarget || '').trim()
  if (!clean || (userId && !resolveForFileTool)) return null
  try {
    const resolved = resolveForFileTool?.(clean, { userId, allowMissing: true })
    if (resolved?.fullPath) return resolved.fullPath
  } catch { /* fall back to explicit project-relative resolution */ }
  if (path.isAbsolute(clean)) return path.normalize(clean)
  return projectDirectory ? path.resolve(projectDirectory, clean) : null
}

function parsePorcelainZEntries(stdout = '') {
  const records = String(stdout || '').split('\0')
  const entries = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.length < 4) continue
    const status = record.slice(0, 2)
    const filePath = record.slice(3)
    if (status.includes('R') || status.includes('C')) index += 1
    if (filePath) entries.push({ status, path: filePath })
  }
  return entries
}

const MAX_SHELL_OUTPUT_TARGETS = 64
const SHELL_OUTPUT_CHANGE_STATUSES = new Set(['created', 'modified', 'replaced'])

// Only a paired executor receipt can bind a path to that command's effects.
// An argument declaring an expected output, or mere existence on disk, doesn't.
function verifiedShellOutputTargets(result, projectDirectory) {
  const { changedPaths, executionCwd, verifiedOutputs } = result
  if (!path.isAbsolute(projectDirectory)
    || typeof executionCwd !== 'string' || !path.isAbsolute(executionCwd)
    || !isPathInsideOrEqual(executionCwd, projectDirectory)
    || !Array.isArray(changedPaths) || !Array.isArray(verifiedOutputs)
    || changedPaths.length < 1 || changedPaths.length > MAX_SHELL_OUTPUT_TARGETS
    || verifiedOutputs.length !== changedPaths.length) return []
  const reportedPaths = new Set(changedPaths)
  const targets = new Set()
  try {
    const physicalRoot = fs.realpathSync(projectDirectory)
    if (!isPathInsideOrEqual(fs.realpathSync(executionCwd), physicalRoot)) return []
    for (const output of verifiedOutputs) {
      if (output?.type !== 'file' || !SHELL_OUTPUT_CHANGE_STATUSES.has(output.status)
        || !reportedPaths.delete(output.path)
        || typeof output.absolutePath !== 'string' || !path.isAbsolute(output.absolutePath)
        || !isPathInsideOrEqual(output.absolutePath, projectDirectory)) return []
      const physicalTarget = fs.realpathSync(output.absolutePath)
      if (!isPathInsideOrEqual(physicalTarget, physicalRoot)) return []
      targets.add(physicalTarget)
    }
  } catch {
    return []
  }
  return !reportedPaths.size && targets.size === verifiedOutputs.length ? [...targets] : []
}

function collectShellEvidence(messages = [], { userId = null, projectDirectory = '' } = {}) {
  let lastShellMutationIndex = -1
  let postShellVerificationObserved = false
  let projectCheckPassed = false
  let unboundShellEffect = false
  const verifiedOutputTargets = new Set()
  const callsById = new Map()
  const seenShellResults = new Set()
  const list = Array.isArray(messages) ? messages : []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = String(call?.function?.name || call?.name || '').trim()
        if (!call?.id || (!SHELL_EXECUTION_TOOLS.has(name) && !['run_project_check', 'run_test'].includes(name))) continue
        try {
          const args = JSON.parse(String(call?.function?.arguments || '{}'))
          callsById.set(call.id, callsById.has(call.id) ? null : { name, args })
        } catch { callsById.set(call.id, null) }
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const name = String(message.name || '').trim()
    let parsed = null
    try { parsed = JSON.parse(String(message.content || '{}')) } catch { /* unknown outcome */ }
    const recordedCall = callsById.get(message.tool_call_id)
    const paired = recordedCall?.name === name && !seenShellResults.has(message.tool_call_id)
    if (message.tool_call_id) seenShellResults.add(message.tool_call_id)
    if (paired && lastShellMutationIndex >= 0 && parsed?.ok === true && parsed.executed !== false
      && !parsed.dryRun && !parsed.dry_run && !parsed.denied && !parsed.requiresUserVerification) {
      // Use the same command, verdict and directory coverage rules as the
      // ordinary loop. Reading an arbitrary file cannot verify the project.
      projectCheckPassed ||= clearVerifiedMutationTargets(new Set([PROJECT_SCOPE_TARGET]),
        recordedCall, parsed, { projectDirectory })
    }
    if (SHELL_EXECUTION_TOOLS.has(name)) {
      if (parsed?.executed === false) continue
      if (isVerificationCall(paired ? recordedCall : { name, args: { command: '' } }, { userId })) {
        if (parsed?.ok === true && lastShellMutationIndex >= 0) postShellVerificationObserved = true
        continue
      }
      lastShellMutationIndex = index
      postShellVerificationObserved = false
      projectCheckPassed = false
      const targets = paired && parsed?.ok === true && parsed?.requiresUserVerification !== true
        ? verifiedShellOutputTargets(parsed, projectDirectory) : []
      // An unknown or failed command can change more than one file. Neither a
      // preceding nor a later concrete output receipt can settle that scope.
      if (targets.length === 0) unboundShellEffect = true
      if (!unboundShellEffect) targets.forEach(target => verifiedOutputTargets.add(target))
      if (verifiedOutputTargets.size > MAX_SHELL_OUTPUT_TARGETS) unboundShellEffect = true
    } else if (parsed?.ok === true && lastShellMutationIndex >= 0 && POST_SHELL_VERIFICATION_TOOLS.has(name)) {
      postShellVerificationObserved = true
    }
  }
  return {
    postShellVerificationObserved,
    projectCheckPassed,
    verifiedOutputTargets: unboundShellEffect ? [] : [...verifiedOutputTargets],
  }
}

export function collectExpectedMutationDigests(messages = [], { userId = null, projectDirectory = '', resolveForFileTool } = {}) {
  const digests = new Map()
  const recordDigest = (rawPathValue, shaValue) => {
    const sha = String(shaValue || '').trim().toLowerCase()
    const rawPath = String(rawPathValue || '').trim()
    if (!rawPath || !SHA256_RE.test(sha)) return
    const directKey = normalizeKey(rawPath, projectDirectory)
    if (directKey) digests.set(directKey, sha)
    const fullPath = resolveDiskPath(rawPath, { userId, projectDirectory, resolveForFileTool })
    if (fullPath) digests.set(normalizeKey(fullPath), sha)
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'tool' || !DIGEST_MUTATION_TOOLS.has(String(message.name || '').trim())) continue
    try {
      const parsed = JSON.parse(String(message.content || '{}'))
      if (!parsed || parsed.ok === false || parsed.executed === false || parsed.dryRun || parsed.dry_run) continue
      const patchOutputs = observedPatchFileDigests(parsed)
      if (patchOutputs) {
        for (const output of patchOutputs) recordDigest(output.path, output.sha256)
        continue
      }
      recordDigest(parsed.path, parsed.sha256)
      for (const change of Array.isArray(parsed.changes) ? parsed.changes : []) {
        if (change && typeof change === 'object') recordDigest(change.movedTo || change.path, change.sha256)
      }
    } catch { /* ignore non-JSON tool payloads */ }
  }
  return digests
}

async function verifyConcreteFileOnDisk(target, { expectedDigests = new Map(), userId = null, projectDirectory = '', signal, resolveForFileTool } = {}) {
  const fullPath = resolveDiskPath(target, { userId, projectDirectory, resolveForFileTool })
  if (!fullPath) return { verified: false, reason: 'unresolvable_target', target }
  let stat
  try { stat = fs.statSync(fullPath) } catch (error) {
    return { verified: false, reason: error.code === 'ENOENT' ? 'missing_on_disk' : 'unreadable_on_disk', target, fullPath }
  }
  if (!stat.isFile()) return { verified: false, reason: 'not_a_file', target, fullPath }
  let bytes
  try { bytes = fs.readFileSync(fullPath) } catch { return { verified: false, reason: 'unreadable_on_disk', target, fullPath } }
  const observedSha256 = createHash('sha256').update(bytes).digest('hex')
  const expectedSha256 = expectedDigests.get(normalizeKey(fullPath)) || expectedDigests.get(normalizeKey(target, projectDirectory)) || null
  if (expectedSha256 && observedSha256 !== expectedSha256) {
    return { verified: false, reason: 'sha256_mismatch', target, expectedSha256, observedSha256 }
  }
  const ext = path.extname(fullPath).toLowerCase()
  if (OFFICE_EXTENSIONS.has(ext)) {
    try {
      const validation = await validateGeneratedArtifactFile({ artifactType: ext.slice(1), filePath: fullPath, signal })
      if (validation && validation.ok === false) {
        return { verified: false, reason: 'office_format_invalid', target, detail: validation.message || validation.code }
      }
    } catch (error) {
      if (isArtifactValidationInterruption(error)) throw error
      return { verified: false, reason: 'office_format_invalid', target, detail: error?.message || error?.code || 'invalid_office_package' }
    }
  }
  return { verified: true, fullPath, observedSha256, bytes: bytes.byteLength }
}

/** Advisory only: never clear a pending check or record a passing project test here. */
export async function inspectBoundedRepairReadback(target, { userId, projectDirectory, contentBinding, toolDispatch, resolveForFileTool }) {
  if (typeof resolveForFileTool !== 'function' || typeof toolDispatch?.dispatchFsShellTool !== 'function' || !userId || !projectDirectory || !/\.(?:[cm]?js|tsx?|jsx|py|go|rs)$/iu.test(target)) return false
  try {
    const resolved = resolveForFileTool(target, { userId })
    const actual = resolved.canonicalPath || resolved.fullPath
    if (!isPathInsideOrEqual(actual, projectDirectory)) return false
    const digest = contentBinding.expectedDigest(actual) ?? contentBinding.expectedDigest(target)
    if (!SHA256_RE.test(digest || '')) return false
    const stat = fs.statSync(actual)
    if (!stat.isFile() || stat.size > 512 * 1024) return false
    // Reuse the authorized file adapter, and never copy its source into the cue.
    const read = await toolDispatch.dispatchFsShellTool('read_file', { path: target, limit: 1 }, { userId })
    return read.ok === true && read.sha256 === digest && targetsMatch(read.absolutePath, actual, { projectDirectory })
  } catch { return false }
}

function isPathInsideOrEqual(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false
  const left = path.resolve(candidatePath)
  const right = path.resolve(rootPath)
  const rel = path.relative(
    process.platform === 'win32' ? right.toLowerCase() : right,
    process.platform === 'win32' ? left.toLowerCase() : left,
  )
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveGitRepoRoot(projectDirectory, workspaceGitBaseline = null) {
  if (!projectDirectory) return ''
  const baselineRoot = typeof workspaceGitBaseline?.root === 'string' ? workspaceGitBaseline.root.trim() : ''
  if (baselineRoot && path.isAbsolute(baselineRoot) && isPathInsideOrEqual(projectDirectory, baselineRoot)) {
    return path.resolve(baselineRoot)
  }
  if (fs.existsSync(path.join(projectDirectory, '.git'))) return path.resolve(projectDirectory)
  try {
    const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectDirectory, encoding: 'utf8', timeout: 2000, windowsHide: true,
    }).trim()
    if (topLevel && path.isAbsolute(topLevel) && isPathInsideOrEqual(projectDirectory, topLevel)) {
      return path.resolve(topLevel)
    }
  } catch { /* not inside a git worktree */ }
  return ''
}

async function verifyGitWorktreeChanges({ resolveForFileTool, projectDirectory, expectedDigests, userId, signal, workspaceGitBaseline = null }) {
  const repoRoot = resolveGitRepoRoot(projectDirectory, workspaceGitBaseline)
  if (!repoRoot) return { verified: false, reason: 'not_a_git_repo' }
  let output
  try {
    output = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--', '.'], { cwd: projectDirectory, encoding: 'utf8', timeout: 3000, windowsHide: true })
  } catch { return { verified: false, reason: 'git_status_failed' } }
  const changedEntries = []
  for (const entry of parsePorcelainZEntries(output)) {
    const candidate = path.resolve(repoRoot, entry.path)
    if (workspaceGitBaseline && isUnchangedFromWorkspaceGitBaseline(entry.path, entry.status, candidate, workspaceGitBaseline)) continue
    changedEntries.push({ entry, candidate })
    if (changedEntries.length > 64) return { verified: false, reason: 'git_changes_exceed_limit' }
  }
  let checkedCount = 0
  const verifiedPaths = []
  for (const { entry, candidate } of changedEntries) {
    if (entry.status.includes('D')) {
      if (fs.existsSync(candidate)) return { verified: false, reason: 'still_exists_on_disk', target: entry.path, fullPath: candidate }
      checkedCount += 1
      continue
    }
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) continue
    const check = await verifyConcreteFileOnDisk(candidate, { resolveForFileTool, expectedDigests, userId, projectDirectory: repoRoot, signal })
    if (!check.verified) return check
    if (check.fullPath) verifiedPaths.push(check.fullPath)
    checkedCount += 1
  }
  return checkedCount === 0
    ? { verified: false, reason: 'no_git_changes_detected' }
    : { verified: true, reason: 'git_worktree_verified', filesChecked: checkedCount, verifiedPaths }
}

async function verifyNonGitWorkspaceChanges({ resolveForFileTool, projectDirectory, expectedDigests, userId, signal, workspaceFsBaseline = null }) {
  const diff = diffWorkspaceFsBaseline(projectDirectory, workspaceFsBaseline)
  if (!diff.ok) return { verified: false, reason: diff.reason }
  if (diff.changed.length === 0 && diff.deleted.length === 0) return { verified: false, reason: 'no_non_git_workspace_changes_detected' }
  if (diff.changed.length + diff.deleted.length > 64) return { verified: false, reason: 'non_git_workspace_changes_exceed_limit' }
  let filesChecked = 0
  const verifiedPaths = []
  for (const relPath of diff.changed) {
    const check = await verifyConcreteFileOnDisk(path.resolve(projectDirectory, relPath), { resolveForFileTool, expectedDigests, userId, projectDirectory, signal })
    if (!check.verified) return check
    if (check.fullPath) verifiedPaths.push(check.fullPath)
    filesChecked += 1
  }
  for (const relPath of diff.deleted) {
    const candidate = path.resolve(projectDirectory, relPath)
    if (fs.existsSync(candidate)) return { verified: false, reason: 'still_exists_on_disk', target: relPath, fullPath: candidate }
    filesChecked += 1
  }
  return { verified: true, reason: 'non_git_fs_baseline_verified', filesChecked, verifiedPaths }
}

async function verifyProjectScopeMutation({ resolveForFileTool, messages, expectedDigests, userId, projectDirectory, signal, workspaceGitBaseline = null, workspaceFsBaseline = null, requireDiskCheckOnNonGit = false }) {
  const shell = collectShellEvidence(messages, { userId, projectDirectory })
  if (!requireDiskCheckOnNonGit && shell.projectCheckPassed) {
    return { verified: true, reason: 'post_shell_verification_observed', verifiedPaths: [] }
  }
  if (shell.verifiedOutputTargets.length > 0) {
    const verifiedPaths = []
    for (const outputTarget of shell.verifiedOutputTargets) {
      const check = await verifyConcreteFileOnDisk(outputTarget, { resolveForFileTool, expectedDigests, userId, projectDirectory, signal })
      if (!check.verified) return check
      if (check.fullPath) verifiedPaths.push(check.fullPath)
    }
    return { verified: true, reason: 'shell_outputs_verified_on_disk', verifiedPaths }
  }
  const gitCheck = await verifyGitWorktreeChanges({ resolveForFileTool, projectDirectory, expectedDigests, userId, signal, workspaceGitBaseline })
  if (gitCheck.verified || gitCheck.reason === 'git_changes_exceed_limit') return gitCheck
  if (gitCheck.reason === 'not_a_git_repo' && workspaceFsBaseline) {
    const fsCheck = await verifyNonGitWorkspaceChanges({ resolveForFileTool, projectDirectory, expectedDigests, userId, signal, workspaceFsBaseline })
    if (fsCheck.verified || fsCheck.reason === 'fs_baseline_truncated' || fsCheck.reason === 'fs_scan_truncated') return fsCheck
  }
  return { verified: false, reason: 'unverified_shell_project_scope' }
}

export async function verifySingleMutationTargetOnDisk(target, {
  resolveForFileTool,
  expectedDigests = new Map(), messages = [], userId = null, projectDirectory = '',
  projectScopeTarget = PROJECT_SCOPE_TARGET, workspaceGitBaseline = null, workspaceFsBaseline = null,
  requireDiskCheckOnNonGit = false, signal,
} = {}) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    return verifyProjectScopeMutation({ resolveForFileTool, messages, expectedDigests, userId, projectDirectory, signal, workspaceGitBaseline, workspaceFsBaseline, requireDiskCheckOnNonGit })
  }
  return verifyConcreteFileOnDisk(target, { resolveForFileTool, expectedDigests, userId, projectDirectory, signal })
}

export function verifySingleDeletionTargetOnDisk(target, {
  resolveForFileTool,
  userId = null, projectDirectory = '', projectScopeTarget = PROJECT_SCOPE_TARGET, workspaceGitBaseline = null, workspaceFsBaseline = null,
} = {}) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    const repoRoot = resolveGitRepoRoot(projectDirectory, workspaceGitBaseline)
    if (repoRoot) {
      try {
        const output = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall', '--', '.'], { cwd: projectDirectory, encoding: 'utf8', timeout: 3000, windowsHide: true })
        const entries = parsePorcelainZEntries(output)
        let deletedCount = 0
        for (const entry of entries) {
          if (!entry.status.includes('D')) continue
          const candidate = path.resolve(repoRoot, entry.path)
          if (workspaceGitBaseline && isUnchangedFromWorkspaceGitBaseline(entry.path, entry.status, candidate, workspaceGitBaseline)) continue
          if (fs.existsSync(candidate)) return { verified: false, reason: 'still_exists_on_disk', target: entry.path, fullPath: candidate }
          deletedCount += 1
        }
        if (deletedCount === 0 && Array.isArray(workspaceGitBaseline?.entries)) {
          for (const baseEntry of workspaceGitBaseline.entries) {
            if (!baseEntry?.path || String(baseEntry.status || '').includes('D')) continue
            const candidate = path.resolve(repoRoot, baseEntry.path)
            if (!fs.existsSync(candidate)) deletedCount += 1
          }
        }
        if (deletedCount > 0) return { verified: true, reason: 'git_deletion_verified', deletedCount }
      } catch { /* fall through to non-git baseline */ }
    }
    if (workspaceFsBaseline && projectDirectory) {
      const diff = diffWorkspaceFsBaseline(projectDirectory, workspaceFsBaseline)
      if (diff.ok && diff.deleted.length > 0 && diff.deleted.every((rel) => !fs.existsSync(path.resolve(projectDirectory, rel)))) {
        return { verified: true, reason: 'non_git_fs_deletion_verified', deletedCount: diff.deleted.length }
      }
    }
    return { verified: false, reason: 'unverified_shell_deletion_scope' }
  }
  const fullPath = resolveDiskPath(target, { userId, projectDirectory, resolveForFileTool })
  if (!fullPath) return { verified: false, reason: 'unresolvable_target', target }
  return fs.existsSync(fullPath) ? { verified: false, reason: 'still_exists_on_disk', target, fullPath } : { verified: true }
}

export async function verifyLightModePendingMutations(s, { allowNonGitProjectScope = false } = {}) {
  const scopeOnly = s.loopPolicyMode !== 'light'
  if ((scopeOnly && !allowNonGitProjectScope) || s.hasPendingTaskVerificationRepair?.()) return { verifiedCount: 0, failedTargets: [] }
  const pendingMutations = scopeOnly
    ? [...(s.pendingMutationTargets || [])].filter((target) => target === PROJECT_SCOPE_TARGET)
    : [...(s.pendingMutationTargets || [])]
  const pendingDeletions = scopeOnly
    ? [...(s.pendingDeletionTargets || [])].filter((target) => target === PROJECT_SCOPE_TARGET)
    : [...(s.pendingDeletionTargets || [])]
  if (pendingMutations.length === 0 && pendingDeletions.length === 0) return { verifiedCount: 0, failedTargets: [] }

  const userId = s.job?.userId || null
  const projectDirectory = s.verificationProjectDirectory || ''
  const workspaceGitBaseline = s.workspaceGitBaseline || null
  const workspaceFsBaseline = s.workspaceFsBaseline || null
  const resolveForFileTool = s.context?.runtime?.services?.resolveForFileTool
  const expectedDigests = collectExpectedMutationDigests(s.convo, { userId, projectDirectory, resolveForFileTool })
  // Model-facing tool messages may omit the receipt when long output is
  // compacted. The host's checkpointed content binding remains authoritative.
  for (const [target, digest] of Object.entries(s.mutationContentBinding?.serialize?.() || {})) {
    expectedDigests.set(normalizeKey(target, projectDirectory), digest)
  }
  const cleanupTargets = s.pendingCleanupTargets
    ?? recoverCleanupTargets(s.convo || [], pendingMutations, { userId, projectDirectory })
  let verifiedCount = 0
  const verifiedPaths = []
  const failedTargets = []
  const missingScratchCandidates = []

  for (const target of pendingMutations) {
    if (expectedDigests.get(normalizeKey(target, projectDirectory)) === PATCH_DIGEST_UNAVAILABLE) {
      failedTargets.push({ target, verified: false, reason: PATCH_DIGEST_UNAVAILABLE })
      continue
    }
    const check = await verifySingleMutationTargetOnDisk(target, {
      resolveForFileTool, expectedDigests, messages: s.convo, userId, projectDirectory, projectScopeTarget: PROJECT_SCOPE_TARGET,
      workspaceGitBaseline, workspaceFsBaseline, requireDiskCheckOnNonGit: scopeOnly, signal: s.signal,
    })
    if (check.verified) {
      s.pendingMutationTargets.delete(target)
      verifiedCount += 1
      if (check.fullPath) {
        verifiedPaths.push(check.fullPath)
        s.hostVerifiedLocalPaths?.add(check.fullPath)
      }
      if (Array.isArray(check.verifiedPaths)) {
        for (const p of check.verifiedPaths) {
          verifiedPaths.push(p)
          s.hostVerifiedLocalPaths?.add(p)
        }
      }
      continue
    }
    if (check.reason === 'missing_on_disk' && target !== PROJECT_SCOPE_TARGET && check.fullPath) {
      const targeted = cleanupTargets.has(target) || pendingDeletions.some(path => targetsMatch(path, target, { projectDirectory }))
      if (targeted && canVerifyCleanup(s, target) && !fs.existsSync(check.fullPath)) {
        missingScratchCandidates.push({ target, check })
        continue
      }
    }
    failedTargets.push(check)
  }
  for (const target of pendingDeletions) {
    const check = verifySingleDeletionTargetOnDisk(target, { resolveForFileTool, userId, projectDirectory, projectScopeTarget: PROJECT_SCOPE_TARGET, workspaceGitBaseline, workspaceFsBaseline })
    if (check.verified) { s.pendingDeletionTargets.delete(target); verifiedCount += 1 } else failedTargets.push(check)
  }
  if (missingScratchCandidates.length > 0) {
    const hasVerifiedOutcome = verifiedCount > 0 || collectShellEvidence(s.convo, { userId, projectDirectory }).postShellVerificationObserved
    for (const { target, check } of missingScratchCandidates) {
      if (hasVerifiedOutcome) {
        forgetVerifiedCleanup(s, target)
        verifiedCount += 1
      } else failedTargets.push(check)
    }
  }
  return { verifiedCount, failedTargets, verifiedPaths }
}
