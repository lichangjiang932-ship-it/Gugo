import { SHELL_TOOL_NAMES } from '../checkEvidence.js'
import { affirmativeClaim } from './finalAnswerCheckClaims.js'

const ACTION_EN = /\b(?:(?:I|we)(?:'ve|\u2019ve|\s+have)?\s+(?:successfully\s+)?|successfully\s+)(?:updated|modified|edited|repaired|fixed|created|wrote|saved|changed|added|replaced)\s+/giu
const ACTION_ZH = /(?:我|已|已经|成功)(?:已|已经|成功)?(?:修改|修复|编辑|更新|写入|创建|保存|生成|改动)了?\s*/gu
const QUOTED_PATH = /^(?:[\x60"']([^\x60"'\r\n]+)[\x60"']|“([^”\r\n]+)”|《([^》\r\n]+)》)/u
const TOKEN_PATH = /^(?:(?:[a-z]:)?[\\/])?[\p{L}\p{N}_.@/\\-]+\.[A-Za-z0-9]{1,12}(?![\p{L}\p{N}_/\\-])/iu
const FILE_SUFFIX = /\.[A-Za-z0-9]{1,12}$/u
const ABSOLUTE = /^(?:[a-z]:\/|\/)/iu

function parseObject(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try { return JSON.parse(value) } catch { return null }
}

function claimedPathAt(rest) {
  const absoluteWithSpace = /^(?:(?:[a-z]:)?[\\/])[^“”<>|,，。;；\r\n]{1,360}?[\\/][^\s<>|,，。;；]+\.[a-z0-9]{1,12}(?![\p{L}\p{N}_\\/])/iu.exec(rest)

  const quoted = QUOTED_PATH.exec(rest)
  const token = quoted || TOKEN_PATH.exec(rest) || absoluteWithSpace
  if (!token) return null
  const candidate = (quoted ? (token[1] || token[2] || token[3]) : token[0]).trim()
  return FILE_SUFFIX.test(candidate) && !candidate.includes('://') ? { candidate, length: token[0].length } : null
}

export function extractClaimedMutatedFiles(lines) {
  const files = new Set()
  for (const line of lines) {
    for (const pattern of [ACTION_EN, ACTION_ZH]) {
      for (const action of line.matchAll(pattern)) {
        let rest = line.slice(action.index + action[0].length)
        let item = claimedPathAt(rest)
        if (!item || !affirmativeClaim(line, action.index, action[0] + rest.slice(0, item.length))) continue
        for (let count = 0; item && count < 16; count++) {
          files.add(item.candidate)
          const tail = rest.slice(item.length)
          const join = /^\s*(?:(?:,\s*)?and\s+|[,、，]\s*|以及\s*|和\s*)/iu.exec(tail)
          if (!join) break
          rest = tail.slice(join[0].length)
          item = claimedPathAt(rest)
        }
      }
    }
  }
  return [...files]
}

function canonicalPath(value) {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}*?<>|]/u.test(value)) return ''
  const slashed = value.trim().replaceAll('\\', '/')
  if (slashed.includes('://') || /^(?:[a-z]:[^/])/iu.test(slashed)) return ''
  const prefix = slashed.startsWith('//') ? '//' : slashed.startsWith('/') ? '/' : ''
  const parts = slashed.split('/').filter(part => part && part !== '.')
  // Don't assume path resolution through '..' and filesystem links is lexical.
  if (parts.includes('..') || !parts.length) return ''
  const normalized = prefix + parts.join('/')
  const windowsPath = /^(?:[a-z]:\/|\/\/)/iu.test(normalized) || (!prefix && process.platform === 'win32')
  return windowsPath ? normalized.toLowerCase() : normalized
}

function scopePath(value, workspaceRoot) {
  const target = canonicalPath(value)
  if (!target || ABSOLUTE.test(target) || !workspaceRoot) return target
  return canonicalPath(workspaceRoot + '/' + target)
}

function collectFileReceiptPaths(entry, mutationTools, workspaceRoot) {
  const mutation = mutationTools.has(entry.tool)
  if (entry.succeeded !== true || (!mutation && !SHELL_TOOL_NAMES.has(entry.tool))) return []
  const result = parseObject(entry.result)
  if (result?.ok === false || result?.changed === false || result?.executed === false) return []
  // Absolute paths from the actual executor take precedence over display aliases.
  if (Array.isArray(result?.changedAbsolutePaths) && result.changedAbsolutePaths.length) {
    return result.changedAbsolutePaths.map(item => canonicalPath(item)).filter(item => ABSOLUTE.test(item))
  }
  const shellRoot = canonicalPath(result?.executionCwd)
  const root = !mutation && ABSOLUTE.test(shellRoot) ? shellRoot : workspaceRoot
  const canonicalResult = result?.absolutePath || result?.localPath || result?.path || result?.output_path
  const changes = [
    ...(Array.isArray(result?.changedPaths) ? result.changedPaths : []),
    ...(Array.isArray(result?.changes) ? result.changes.map(change => change?.movedTo || change?.path) : []),
  ]
  if (mutation) {
    const args = parseObject(entry.arguments)
    if (canonicalResult) {
      // A direct write's canonical path is already authoritative for that target.
      const absolute = canonicalPath(canonicalResult)
      if (ABSOLUTE.test(absolute) && entry.tool !== 'apply_patch') return [absolute]
      changes.push(canonicalResult)
    } else if (!changes.length) {
      changes.push(result?.filename || args?.path || args?.output_path)
    }
  }
  return changes.map(item => scopePath(item, root)).filter(Boolean)
}

export function unmatchedMutationClaims(files, snapshot, mutationTools) {
  const root = canonicalPath(snapshot?.workspaceRoot)
  const workspaceRoot = ABSOLUTE.test(root) ? root : ''
  const receipts = Array.isArray(snapshot?.toolEvidence) ? snapshot.toolEvidence : []
  const observed = new Set(receipts.flatMap(
    entry => collectFileReceiptPaths(entry, mutationTools, workspaceRoot),
  ))
  return files.filter(file => {
    if (/[\\/]/u.test(file)) return !observed.has(scopePath(file, workspaceRoot))
    const basename = file.trim()
    const matches = [...observed].filter(candidate => {
      const last = candidate.split('/').at(-1)
      const caseInsensitive = /^(?:[a-z]:\/|\/\/)/iu.test(candidate)
        || (process.platform === 'win32' && !ABSOLUTE.test(candidate))
      return caseInsensitive ? last.toLowerCase() === basename.toLowerCase() : last === basename
    })
    return matches.length !== 1
  })
}
