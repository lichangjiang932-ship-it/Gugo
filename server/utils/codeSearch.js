/**
 * codeSearch 工具集 - 基于 ripgrep 的代码搜索/符号定位/导入分析。
 *
 * 设计权衡:
 *   - 用 rg --json 拿结构化结果,不要 grep -n 那种文本拼接
 *   - symbol 定位分两段:JS 族(.js/.mjs/.cjs)的候选用 acorn 真解析确认(javaScriptSymbols),
 *     因为正则既会把字符串/注释里的伪定义当成定义,也描述不了类方法与对象方法;
 *     其余语言(含 .ts/.jsx —— 解析器不支持其扩展语法)仍用启发式多语言正则,待 tree-sitter
 *   - 全部只读,沙箱在 WORKSPACE_ROOT 内,沿用 fsShellTools 的路径解析
 *   - 不读 .git / node_modules / dist / .next 等,默认走 .gitignore
 *
 * 工具(全部只读):
 *   - grep_code   : 全文搜索, 比 grep 强一个量级
 *   - find_symbol : 找函数/类/常量定义位置
 *   - list_imports: 提取文件首部 import/require
 */

import { execFile } from 'node:child_process'
import { readIndexedWindow } from '../adapters/indexedTextWindow.js'
import { createScanFlights } from './scanFlights.js'
import fs from 'node:fs'
import path from 'node:path'
import { rgPath } from '@vscode/ripgrep'
import { sanitizeChildEnv } from './sensitiveEnv.js'
import { resolveAuthorizedLocalPath } from '../services/localFileAccessService.js'
import { assertWorkspaceCapability } from '../services/workspaceTrustService.js'
export { CODE_SEARCH_TOOL_SPECS } from './codeSearchToolSpecs.js'
import { EXCLUDED_DIRS, walkFiles, matchesGlob, matchesFileType, buildSearchRegex } from './fileMatching.js'
import { refineSymbolMatches } from './jsSymbolIndex.js'
import { traceSymbolImpact } from './symbolImpact.js'
import { buildSymbolRegex } from './symbolSearchPatterns.js'
import { DEFAULT_CONTEXT, parseRgJson } from './codeSearchRgJson.js'

export function resolveRipgrepExecutablePath(candidate) {
  const marker = `${path.sep}app.asar${path.sep}`
  return String(candidate || '').replace(marker, `${path.sep}app.asar.unpacked${path.sep}`)
}

const RG_BIN = process.env.RG_BIN || resolveRipgrepExecutablePath(rgPath)
const RG_TIMEOUT_MS = 15_000
const RG_MAX_OUTPUT = 4 * 1024 * 1024 // 4MB 结构化输出上限
const DEFAULT_MAX_RESULTS = 50
const HARD_MAX_RESULTS = 500
const GREP_MATCHES_PER_FILE = 20

function getWorkspaceRoot() {
  const raw = process.env.WORKSPACE_ROOT?.trim()
  return raw ? path.resolve(raw) : process.cwd()
}

function badReq(msg, status = 400) {
  const err = new Error(msg)
  err.statusCode = status
  return err
}

/**
 * 把任意 path 解析到可访问范围内的绝对路径,防 traversal/symlink 逃逸。
 *
 * ★ 以前这里硬锁在 WORKSPACE_ROOT,导致 grep_code / find_symbol / list_imports
 * 永远看不到用户在「本地文件」里授权的目录 —— 用户授权了 D:\x,
 * list_directory / read_file 能读,这三个却一律 403,模型只好放弃并让用户贴代码。
 * 现在优先走和 fs 工具同一套授权解析(workspace + 用户授权的路径),
 * 拿不到 userId(内部调用)时退回原来的 workspace 限制。
 */
function resolveInWorkspace(rawPath, { userId = null } = {}) {
  if (userId) {
    // 与 read_file / list_directory 完全同一条授权路径,避免两套口径打架
    const resolved = resolveAuthorizedLocalPath({ userId, rawPath: rawPath || '.', write: false })
    if (resolved.source === 'workspace') {
      assertWorkspaceCapability({
        userId,
        rootPath: resolved.rootPath || getWorkspaceRoot(),
        capability: 'fileSystem',
      })
    }
    return resolved.fullPath
  }
  const root = getWorkspaceRoot()
  if (!rawPath || rawPath === '.') return root
  const absRaw = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath)
  const resolved = fs.existsSync(absRaw) ? fs.realpathSync(absRaw) : path.resolve(absRaw)
  const rootReal = fs.realpathSync(root)
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
    throw badReq(`路径越界: ${rawPath}`, 403)
  }
  return resolved
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

