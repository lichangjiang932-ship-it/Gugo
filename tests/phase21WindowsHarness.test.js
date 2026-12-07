import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-p21-data-'))
process.env.APP_DATA_DIR = TMP_DATA
process.env.WORKSPACE_GIT_ENABLED = '1'
process.env.WORKSPACE_FS_ENABLED = '1'

const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { grantLocalPath, withTurnProjectDirectory } = await import('../server/services/localFileAccessService.js')
const { setWorkspaceTrust, WORKSPACE_TRUST_SCOPES } = await import('../server/services/workspaceTrustService.js')
const { bashExecTool } = await import('../server/adapters/fsShellExecution.js')
const { gitDiffTool, gitStatusTool } = await import('../server/adapters/gitWorkbench.js')
const { findFilesTool, grepCodeTool, findSymbolTool } = await import('../server/utils/codeSearch.js')
const { decodeGitQuotedPath, diffVerificationTargets } = await import('../server/services/loop/heuristics/mutationVerification.js')
const { extractVerifiedLocalFiles } = await import('../server/services/turnMessageLocalFileEvidence.js')
const { withSubagentWorktree } = await import('../server/services/subagentWorktreeIsolation.js')

const { userId } = issueTestSession({ email: `p21-${process.pid}@example.com` })

test.after(() => {
  closeDb()
  fs.rmSync(TMP_DATA, { recursive: true, force: true })
})

test('Windows bash_exec preserves quoted paths with parentheses and emits valid UTF-8 CJK output', {
  skip: process.platform !== 'win32',
}, async () => {
  const dirWithParens = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-dir(1)-星盘-'))
  try {
    const scriptPath = path.join(dirWithParens, 'check(1).js')
    const wrapperCmd = path.join(dirWithParens, 'run(1).cmd')
    fs.writeFileSync(scriptPath, 'console.log("星盘校验成功");\n', 'utf8')
    fs.writeFileSync(wrapperCmd, '@echo off\r\nnode "%~1"\r\n', 'utf8')
    grantLocalPath({ userId, rootPath: dirWithParens, accessMode: 'read_write' })
    setWorkspaceTrust({
      userId,
      rootPath: dirWithParens,
      trusted: true,
      confirmation: 'TRUST_WORKSPACE_CONFIG',
      scope: WORKSPACE_TRUST_SCOPES.SESSION,
    })
    const res = await bashExecTool({
      command: `"${wrapperCmd}" "${scriptPath}"`,
      cwd: dirWithParens,
      userId,
    })
    assert.equal(res.ok, true, res.stderr || res.error)
    assert.match(res.stdout, /星盘校验成功/)
  } finally {
    fs.rmSync(dirWithParens, { recursive: true, force: true })
  }
})

test('git_diff and decodeGitQuotedPath handle CJK filenames cleanly', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-git-cjk-'))
  try {
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, windowsHide: true })
    const cjkFile = path.join(repoDir, '星盘计算.js')
    fs.writeFileSync(cjkFile, 'export const houses = 12\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true })
    fs.writeFileSync(cjkFile, 'export const houses = 12\nexport const signs = 12\n', 'utf8')

    grantLocalPath({ userId, rootPath: repoDir, accessMode: 'read_write' })
    setWorkspaceTrust({
      userId,
      rootPath: repoDir,
      trusted: true,
      confirmation: 'TRUST_WORKSPACE_CONFIG',
      scope: WORKSPACE_TRUST_SCOPES.SESSION,
    })

    const diff = await gitDiffTool({ cwd: repoDir, userId })
    assert.equal(diff.ok, true)
    assert.match(diff.diff, /星盘计算\.js/)
    assert.doesNotMatch(diff.diff, /\\346\\230\\237/)

    const status = await gitStatusTool({ cwd: repoDir, base: 'HEAD', userId })
    assert.equal(status.ok, true)
    assert.ok(status.files.some((f) => f.path === '星盘计算.js'))

    assert.equal(decodeGitQuotedPath('src/\\346\\230\\237\\347\\233\\230\\350\\256\\241\\347\\256\\227.js'), 'src/星盘计算.js')
    const targets = diffVerificationTargets({}, {
      diff: 'diff --git "a/src/\\346\\230\\237\\347\\233\\230.js" "b/src/\\346\\230\\237\\347\\233\\230.js"\n+++ "b/src/\\346\\230\\237\\347\\233\\230.js"\n',
    })
    assert.ok(targets.has('src/星盘.js'))
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test('external authorized directory search emits clean relative paths and relative receipts stay verified', async () => {
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-ext-星盘-'))
  try {
    fs.mkdirSync(path.join(extDir, 'src'), { recursive: true })
    const filePath = path.join(extDir, 'src', 'chart.js')
    fs.writeFileSync(filePath, 'export function computeNatalChart() { return 12 }\n', 'utf8')
    grantLocalPath({ userId, rootPath: extDir, accessMode: 'read_write' })

    const found = await findFilesTool({ path: extDir, glob: '*.js', userId })
    assert.equal(found.ok, true)
    assert.deepEqual(found.files, ['src/chart.js'])
    assert.equal(found.files.some((f) => f.includes('..')), false)

    const grepped = await grepCodeTool({ pattern: 'computeNatalChart', path: extDir, userId })
    assert.equal(grepped.ok, true)
    assert.equal(grepped.matches.length, 1)

    const sym = await findSymbolTool({ name: 'computeNatalChart', path: extDir, userId })
    assert.equal(sym.ok, true)
    assert.equal(sym.symbols.length, 1)

    const receipts = await withTurnProjectDirectory({ userId, projectDirectory: extDir }, () => (
      extractVerifiedLocalFiles([
        {
          role: 'assistant',
          tool_calls: [
            { id: 'c1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/chart.js', content: 'export const x = 1\n' }) } },
            { id: 'c2', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/chart.js' }) } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', name: 'write_file', content: JSON.stringify({ ok: true, path: 'src/chart.js' }) },
        { role: 'tool', tool_call_id: 'c2', name: 'read_file', content: JSON.stringify({ ok: true, path: 'src/chart.js', content: 'export const x = 1\n', offset: 0, truncated: false }) },
      ], { userId })
    ))
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].filename, 'chart.js')
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true })
  }
})

test('withSubagentWorktree captures untracked new files in diffStat and patch before cleanup', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-wt-newfile-'))
  try {
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, windowsHide: true })
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# init\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true })
    grantLocalPath({ userId, rootPath: repoDir, accessMode: 'read_write' })

    const { worktree } = await withSubagentWorktree({
      userId,
      runId: 'wt-newfile',
      isolation: 'worktree',
      parentDirectory: repoDir,
    }, async () => {
      const { getProjectDirectory } = await import('../server/services/localFileAccessService.js')
      const dir = getProjectDirectory({ userId })
      fs.writeFileSync(path.join(dir, '星盘新模块.js'), 'export const ascendant = 0\n', 'utf8')
      return 'created'
    })
    assert.equal(worktree.isolated, true)
    assert.ok(worktree.changedFiles.some((line) => line.includes('星盘新模块.js')))
    assert.match(worktree.patch, /export const ascendant = 0/)
    assert.match(worktree.diffStat, /星盘新模块\.js/)
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})
