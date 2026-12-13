import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeLimiter } from '../utils/rateLimiter.js'
import { checkWorkspaceSize } from '../utils/workspaceSize.js'
import { codeMatchOffset } from '../utils/jsAstEdit.js'
import { collectPostWriteDiagnostics } from '../utils/postWriteDiagnostics.js'
import {
  extractManagedAttachmentContent,
  extractOfficeBufferContent,
  extractPdfBufferContent,
} from '../services/managedAttachmentContent.js'
import { validateGeneratedArtifactFile } from '../services/generatedArtifactFormatValidation.js'
import {
  MAX_FILE_BYTES,
  assertToolPermitted,
  badReq,
  effectivePermissionToolName,
  getWorkspaceRoot,
  mapWriteError,
  resolveForFileTool,
} from './fsShellSupport.js'
import { applySingleEditOperation } from './fsEditHelpers.js'
import { contentLineCount, lineChangeStats } from './fsTextChangeStats.js'
import { openExistingEditFile, writeExistingEditFile } from './existingFileEditScope.js'
import { currentExistingFileEditBinding, existingEditDenied, existingFileEditPolicyActive } from '../core/existingFileEditPolicy.js'

const LARGE_FILE_SLICE_MAX_CHARS = 512 * 1024

function readLargeTextFileSlice(full, { offset, limit }) {
  const fd = fs.openSync(full, 'r')
  try {
    const probe = Buffer.alloc(8192)
    const probeBytes = fs.readSync(fd, probe, 0, probe.length, 0)
    if (probe.subarray(0, probeBytes).includes(0)) {
      const err = badReq('大文件为二进制格式，无法按 UTF-8 文本分片读取。', 415)
      err.code = 'BINARY_FILE_UNSUPPORTED'
      throw err
    }
  } finally {
    fs.closeSync(fd)
  }
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(full, { encoding: 'utf8', highWaterMark: 64 * 1024 })
    const targetEnd = offset + limit
    const collected = []
    let lineIndex = 0
    let carry = ''
    let chars = 0
    let hasMore = false
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ lines: collected, hasMore })
    }
    stream.on('data', (chunk) => {
      if (settled) return
      const parts = (carry + chunk).split('\n')
      carry = parts.pop() ?? ''
      for (const line of parts) {
        if (lineIndex >= targetEnd) {
          hasMore = true
          stream.destroy()
          finish()
          return
        }
        if (lineIndex >= offset) {
          if (chars + line.length + 1 > LARGE_FILE_SLICE_MAX_CHARS && collected.length > 0) {
            hasMore = true
            stream.destroy()
            finish()
            return
          }
          collected.push(line)
          chars += line.length + 1
        }
        lineIndex += 1
      }
    })
    stream.on('end', () => {
      if (settled) return
      if (carry) {
        if (lineIndex >= targetEnd) {
          hasMore = true
        } else if (lineIndex >= offset) {
          collected.push(carry)
        }
      }
      finish()
    })
    stream.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

function scopedCanonicalReadPath(full, onResolvedReadTarget) {
  if (!onResolvedReadTarget) return null
  // Match the native spelling used by the physical edit binding. Windows'
  // ordinary realpath can preserve the caller's spelling in a folded directory.
  let canonical = null
  try { canonical = fs.realpathSync.native(full) } catch { /* no verified identity */ }
  onResolvedReadTarget(canonical)
  return canonical
}

