/**
 * Codex 风格 apply_patch — 服务端原生多文件原子编辑。
 *
 * 与已有 multi_edit 的区别:
 *   - multi_edit 是 SEARCH/REPLACE,要模型给整块旧文本,长 patch 很费 token
 *   - apply_patch 用类 unified-diff 格式,只给上下文 + 增删行,省 token、模型也更熟
 *   - 服务端原子写(都成功才落盘),不像前端 multi_edit 那样要 catch-rollback
 *   - 内置 dry-run 预览,前端 UI 可在执行前给用户看 diff
 *
 * 支持的 patch 格式(Codex 兼容):
 *
 *   *** Begin Patch
 *   *** Add File: path/to/new.js
 *   +line 1
 *   +line 2
 *   *** Update File: path/to/exist.js
 *   @@
 *    unchanged line
 *   -removed line
 *   +added line
 *    unchanged line
 *   *** Delete File: path/to/dead.js
 *   *** End Patch
 *
 * 规则:
 *   - Add: 目标文件不能已存在(防误覆盖); 行必须全部以 + 开头
 *   - Delete: 目标文件必须存在
 *   - Update: hunks 之间用 @@ 分隔,每个 hunk 内 ' ' 表示上下文(必须在原文中匹配),
 *             '-' 删行,'+' 加行;上下文 + 删除行拼起来必须在原文中"唯一存在"
 *   - dry_run: 全部规划但不写盘,返回每文件的 stats + 新内容预览(前 200 行)
 *
 * 安全:
 *   - 所有 path 经 resolveInWorkspace 沙箱
 *   - 单文件 8MB 上限,patch 文本 2MB 上限
 *   - 任一文件规划失败 → 全部不写
 *   - 写阶段任一失败 → 已写的回滚到原始内容
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { locateHunkPosition } from './applyPatchMatching.js'
import { collectPostWriteDiagnostics } from './postWriteDiagnostics.js'
import { patchLimiter } from './rateLimiter.js'
import { resolveAuthorizedLocalPath } from '../services/localFileAccessService.js'
import { assertWorkspaceCapability } from '../services/workspaceTrustService.js'

const MAX_PATCH_BYTES = 2 * 1024 * 1024
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_OPS = 30
const PREVIEW_LINES = 200

function getWorkspaceRoot() {
  const raw = process.env.WORKSPACE_ROOT?.trim()
  return raw ? path.resolve(raw) : process.cwd()
}

function badReq(msg, status = 400) {
  const err = new Error(msg)
  err.statusCode = status
  return err
}

function resolveInWorkspace(rawPath, { mustExist = false, userId = null } = {}) {
  if (!userId) {
    try {
      return resolveAuthorizedLocalPath({
        userId: null,
        rawPath,
        write: true,
        allowMissing: !mustExist,
        allowWorkspace: true,
      })
    } catch (error) {
      if (error?.code === 'PATH_NOT_AUTHORIZED') {
        throw badReq(`\u8def\u5f84\u8d8a\u754c: ${rawPath}`, 403)
      }
      throw error
    }
  }
  const resolved = resolveAuthorizedLocalPath({
    userId,
    rawPath,
    write: true,
    allowMissing: !mustExist,
  })
  if (resolved.source === 'workspace') {
    assertWorkspaceCapability({
      userId,
      rootPath: resolved.rootPath || getWorkspaceRoot(),
      capability: 'fileSystemWrite',
    })
  }
  return resolved
}

function sameExactPath(left, right) {
  return path.normalize(left) === path.normalize(right)
}

function resolvedPathKey(value) {
  const normalized = path.normalize(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function sameResolvedPath(left, right) {
  return resolvedPathKey(left) === resolvedPathKey(right)
}

function revalidatePlanPath(plan, { userId, mustExist = plan.op !== 'add' } = {}) {
  const resolved = resolveInWorkspace(plan.rawPath, { mustExist, userId })
  if (!sameResolvedPath(resolved.fullPath, plan.abs)) {
    throw badReq(`path changed after validation: ${plan.rawPath}`, 409)
  }
  return resolved
}

/* ─── parser ─── */

const OP_RE = /^\*\*\* (Add File|Update File|Delete File): (.+)$/
const MOVE_TO_RE = /^\*\*\* Move to: (.+)$/

