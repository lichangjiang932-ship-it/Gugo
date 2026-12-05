import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveForFileTool } from '../../adapters/fsShellSupport.js'
import { validateGeneratedArtifactFile } from '../generatedArtifactFormatValidation.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { isVerificationCall, targetsMatch } from './heuristics/mutationClassification.js'
import { looksLikeDeletionCommand } from './heuristics/deletionTargets.js'
import { isUnchangedFromWorkspaceGitBaseline } from './workspaceGitBaseline.js'
import { diffWorkspaceFsBaseline } from './workspaceFsBaseline.js'

const DIGEST_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'patch_file',
  'apply_patch',
])

const SHELL_EXECUTION_TOOLS = new Set([
  'bash_exec',
  'run_command',
  'docker_exec',
])

const POST_SHELL_VERIFICATION_TOOLS = new Set([
  'read_file',
  'inspect_visual_artifact',
  'run_project_check',
  'run_test',
  'git_diff',
  'git_status',
  'list_directory',
  'pdf_info',
  'pdf_text',
  'image_info',
  'media_probe',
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
  } catch {
    // Fall back to explicit project-relative resolution when target was recorded as relative.
  }
  if (path.isAbsolute(clean)) return path.normalize(clean)
  if (projectDirectory) return path.resolve(projectDirectory, clean)
  return null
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
        let parsedArgs
        try {
          parsedArgs = JSON.parse(String(call?.function?.arguments || '{}'))
        } catch {
          parsedArgs = {}
        }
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
    let parsed
    try { parsed = JSON.parse(String(message.content || '{}')) } catch { parsed = null }
    if (!parsed || parsed.ok === false) continue

    if (SHELL_EXECUTION_TOOLS.has(name)) {
      const recordedCall = message.tool_call_id ? callsById.get(message.tool_call_id) : null
      const shellCall = recordedCall || { name, args: { command: parsed.command || '' } }
      if (isVerificationCall(shellCall, { userId })) {
        if (lastShellMutationIndex >= 0 && index > lastShellMutationIndex) {
          postShellVerificationObserved = true
        }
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
  return {
    lastShellMutationIndex,
    postShellVerificationObserved,
    declaredOutputs: [...declaredOutputs],
  }
}

export function collectExpectedMutationDigests(messages = [], { userId = null, projectDirectory = '' } = {}) {
  const digests = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'tool') continue
    const name = String(message.name || '').trim()
    if (!DIGEST_MUTATION_TOOLS.has(name)) continue
    try {
      const parsed = JSON.parse(String(message.content || '{}'))
      if (!parsed || parsed.ok === false) continue
      const recordDigest = (rawPathValue, shaValue) => {
        const sha = String(shaValue || '').trim().toLowerCase()
        const rawPath = String(rawPathValue || '').trim()
        if (!rawPath || !SHA256_RE.test(sha)) return
        const directKey = normalizeKey(rawPath, projectDirectory)
        if (directKey) digests.set(directKey, sha)
        const fullPath = resolveDiskPath(rawPath, { userId, projectDirectory })
        if (fullPath) digests.set(normalizeKey(fullPath), sha)
      }
      recordDigest(parsed.path, parsed.sha256)
      for (const change of Array.isArray(parsed.changes) ? parsed.changes : []) {
        if (!change || typeof change !== 'object') continue
        recordDigest(change.movedTo || change.path, change.sha256)
      }
    } catch {
      // Ignore non-JSON tool payloads.
    }
  }
  return digests
}

