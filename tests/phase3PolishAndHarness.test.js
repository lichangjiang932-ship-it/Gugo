import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { normalizeArtifactLocalPath } from '../src/lib/artifactReferencePath.js'
import { diagnosticPaths } from '../server/services/loop/taskVerificationAttribution.js'
import { clearVerifiedMutationTargets } from '../server/services/loop/heuristics/mutationVerification.js'
import { checkShellPathSyntax, extractRelativeParentPaths } from '../server/utils/bashGuard.js'
import { applyPatchTool } from '../server/utils/applyPatch.js'
import { modelProviderResponseEvents } from '../server/adapters/modelNonStreaming.js'
import { captureWorkspaceFsBaselineAsync } from '../server/services/loop/workspaceFsBaseline.js'
import { scriptReferences } from '../server/services/localHtmlPreviewService.js'

test('normalizeArtifactLocalPath handles POSIX absolute paths while ignoring /api routes', () => {
  assert.equal(normalizeArtifactLocalPath('/Users/Alice/work/../docs/report.pdf'), '/users/alice/docs/report.pdf')
  assert.equal(normalizeArtifactLocalPath('file:///home/dev/project/index.html'), '/home/dev/project/index.html')
  assert.equal(normalizeArtifactLocalPath('/api/artifacts/123'), '')
})

test('diagnosticPaths extracts Unicode/CJK source filenames from stderr', () => {
  const paths = diagnosticPaths({
    stderr: 'FAIL src/星盘/计算核心.js\nAssertionError in 报告/主模块.py:42',
  })
  assert.ok(paths.includes('src/星盘/计算核心.js'))
  assert.ok(paths.includes('报告/主模块.py'))
})

test('run_project_check clears config files like package.json and yaml while preserving report.json/html', () => {
  const targets = new Set([
    'D:/repo/package.json',
    'D:/repo/config/app.yaml',
    'D:/repo/report.json',
    'D:/repo/report.html',
  ])
  clearVerifiedMutationTargets(
    targets,
    { name: 'run_project_check', args: { check: 'test', cwd: 'D:/repo' } },
    { ok: true, passed: true, verificationVerdict: 'passed', cwd: 'D:/repo' },
    { projectDirectory: 'D:/repo' },
  )
  assert.deepEqual([...targets], ['D:/repo/report.json', 'D:/repo/report.html'])
})

test('bashGuard allows benign shell loop vars and extracts relative parent tokens while blocking escapes', () => {
  assert.equal(
    checkShellPathSyntax('for pkg in packages/*; do ls "$pkg/package.json"; done', { platform: 'linux' }),
    null,
  )
  assert.ok(checkShellPathSyntax('type $env:WINDIR\\win.ini', { platform: 'win32' })?.reason)
  assert.ok(checkShellPathSyntax('cat ../../etc/passwd', { platform: 'linux' })?.reason)
  assert.equal(
    checkShellPathSyntax('node ../shared/check.js', { platform: 'linux', allowParentTraversal: true }),
    null,
  )
  assert.deepEqual(extractRelativeParentPaths('node ../shared/check.js --config=../cfg.json'), [
    '../shared/check.js',
    '../cfg.json',
  ])
})

test('applyPatchTool performs Windows-safe case-only file renames', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-case-rename-'))
  const originalRoot = process.env.WORKSPACE_ROOT
  try {
    process.env.WORKSPACE_ROOT = tmpDir
    fs.writeFileSync(path.join(tmpDir, 'widget.js'), 'export const x = 1\n', 'utf8')
    const result = await applyPatchTool({
      patch: [
        '*** Begin Patch',
        '*** Update File: widget.js',
        '*** Move to: Widget.js',
        '@@',
        '-export const x = 1',
        '+export const x = 2',
        '*** End Patch',
      ].join('\n'),
    })
    assert.equal(result.ok, true)
    const entries = fs.readdirSync(tmpDir)
    assert.ok(entries.includes('Widget.js'), `expected exact casing Widget.js in ${JSON.stringify(entries)}`)
    assert.equal(fs.readFileSync(path.join(tmpDir, 'Widget.js'), 'utf8'), 'export const x = 2\n')
  } finally {
    if (originalRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = originalRoot
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('modelProviderResponseEvents detects repetitive non-streaming reasoning runaway', () => {
  const repeatedBlock = 'Let me check every single detail carefully and verify again. '.repeat(220)
  assert.throws(
    () => {
      Array.from(modelProviderResponseEvents({
        choices: [{
          finish_reason: 'length',
          message: { role: 'assistant', content: '', reasoning_content: repeatedBlock },
        }],
      }))
    },
    (error) => error?.code === 'REASONING_RUNAWAY',
  )
})

test('localHtmlPreviewService inspects JS media array string references', () => {
  const refs = scriptReferences('const photos = ["gallery/hero.png", \'icons/star.webp\'];\n')
  assert.deepEqual(
    refs.map((r) => r.value),
    ['gallery/hero.png', 'icons/star.webp'],
  )
})

test('captureWorkspaceFsBaselineAsync captures non-Git files cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-fs-async-'))
  try {
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'hello', 'utf8')
    const baseline = await captureWorkspaceFsBaselineAsync(tmpDir)
    assert.equal(baseline?.version, 1)
    assert.equal(baseline?.truncated, false)
    assert.equal(Object.keys(baseline?.files || {}).length, 1)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