export function parsePatch(text) {
  if (typeof text !== 'string') throw badReq('patch 必须是字符串')
  if (text.length > MAX_PATCH_BYTES) throw badReq('patch 过大', 413)
  // 标准化换行
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  // 去除前后空行
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()

  if (lines[0] !== '*** Begin Patch') throw badReq('patch 必须以 "*** Begin Patch" 开头')
  if (lines[lines.length - 1] !== '*** End Patch') throw badReq('patch 必须以 "*** End Patch" 结尾')

  const ops = []
  let i = 1
  while (i < lines.length - 1) {
    const header = lines[i]
    const m = OP_RE.exec(header)
    if (!m) throw badReq(`第 ${i + 1} 行无法识别: ${header}`)
    const opKind = m[1]
    const opPath = m[2].trim()
    if (!opPath) throw badReq(`第 ${i + 1} 行缺少路径`)
    i++
    let moveTo = ''
    if (opKind === 'Update File' && i < lines.length - 1) {
      const moveMatch = MOVE_TO_RE.exec(lines[i])
      if (moveMatch) {
        moveTo = moveMatch[1].trim()
        if (!moveTo) throw badReq(`第 ${i + 1} 行 Move to 缺少目标路径`)
        i++
      }
    }
    // 收集到下一个 *** 头或 End Patch
    const body = []
    while (i < lines.length - 1 && !lines[i].startsWith('*** ')) {
      body.push(lines[i])
      i++
    }
    if (opKind === 'Add File') {
      // 全部行必须 + 开头(允许行尾空白)
      const content = []
      for (const ln of body) {
        if (ln === '') { content.push(''); continue } // 空行允许
        if (!ln.startsWith('+')) throw badReq(`Add File ${opPath}: 行必须以 + 开头,得到 "${ln}"`)
        content.push(ln.slice(1))
      }
      // 去掉末尾因 split 多出来的空行
      while (content.length && content[content.length - 1] === '') content.pop()
      ops.push({ kind: 'add', path: opPath, content: content.join('\n') + (content.length ? '\n' : '') })
    } else if (opKind === 'Delete File') {
      // 不应有 body
      const nonEmpty = body.filter((l) => l.trim() !== '')
      if (nonEmpty.length > 0) throw badReq(`Delete File ${opPath}: 不应有正文`)
      ops.push({ kind: 'delete', path: opPath })
    } else if (opKind === 'Update File') {
      const hasBody = body.some((line) => line.trim() !== '')
      const hunks = hasBody ? parseHunks(body, opPath) : []
      if (!moveTo && hunks.length === 0) throw badReq(`Update File ${opPath}: 没有 hunk`)
      ops.push({ kind: 'update', path: opPath, ...(moveTo ? { moveTo } : {}), hunks })
    }
  }
  if (ops.length === 0) throw badReq('patch 没有任何操作')
  if (ops.length > MAX_OPS) throw badReq(`单次最多 ${MAX_OPS} 个文件操作`, 413)
  // 检查路径重复
  const seen = new Set()
  for (const op of ops) {
    if (seen.has(op.path)) throw badReq(`路径重复: ${op.path}`)
    seen.add(op.path)
  }
  return ops
}

function parseHunks(body, opPath) {
  // 跳过开头空行
  let start = 0
  while (start < body.length && body[start].trim() === '') start++
  if (start >= body.length) throw badReq(`Update File ${opPath}: 没有 hunk`)

  // 如果第一行不是 @@,自动当作单 hunk(允许省略 @@)
  if (!body[start].startsWith('@@')) {
    return [parseHunkLines(body.slice(start), opPath, '')]
  }
  // 按 @@ 切分并保留 @@ 后的上下文锚点
  const hunks = []
  let cur = null
  let curAnchor = ''
  for (let i = start; i < body.length; i++) {
    const ln = body[i]
    if (ln.startsWith('@@')) {
      if (cur) hunks.push(parseHunkLines(cur, opPath, curAnchor))
      cur = []
      curAnchor = ln.slice(2).trim()
    } else {
      if (cur == null) {
        if (ln.trim() === '') continue
        throw badReq(`Update File ${opPath}: 第一个有效行不是 @@`)
      }
      cur.push(ln)
    }
  }
  if (cur) hunks.push(parseHunkLines(cur, opPath, curAnchor))
  if (hunks.length === 0) throw badReq(`Update File ${opPath}: hunks 为空`)
  return hunks
}

