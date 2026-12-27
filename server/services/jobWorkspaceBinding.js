import fs from 'node:fs'
import path from 'node:path'
import {
  cliExplicitWorkspaceRoot,
  findAuthorizedDirectoryGrant,
  findAuthorizedDirectoryGrantByIdAndScope,
  jobHostDirectory,
  selectJobDirectoryPaths,
  withTurnProjectDirectory,
} from './localFileAccessService.js'
import { realPath, samePath } from './localFileAccessPathPolicy.js'
import { getWorkspaceTrustStatus } from './workspaceTrustService.js'

export class JobWorkspaceError extends Error {
  constructor(message, code = 'JOB_WORKSPACE_UNAVAILABLE', statusCode = 409) {
    super(message)
    this.code = code
    this.statusCode = statusCode
    this.retryable = false
  }
}

function directoryIdentity(absolutePath) {
  const canonicalPath = realPath(absolutePath)
  const stat = fs.statSync(canonicalPath, { bigint: true })
  if (!stat.isDirectory()) throw new Error('not a directory')
  fs.accessSync(canonicalPath, fs.constants.W_OK)
  return { path: canonicalPath, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` }
}

function pinDirectory(userId, target, { requiresTrust, allowHostDefault }) {
  if (!path.isAbsolute(target)) {
    throw new JobWorkspaceError('作业目录必须使用绝对路径', 'JOB_WORKSPACE_PATH_INVALID', 400)
  }
  let pinned
  try {
    pinned = directoryIdentity(target)
  } catch {
    throw new JobWorkspaceError('作业目录不存在或不可写，请检查原目录')
  }
  const grantOptions = { userId, rawPath: pinned.path, accessMode: 'read_write' }
  // Prefer a real grant even in bypass so neither a new broader grant nor an
  // approval-mode change silently replaces its identity later.
  const grant = findAuthorizedDirectoryGrant({ ...grantOptions, allowBypass: false, preferExact: true })
    || findAuthorizedDirectoryGrant(grantOptions)
  const cliRoot = cliExplicitWorkspaceRoot()
  const authority = grant?.scope || (cliRoot && samePath(cliRoot, pinned.path) ? 'cli' : null)
    || (allowHostDefault && samePath(realPath(jobHostDirectory()), pinned.path) ? 'host_default' : null)
  if (!authority) {
    throw new JobWorkspaceError('作业目录尚未获得读写授权', 'JOB_WORKSPACE_NOT_AUTHORIZED', 403)
  }
  return {
    ...pinned, authority, grantId: grant?.id || null,
    requiresTrust: Boolean(requiresTrust || getWorkspaceTrustStatus({ userId, rootPath: pinned.path }).trusted),
  }
}

export function createJobWorkspaceBinding({ userId, workspacePath }) {
  if (workspacePath != null && typeof workspacePath !== 'string') {
    throw new JobWorkspaceError('workspacePath 必须是目录路径', 'JOB_WORKSPACE_PATH_INVALID', 400)
  }
  let selection
  try {
    selection = selectJobDirectoryPaths({ userId, workspacePath })
  } catch (error) {
    if (!String(error?.code || '').startsWith('TURN_WORKSPACE_') && error?.code !== 'PATH_NOT_WRITABLE') throw error
    throw new JobWorkspaceError(error.message, error.code, error.statusCode)
  }
  const { projectDirectory, defaultOutputDirectory, requiresTrust, allowHostDefault } = selection
  const project = pinDirectory(userId, projectDirectory, { requiresTrust, allowHostDefault })
  const output = samePath(projectDirectory, defaultOutputDirectory) ? null : pinDirectory(
    userId, defaultOutputDirectory, { requiresTrust: false, allowHostDefault: true },
  )
  return { version: 1, project, output, ...(selection.workspacePath ? { selectedProject: true } : {}) }
}

function directoryAuthorityIsLive(userId, pinned) {
  if (pinned.authority === 'host_default') return samePath(pinned.path, realPath(jobHostDirectory()))
  if (pinned.authority === 'cli') {
    const cliRoot = cliExplicitWorkspaceRoot()
    return Boolean(cliRoot && samePath(pinned.path, cliRoot))
  }
  return Boolean(findAuthorizedDirectoryGrantByIdAndScope({
    userId, grantId: pinned.grantId, authorizationScope: pinned.authority,
    rawPath: pinned.path, accessMode: 'read_write',
  }))
}

function boundDirectoryIsLive(userId, pinned) {
  if (!pinned || typeof pinned.path !== 'string' || !path.isAbsolute(pinned.path)) return false
  try {
    const current = directoryIdentity(pinned.path)
    return samePath(current.path, pinned.path) && current.identity === pinned.identity
      && directoryAuthorityIsLive(userId, pinned)
      && (!pinned.requiresTrust || getWorkspaceTrustStatus({ userId, rootPath: pinned.path }).trusted)
  } catch {
    return false
  }
}

export function assertJobWorkspaceBinding({ userId, workspaceBinding }) {
  if (!userId || workspaceBinding?.version !== 1) {
    throw new JobWorkspaceError(
      '该历史作业没有可信的原目录绑定；不会使用当前默认目录。请选择原工作区后重新创建作业。',
      'JOB_WORKSPACE_BINDING_MISSING',
    )
  }
  const { project, output } = workspaceBinding
  if (!boundDirectoryIsLive(userId, project) || (output !== null && !boundDirectoryIsLive(userId, output))) {
    throw new JobWorkspaceError(
      '作业原目录已变更、不可写或授权已失效；不会切换到其他目录。请检查原目录及其授权。',
    )
  }
}

export function withJobWorkspaceBinding(job, operation) {
  const validateJobDirectory = () => assertJobWorkspaceBinding(job)
  validateJobDirectory()
  const { userId, workspaceBinding: { project, output, selectedProject } } = job
  return withTurnProjectDirectory({
    userId,
    projectDirectory: project.path,
    workspacePath: selectedProject === true ? project.path : null,
    defaultOutputDirectory: output?.path || project.path,
    validateJobDirectory,
  }, operation)
}
