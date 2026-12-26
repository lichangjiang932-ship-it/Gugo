// @ts-check
import { resolveAuthorizedLocalPath } from './localFileAccessService.js'
import { assertWorkspaceCapability } from './workspaceTrustService.js'
import { getWorkspaceRoot } from '../utils/workspaceRelativePath.js'

/** @param {string} rawPath @param {{userId?: string | null, write?: boolean, allowMissing?: boolean}} [options] */
export function resolveForFileTool(rawPath, { userId = null, write = false, allowMissing = false } = {}) {
  const resolved = resolveAuthorizedLocalPath({ userId, rawPath, write, allowMissing })
  if (resolved.source === 'workspace') {
    if (process.env.WORKSPACE_FS_ENABLED !== '1') {
      throw Object.assign(new Error('WORKSPACE_FS_ENABLED=1 未启用,无法访问工作区文件'), { statusCode: 403 })
    }
    assertWorkspaceCapability({
      userId,
      rootPath: resolved.rootPath || getWorkspaceRoot(),
      capability: write ? 'fileSystemWrite' : 'fileSystem',
    })
  }
  return resolved
}

/** @param {{userId: string | null, rootPath: string}} scope */
export function assertWorkspaceShellAccess({ userId, rootPath }) {
  if (process.env.WORKSPACE_SHELL_ENABLED !== '1') {
    throw Object.assign(new Error('共享工作区 Shell 未启用；请设置 WORKSPACE_SHELL_ENABLED=1'), {
      code: 'WORKSPACE_SHELL_DISABLED', statusCode: 403,
    })
  }
  assertWorkspaceCapability({ userId, rootPath, capability: 'shell' })
}
