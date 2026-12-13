import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  dispatchCodeSearchTool,
  findFilesTool,
  findSymbolTool,
  grepCodeTool,
  listImportsTool,
  resolveRipgrepExecutablePath,
} from '../server/utils/codeSearch.js'
import { createToolLoopGuard } from '../server/utils/toolLoopGuard.js'
import { parseRgJson } from '../server/utils/codeSearchRgJson.js'

let tmpRoot
let savedWsRoot

test('rg context follows every nearby match including the capped result without crossing gaps', () => {
  const events = [['begin'], ['match', 1], ['context', 2], ['context', 3], ['context', 18], ['context', 19],
    ['match', 20], ['context', 21], ['match', 22], ['context', 23], ['end']]
  const stdout = events.map(([type, line]) => JSON.stringify({ type, data: { path: { text: 'one.js' },
    line_number: line, lines: { text: `line ${line}\n` } } })).join('\n')
  const hits = parseRgJson(stdout, 2)
  assert.equal(hits.length, 2)
  assert.deepEqual(hits[0].context_after.map(row => row.line), [2, 3])
  assert.deepEqual(hits[1].context_before.map(row => row.line), [18, 19])
  assert.equal(hits[1].context_after[0].line, 21)
  assert.deepEqual(parseRgJson(stdout, 1)[0].context_after, hits[0].context_after)
})

test('real symbol lookups can investigate four different absent definitions without tripping the rolling guard', async () => {
  const guard = createToolLoopGuard({ maxSameTargetObservations: 3 })
  for (const name of ['readBody', 'buildRequest', 'sendRequest', 'prepareHeaders']) {
    const args = { name, kind: 'function', path: 'src' }
    const call = { name: 'find_symbol', args }
    assert.equal(guard.before(call).ok, true)
    const receipt = await findSymbolTool(args)
    assert.equal(receipt.ok, true)
    assert.deepEqual(receipt.symbols, [])
    assert.equal(guard.afterCall(call, receipt).ok, true)
  }
})

test('symbol candidate clipping never claims a complete empty search when a wider scan finds a definition', async () => {
  const name = 'lateDefinitionForBudgetFixture'
  fs.writeFileSync(path.join(tmpRoot, 'src', 'late-definition.ts'), `${`${name}()\n`.repeat(4)}export function ${name}() {}\n`)
  const args = { name, kind: 'function', path: 'src/late-definition.ts' }
  const narrow = await findSymbolTool({ ...args, max_results: 1 })
  const wider = await findSymbolTool({ ...args, max_results: 2 })
  assert.equal(wider.ok, true)
  assert.equal(wider.symbols.length, 1)
  assert.equal(narrow.ok, true)
  assert.equal(narrow.symbols.length > 0 || narrow.truncated === true, true)
})

test('grep receipts disclose per-file caps below the requested result limit', async () => {
  const file = 'src/capped-queries.ts'
  const query = 'fixtureBudgetToken'
  fs.writeFileSync(path.join(tmpRoot, file), (`// ${query}\n` + '\n'.repeat(8)).repeat(21))
  const grep = await grepCodeTool({ pattern: query, path: file, max_results: 30 })
  assert.equal(grep.ok, true)
  assert.equal(grep.matches.length, 20)
  assert.equal(grep.truncated, true)
})