function resolveSearchAnchor(target) {
  const root = getWorkspaceRoot()
  let rootReal = root
  try { rootReal = fs.realpathSync(root) } catch { /* use resolved root */ }
  if (isInsideRoot(rootReal, target)) {
    return { cwd: rootReal, rgTarget: path.relative(rootReal, target) || '.', displayRoot: rootReal, external: false }
  }
  let isDir = false
  try { isDir = fs.statSync(target).isDirectory() } catch { /* fallback to parent */ }
  const baseDir = isDir ? target : path.dirname(target)
  return { cwd: baseDir, rgTarget: isDir ? '.' : path.basename(target), displayRoot: baseDir, external: true }
}

function toRelative(absPath, displayRoot = null) {
  if (displayRoot) {
    const rel = path.relative(displayRoot, absPath)
    if (rel === '') return '.'
    if (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)) return rel
    return absPath
  }
  const root = getWorkspaceRoot()
  try {
    const rootReal = fs.realpathSync(root)
    return isInsideRoot(rootReal, absPath) ? (path.relative(rootReal, absPath) || '.') : absPath
  } catch {
    return absPath
  }
}

/* ─── rg 调用核心 ─── */

function runRg(args, { cwd = getWorkspaceRoot(), signal } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
      RG_BIN,
      args,
      {
        cwd,
        signal,
        timeout: RG_TIMEOUT_MS,
        maxBuffer: RG_MAX_OUTPUT,
        windowsHide: true,
        env: sanitizeChildEnv(),
      },
      (err, stdout, stderr) => {
        // rg 退出码: 0=有匹配, 1=无匹配, 2=错误
        const code = err?.code
        if (err && code !== 0 && code !== 1) {
          resolve({
            ok: false,
            code,
            error: err.killed ? `rg 超时(${RG_TIMEOUT_MS}ms)` : (stderr || err.message || 'rg 失败'),
            stdout: String(stdout || ''),
          })
          return
        }
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') })
      }
      )
    } catch (err) {
      resolve({
        ok: false,
        code: err?.code,
        error: err?.message || 'rg failed to start',
        stdout: '',
      })
    }
  })
}

const scanRg = createScanFlights(runRg)

function isRgUnavailable(result) {
  const msg = String(result?.error || '')
  return ['EPERM', 'EACCES', 'ENOENT'].includes(result?.code) ||
    /spawn\s+(EPERM|EACCES|ENOENT)|not recognized|not found/i.test(msg)
}

function searchFilesFallback({
  pattern,
  target,
  maxResults,
  context = DEFAULT_CONTEXT,
  fileType = null,
  glob = null,
  caseSensitive = false,
  word = false,
}) {
  const re = buildSearchRegex(pattern, { caseSensitive, word })
  const matches = []
  let truncated = false
  for (const file of walkFiles(target)) {
    const rel = toRelative(file)
    if (!matchesFileType(file, fileType) || !matchesGlob(rel, glob)) continue
    let stat
    try { stat = fs.statSync(file) } catch { truncated = true; continue }
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue
    let lines
    try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/) } catch { truncated = true; continue }
    let countInFile = 0
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      re.lastIndex = 0
      const match = re.exec(line)
      if (!match) continue
      countInFile += 1
      if (countInFile > GREP_MATCHES_PER_FILE) { truncated = true; break }
      const before = []
      for (let j = Math.max(0, i - context); j < i; j += 1) {
        before.push({ line: j + 1, text: lines[j] })
      }
      const after = []
      for (let j = i + 1; j < Math.min(lines.length, i + 1 + context); j += 1) {
        after.push({ line: j + 1, text: lines[j] })
      }
      matches.push({
        file: rel,
        line: i + 1,
        col: match.index + 1,
        text: line,
        submatches: [{ match: match[0], start: match.index, end: match.index + match[0].length }],
        context_before: before,
        context_after: after,
      })
      if (matches.length >= maxResults) return { matches, truncated: true }
    }
  }
  return { matches, truncated }
}

/* ─── 工具 1:grep_code ─── */