export async function readFileTool({ path: rawPath, offset = 0, limit = 0, userId = null }, { onResolvedReadTarget = null } = {}) {
  const resolved = resolveForFileTool(rawPath, { userId })
  const full = resolved.fullPath
  const scopedCanonical = scopedCanonicalReadPath(full, onResolvedReadTarget)
  const stat = fs.statSync(full)
  if (stat.isDirectory()) throw badReq('路径是目录,不是文件', 400)
  if (resolved.source === 'attachment') {
    const extracted = await extractManagedAttachmentContent({ userId, id: resolved.attachmentId })
    const all = extracted.text
    const lines = all.split('\n')
    const o = Math.max(0, Math.floor(Number(offset) || 0))
    const l = Math.max(0, Math.floor(Number(limit) || 0))
    const slice = l > 0 ? lines.slice(o, o + l) : lines.slice(o)
    return {
      ok: true,
      path: resolved.displayPath,
      scope: resolved.source,
      size: stat.size,
      mimeType: resolved.attachment.mimeType,
      sha256: resolved.attachment.sha256,
      extractionStatus: extracted.extractionStatus,
      requiresVision: extracted.requiresVision,
      truncated: extracted.truncated,
      totalLines: lines.length,
      offset: o,
      returnedLines: slice.length,
      content: slice.join('\n'),
    }
  }
  const o = Math.max(0, Math.floor(Number(offset) || 0))
  const l = Math.max(0, Math.floor(Number(limit) || 0))
  if (stat.size > MAX_FILE_BYTES) {
    const extension = path.extname(full).toLowerCase()
    const isBinaryDocument = ['.pdf', '.docx', '.pptx', '.xlsx'].includes(extension)
    if (l > 0 && !isBinaryDocument) {
      const sliced = await readLargeTextFileSlice(full, { offset: o, limit: l })
      return {
        ok: true,
        path: resolved.displayPath,
        scope: resolved.source,
        size: stat.size,
        offset: o,
        returnedLines: sliced.lines.length,
        largeFileSlice: true,
        ...(sliced.hasMore ? { hasMore: true, nextOffset: o + sliced.lines.length } : {}),
        content: sliced.lines.join('\n'),
      }
    }
    const err = badReq(
      `文件过大(${stat.size} 字节,上限 ${MAX_FILE_BYTES})。请指定 offset 和 limit 参数分片读取大文件（例如 offset=0, limit=200）。`,
      413,
    )
    err.hint = 'Pass explicit offset and limit parameters to read a line window of this large file.'
    throw err
  }
  const buffer = fs.readFileSync(full)
  const extension = path.extname(full).toLowerCase()
  const isPdf = extension === '.pdf'
    || buffer.subarray(0, 5).toString('ascii') === '%PDF-'
  const isOffice = ['.docx', '.pptx', '.xlsx'].includes(extension)
  if (!isPdf && !isOffice && buffer.subarray(0, 8192).includes(0)) {
    const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif'].includes(extension)
    if (isImage) {
      const mimeExt = extension === '.jpg' ? 'jpeg' : extension === '.ico' ? 'x-icon' : extension.slice(1)
      return {
        ok: true, path: resolved.displayPath, scope: resolved.source, size: stat.size,
        sha256: createHash('sha256').update(buffer).digest('hex'),
        mimeType: `image/${mimeExt}`, binary: true, requiresVision: true,
        totalLines: 1, offset: 0, returnedLines: 1,
        content: `[图片文件 (${extension.slice(1).toUpperCase()}, ${stat.size} 字节)；如需像素尺寸请使用 image_info。]`,
      }
    }
    const isArchive = ['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar'].includes(extension)
    const isMedia = ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.mp3', '.wav', '.m4a', '.flac', '.ogg'].includes(extension)
    const suggestedTool = isArchive ? 'archive_list' : isMedia ? 'media_probe' : 'file_hash_manifest'
    const err = badReq(
      `检测到二进制文件 (${extension || 'binary'}, ${stat.size} 字节)，无法按 UTF-8 文本读取。请改用 ${suggestedTool} 等专用工具检查该文件。`,
      415,
    )
    err.code = 'BINARY_FILE_UNSUPPORTED'
    err.hint = `Use ${suggestedTool} instead of read_file for binary files.`
    throw err
  }
  const extracted = isPdf
    ? extractPdfBufferContent(buffer)
    : isOffice
      ? await extractOfficeBufferContent({ buffer, filename: path.basename(full) })
      : null
  let formatValidated = null
  let formatValidationCode = null
  let formatValidationMessage = null
  let formatValidationPolicyBlocked = false
  if (isOffice) {
    try {
      await validateGeneratedArtifactFile({
        filePath: full,
        filename: path.basename(full),
        artifactType: extension.slice(1),
      })
      formatValidated = true
    } catch (error) {
      formatValidated = false
      formatValidationCode = String(error?.code || 'ARTIFACT_FORMAT_INVALID').slice(0, 120)
      // A bare code says an artifact failed and nothing about why. Carry the
      // reason and whether the refusal is policy rather than bytes: a reader of
      // this result — the model, most of all — cannot otherwise tell a package
      // worth regenerating from one that no regeneration can make valid.
      formatValidationMessage = String(error?.message || '').slice(0, 400)
      formatValidationPolicyBlocked = error?.policyBlocked === true
    }
  }
  const all = isPdf
    ? extracted.text || '[PDF 文件未提取到可读文本；文件可能是扫描件或使用了压缩/自定义字体。]'
    : isOffice
      ? extracted.text || '[Office 文件未提取到可读文本，或文件结构无效。]'
      : buffer.toString('utf8')
  const lines = all.split('\n')
  const slice = l > 0 ? lines.slice(o, o + l) : lines.slice(o)
  return {
    ok: true,
    path: resolved.displayPath,
    absolutePath: scopedCanonical ?? resolved.canonicalPath ?? full,
    scope: resolved.source,
    size: stat.size,
    // The bytes on disk, so a read-back can be matched to the write it checks.
    sha256: createHash('sha256').update(buffer).digest('hex'),
    ...((isPdf || isOffice) ? {
      mimeType: extracted.mimeType,
      extractionStatus: extracted.extractionStatus,
      requiresVision: extracted.requiresVision,
      truncated: extracted.truncated === true,
    } : {}),
    ...(isOffice ? {
      formatValidated,
      ...(formatValidationCode ? {
        formatValidationCode,
        ...(formatValidationMessage ? { formatValidationMessage } : {}),
        ...(formatValidationPolicyBlocked ? { formatValidationPolicyBlocked: true } : {}),
      } : {}),
    } : {}),
    totalLines: lines.length,
    offset: o,
    returnedLines: slice.length,
    ...(o + slice.length < lines.length ? { hasMore: true, nextOffset: o + slice.length } : {}),
    content: slice.join('\n'),
  }
}