test('bundled ripgrep resolves to the executable ASAR-unpacked path', () => {
  const packaged = path.join('root', 'resources', 'app.asar', 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe')
  const expected = path.join('root', 'resources', 'app.asar.unpacked', 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe')
  assert.equal(resolveRipgrepExecutablePath(packaged), expected)

  const regular = path.join('root', 'node_modules', '@vscode', 'ripgrep-linux-x64', 'bin', 'rg')
  assert.equal(resolveRipgrepExecutablePath(regular), regular)
})

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yma-codesearch-'))
  savedWsRoot = process.env.WORKSPACE_ROOT
  process.env.WORKSPACE_ROOT = tmpRoot

  // 准备测试 fixture
  fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true })
  fs.writeFileSync(path.join(tmpRoot, 'src', 'auth.ts'), `import { db } from './db'
import type { User } from '../types'

export function loginUser(email: string) {
  return db.users.findOne({ email })
}

export async function logoutUser(id: string) {
  return db.sessions.deleteOne({ userId: id })
}

export class AuthError extends Error {
  constructor(msg: string) { super(msg) }
}

export const AUTH_TIMEOUT = 3600
`)
  fs.writeFileSync(path.join(tmpRoot, 'src', 'pay.py'), `from typing import Optional
import requests

def charge(user_id: str, amount: int) -> Optional[str]:
    return None

class PaymentError(Exception):
    pass

API_BASE = "https://api.example.com"
`)
  fs.writeFileSync(path.join(tmpRoot, 'src', 'main.rs'), `use std::collections::HashMap;
use crate::types::User;

pub fn parse_user(s: &str) -> User {
    todo!()
}

pub struct Config {
    pub port: u16,
}

pub const MAX_RETRIES: u32 = 5;
`)
  // 排除目录:不该被搜到
  fs.mkdirSync(path.join(tmpRoot, 'node_modules', 'evil'), { recursive: true })
  fs.writeFileSync(path.join(tmpRoot, 'node_modules', 'evil', 'a.js'), 'function loginUser() {}\n')
  fs.mkdirSync(path.join(tmpRoot, '.git'), { recursive: true })
  fs.writeFileSync(path.join(tmpRoot, '.git', 'config'), 'loginUser=secret\n')
})