export async function grepCodeTool({
  pattern,
  path: rawPath = '.',
  glob = null,
  file_type = null,
  case_sensitive = false,
  word = false,
  max_results = DEFAULT_MAX_RESULTS,
  userId = null,
} = {}, { signal } = {}) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw badReq('pattern 必填')
  if (pattern.length > 1000) throw badReq('pattern 过长', 413)
  const target = resolveInWorkspace(rawPath, { userId })
  const limit = Math.min(Math.max(Number(max_results) || DEFAULT_MAX_RESULTS, 1), HARD_MAX_RESULTS)

  const args = [
    '--json',
    `--context=${DEFAULT_CONTEXT}`,
    `--max-count=${GREP_MATCHES_PER_FILE}`, // Limit one file's share of the result budget.
    '--max-filesize=2M',
    '--hidden',
    '--glob=!.git/**',
    '--glob=!node_modules/**',
    '--glob=!dist/**',
    '--glob=!.next/**',
    '--glob=!build/**',
    '--glob=!server-data/**',
  ]
  if (case_sensitive) args.push('--case-sensitive')
  else args.push('--smart-case')
  if (word) args.push('--word-regexp')
  if (file_type) {
    if (!/^[a-z0-9+-]+$/i.test(String(file_type))) throw badReq('file_type 仅允许字母数字')
    args.push(`--type=${file_type}`)
  }
  if (glob) {
    if (typeof glob !== 'string' || glob.length > 200) throw badReq('glob 非法')
    args.push(`--glob=${glob}`)
  }
  const anchor = resolveSearchAnchor(target)
  args.push('--', pattern, anchor.rgTarget)

  const result = await scanRg(args, { cwd: anchor.cwd, userId, signal })
  signal?.throwIfAborted()
  if (!result.ok) {
    if (isRgUnavailable(result)) {
      const { matches, truncated } = searchFilesFallback({
        pattern,
        target,
        maxResults: limit,
        context: DEFAULT_CONTEXT,
        fileType: file_type,
        glob,
        caseSensitive: case_sensitive,
        word,
      })
      return {
        ok: true,
        pattern,
        searched_path: anchor.external ? target : toRelative(target),
        total: matches.length,
        truncated,
        matches,
      }
    }
    return { ok: false, error: result.error, matches: [] }
  }
  const matches = parseRgJson(result.stdout, limit)
  return {
    ok: true,
    pattern,
    searched_path: anchor.external ? target : toRelative(target),
    total: matches.length,
    truncated: matches.length >= limit || reachedMatchFileLimit(matches, GREP_MATCHES_PER_FILE),
    matches,
  }
}

/* ─── 工具 2:find_symbol ─── */

/**
 * Confirm ripgrep's symbol candidates.
 *
 * The prefilter is deliberately *wider* than a definition pattern: it only asks
 * whether the name occurs at all, because a named declaration always contains
 * its own name. That is what lets the parse find declarations the patterns never
 * describe (class and object methods). Non-JavaScript files cannot be parsed, so
 * their candidate lines are filtered by the definition pattern exactly as before.
 */
function filesAtMatchLimit(candidates, maxPerFile) {
  const perFile = new Map()
  const capped = new Set()
  for (const { file } of candidates) {
    const count = (perFile.get(file) || 0) + 1
    perFile.set(file, count)
    if (count >= maxPerFile) capped.add(file)
  }
  return capped
}

function scanFileDefinitions(file, { root, definitionRegex, maxPerFile }) {
  const fullPath = path.isAbsolute(file) ? file : path.join(root, file)
  let text
  try {
    const stat = fs.statSync(fullPath)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return { matches: [], truncated: true }
    text = fs.readFileSync(fullPath, 'utf8')
  } catch {
    return { matches: [], truncated: true }
  }
  const lines = text.split(/\r?\n/u)
  const matches = []
  let truncated = false
  for (let i = 0; i < lines.length; i += 1) {
    if (!definitionRegex.test(lines[i])) continue
    if (matches.length >= maxPerFile) { truncated = true; break }
    matches.push({
      file,
      line: i + 1,
      col: 1,
      text: lines[i],
      submatches: [],
      context_before: i > 0 ? [{ line: i, text: lines[i - 1] }] : [],
      context_after: i + 1 < lines.length ? [{ line: i + 2, text: lines[i + 1] }] : [],
    })
  }
  return { matches, truncated }
}

function confirmSymbolMatches(matches, { name, kind, definitionRegex, baseDir = null, maxPerFile = SYMBOL_MATCHES_PER_FILE }) {
  const root = baseDir || getWorkspaceRoot()
  const parsedFiles = new Set()
  const fromAst = refineSymbolMatches(matches, {
    name,
    kind,
    parsedFiles,
    readFile: (file) => fs.readFileSync(path.isAbsolute(file) ? file : path.join(root, file), 'utf8'),
  })
  let confirmed = fromAst.filter((match) => match.astKind || definitionRegex.test(match.text || ''))
  let truncated = false
  for (const file of filesAtMatchLimit(matches, maxPerFile)) {
    if (parsedFiles.has(file)) continue
    const scanned = scanFileDefinitions(file, { root, definitionRegex, maxPerFile })
    confirmed = [...confirmed.filter((match) => match.file !== file), ...scanned.matches]
    if (scanned.truncated) truncated = true
  }
  confirmed.sort((left, right) => String(left.file).localeCompare(String(right.file)) || left.line - right.line)
  return { matches: confirmed, truncated }
}