export async function listDirectoryTool({ path: rawPath, limit = 200, userId = null }) {
  const resolved = resolveForFileTool(rawPath, { userId })
  const full = resolved.fullPath
  const stat = fs.statSync(full)
  if (!stat.isDirectory()) throw badReq('路径不是文件夹', 400)
  const maxEntries = Math.min(Math.max(Number(limit) || 200, 1), 500)
  const allEntries = fs.readdirSync(full, { withFileTypes: true })
    .map((entry) => {
      const entryPath = path.join(full, entry.name)
      let entryStat = null
      try { entryStat = fs.statSync(entryPath) } catch { /* inaccessible entry */ }
      return {
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other',
        size: entryStat?.isFile() ? entryStat.size : null,
        modifiedAt: entryStat?.mtimeMs ? Math.round(entryStat.mtimeMs) : null,
      }
    })
    .sort((a, b) => {
      if (a.type === b.type) return a.name.localeCompare(b.name)
      if (a.type === 'directory') return -1
      if (b.type === 'directory') return 1
      return a.name.localeCompare(b.name)
    })
  return {
    ok: true,
    path: resolved.displayPath,
    scope: resolved.source,
    total: allEntries.length,
    truncated: allEntries.length > maxEntries,
    entries: allEntries.slice(0, maxEntries),
  }
}

function assertExpectedFileSha256({ expectedSha256, observedSha256, fileExists, displayPath }) {
  // An omitted lock is optional; a supplied malformed lock must never become an unlocked write.
  if (expectedSha256 === undefined) return
  const normalized = typeof expectedSha256 === 'string' ? expectedSha256.trim().toLowerCase() : ''
  if (!/^[0-9a-f]{64}$/u.test(normalized)) {
    const err = badReq('expected_sha256 必须是 64 位十六进制字符串', 400)
    err.code = 'FS_CHECKSUM_INVALID'
    err.hint = 'Use the exact sha256 from read_file for this path. If unavailable, read the file again before editing. Do not remove the intended version lock.'
    throw err
  }
  if (!fileExists || observedSha256 !== normalized) {
    const err = badReq(
      `文件 ${displayPath} 自上次读取后已变化或不存在（expected_sha256 不匹配），请先重新 read_file 再修改。`,
      409,
    )
    err.code = 'FS_STALE_VERSION'
    err.expectedSha256 = normalized
    err.observedSha256 = observedSha256 || null
    err.hint = 'Call read_file on the target path to inspect the latest content and sha256 before retrying.'
    throw err
  }
}

