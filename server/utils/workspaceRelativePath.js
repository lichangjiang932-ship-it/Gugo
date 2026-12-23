// @ts-check
import fs from 'node:fs'
import path from 'node:path'

/** @returns {string} */
export function getWorkspaceRoot() {
  const raw = process.env.WORKSPACE_ROOT?.trim()
  return path.resolve(raw || process.cwd())
}

/** @param {string} message @param {number} [statusCode] @returns {Error & {statusCode: number}} */
function badReq(message, statusCode = 400) {
  const error = /** @type {Error & {statusCode: number}} */ (new Error(message))
  error.statusCode = statusCode
  return error
}

/** @param {string} root @param {string} candidate @returns {boolean} */
function isSameOrInsidePath(root, candidate) {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + path.sep)
}

/** @param {unknown} rawPath @param {{allowMissing?: boolean}} [options] @returns {string} */
export function resolveInWorkspace(rawPath, { allowMissing = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw badReq('path 必填')
  const root = getWorkspaceRoot()
  const full = path.resolve(root, rawPath)
  let real
  try {
    real = fs.realpathSync(full)
  } catch {
    if (!allowMissing) throw badReq(`路径不存在或无法访问: ${rawPath}`, 404)
    let probe = full
    while (probe !== path.dirname(probe)) {
      if (fs.existsSync(probe)) break
      probe = path.dirname(probe)
    }
    let anchor
    try { anchor = fs.realpathSync(probe) } catch { throw badReq('无可锚定的祖先目录', 404) }
    if (!isSameOrInsidePath(root, anchor)) {
      throw badReq('路径越出 workspace', 403)
    }
    return full
  }
  if (!isSameOrInsidePath(root, real)) {
    throw badReq('路径越出 workspace', 403)
  }
  return real
}