function mentionRegexSource(name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return `\\b${escaped}\\b`
}

const SYMBOL_MATCHES_PER_FILE = 5

function reachedMatchFileLimit(candidates, maxPerFile) {
  const perFile = new Map()
  for (const { file } of candidates) {
    const count = (perFile.get(file) || 0) + 1
    if (count >= maxPerFile) return true
    perFile.set(file, count)
  }
  return false
}

export async function findSymbolTool({
  name,
  kind = 'all',
  include_references = false,
  language = null,
  path: rawPath = '.',
  max_results = 20,
  userId = null,
} = {}, { signal } = {}) {
  signal?.throwIfAborted()
  if (typeof name !== 'string' || !name.trim()) throw badReq('name 必填')
  if (!/^[a-zA-Z_$][\w$]*$/.test(name)) throw badReq('name 必须是合法标识符')
  if (!['all', 'function', 'class', 'const'].includes(kind)) {
    throw badReq('kind 必须是 all/function/class/const')
  }
  const target = resolveInWorkspace(rawPath, { userId })
  const limit = Math.min(Math.max(Number(max_results) || 20, 1), 100)
  const regex = buildSymbolRegex(name, kind)
  const definitionRegex = new RegExp(regex, 'i')

  const args = [
    '--json',
    '--context=1',
    `--max-count=${SYMBOL_MATCHES_PER_FILE}`,
    '--max-filesize=2M',
    '--hidden',
    '--glob=!.git/**',
    '--glob=!node_modules/**',
    '--glob=!dist/**',
    '--glob=!.next/**',
    '--glob=!build/**',
    '--glob=!server-data/**',
    '--pcre2', // 用 PCRE2 才能支持 (?:...) 等花式分组(rg 默认 Rust regex 也支持,这里保险)
  ]
  if (language) {
    if (!/^[a-z0-9+-]+$/i.test(String(language))) throw badReq('language 非法')
    args.push(`--type=${language}`)
  }
  const anchor = resolveSearchAnchor(target)
  args.push('--', mentionRegexSource(name), anchor.rgTarget)

  const result = await scanRg(args, { cwd: anchor.cwd, userId, signal })
  signal?.throwIfAborted()
  if (!result.ok && !isRgUnavailable(result)) return { ok: false, error: result.error, symbols: [] }
  const candidateLimit = include_references ? 400 : Math.min(limit * 4, 400)
  const fallback = result.ok ? null : searchFilesFallback({
    pattern: mentionRegexSource(name), target, maxResults: candidateLimit, context: 1, fileType: language, caseSensitive: true,
  })
  const candidates = fallback?.matches ?? parseRgJson(result.stdout, candidateLimit, 1)
  const { matches: confirmed, truncated: perFileTruncated } = confirmSymbolMatches(candidates, {
    name, kind, definitionRegex, baseDir: anchor.displayRoot, maxPerFile: SYMBOL_MATCHES_PER_FILE,
  })
  const matches = confirmed.slice(0, limit)
  const clipped = confirmed.length > limit || fallback?.truncated || candidates.length >= candidateLimit || perFileTruncated
  const impact = include_references === true ? await traceSymbolImpact({
    target, anchor, name, definitions: matches, limit, runRg, clipped, signal, userId,
  }) : null
  return {
    ok: true,
    name,
    kind,
    searched_path: anchor.external ? target : toRelative(target),
    total: matches.length,
    truncated: matches.length >= limit || clipped,
    ...(impact ? { impact } : {}),
    symbols: matches.map((m) => ({
      file: m.file,
      line: m.line,
      definition: m.text.trim(),
      context_before: m.context_before,
    })),
  }
}

/* ─── 工具 3:list_imports ─── */

// 文件首 N 行扫 import,够用且不解析整文件
const IMPORT_SCAN_LINES = 80