after(() => {
  if (savedWsRoot == null) delete process.env.WORKSPACE_ROOT
  else process.env.WORKSPACE_ROOT = savedWsRoot
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('grepCodeTool: 基础搜索找到正确文件 + 行号', async () => {
  const r = await grepCodeTool({ pattern: 'loginUser' })
  assert.equal(r.ok, true)
  assert.ok(r.matches.length >= 1)
  const m = r.matches.find((x) => x.file.endsWith('auth.ts'))
  assert.ok(m, 'should match auth.ts')
  assert.equal(m.line, 4)
  assert.ok(m.text.includes('loginUser'))
})

test('grepCodeTool: 排除 node_modules / .git', async () => {
  const r = await grepCodeTool({ pattern: 'loginUser' })
  assert.equal(r.ok, true)
  for (const m of r.matches) {
    assert.ok(!m.file.includes('node_modules'), `should skip node_modules, got ${m.file}`)
    assert.ok(!m.file.includes('.git/'), `should skip .git, got ${m.file}`)
  }
})

test('grepCodeTool: file_type 过滤', async () => {
  const r = await grepCodeTool({ pattern: '.', file_type: 'py' })
  assert.equal(r.ok, true)
  for (const m of r.matches) {
    assert.ok(m.file.endsWith('.py'), `expect .py, got ${m.file}`)
  }
})

test('grepCodeTool: glob 过滤', async () => {
  const r = await grepCodeTool({ pattern: '.', glob: '*.rs' })
  assert.equal(r.ok, true)
  for (const m of r.matches) {
    assert.ok(m.file.endsWith('.rs'), `expect .rs, got ${m.file}`)
  }
})

test('grepCodeTool: 路径越界拒绝', async () => {
  await assert.rejects(
    () => grepCodeTool({ pattern: 'x', path: '/etc' }),
    /路径越界/
  )
})

test('grepCodeTool: pattern 必填', async () => {
  await assert.rejects(() => grepCodeTool({}), /pattern 必填/)
  await assert.rejects(() => grepCodeTool({ pattern: '' }), /pattern 必填/)
})

test('grepCodeTool: max_results 截断', async () => {
  // 用 . 匹配每行,人为多结果
  const r = await grepCodeTool({ pattern: '.', max_results: 2 })
  assert.equal(r.ok, true)
  assert.ok(r.matches.length <= 2)
  if (r.matches.length === 2) assert.equal(r.truncated, true)
})

test('find_symbol can trace a scoped JS/TS export through a barrel, aliases, namespace calls and tests', async () => {
  const dir = path.join(tmpRoot, 'impact')
  fs.mkdirSync(dir, { recursive: true })
  const write = (file, content) => fs.writeFileSync(path.join(dir, file), content)
  write('core.ts', 'export function normalizeLabel(raw: string) { return raw.trim() }\n')
  write('index.ts', "export { normalizeLabel as clean } from './core.js'\n")
  write('worker.ts', "import { clean as tidy } from './index'\nexport const key = (text: string) => tidy(text)\nfunction unrelated(tidy: Function) { return tidy('other') }\n")
  write('label.test.ts', "import * as api from './index'\napi.clean('raw')\n")
  write('unrelated.js', "// normalizeLabel('ignored')\nconst value = 'normalizeLabel'\n")
  write('consumer.js', "import {normalizeLabel} from './core'\nfunction printLabel(s) { return normalizeLabel(s) }\n")
  const args = { name: 'normalizeLabel', path: 'impact', include_references: true }
  const response = await dispatchCodeSearchTool('find_symbol', args)
  assert.equal(response.impact.truncated, false)
  assert.deepEqual(response.impact.callers.map(({ file, line, caller }) => [file, line, caller]), [
    ['impact/consumer.js', 2, 'printLabel'], ['impact/label.test.ts', 2, null], ['impact/worker.ts', 2, 'key'],
  ])
  assert.ok(response.impact.callers.every(call => call.definition.file === 'impact/core.ts'))
  assert.deepEqual(response.impact.tests, ['impact/label.test.ts'])
  await assert.rejects(dispatchCodeSearchTool('find_symbol', args, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.ok(response.impact.references.some(ref => ref.file === 'impact/index.ts' && ref.kind === 'reexport'))
  assert.ok(!response.impact.references.some(ref => ref.file.includes('unrelated')))
  const clipped = await findSymbolTool({ ...args, max_results: 1 })
  assert.equal(clipped.impact.truncated, true)
  assert.equal(clipped.impact.callers.length, 1)
  write('worker.ts', 'export const key = (text: string) => text\n')
  const fresh = await findSymbolTool(args)
  assert.equal(fresh.impact.callers.length, 2, 're-index edited consumers without stale references')
  assert.equal((await findSymbolTool({ ...args, include_references: false })).impact, undefined)
})

test('findSymbolTool: TS function 定义', async () => {
  const r = await findSymbolTool({ name: 'loginUser', kind: 'function' })
  assert.equal(r.ok, true)
  assert.ok(r.symbols.length >= 1)
  const s = r.symbols.find((x) => x.file.endsWith('auth.ts'))
  assert.ok(s, 'should find loginUser in auth.ts')
  assert.equal(s.line, 4)
})

test('impact prioritizes importers outside an alphabetic file cap and keeps same-name declarations distinct', async t => {
  const dir = path.join(tmpRoot, 'large-graph')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const sub of ['src', 'aaa', 'zzz']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
  for (let i = 0; i < 190; i++) fs.writeFileSync(path.join(dir, 'aaa', `${i}.js`), 'export const filler = 0')
  for (const file of ['alpha', 'beta']) fs.writeFileSync(path.join(dir, `src/${file}.js`), 'export function computeCost() { return 1 }')
  fs.writeFileSync(path.join(dir, 'src/prices.js'), "export {computeCost as compute} from './beta.js'")
  fs.writeFileSync(path.join(dir, 'zzz/check.test.js'), "import {compute} from '../src/prices.js'\ncompute()")
  const { impact } = await findSymbolTool({ name: 'computeCost', path: 'large-graph', include_references: true })
  assert.deepEqual(impact.callers.map(site => site.definition.file), ['large-graph/src/beta.js'])
  assert.deepEqual(impact.tests, ['large-graph/zzz/check.test.js'])
  assert.ok(impact.filesAnalyzed <= 160 && impact.filesSkipped >= 30 && impact.truncated)
})

test('findSymbolTool: TS class 定义', async () => {
  const r = await findSymbolTool({ name: 'AuthError', kind: 'class' })
  assert.equal(r.ok, true)
  const s = r.symbols.find((x) => x.file.endsWith('auth.ts'))
  assert.ok(s)
  assert.ok(/class\s+AuthError/.test(s.definition))
})

test('findSymbolTool: TS const 定义', async () => {
  const r = await findSymbolTool({ name: 'AUTH_TIMEOUT', kind: 'const' })
  assert.equal(r.ok, true)
  assert.ok(r.symbols.find((x) => x.file.endsWith('auth.ts')))
})

test('findSymbolTool: Python def', async () => {
  const r = await findSymbolTool({ name: 'charge', kind: 'function' })
  assert.equal(r.ok, true)
  const s = r.symbols.find((x) => x.file.endsWith('pay.py'))
  assert.ok(s, 'should find charge in pay.py')
})

test('findSymbolTool: Python class', async () => {
  const r = await findSymbolTool({ name: 'PaymentError', kind: 'class' })
  assert.equal(r.ok, true)
  assert.ok(r.symbols.find((x) => x.file.endsWith('pay.py')))
})

test('findSymbolTool: Rust struct + fn + const', async () => {
  const fnR = await findSymbolTool({ name: 'parse_user', kind: 'function' })
  assert.equal(fnR.ok, true)
  assert.ok(fnR.symbols.find((x) => x.file.endsWith('main.rs')))

  const stR = await findSymbolTool({ name: 'Config', kind: 'class' })
  assert.equal(stR.ok, true)
  assert.ok(stR.symbols.find((x) => x.file.endsWith('main.rs')))

  const cR = await findSymbolTool({ name: 'MAX_RETRIES', kind: 'const' })
  assert.equal(cR.ok, true)
  assert.ok(cR.symbols.find((x) => x.file.endsWith('main.rs')))
})

test('findSymbolTool: 不合法标识符拒绝', async () => {
  await assert.rejects(() => findSymbolTool({ name: '../etc' }), /合法标识符/)
  await assert.rejects(() => findSymbolTool({ name: '123abc' }), /合法标识符/)
  await assert.rejects(() => findSymbolTool({ name: '' }), /必填/)
})

test('findSymbolTool: kind 非法拒绝', async () => {
  await assert.rejects(() => findSymbolTool({ name: 'x', kind: 'evil' }), /kind 必须/)
})

test('listImportsTool: ESM imports', async () => {
  const r = await listImportsTool({ file: 'src/auth.ts' })
  assert.equal(r.ok, true)
  const sources = r.imports.map((i) => i.source)
  assert.ok(sources.includes('./db'))
  assert.ok(sources.includes('../types'))
  // 全部 esm kind
  for (const imp of r.imports) {
    assert.ok(['esm', 'cjs'].includes(imp.kind))
  }
})

test('listImportsTool: Python imports', async () => {
  const r = await listImportsTool({ file: 'src/pay.py' })
  assert.equal(r.ok, true)
  const sources = r.imports.map((i) => i.source)
  // from typing import Optional → source = 'typing'
  assert.ok(sources.some((s) => s === 'typing'))
  assert.ok(sources.some((s) => s === 'requests'))
})

test('listImportsTool: Rust use', async () => {
  const r = await listImportsTool({ file: 'src/main.rs' })
  assert.equal(r.ok, true)
  const sources = r.imports.map((i) => i.source)
  assert.ok(sources.some((s) => s.startsWith('std::collections')))
  assert.ok(sources.some((s) => s.startsWith('crate::types')))
})

test('listImportsTool: 文件不存在抛错', async () => {
  await assert.rejects(() => listImportsTool({ file: 'nonexistent.js' }))
})

test('listImportsTool: 路径越界', async () => {
  await assert.rejects(() => listImportsTool({ file: '/etc/passwd' }), /路径越界/)
})

test('findFilesTool: glob 按文件名/路径找文件', async () => {
  const all = await findFilesTool({ glob: '*.ts' })
  assert.equal(all.ok, true)
  assert.ok(all.files.includes('src/auth.ts'), `expect auth.ts, got ${all.files}`)
  assert.ok(all.files.every((f) => f.endsWith('.ts')), `only .ts, got ${all.files}`)

  const nested = await findFilesTool({ glob: 'src/**/*.py' })
  assert.ok(nested.files.includes('src/pay.py'), `expect pay.py, got ${nested.files}`)
})

test('findFilesTool: 无 glob 列出所有文件并排除 node_modules/.git', async () => {
  const r = await findFilesTool({})
  assert.equal(r.ok, true)
  assert.ok(r.files.length >= 3)
  for (const f of r.files) {
    assert.ok(!f.includes('node_modules'), `skip node_modules, got ${f}`)
    assert.ok(!f.startsWith('.git/'), `skip .git, got ${f}`)
  }
  assert.ok(r.files.includes('src/auth.ts'))
  assert.ok(r.files.includes('src/main.rs'))
})

test('findFilesTool: file_type 过滤', async () => {
  const r = await findFilesTool({ file_type: 'py' })
  assert.equal(r.ok, true)
  assert.ok(r.files.length >= 1)
  for (const f of r.files) assert.ok(f.endsWith('.py'), `only .py, got ${f}`)
})

test('findFilesTool: path 限定搜索范围', async () => {
  const r = await findFilesTool({ path: 'src', glob: '*.rs' })
  assert.equal(r.ok, true)
  assert.ok(r.files.includes('src/main.rs'), `expect src/main.rs, got ${r.files}`)
})

test('findFilesTool: 大小写敏感与不敏感', async () => {
  const sensitive = await findFilesTool({ glob: '*.TS', case_sensitive: true })
  assert.ok(!sensitive.files.includes('src/auth.ts'), 'case_sensitive must not match .ts')
  const insensitive = await findFilesTool({ glob: '*.TS', case_sensitive: false })
  assert.ok(insensitive.files.includes('src/auth.ts'), 'case-insensitive matches .ts')
})

test('findFilesTool: 路径越界拒绝', async () => {
  await assert.rejects(() => findFilesTool({ path: '/etc' }), /路径越界/)
})

test('findFilesTool: glob 非法拒绝', async () => {
  await assert.rejects(() => findFilesTool({ glob: '' }), /glob 非法/)
  await assert.rejects(() => findFilesTool({ glob: 'x'.repeat(300) }), /glob 非法/)
})

test('findFilesTool: max_results 截断', async () => {
  const r = await findFilesTool({ max_results: 1 })
  assert.equal(r.ok, true)
  assert.equal(r.files.length, 1)
  assert.equal(r.truncated, true)
})

test('find_symbol avoids false truncation on repeated JS mentions, finds late TS definitions, and traces shorthand exports', async () => {
  const dir = path.join(tmpRoot, 'symbol-accuracy')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'helper.js'), 'export function sharedHelper(x) { return x + 1 }\n')
  fs.writeFileSync(path.join(dir, 'registry.js'), "import { sharedHelper } from './helper.js'\nexport const api = { sharedHelper }\n")
  fs.writeFileSync(path.join(dir, 'registry.test.js'), [
    "import { api } from './registry.js'",
    "import { sharedHelper } from './helper.js'",
    'api.sharedHelper(1)',
    'sharedHelper(2)',
    'sharedHelper(3)',
    'sharedHelper(4)',
    'sharedHelper(5)',
    'sharedHelper(6)',
  ].join('\n'))
  fs.writeFileSync(path.join(dir, 'late.ts'), [
    'laterTsHelper(1)',
    'laterTsHelper(2)',
    'laterTsHelper(3)',
    'laterTsHelper(4)',
    'laterTsHelper(5)',
    'laterTsHelper(6)',
    'export function laterTsHelper(n: number) { return n }',
  ].join('\n'))

  const jsImpact = await findSymbolTool({ name: 'sharedHelper', path: 'symbol-accuracy', include_references: true })
  assert.equal(jsImpact.ok, true)
  assert.equal(jsImpact.truncated, false)
  assert.equal(jsImpact.impact.truncated, false)
  assert.ok(jsImpact.impact.references.some((ref) => ref.file === 'symbol-accuracy/registry.js' && ref.kind === 'reference'))
  assert.deepEqual(jsImpact.impact.tests, ['symbol-accuracy/registry.test.js'])

  const tsLate = await findSymbolTool({ name: 'laterTsHelper', kind: 'function', path: 'symbol-accuracy' })
  assert.equal(tsLate.ok, true)
  assert.equal(tsLate.truncated, false)
  assert.equal(tsLate.symbols.length, 1)
  assert.equal(tsLate.symbols[0].line, 7)
})