function parseHunkLines(rawLines, opPath, anchor = '') {
  // 去掉尾部空行
  const lines = [...rawLines]
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) throw badReq(`Update File ${opPath}: 空 hunk`)
  // 期望的旧内容 = 上下文 + 删除行
  // 期望的新内容 = 上下文 + 添加行
  const oldLines = []
  const newLines = []
  let additions = 0
  let deletions = 0
  for (const ln of lines) {
    if (ln === '') {
      // 视为上下文空行(diff 习惯)
      oldLines.push('')
      newLines.push('')
      continue
    }
    const sigil = ln[0]
    const rest = ln.slice(1)
    if (sigil === ' ') {
      oldLines.push(rest); newLines.push(rest)
    } else if (sigil === '-') {
      oldLines.push(rest); deletions++
    } else if (sigil === '+') {
      newLines.push(rest); additions++
    } else {
      throw badReq(`Update File ${opPath}: hunk 行必须以 ' '/'+'/'-' 开头,得到 "${ln}"`)
    }
  }
  if (additions === 0 && deletions === 0) {
    throw badReq(`Update File ${opPath}: hunk 必须至少有一个增/删行`)
  }
  return { oldLines, newLines, additions, deletions, anchor }
}

/* ─── 应用 hunk 到文件内容 ─── */

function closestHunkHint(lines, oldLines, fromIdx) {
  const anchors = oldLines
    .map((line) => line.trim())
    .filter((line) => line.length >= 4)
    .sort((left, right) => right.length - left.length)
  for (const anchor of anchors) {
    const lowerAnchor = anchor.toLowerCase()
    for (let index = Math.max(0, fromIdx); index < lines.length; index += 1) {
      const trimmed = lines[index].trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      if (lower.includes(lowerAnchor) || (trimmed.length >= 4 && lowerAnchor.includes(lower))) {
        const start = Math.max(0, index - 1)
        const end = Math.min(lines.length, index + 2)
        const excerpt = lines
          .slice(start, end)
          .map((line, offset) => `L${start + offset + 1}: ${line.slice(0, 120)}`)
          .join(' | ')
        return `（最接近位置在第 ${index + 1} 行附近：${excerpt}）`
      }
    }
  }
  return ''
}

function applyHunks(original, hunks, opPath) {
  // 保留原文件换行风格(\r\n 或 \n),匹配时统一按 LF 逐行比对,避免 Windows CRLF 文件 100% 匹配失败
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const normalized = eol === '\r\n' ? original.replace(/\r\n/g, '\n') : original
  const hasTrailingNewline = normalized.endsWith('\n')
  const lines = hasTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')

  let cursor = 0
  const out = []
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h]
    const oldBlock = hunk.oldLines.join('\n')
    const found = locateHunkPosition(lines, hunk.oldLines, cursor, hunk.anchor)
    if (found.status === 'not_found') {
      const hint = closestHunkHint(lines, hunk.oldLines, cursor)
      throw badReq(`Update File ${opPath}: 第 ${h + 1} 个 hunk 在原文中找不到匹配位置,oldText 起头 "${oldBlock.slice(0, 80)}"${hint}`)
    }
    if (found.status === 'ambiguous') {
      throw badReq(`Update File ${opPath}: 第 ${h + 1} 个 hunk 在原文中存在多处匹配,需要更多上下文行`)
    }
    const pos = found.pos
    // 写 cursor → pos 的未变化行
    for (let i = cursor; i < pos; i++) out.push(lines[i])
    // 写 new lines
    for (const nl of hunk.newLines) out.push(nl)
    cursor = pos + hunk.oldLines.length
  }
  // 剩余
  for (let i = cursor; i < lines.length; i++) out.push(lines[i])
  return out.join(eol) + (hasTrailingNewline ? eol : '')
}