async function verifyConcreteFileOnDisk(
  target,
  { expectedDigests = new Map(), userId = null, projectDirectory = '' } = {},
) {
  const fullPath = resolveDiskPath(target, { userId, projectDirectory })
  if (!fullPath) return { verified: false, reason: 'unresolvable_target', target }
  let stat
  try {
    stat = fs.statSync(fullPath)
  } catch {
    return { verified: false, reason: 'missing_on_disk', target, fullPath }
  }
  if (!stat.isFile()) {
    return { verified: false, reason: 'not_a_file', target, fullPath }
  }
  let bytes
  try {
    bytes = fs.readFileSync(fullPath)
  } catch {
    return { verified: false, reason: 'unreadable_on_disk', target, fullPath }
  }
  const observedSha256 = createHash('sha256').update(bytes).digest('hex')
  const expectedSha256 = expectedDigests.get(normalizeKey(fullPath))
    || expectedDigests.get(normalizeKey(target, projectDirectory))
    || null
  if (expectedSha256 && observedSha256 !== expectedSha256) {
    return { verified: false, reason: 'sha256_mismatch', target, expectedSha256, observedSha256 }
  }
  const ext = path.extname(fullPath).toLowerCase()
  if (OFFICE_EXTENSIONS.has(ext)) {
    try {
      const validation = await validateGeneratedArtifactFile({
        type: ext.slice(1),
        filePath: fullPath,
        buffer: bytes,
      })
      if (validation && validation.ok === false) {
        return { verified: false, reason: 'office_format_invalid', target, detail: validation.message || validation.code }
      }
    } catch (error) {
      return {
        verified: false,
        reason: 'office_format_invalid',
        target,
        detail: error?.message || error?.code || 'invalid_office_package',
      }
    }
  }
  return { verified: true, observedSha256, bytes: bytes.byteLength }
}

async function verifyGitWorktreeChanges({
  projectDirectory,
  expectedDigests,
  userId,
  workspaceGitBaseline = null,
}) {
  if (!projectDirectory || !fs.existsSync(path.join(projectDirectory, '.git'))) {
    return { verified: false, reason: 'not_a_git_repo' }
  }
  let output
  try {
    output = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
      cwd: projectDirectory,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    })
  } catch {
    return { verified: false, reason: 'git_status_failed' }
  }
  const entries = parsePorcelainZEntries(output)
  let checkedCount = 0
  for (const entry of entries.slice(0, 64)) {
    const candidate = path.resolve(projectDirectory, entry.path)
    if (workspaceGitBaseline
      && isUnchangedFromWorkspaceGitBaseline(entry.path, entry.status, candidate, workspaceGitBaseline)) {
      continue
    }
    if (entry.status.includes('D')) {
      if (fs.existsSync(candidate)) {
        return { verified: false, reason: 'still_exists_on_disk', target: entry.path, fullPath: candidate }
      }
      checkedCount += 1
      continue
    }
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) continue
    const check = await verifyConcreteFileOnDisk(candidate, { expectedDigests, userId, projectDirectory })
    if (!check.verified) return check
    checkedCount += 1
  }
  if (checkedCount === 0) return { verified: false, reason: 'no_git_changes_detected' }
  return { verified: true, reason: 'git_worktree_verified', filesChecked: checkedCount }
}

async function verifyNonGitWorkspaceChanges({
  projectDirectory,
  expectedDigests,
  userId,
  workspaceFsBaseline = null,
}) {
  const diff = diffWorkspaceFsBaseline(projectDirectory, workspaceFsBaseline)
  if (!diff.ok) return { verified: false, reason: diff.reason }
  if (diff.changed.length === 0 && diff.deleted.length === 0) {
    return { verified: false, reason: 'no_non_git_workspace_changes_detected' }
  }
  if (diff.changed.length + diff.deleted.length > 64) {
    return { verified: false, reason: 'non_git_workspace_changes_exceed_limit' }
  }
  let filesChecked = 0
  for (const relPath of diff.changed) {
    const candidate = path.resolve(projectDirectory, relPath)
    const check = await verifyConcreteFileOnDisk(candidate, { expectedDigests, userId, projectDirectory })
    if (!check.verified) return check
    filesChecked += 1
  }
  for (const relPath of diff.deleted) {
    const candidate = path.resolve(projectDirectory, relPath)
    if (fs.existsSync(candidate)) {
      return { verified: false, reason: 'still_exists_on_disk', target: relPath, fullPath: candidate }
    }
    filesChecked += 1
  }
  return { verified: true, reason: 'non_git_fs_baseline_verified', filesChecked }
}