export async function writeFileTool(
  { path: rawPath, content, expected_sha256, expectedSha256: expectedSha256Camel, userId = null },
  {
    permissionToolName = 'write_file',
    idempotentResume = false,
    sideEffectRecoveryPlan = null,
  } = {},
) {
  assertToolPermitted(userId, effectivePermissionToolName(permissionToolName, 'write_file'))
  if (typeof content !== 'string') throw badReq('content 必须是字符串')
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_FILE_BYTES) {
    throw badReq(`内容过大(${bytes} 字节,上限 ${MAX_FILE_BYTES})`, 413)
  }
  const resolved = resolveForFileTool(rawPath, { userId, write: true, allowMissing: true })
  const full = resolved.fullPath
  const expectedSha256 = createHash('sha256').update(content, 'utf8').digest('hex')
  let previousContent = null
  let previousContentKnown = false
  let observedBefore = { known: false }
  try {
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const previousBytes = fs.readFileSync(full)
      previousContent = previousBytes.toString('utf8')
      observedBefore = {
        known: true,
        exists: true,
        type: 'file',
        bytes: previousBytes.byteLength,
        sha256: createHash('sha256').update(previousBytes).digest('hex'),
      }
    } else if (fs.existsSync(full)) {
      const stat = fs.statSync(full)
      observedBefore = {
        known: true,
        exists: true,
        type: stat.isDirectory() ? 'directory' : 'other',
      }
    } else {
      observedBefore = { known: true, exists: false }
    }
    previousContentKnown = true
  } catch {
    // Progress metadata must not turn a permitted write into a failure.
  }
  if (idempotentResume !== true) {
    assertExpectedFileSha256({
      expectedSha256: expected_sha256 === undefined ? expectedSha256Camel : expected_sha256,
      observedSha256: observedBefore?.type === 'file' ? observedBefore.sha256 : null,
      fileExists: observedBefore?.exists === true && observedBefore?.type === 'file',
      displayPath: resolved.displayPath,
    })
  }
  const changed = !previousContentKnown || previousContent !== content
  const changes = previousContentKnown ? [{
    path: resolved.displayPath,
    ...(previousContent == null
      ? { additions: contentLineCount(content), deletions: 0 }
      : lineChangeStats(previousContent, content)),
  }] : []
  const diagnostics = collectPostWriteDiagnostics(full, content)
  const outcome = {
    ok: true,
    path: resolved.displayPath,
    scope: resolved.source,
    bytes,
    sha256: expectedSha256,
    changed,
    changedPaths: changed ? [resolved.displayPath] : [],
    changedAbsolutePaths: changed ? [resolved.canonicalPath ?? full] : [],
    changes,
    ...(diagnostics.length ? { diagnostics } : {}),
  }
  const unknownRecoveryResult = (observed = observedBefore) => ({
    ok: false,
    code: 'WRITE_FILE_OUTCOME_UNKNOWN',
    error: 'The service restarted after write_file crossed its mutation boundary, but the current target cannot prove the persisted write outcome. It was not written again.',
    retryable: false,
    requiresUserVerification: true,
    path: resolved.displayPath,
    scope: resolved.source,
    expectedSha256,
    ...(observed?.known && observed?.exists && observed?.type === 'file' && observed?.sha256
      ? { observedSha256: observed.sha256 }
      : {}),
  })
  if (idempotentResume === true) {
    if (!sideEffectRecoveryPlan || typeof sideEffectRecoveryPlan.read !== 'function') {
      return unknownRecoveryResult()
    }
    const plan = await sideEffectRecoveryPlan.read()
    const plannedPath = String(plan?.target?.fullPath || '')
    const sameTarget = process.platform === 'win32'
      ? path.normalize(plannedPath).toLowerCase() === path.normalize(full).toLowerCase()
      : path.normalize(plannedPath) === path.normalize(full)
    const validPlan = plan?.version === 1
      && plan?.kind === 'local-file-write'
      && sameTarget
      && plan?.after?.exists === true
      && plan?.after?.type === 'file'
      && Number(plan?.after?.bytes) === bytes
      && plan?.after?.sha256 === expectedSha256
      && plan?.outcome
      && typeof plan.outcome === 'object'
      && plan.outcome.sha256 === expectedSha256
    if (validPlan
      && observedBefore.known === true
      && observedBefore.exists === true
      && observedBefore.type === 'file'
      && observedBefore.bytes === bytes
      && observedBefore.sha256 === expectedSha256) {
      return { ...plan.outcome, idempotencyRecovered: true }
    }
    return unknownRecoveryResult()
  }
  if (sideEffectRecoveryPlan && typeof sideEffectRecoveryPlan.prepare === 'function') {
    await sideEffectRecoveryPlan.prepare({
      version: 1,
      kind: 'local-file-write',
      target: {
        fullPath: full,
        displayPath: resolved.displayPath,
        scope: resolved.source,
      },
      before: observedBefore,
      after: {
        exists: true,
        type: 'file',
        bytes,
        sha256: expectedSha256,
      },
      outcome,
    })
  }
  if (userId && !writeLimiter.tryConsume(userId, 'write')) {
    throw badReq('写文件限流:超过 120 次/分钟', 429)
  }
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  } catch (error) {
    throw mapWriteError(error, full)
  }
  if (resolved.source === 'workspace') {
    try { checkWorkspaceSize(getWorkspaceRoot()) } catch { /* 巡检失败不影响写入 */ }
  }
  return outcome
}