function rollbackPatchUndoStack(undoStack, { userId }) {
  for (const u of undoStack.reverse()) {
    try {
      if (u.op === 'move') {
        const { fullPath: srcAbs } = revalidatePlanPath({ op: 'add', rawPath: u.rawPath, abs: u.abs }, { userId, mustExist: false })
        const { fullPath: destAbs } = revalidatePlanPath({ op: 'update', rawPath: u.destRawPath, abs: u.destAbs }, { userId, mustExist: true })
        if (sameResolvedPath(srcAbs, destAbs) && !sameExactPath(srcAbs, destAbs)) {
          const tempAbs = `${srcAbs}.gugo-rollback-${randomUUID().slice(0, 8)}`
          fs.renameSync(destAbs, tempAbs)
          fs.renameSync(tempAbs, srcAbs)
          fs.writeFileSync(srcAbs, u.oldContent, 'utf8')
        } else {
          fs.writeFileSync(srcAbs, u.oldContent, 'utf8')
          fs.unlinkSync(destAbs)
        }
        continue
      }
      const { fullPath: abs } = revalidatePlanPath(u, { userId, mustExist: u.op !== 'delete' })
      if (u.op === 'add') fs.unlinkSync(abs)
      else fs.writeFileSync(abs, u.oldContent, 'utf8')
    } catch { /* best-effort rollback */ }
  }
}

function recordWrittenPatchDestination(written, plan, change, source, destination) {
  if (destination || plan.op === 'delete' || (plan.op === 'update' && plan.oldContent === plan.newContent)) {
    written.delete(resolvedPathKey(source))
  }
  const output = destination || (plan.op === 'add' || (plan.op === 'update' && plan.oldContent !== plan.newContent) ? source : null)
  if (output) written.set(resolvedPathKey(output), { path: output, displayPath: change.movedTo || change.path, sha256: change.sha256 })
}

function commitPatchPlans(plans, { userId, changedPaths, changes }) {
  const undoStack = []
  const changedAbsolutePaths = new Set()
  const written = new Map()
  const removed = new Map()
  try {
    for (const [index, p] of plans.entries()) {
      const resolved = revalidatePlanPath(p, { userId })
      const abs = resolved.fullPath
      let movedTo
      if (p.op === 'add') {
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, p.newContent, 'utf8')
        undoStack.push({ op: 'add', rawPath: p.rawPath, abs })
      } else if (p.op === 'delete') {
        fs.unlinkSync(abs)
        undoStack.push({ op: 'delete', rawPath: p.rawPath, abs, oldContent: p.oldContent })
      } else if (p.op === 'update') {
        if (p.moveDest && !sameExactPath(p.moveDest.abs, abs)) {
          movedTo = revalidatePlanPath({ op: 'add', rawPath: p.moveDest.rawPath, abs: p.moveDest.abs }, { userId, mustExist: false })
          const destAbs = movedTo.fullPath
          const caseOnlyRename = sameResolvedPath(destAbs, abs) && !sameExactPath(destAbs, abs)
          fs.mkdirSync(path.dirname(destAbs), { recursive: true })
          if (caseOnlyRename) {
            const tempAbs = `${destAbs}.gugo-rename-${randomUUID().slice(0, 8)}`
            fs.renameSync(abs, tempAbs)
            fs.renameSync(tempAbs, destAbs)
            fs.writeFileSync(destAbs, p.newContent, 'utf8')
          } else {
            fs.writeFileSync(destAbs, p.newContent, 'utf8')
            fs.unlinkSync(abs)
          }
          undoStack.push({ op: 'move', rawPath: p.rawPath, abs, destRawPath: p.moveDest.rawPath, destAbs, oldContent: p.oldContent })
        } else {
          fs.writeFileSync(abs, p.newContent, 'utf8')
          undoStack.push({ op: 'update', rawPath: p.rawPath, abs, oldContent: p.oldContent })
        }
      }
      if (movedTo || p.op !== 'update' || p.oldContent !== p.newContent) {
        changedAbsolutePaths.add(resolved.canonicalPath ?? abs)
      }
      if (movedTo) changedAbsolutePaths.add(movedTo.canonicalPath ?? movedTo.fullPath)
      const source = resolved.canonicalPath ?? abs
      const destination = movedTo ? movedTo.canonicalPath ?? movedTo.fullPath : null
      if (p.op === 'delete' || (destination && !sameResolvedPath(source, destination))) removed.set(resolvedPathKey(source), source)
      if (destination || p.op === 'add' || p.op === 'update') removed.delete(resolvedPathKey(destination || source))
      recordWrittenPatchDestination(written, p, changes[index], source, destination)
    }
    const diagnostics = plans.flatMap((p) => {
      if (p.newContent == null) return []
      const targetPath = p.moveDest?.path || p.path
      return collectPostWriteDiagnostics(p.moveDest?.abs || p.abs, p.newContent)
        .map((entry) => ({ path: targetPath, ...entry }))
    })
    const writtenFileDigests = [...written.values()]
    return {
      ok: true, dry_run: false, total: plans.length, changedPaths, changes,
      changedAbsolutePaths: [...changedAbsolutePaths],
      writtenAbsolutePaths: writtenFileDigests.map(output => output.path),
      writtenFileDigests, removedAbsolutePaths: [...removed.values()],
      patchPathCounts: { written: written.size, removed: removed.size },
      ...(diagnostics.length ? { diagnostics } : {}),
    }
  } catch (err) {
    rollbackPatchUndoStack(undoStack, { userId })
    const wrapped = new Error(`apply_patch 失败,已回滚: ${err.message}`, { cause: err })
    const denied = ['EACCES', 'EPERM', 'EROFS'].includes(err?.code)
    wrapped.code = denied ? 'FILESYSTEM_WRITE_DENIED' : (err?.code || 'APPLY_PATCH_WRITE_FAILED')
    wrapped.statusCode = denied ? 403 : (err?.statusCode || 500)
    wrapped.retryable = denied ? false : err?.retryable
    wrapped.path = err?.path
    if (denied) wrapped.hint = '宿主文件系统拒绝了写入；不要改试同一根目录下的其他子目录，请先修复该目录的读写授权或 Windows ACL。'
    throw wrapped
  }
}