async function verifyProjectScopeMutation({
  messages,
  expectedDigests,
  userId,
  projectDirectory,
  workspaceGitBaseline = null,
  workspaceFsBaseline = null,
}) {
  const shell = collectShellEvidence(messages, { userId })
  if (shell.postShellVerificationObserved) {
    return { verified: true, reason: 'post_shell_verification_observed' }
  }
  if (shell.declaredOutputs.length > 0) {
    for (const outputTarget of shell.declaredOutputs) {
      const check = await verifyConcreteFileOnDisk(outputTarget, { expectedDigests, userId, projectDirectory })
      if (!check.verified) return check
    }
    return { verified: true, reason: 'shell_outputs_verified_on_disk' }
  }
  const gitCheck = await verifyGitWorktreeChanges({
    projectDirectory,
    expectedDigests,
    userId,
    workspaceGitBaseline,
  })
  if (gitCheck.verified) return gitCheck
  if (gitCheck.reason === 'not_a_git_repo' && workspaceFsBaseline) {
    const fsCheck = await verifyNonGitWorkspaceChanges({
      projectDirectory,
      expectedDigests,
      userId,
      workspaceFsBaseline,
    })
    if (fsCheck.verified) return fsCheck
    if (fsCheck.reason === 'fs_baseline_truncated' || fsCheck.reason === 'fs_scan_truncated') {
      return fsCheck
    }
  }
  return { verified: false, reason: 'unverified_shell_project_scope' }
}

export async function verifySingleMutationTargetOnDisk(
  target,
  {
    expectedDigests = new Map(),
    messages = [],
    userId = null,
    projectDirectory = '',
    projectScopeTarget = PROJECT_SCOPE_TARGET,
    workspaceGitBaseline = null,
    workspaceFsBaseline = null,
  } = {},
) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    return verifyProjectScopeMutation({
      messages,
      expectedDigests,
      userId,
      projectDirectory,
      workspaceGitBaseline,
      workspaceFsBaseline,
    })
  }
  return verifyConcreteFileOnDisk(target, { expectedDigests, userId, projectDirectory })
}

export function verifySingleDeletionTargetOnDisk(
  target,
  {
    messages = [],
    userId = null,
    projectDirectory = '',
    projectScopeTarget = PROJECT_SCOPE_TARGET,
    workspaceFsBaseline = null,
  } = {},
) {
  if (!target) return { verified: false, reason: 'empty_target' }
  if (target === projectScopeTarget) {
    const shell = collectShellEvidence(messages, { userId })
    if (shell.postShellVerificationObserved) {
      return { verified: true, reason: 'post_shell_verification_observed' }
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
  if (fs.existsSync(fullPath)) {
    return { verified: false, reason: 'still_exists_on_disk', target, fullPath }
  }
  return { verified: true }
}

/**
 * In `light` mode, avoid forcing an extra LLM read-back nanny turn when the
 * host can deterministically verify disk SHA-256, Office OOXML integrity,
 * declared shell outputs, turn-scoped Git worktree diffs, bounded non-Git
 * workspace file-change inventories, or an explicit post-shell verification
 * call. Unverified mutations (including truncated baselines, zero-change runs,
 * and custom/subagent executors) stay pending and fail closed.
 */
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
        let args
        try { args = JSON.parse(String(call?.function?.arguments || '{}')) } catch { args = {} }
        if (call?.id) callsById.set(call.id, { name, args })
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const name = String(message.name || '').trim()
    let parsed
    try { parsed = JSON.parse(String(message.content || '{}')) } catch { parsed = null }
    if (!parsed || parsed.ok === false) continue
    if (DIGEST_MUTATION_TOOLS.has(name)) {
      if (parsed.path) recordWrite(parsed.path, index)
      for (const item of Array.isArray(parsed.changedPaths) ? parsed.changedPaths : []) recordWrite(item, index)
      for (const change of Array.isArray(parsed.changes) ? parsed.changes : []) {
        if (change && typeof change === 'object') recordWrite(change.movedTo || change.path, index)
      }
    } else if (SHELL_EXECUTION_TOOLS.has(name)) {
      const recordedCall = message.tool_call_id ? callsById.get(message.tool_call_id) : null
      const command = recordedCall?.args?.command || parsed.command || ''
      for (const item of Array.isArray(parsed.changedPaths) ? parsed.changedPaths : []) recordWrite(item, index)
      if (looksLikeDeletionCommand(command)) lastDeletionCommandIndex = index
      else if (isVerificationCall(recordedCall || { name, args: { command } }, { userId })) {
        postShellVerificationObserved = true
      }
    } else if (POST_SHELL_VERIFICATION_TOOLS.has(name)) {
      postShellVerificationObserved = true
    }
  }
  return { lastWriteIndexByPath, lastDeletionCommandIndex, postShellVerificationObserved }
}