export async function editFileTool({
  path: rawPath,
  old_string,
  new_string,
  replace_all = false,
  edits,
  expected_sha256,
  expectedSha256: expectedSha256Camel,
  userId = null,
}, {
  permissionToolName = 'edit_file',
} = {}) {
  assertToolPermitted(userId, effectivePermissionToolName(permissionToolName, 'edit_file'))
  if (userId && !writeLimiter.tryConsume(userId, 'write')) {
    throw badReq('编辑限流:超过 120 次/分钟', 429)
  }
  const editList = Array.isArray(edits) && edits.length > 0
    ? edits
    : [{ old_string, new_string, replace_all }]
  for (const item of editList) {
    if (!item || typeof item !== 'object') throw badReq('edits 中的每一项必须为对象')
    if (typeof item.old_string !== 'string' || item.old_string.length === 0) {
      throw badReq('old_string 必填且不能为空')
    }
    if (typeof item.new_string !== 'string') throw badReq('new_string 必填')
    if (item.old_string === item.new_string) throw badReq('old_string 与 new_string 相同,没有改动')
  }
  const binding = currentExistingFileEditBinding()
  const target = binding?.lookup(rawPath)
  if (existingFileEditPolicyActive() && !target) return existingEditDenied()
  const resolved = resolveForFileTool(target?.full ?? rawPath, { userId, write: true })
  const opened = target ? openExistingEditFile(binding, rawPath, resolved.fullPath) : null
  if (target && !opened) return existingEditDenied()
  let result, failure, closeFailure
  try {
    result = finishFileEdit({ resolved, opened, editList, expectedSha256: expected_sha256 === undefined ? expectedSha256Camel : expected_sha256 })
  } catch (error) { failure = error }
  if (opened) {
    try { fs.closeSync(opened.fd) } catch (error) { closeFailure = boundEditWriteError(error, resolved.fullPath) }
  }
  if (failure) throw failure
  if (closeFailure) throw closeFailure
  return result
}

function boundEditWriteError(error, full) {
  return Object.assign(mapWriteError(error, full), { boundEditWriteOutcomeUnknown: true })
}

function finishFileEdit({ resolved, opened, editList, expectedSha256 }) {
  const full = resolved.fullPath
  const stat = opened ? fs.fstatSync(opened.fd) : fs.statSync(full)
  if (stat.size > MAX_FILE_BYTES) {
    throw badReq(`文件过大(${stat.size} 字节,上限 ${MAX_FILE_BYTES})`, 413)
  }
  const origBytes = fs.readFileSync(opened?.fd ?? full)
  const currentSha256 = createHash('sha256').update(origBytes).digest('hex')
  assertExpectedFileSha256({
    expectedSha256,
    observedSha256: currentSha256,
    fileExists: true,
    displayPath: resolved.displayPath,
  })
  const orig = origBytes.toString('utf8')
  let next = orig
  let replacedCount = 0
  let matchStrategy = 'exact'
  for (const item of editList) {
    const applied = applySingleEditOperation(full, next, {
      old_string: item.old_string,
      new_string: item.new_string,
      replace_all: Boolean(item.replace_all),
      codeMatchOffset,
      badReq,
    })
    next = applied.next
    replacedCount += applied.replacedCount
    if (applied.matchStrategy !== 'exact') matchStrategy = applied.matchStrategy
  }
  const nextBytes = Buffer.from(next, 'utf8')
  if (opened && !opened.stillBound()) return existingEditDenied()
  try {
    if (opened) writeExistingEditFile(opened.fd, nextBytes)
    else fs.writeFileSync(full, next, 'utf8')
  } catch (error) {
    throw opened ? boundEditWriteError(error, full) : mapWriteError(error, full)
  }
  const diagnostics = collectPostWriteDiagnostics(full, next)
  return {
    ok: true,
    path: resolved.displayPath,
    scope: resolved.source,
    replacedCount,
    ...(matchStrategy !== 'exact' ? { matchStrategy } : {}),
    bytes: nextBytes.byteLength,
    sha256: createHash('sha256').update(nextBytes).digest('hex'),
    deltaBytes: Buffer.byteLength(next, 'utf8') - Buffer.byteLength(orig, 'utf8'),
    changedAbsolutePaths: origBytes.equals(nextBytes) ? [] : [full],
    changes: [{ path: resolved.displayPath, ...lineChangeStats(orig, next) }],
    ...(diagnostics.length ? { diagnostics } : {}),
  }
}