/* ─── 主入口 ─── */

export async function applyPatchTool({ patch, dry_run = false, userId = null } = {}) {
  if (typeof patch !== 'string' || !patch.trim()) throw badReq('patch 必填')
  // ★ M3.5:限流(dry_run 不计入调用额度)
  if (!dry_run && userId && !patchLimiter.tryConsume(userId, 'apply_patch')) {
    throw badReq('apply_patch 限流:超过 60 次/分钟', 429)
  }

  const ops = parsePatch(patch)

  // 阶段 1:规划 — 算每个 op 的新内容,任何错误都抛
  const plans = []
  for (const op of ops) {
    if (op.kind === 'add') {
      const resolved = resolveInWorkspace(op.path, { userId })
      const abs = resolved.fullPath
      if (fs.existsSync(abs)) throw badReq(`Add File ${op.path}: 已存在,不能 add`, 409)
      plans.push({
        op: 'add',
        rawPath: op.path,
        path: resolved.displayPath,
        abs,
        oldContent: null,
        newContent: op.content,
        additions: op.content ? op.content.split('\n').length - (op.content.endsWith('\n') ? 1 : 0) : 0,
        deletions: 0,
      })
    } else if (op.kind === 'delete') {
      const resolved = resolveInWorkspace(op.path, { mustExist: true, userId })
      const abs = resolved.fullPath
      const stat = fs.statSync(abs)
      if (!stat.isFile()) throw badReq(`Delete File ${op.path}: 不是文件`)
      const oldContent = fs.readFileSync(abs, 'utf8')
      plans.push({
        op: 'delete',
        rawPath: op.path,
        path: resolved.displayPath,
        abs,
        oldContent,
        newContent: null,
        additions: 0,
        deletions: oldContent ? oldContent.split('\n').length - (oldContent.endsWith('\n') ? 1 : 0) : 0,
      })
    } else if (op.kind === 'update') {
      const resolved = resolveInWorkspace(op.path, { mustExist: true, userId })
      const abs = resolved.fullPath
      const stat = fs.statSync(abs)
      if (!stat.isFile()) throw badReq(`Update File ${op.path}: 不是文件`)
      if (stat.size > MAX_FILE_BYTES) throw badReq(`Update File ${op.path}: 超过 ${MAX_FILE_BYTES} 字节`, 413)
      const oldContent = fs.readFileSync(abs, 'utf8')
      const newContent = op.hunks.length ? applyHunks(oldContent, op.hunks, op.path) : oldContent
      const additions = op.hunks.reduce((s, h) => s + h.additions, 0)
      const deletions = op.hunks.reduce((s, h) => s + h.deletions, 0)
      let moveDest = null
      if (op.moveTo) {
        const dest = resolveInWorkspace(op.moveTo, { userId })
        if (!sameResolvedPath(dest.fullPath, abs) && fs.existsSync(dest.fullPath)) {
          throw badReq(`Move to ${op.moveTo}: 目标文件已存在`, 409)
        }
        moveDest = { rawPath: op.moveTo, path: dest.displayPath, abs: dest.fullPath }
      }
      plans.push({
        op: 'update', rawPath: op.path, path: resolved.displayPath, abs,
        ...(moveDest ? { moveDest } : {}),
        oldContent, newContent, additions, deletions,
      })
    }
  }

  // 阶段 2:执行(或 dry-run)
  const changes = plans.map((p) => {
    const targetBuf = p.newContent != null ? Buffer.from(p.newContent, 'utf8') : null
    return {
      op: p.op,
      path: p.path,
      ...(p.moveDest ? { movedTo: p.moveDest.path } : {}),
      additions: p.additions,
      deletions: p.deletions,
      ...(targetBuf ? {
        bytes: targetBuf.byteLength,
        sha256: createHash('sha256').update(targetBuf).digest('hex'),
      } : {}),
      preview: makePreview(p),
    }
  })
  const changedPaths = [...new Set(plans.flatMap((p) => (
    p.moveDest ? [p.path, p.moveDest.path] : [p.path]
  )))]

  if (dry_run) {
    return { ok: true, dry_run: true, total: plans.length, changedPaths, changes }
  }

  return commitPatchPlans(plans, { userId, changedPaths, changes })
}