const IMPORT_PATTERNS = [
  // ES module
  { re: /^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]([^'"]+)['"]/, kind: 'esm' },
  // CJS
  { re: /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/, kind: 'cjs' },
  // Python
  { re: /^\s*(?:from\s+([\w.]+)\s+)?import\s+([\w.,\s*]+)/, kind: 'py' },
  // Go
  { re: /^\s*import\s+(?:"([^"]+)"|\(\s*"([^"]+)")/, kind: 'go' },
  // Rust
  { re: /^\s*use\s+([\w:]+(?:::\{[^}]+\})?)/, kind: 'rust' },
  // Java/Kotlin
  { re: /^\s*import\s+(?:static\s+)?([\w.]+(?:\.\*)?)/, kind: 'java' },
]

export async function listImportsTool({ file, userId = null } = {}, { signal } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw badReq('file 必填')
  const abs = resolveInWorkspace(file, { userId })
  const stat = fs.statSync(abs)
  if (!stat.isFile()) throw badReq(`不是文件: ${file}`)
  if (stat.size > 5 * 1024 * 1024) throw badReq('文件过大', 413)
  const window = await readIndexedWindow(abs, { userId, signal, limit: IMPORT_SCAN_LINES })
  const lines = window.lines.map(line => line.replace(/\r$/u, ''))
  const imports = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line || line.startsWith('//') || line.startsWith('#')) continue
    for (const { re, kind } of IMPORT_PATTERNS) {
      const m = re.exec(line)
      if (!m) continue
      // 提取第一个非空 capture group 作为 source
      const source = m.slice(1).find((g) => g)
      if (!source) continue
      imports.push({ line: i + 1, kind, source, raw: line.trim() })
      break
    }
  }
  return {
    ok: true,
    file: toRelative(abs),
    scanned_lines: lines.length,
    ...(window.hasMore && lines.length < IMPORT_SCAN_LINES ? { truncated: true } : {}),
    total: imports.length,
    imports,
  }
}

/* ─── 工具 4:find_files ─── */

/**
 * 按名字/glob 找文件(不看内容)。与 grep_code 互补:grep_code 回答"哪个文件里有
 * 这段代码",find_files 回答"这个文件在哪""有哪些 *.tsx"。用 rg --files + gitignore
 * 过滤,比 list_directory 逐层翻快,也不会把 node_modules 铺回来。
 */
export async function findFilesTool({
  glob = null,
  path: rawPath = '.',
  file_type = null,
  case_sensitive = false,
  max_results = DEFAULT_MAX_RESULTS,
  userId = null,
} = {}, { signal } = {}) {
  if (glob != null && (typeof glob !== 'string' || !glob.trim() || glob.length > 200)) {
    throw badReq('glob 非法')
  }
  const target = resolveInWorkspace(rawPath, { userId })
  const limit = Math.min(Math.max(Number(max_results) || DEFAULT_MAX_RESULTS, 1), HARD_MAX_RESULTS)

  const anchor = resolveSearchAnchor(target)
  const args = ['--files', '--hidden']
  for (const dir of EXCLUDED_DIRS) args.push(`--glob=!${dir}/**`)
  args.push(anchor.rgTarget)

  const result = await scanRg(args, { cwd: anchor.cwd, userId, signal })
  signal?.throwIfAborted()
  let listed
  if (result.ok) {
    listed = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  } else if (isRgUnavailable(result) || result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    listed = walkFiles(target)
  } else {
    return { ok: false, error: result.error, files: [] }
  }

  const nameMatches = (rel) => (case_sensitive
    ? matchesGlob(rel, glob)
    : matchesGlob(rel.toLowerCase(), String(glob || '').toLowerCase()))
  const files = listed
    .map((file) => (path.isAbsolute(file) ? toRelative(file, anchor.displayRoot) : file))
    .map((rel) => rel.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter((rel) => nameMatches(rel) && matchesFileType(rel, file_type))
  const sorted = [...new Set(files)].sort()
  return {
    ok: true,
    glob: glob || null,
    searched_path: anchor.external ? target : toRelative(target),
    total: sorted.length,
    truncated: sorted.length > limit,
    files: sorted.slice(0, limit),
  }
}

/* ─── dispatcher + OpenAI specs ─── */

export async function dispatchCodeSearchTool(name, args, { userId = null, signal } = {}) {
  // userId 决定能不能看到用户在「本地文件」里授权的目录。
  // 没有它这三个工具只能看 WORKSPACE_ROOT,授权了也白授权。
  const withUser = { ...(args || {}), userId }
  switch (name) {
    case 'grep_code': return grepCodeTool(withUser, { signal })
    case 'find_symbol': return findSymbolTool(withUser, { signal })
    case 'list_imports': return listImportsTool(withUser, { signal })
    case 'find_files': return findFilesTool(withUser, { signal })
    default: throw new Error(`unknown codeSearch tool: ${name}`)
  }
}
