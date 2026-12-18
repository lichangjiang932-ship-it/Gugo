import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../../utils/toolSchemaMetadata.js'
import { getToolMetadata } from '../toolRegistry.js'
import { isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'
import { isLocalMutationCall } from './heuristics/mutationClassification.js'
import { isTaskVerificationCommand } from './taskVerificationCheckScope.js'

const FILE_TOOL_NAMES = new Set(BUILTIN_FILE_EDIT_TOOL_NAMES)
const WORKSPACE_DELEGATION = new Set(['Agent', 'git_rollback', 'rewind_files'])
const PATCH_FILE_NAMES = new Set(['apply_patch', 'patch_file'])

function workspacePath(raw, root) {
  if (typeof raw !== 'string' || !raw.trim() || !root) return null
  return path.resolve(root, raw.replaceAll('\\', '/'))
}

function canonicalFile(raw, root) {
  const resolved = workspacePath(raw, root)
  if (!resolved) return null
  const below = path.relative(root, resolved)
  if (!below.startsWith('..') && !path.isAbsolute(below)) {
    try { return fs.realpathSync.native(resolved) } catch { /* new or inaccessible target */ }
    try { return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)) } catch { /* not resolved */ }
  }
  return resolved
}

function sameFile(a, b, root) {
  const left = canonicalFile(a, root)
  const right = canonicalFile(b, root)
  if (!left || !right) return false
  const same = (x, y) => path.relative(x, y) === ''
  // A path-spelled prohibition covers both its direct and resolved spelling.
  return same(workspacePath(a, root), workspacePath(b, root)) || same(left, right)
}

function proposedFileWrites(name, args) {
  const paths = [args.path, args.file_path, args.filePath]
  for (const edit of Array.isArray(args.edits) ? args.edits : []) {
    paths.push(edit?.path, edit?.file_path, edit?.filePath)
  }
  if (PATCH_FILE_NAMES.has(name)) {
    const patch = String(args.patch || args.diff || '')
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): +(.+)\r?$/gmu)) {
      paths.push(match[1])
    }
  }
  return [...new Set(paths.filter(value => typeof value === 'string' && value.trim()))]
}

function uncertainWorkspaceWrite(name, args, scope) {
  const meta = getToolMetadata(name, { args, userId: scope.userId })
  if (meta.isReadOnly === true && !args.expected_outputs?.length) return false
  if (name === 'run_project_check') return typeof args.command === 'string' || args.expected_outputs?.length > 0
  if (name === 'run_test' || isCommandExecutionTool({ name, args })) {
    // Treat only already-recognized check invocations as verification here.
    // The regular host/tool policy still authorizes their executable content.
    return args.expected_outputs?.length > 0 || !isTaskVerificationCommand(args.command)
  }
  return WORKSPACE_DELEGATION.has(name) || meta.riskClass === 'write_local' || meta.riskClass === 'exec'
    || isLocalMutationCall({ name, args }, scope)
}

function scopeDenied(rejectedPaths = [], locale = 'zh') {
  return {
    ok: false, denied: true, policyDenied: true, executed: false, retryable: false,
    code: 'requested_file_scope_violation',
    rejectedPaths,
    error: locale === 'en'
      ? 'This call cannot be proven to respect the user’s explicit file restrictions; it did not execute.'
      : '无法确认此调用遵守用户明确指定的文件限制，未执行。',
    hint: locale === 'en'
      ? 'Use a scoped file-edit tool for the allowed path and preserve explicitly excluded files.'
      : '请用指定路径的文件工具修改允许的文件，保留明确排除的文件。',
  }
}

/** Applies only to explicit path restrictions, not general intent routing,
 * before execution (including revalidating the effective approved arguments). */
export function createRequestedMutationGuard({ scope, current }) {
  return (name, args = {}, locale = 'zh') => {
    const { protectedPaths, exclusive, required } = current()
    if (!protectedPaths.length && !exclusive) return null
    if (!FILE_TOOL_NAMES.has(name)) return uncertainWorkspaceWrite(name, args, scope) ? scopeDenied([], locale) : null
    if (PATCH_FILE_NAMES.has(name) && args.dry_run === true) return null
    if (!scope.projectDirectory) return scopeDenied([], locale)
    const paths = proposedFileWrites(name, args)
    const same = (left, right) => sameFile(left, right, scope.projectDirectory)
    const rejected = paths.filter(path => protectedPaths.some(target => same(path, target))
      || (exclusive && !required.some(target => same(path, target))))
    return paths.length && !rejected.length ? null : scopeDenied(rejected, locale)
  }
}
