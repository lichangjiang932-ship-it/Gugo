import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveForFileTool } from '../../adapters/fsShellSupport.js'
import { readFileTool } from '../../adapters/fsFileTools.js'
import { validateGeneratedArtifactFile } from '../generatedArtifactFormatValidation.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { isVerificationCall, targetsMatch } from './heuristics/mutationClassification.js'
import { looksLikeDeletionCommand } from './heuristics/deletionTargets.js'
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

function resolveDiskPath(rawTarget, { userId = null, projectDirectory = '' } = {}) {
  const clean = String(rawTarget || '').trim()
  if (!clean) return null
  try {
    const resolved = resolveForFileTool(clean, { userId, allowMissing: true })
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

function collectShellEvidence(messages = [], { userId = null } = {}) {
  let lastShellMutationIndex = -1
  let postShellVerificationObserved = false
  const declaredOutputs = new Set()
  const callsById = new Map()
  const list = Array.isArray(messages) ? messages : []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = String(call?.function?.name || call?.name || '').trim()
        let parsedArgs = {}
        try { parsedArgs = JSON.parse(String(call?.function?.arguments || '{}')) } catch { /* ignore */ }
        if (call?.id) callsById.set(call.id, { name, args: parsedArgs })
        if (!SHELL_EXECUTION_TOOLS.has(name)) continue
        for (const item of Array.isArray(parsedArgs?.expected_outputs) ? parsedArgs.expected_outputs : []) {
          const trimmed = String(item || '').trim()
          if (trimmed) declaredOutputs.add(trimmed)
        }
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const name = String(message.name || '').trim()
    let parsed = null
    try { parsed = JSON.parse(String(message.content || '{}')) } catch { /* ignore */ }
    if (!parsed || parsed.ok === false) continue
    if (SHELL_EXECUTION_TOOLS.has(name)) {
      const recordedCall = message.tool_call_id ? callsById.get(message.tool_call_id) : null
      if (isVerificationCall(recordedCall || { name, args: { command: parsed.command || '' } }, { userId })) {
        if (lastShellMutationIndex >= 0 && index > lastShellMutationIndex) postShellVerificationObserved = true
      } else {
        lastShellMutationIndex = index
        postShellVerificationObserved = false
        for (const field of ['changedPaths', 'expectedOutputs', 'outputFiles']) {
          for (const item of Array.isArray(parsed[field]) ? parsed[field] : []) {
            const trimmed = String(item || '').trim()
            if (trimmed) declaredOutputs.add(trimmed)
          }
        }
      }
    } else if (lastShellMutationIndex >= 0 && index > lastShellMutationIndex && POST_SHELL_VERIFICATION_TOOLS.has(name)) {
      postShellVerificationObserved = true
    }
  }
  return { lastShellMutationIndex, postShellVerificationObserved, declaredOutputs: [...declaredOutputs] }
}

export function collectExpectedMutationDigests(messages = [], { userId = null, projectDirectory = '' } = {}) {
  const digests = new Map()
  const recordDigest = (rawPathValue, shaValue) => {
    const sha = String(shaValue || '').trim().toLowerCase()
    const rawPath = String(rawPathValue || '').trim()
    if (!rawPath || !SHA256_RE.test(sha)) return
    const directKey = normalizeKey(rawPath, projectDirectory)
    if (directKey) digests.set(directKey, sha)
    const fullPath = resolveDiskPath(rawPath, { userId, projectDirectory })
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

async function verifyConcreteFileOnDisk(target, { expectedDigests = new Map(), userId = null, projectDirectory = '' } = {}) {
  const fullPath = resolveDiskPath(target, { userId, projectDirectory })
  if (!fullPath) return { verified: false, reason: 'unresolvable_target', target }
  let stat
  try { stat = fs.statSync(fullPath) } catch { return { verified: false, reason: 'missing_on_disk', target, fullPath } }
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
      const validation = await validateGeneratedArtifactFile({ type: ext.slice(1), filePath: fullPath, buffer: bytes })
      if (validation && validation.ok === false) {
        return { verified: false, reason: 'office_format_invalid', target, detail: validation.message || validation.code }
      }
    } catch (error) {
      return { verified: false, reason: 'office_format_invalid', target, detail: error?.message || error?.code || 'invalid_office_package' }
    }
  }
  return { verified: true, fullPath, observedSha256, bytes: bytes.byteLength }
}

/** Advisory only: never clear a pending check or record a passing project test here. */
export async function inspectBoundedRepairReadback(target, { userId, projectDirectory, contentBinding }) {
  if (!userId || !projectDirectory || !/\.(?:[cm]?js|tsx?|jsx|py|go|rs)$/iu.test(target)) return false
  try {
    const resolved = resolveForFileTool(target, { userId })
    const actual = resolved.canonicalPath || resolved.fullPath
    if (!isPathInsideOrEqual(actual, projectDirectory)) return false
    const digest = contentBinding.expectedDigest(actual) ?? contentBinding.expectedDigest(target)
    if (!SHA256_RE.test(digest || '')) return false
    const stat = fs.statSync(actual)
    if (!stat.isFile() || stat.size > 512 * 1024) return false
    // Reuse the authorized file adapter, and never copy its source into the cue.
    const read = await readFileTool({ path: target, userId, limit: 1 })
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

async function verifyGitWorktreeChanges({ projectDirectory, expectedDigests, userId, workspaceGitBaseline = null }) {
  const repoRoot = resolveGitRepoRoot(projectDirectory, workspaceGitBaseline)
  if (!repoRoot) return { verified: false, reason: 'not_a_git_repo' }
  let output
  try {
    output = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall'], { cwd: repoRoot, encoding: 'utf8', timeout: 3000, windowsHide: true })
  } catch { return { verified: false, reason: 'git_status_failed' } }
  const changedEntries = []
  for (const entry of parsePorcelainZEntries(output)) {
    const candidate = path.resolve(repoRoot, entry.path)
    if (workspaceGitBaseline && isUnchangedFromWorkspaceGitBaseline(entry.path, entry.status, candidate, workspaceGitBaseline)) continue
    changedEntries.push({ entry, candidate })
    if (changedEntries.length >= 64) break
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
    const check = await verifyConcreteFileOnDisk(candidate, { expectedDigests, userId, projectDirectory: repoRoot })
    if (!check.verified) return check
    if (check.fullPath) verifiedPaths.push(check.fullPath)
    checkedCount += 1
  }
  return checkedCount === 0
    ? { verified: false, reason: 'no_git_changes_detected' }
    : { verified: true, reason: 'git_worktree_verified', filesChecked: checkedCount, verifiedPaths }
}

async function verifyNonGitWorkspaceChanges({ projectDirectory, expectedDigests, userId, workspaceFsBaseline = null }) {
  const diff = diffWorkspaceFsBaseline(projectDirectory, workspaceFsBaseline)
  if (!diff.ok) return { verified: false, reason: diff.reason }
  if (diff.changed.length === 0 && diff.deleted.length === 0) return { verified: false, reason: 'no_non_git_workspace_changes_detected' }
  if (diff.changed.length + diff.deleted.length > 64) return { verified: false, reason: 'non_git_workspace_changes_exceed_limit' }
  let filesChecked = 0
  const verifiedPaths = []
  for (const relPath of diff.changed) {
    const check = await verifyConcreteFileOnDisk(path.resolve(projectDirectory, relPath), { expectedDigests, userId, projectDirectory })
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

async function verifyProjectScopeMutation({ messages, expectedDigests, userId, projectDirectory, workspaceGitBaseline = null, workspaceFsBaseline = null, requireDiskCheckOnNonGit = false }) {
  const shell = collectShellEvidence(messages, { userId })
  if (!requireDiskCheckOnNonGit && shell.postShellVerificationObserved) return { verified: true, reason: 'post_shell_verification_observed', verifiedPaths: [] }
  if (shell.declaredOutputs.length > 0) {
    const verifiedPaths = []
    for (const outputTarget of shell.declaredOutputs) {
      const check = await verifyConcreteFileOnDisk(outputTarget, { expectedDigests, userId, projectDirectory })
      if (!check.verified) return check
      if (check.fullPath) verifiedPaths.push(check.fullPath)
    }
    return { verified: true, reason: 'shell_outputs_verified_on_disk', verifiedPaths }
  }
  const gitCheck = await verifyGitWorktreeChanges({ projectDirectory, expectedDigests, userId, workspaceGitBaseline })
  if (gitCheck.verified) return gitCheck
  if (gitCheck.reason === 'not_a_git_repo' && workspaceFsBaseline) {
    const fsCheck = await verifyNonGitWorkspaceChanges({ projectDirectory, expectedDigests, userId, workspaceFsBaseline })
    if (fsCheck.verified || fsCheck.reason === 'fs_baseline_truncated' || fsCheck.reason === 'fs_scan_truncated') return fsCheck
    if (fsCheck.reason === 'no_non_git_workspace_changes_detected' && shell.postShellVerificationObserved) {
      return { verified: true, reason: 'post_shell_verification_observed', verifiedPaths: [] }
    }
  }
  return { verified: false, reason: 'unverified_shell_project_scope' }
}

export async function verifySingleMutationTargetOnDisk(target, {
  expectedDigests = new Map(), messages = [], userId = null, projectDirectory = '',
  projectScopeTarget = PROJECT_SCOPE_TARGET, workspaceGitBaseline = null, workspaceFsBaseline = null,
  requireDiskCheckOnNonGit = false,
} = {}) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    return verifyProjectScopeMutation({ messages, expectedDigests, userId, projectDirectory, workspaceGitBaseline, workspaceFsBaseline, requireDiskCheckOnNonGit })
  }
  return verifyConcreteFileOnDisk(target, { expectedDigests, userId, projectDirectory })
}

export function verifySingleDeletionTargetOnDisk(target, {
  messages = [], userId = null, projectDirectory = '', projectScopeTarget = PROJECT_SCOPE_TARGET, workspaceGitBaseline = null, workspaceFsBaseline = null,
} = {}) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    if (collectShellEvidence(messages, { userId }).postShellVerificationObserved) {
      return { verified: true, reason: 'post_shell_verification_observed' }
    }
    const repoRoot = resolveGitRepoRoot(projectDirectory, workspaceGitBaseline)
    if (repoRoot) {
      try {
        const output = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall'], { cwd: repoRoot, encoding: 'utf8', timeout: 3000, windowsHide: true })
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
  const fullPath = resolveDiskPath(target, { userId, projectDirectory })
  if (!fullPath) return { verified: false, reason: 'unresolvable_target', target }
  return fs.existsSync(fullPath) ? { verified: false, reason: 'still_exists_on_disk', target, fullPath } : { verified: true }
}

function collectDeletionTimeline(messages = [], { userId = null, projectDirectory = '' } = {}) {
  const lastWriteIndexByPath = new Map()
  let lastDeletionCommandIndex = -1
  let postShellVerificationObserved = false
  const callsById = new Map()
  const recordWrite = (rawPath, index) => {
    const direct = normalizeKey(rawPath, projectDirectory)
    if (direct) lastWriteIndexByPath.set(direct, index)
    const fullPath = resolveDiskPath(rawPath, { userId, projectDirectory })
    if (fullPath) lastWriteIndexByPath.set(normalizeKey(fullPath), index)
  }
  const list = Array.isArray(messages) ? messages : []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = String(call?.function?.name || call?.name || '').trim()
        let args = {}
        try { args = JSON.parse(String(call?.function?.arguments || '{}')) } catch { /* ignore */ }
        if (call?.id) callsById.set(call.id, { name, args })
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const name = String(message.name || '').trim()
    let parsed = null
    try { parsed = JSON.parse(String(message.content || '{}')) } catch { /* ignore */ }
    if (!parsed || parsed.ok === false) continue
    if (DIGEST_MUTATION_TOOLS.has(name)) {
      const patchChanges = Array.isArray(parsed.changes) ? parsed.changes : []
      const deletedPatchPaths = new Set()
      for (const change of patchChanges) {
        if (change?.op === 'delete') {
          lastDeletionCommandIndex = index
          if (change.path) deletedPatchPaths.add(normalizeKey(change.path, projectDirectory))
        } else if (change && typeof change === 'object') {
          const oldKey = change.path ? normalizeKey(change.path, projectDirectory) : ''
          const newKey = change.movedTo ? normalizeKey(change.movedTo, projectDirectory) : ''
          if (change.op === 'update' && oldKey && newKey && oldKey !== newKey) {
            lastDeletionCommandIndex = index
            deletedPatchPaths.add(oldKey)
          }
          recordWrite(change.movedTo || change.path, index)
        }
      }
      if (parsed.path) recordWrite(parsed.path, index)
      for (const item of Array.isArray(parsed.changedPaths) ? parsed.changedPaths : []) {
        if (!deletedPatchPaths.has(normalizeKey(item, projectDirectory))) recordWrite(item, index)
      }
    } else if (SHELL_EXECUTION_TOOLS.has(name)) {
      const recordedCall = message.tool_call_id ? callsById.get(message.tool_call_id) : null
      const command = recordedCall?.args?.command || recordedCall?.args?.cmd || parsed.command || ''
      for (const item of Array.isArray(parsed.changedPaths) ? parsed.changedPaths : []) recordWrite(item, index)
      if (looksLikeDeletionCommand(command)) lastDeletionCommandIndex = index
      else if (isVerificationCall(recordedCall || { name, args: { command } }, { userId })) postShellVerificationObserved = true
    } else if (POST_SHELL_VERIFICATION_TOOLS.has(name)) {
      postShellVerificationObserved = true
    }
  }
  return { lastWriteIndexByPath, lastDeletionCommandIndex, postShellVerificationObserved }
}

function isExplicitlyRequiredTarget(s, target) {
  const required = [...(s.requestedMutationContract?.snapshot?.()?.required || []), ...(s.exactWorkspaceTargetPaths || [])]
  return required.some((candidate) => targetsMatch(target, candidate, { projectDirectory: s.verificationProjectDirectory || '' }))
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
  const expectedDigests = collectExpectedMutationDigests(s.convo, { userId, projectDirectory })
  // Model-facing tool messages may omit the receipt when long output is
  // compacted. The host's checkpointed content binding remains authoritative.
  for (const [target, digest] of Object.entries(s.mutationContentBinding?.serialize?.() || {})) {
    expectedDigests.set(normalizeKey(target, projectDirectory), digest)
  }
  const timeline = collectDeletionTimeline(s.convo, { userId, projectDirectory })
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
      expectedDigests, messages: s.convo, userId, projectDirectory, projectScopeTarget: PROJECT_SCOPE_TARGET,
      workspaceGitBaseline, workspaceFsBaseline, requireDiskCheckOnNonGit: scopeOnly,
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
      const writeIndex = Math.max(
        timeline.lastWriteIndexByPath.get(normalizeKey(check.fullPath)) ?? -1,
        timeline.lastWriteIndexByPath.get(normalizeKey(target, projectDirectory)) ?? -1,
      )
      if (writeIndex >= 0 && timeline.lastDeletionCommandIndex > writeIndex && !isExplicitlyRequiredTarget(s, target) && !fs.existsSync(check.fullPath)) {
        missingScratchCandidates.push({ target, check })
        continue
      }
    }
    failedTargets.push(check)
  }
  for (const target of pendingDeletions) {
    const check = verifySingleDeletionTargetOnDisk(target, { messages: s.convo, userId, projectDirectory, projectScopeTarget: PROJECT_SCOPE_TARGET, workspaceGitBaseline, workspaceFsBaseline })
    if (check.verified) { s.pendingDeletionTargets.delete(target); verifiedCount += 1 } else failedTargets.push(check)
  }
  if (missingScratchCandidates.length > 0) {
    const hasVerifiedOutcome = verifiedCount > 0 || timeline.postShellVerificationObserved
    for (const { target, check } of missingScratchCandidates) {
      if (hasVerifiedOutcome) { s.pendingMutationTargets.delete(target); verifiedCount += 1 } else failedTargets.push(check)
    }
  }
  return { verifiedCount, failedTargets, verifiedPaths }
}