function isExplicitlyRequiredTarget(s, target) {
  const required = [
    ...(s.requestedMutationContract?.snapshot?.()?.required || []),
    ...(s.exactWorkspaceTargetPaths || []),
  ]
  const scope = { projectDirectory: s.verificationProjectDirectory || '' }
  return required.some((candidate) => targetsMatch(target, candidate, scope))
}

export async function verifyLightModePendingMutations(s) {
  if (s.loopPolicyMode !== 'light' || s.hasPendingTaskVerificationRepair?.()) {
    return { verifiedCount: 0, failedTargets: [] }
  }
  const pendingMutations = [...(s.pendingMutationTargets || [])]
  const pendingDeletions = [...(s.pendingDeletionTargets || [])]
  if (pendingMutations.length === 0 && pendingDeletions.length === 0) {
    return { verifiedCount: 0, failedTargets: [] }
  }

  const userId = s.job?.userId || null
  const projectDirectory = s.verificationProjectDirectory || ''
  const projectScopeTarget = s.d?.PROJECT_SCOPE_TARGET || PROJECT_SCOPE_TARGET
  const workspaceGitBaseline = s.workspaceGitBaseline || null
  const workspaceFsBaseline = s.workspaceFsBaseline || null
  const expectedDigests = collectExpectedMutationDigests(s.convo, { userId, projectDirectory })
  const timeline = collectDeletionTimeline(s.convo, { userId, projectDirectory })
  let verifiedCount = 0
  const failedTargets = []
  const missingScratchCandidates = []

  for (const target of pendingMutations) {
    const check = await verifySingleMutationTargetOnDisk(target, {
      expectedDigests,
      messages: s.convo,
      userId,
      projectDirectory,
      projectScopeTarget,
      workspaceGitBaseline,
      workspaceFsBaseline,
    })
    if (check.verified) {
      s.pendingMutationTargets.delete(target)
      verifiedCount += 1
    } else if (check.reason === 'missing_on_disk' && target !== projectScopeTarget && check.fullPath) {
      const writeIndex = Math.max(
        timeline.lastWriteIndexByPath.get(normalizeKey(check.fullPath)) ?? -1,
        timeline.lastWriteIndexByPath.get(normalizeKey(target, projectDirectory)) ?? -1,
      )
      const deletedAfterWrite = writeIndex >= 0
        && timeline.lastDeletionCommandIndex > writeIndex
        && !isExplicitlyRequiredTarget(s, target)
        && !fs.existsSync(check.fullPath)
      if (deletedAfterWrite) missingScratchCandidates.push({ target, check })
      else failedTargets.push(check)
    } else {
      failedTargets.push(check)
    }
  }
  for (const target of pendingDeletions) {
    const check = verifySingleDeletionTargetOnDisk(target, {
      messages: s.convo,
      userId,
      projectDirectory,
      projectScopeTarget,
      workspaceFsBaseline,
    })
    if (check.verified) {
      s.pendingDeletionTargets.delete(target)
      verifiedCount += 1
    } else {
      failedTargets.push(check)
    }
  }
  if (missingScratchCandidates.length > 0) {
    const hasVerifiedOutcome = verifiedCount > 0 || timeline.postShellVerificationObserved
    for (const { target, check } of missingScratchCandidates) {
      if (hasVerifiedOutcome) {
        s.pendingMutationTargets.delete(target)
        verifiedCount += 1
      } else {
        failedTargets.push(check)
      }
    }
  }
  return { verifiedCount, failedTargets }
}