function makePreview(plan) {
  if (plan.op === 'add') {
    return clipLines(plan.newContent || '', PREVIEW_LINES, '(新文件)')
  }
  if (plan.op === 'delete') {
    return clipLines(plan.oldContent || '', PREVIEW_LINES, '(将删除)')
  }
  // update: 输出 +A -B 简要 diff,不输出整个文件
  return shortDiff(plan.oldContent || '', plan.newContent || '', PREVIEW_LINES)
}

function clipLines(text, n, label) {
  const lines = text.split('\n')
  if (lines.length <= n) return `${label}\n${text}`
  return `${label}\n${lines.slice(0, n).join('\n')}\n... (${lines.length - n} more lines)`
}

function shortDiff(oldText, newText, maxLines) {
  const o = oldText.split('\n')
  const n = newText.split('\n')
  // 朴素 LCS-free:行级 myers 太重,这里用 同前缀/同后缀 → 中间整块替换 的近似
  let pre = 0
  while (pre < o.length && pre < n.length && o[pre] === n[pre]) pre++
  let suf = 0
  while (suf < o.length - pre && suf < n.length - pre && o[o.length - 1 - suf] === n[n.length - 1 - suf]) suf++
  const removed = o.slice(pre, o.length - suf)
  const added = n.slice(pre, n.length - suf)
  const ctxBefore = o.slice(Math.max(0, pre - 2), pre)
  const ctxAfter = o.slice(o.length - suf, Math.min(o.length, o.length - suf + 2))
  const out = []
  out.push(`@@ around line ${pre + 1} @@`)
  for (const c of ctxBefore) out.push(' ' + c)
  for (const r of removed) out.push('-' + r)
  for (const a of added) out.push('+' + a)
  for (const c of ctxAfter) out.push(' ' + c)
  if (out.length > maxLines) {
    return out.slice(0, maxLines).join('\n') + `\n... (${out.length - maxLines} more)`
  }
  return out.join('\n')
}

/* ─── tool spec + dispatcher ─── */

export const APPLY_PATCH_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Atomic multi-file patch (Add/Update/Delete File; auto-rollback on error). Format:\n*** Begin Patch\n*** Update File: path/file.js\n@@\n ctx\n-old\n+new\n*** End Patch',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'Codex patch text.' },
          dry_run: { type: 'boolean', description: 'Preview diff without writing (default false).' },
        },
        required: ['patch'],
      },
    },
  },
]

export async function dispatchApplyPatchTool(name, args, { userId = null } = {}) {
  if (name !== 'apply_patch') throw new Error(`unknown apply_patch tool: ${name}`)
  return applyPatchTool({ ...(args || {}), userId })
}
