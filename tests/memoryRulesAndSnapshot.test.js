import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { closeDb, createUser } from '../server/db.js'
import { buildMemorySystemBlock } from '../server/services/memoryPromptRendering.js'
import { memoryQueryTerms, scoreMemoryRelevance } from '../server/services/memoryRelevance.js'
import { prepareMemoryInjectionContext } from '../server/services/memoryContextService.js'
import { dispatchMemoryTool } from '../server/utils/memoryTools.js'
import { getMemory, selectActiveMemoriesForInjection, upsertMemory } from '../server/services/memoryStore.js'
import {
  clearWorkspaceInstructionsCache,
  readWorkspaceInstructions,
} from '../server/services/workspaceInstructions.js'
import {
  grantLocalPath,
  withTurnProjectDirectory,
} from '../server/services/localFileAccessService.js'
import { setWorkspaceTrust } from '../server/services/workspaceTrustService.js'
import { buildProjectSnapshotBlock } from '../server/services/projectSnapshotPrompt.js'
import { prepareTurnPromptContext } from '../server/services/turnPromptContext.js'

const USER = `memory-rules-owner-${process.pid}`
createUser({ id: USER, email: `memory-rules-${process.pid}@example.test` })

test.after(() => {
  clearWorkspaceInstructionsCache()
  closeDb()
})

test('buildMemorySystemBlock renders freshness warning labels on headings for stale/aging/unknown entries', () => {
  const now = Date.UTC(2026, 11, 1, 12)
  const block = buildMemorySystemBlock([
    { id: 'm1', type: 'project', title: 'Fresh note', body: 'Fresh fact.', updatedAt: now - 2 * 3600 * 1000 },
    { id: 'm2', type: 'project', title: 'Old note', body: 'Old fact.', updatedAt: now - 200 * 86400 * 1000 },
    { id: 'm3', type: 'reference', title: 'Unknown date', body: 'Undated fact.', updatedAt: 0 },
  ], { now })

  assert.match(block, /## \[project\] Fresh note（更新：2026-12-01）\n/)
  assert.match(block, /## \[project\] Old note（更新：2026-05-15；陈旧，使用前核实）/)
  assert.match(block, /## \[reference\] Unknown date（更新：未知日期；时间未知，使用前核实）/)
})

test('memoryQueryTerms and scoreMemoryRelevance filter English and Chinese stopwords without hurting technical recall', () => {
  assert.deepEqual(memoryQueryTerms('please help me with this'), [])
  assert.deepEqual(memoryQueryTerms('帮我 一下 这个'), [])
  const terms = memoryQueryTerms('please help fix the websocket reconnect timeout')
  assert.equal(terms.includes('please'), false)
  assert.equal(terms.includes('the'), false)
  assert.ok(terms.includes('websocket'))
  assert.ok(terms.includes('reconnect'))

  const unrelated = {
    id: 'm-noise',
    type: 'project',
    title: 'General onboarding notes',
    slug: 'general-onboarding',
    body: 'Please help the team with this checklist.',
    frontmatter: {},
  }
  assert.equal(scoreMemoryRelevance(unrelated, 'please help me with this'), 0)
  assert.equal(scoreMemoryRelevance(unrelated, 'please help fix the websocket reconnect timeout'), 0)
})

test('project memories saved via remember are workspace-scoped and do not bleed across unrelated repos', (t) => {
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-mem-repo-a-'))
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-mem-repo-b-'))
  t.after(() => {
    fs.rmSync(repoA, { recursive: true, force: true })
    fs.rmSync(repoB, { recursive: true, force: true })
  })

  const savedA = withTurnProjectDirectory({ userId: USER, projectDirectory: repoA }, () => (
    dispatchMemoryTool('remember', {
      type: 'project',
      title: 'Repo A cache policy',
      body: 'Repo A uses Redis cluster on port 6380.',
    }, { userId: USER })
  ))
  assert.equal(savedA.ok, true)
  const storedA = getMemory(USER, savedA.id || savedA.memory?.id)
  assert.equal(storedA.frontmatter?.workspace, repoA)

  const userPref = upsertMemory({
    userId: USER,
    type: 'user',
    title: 'User Redis debugging preference',
    body: 'Always report Redis port numbers in summaries.',
  })

  const inRepoA = prepareMemoryInjectionContext({
    userId: USER,
    query: 'Redis port',
    projectDirectory: repoA,
    linkDepth: 0,
    touch: false,
  })
  assert.ok(inRepoA.memoryIds.includes(storedA.id), 'Repo A project memory should load inside Repo A')
  assert.ok(inRepoA.memoryIds.includes(userPref.id), 'User memory should load inside Repo A')
  assert.match(inRepoA.text, /Redis cluster on port 6380/u)

  // The production selector must fence other workspaces before lexical scoring,
  // candidate limits, and prompt assembly. Do not disclose out-of-scope IDs
  // merely to populate the late defense-in-depth suppression diagnostic.
  const selectedB = selectActiveMemoriesForInjection({
    userId: USER, query: 'Redis port', projectDirectory: repoB, deferFitting: true,
  })
  assert.deepEqual(selectedB.memories.map(memory => memory.id), [userPref.id])
  assert.equal(selectedB.diagnostics.lexical.scanned, 1)
  assert.equal(selectedB.diagnostics.candidateCount, 1)

  const inRepoB = prepareMemoryInjectionContext({
    userId: USER,
    query: 'Redis port',
    projectDirectory: repoB,
    linkDepth: 0,
    touch: false,
  })
  assert.equal(inRepoB.memoryIds.includes(storedA.id), false, 'Repo A project memory must not bleed into Repo B')
  assert.deepEqual(inRepoB.memoryIds, [userPref.id])
  assert.doesNotMatch(inRepoB.text, /Repo A|6380/u)
  assert.match(inRepoB.text, /Always report Redis port numbers/u)
  assert.equal(inRepoB.diagnostics.failed, false)
  assert.equal(inRepoB.diagnostics.retrieval.candidateCount, 1)
  assert.deepEqual(inRepoB.diagnostics.suppressedMemoryIds, [])
})

test('readWorkspaceInstructions loads trusted scoped project directories without WORKSPACE_FS_ENABLED and discovers .claude/CLAUDE.md and modular rules', (t) => {
  const trustedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-rules-trusted-'))
  const untrustedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-rules-untrusted-'))
  t.after(() => {
    clearWorkspaceInstructionsCache()
    fs.rmSync(trustedDir, { recursive: true, force: true })
    fs.rmSync(untrustedDir, { recursive: true, force: true })
  })

  fs.mkdirSync(path.join(trustedDir, '.claude', 'rules'), { recursive: true })
  fs.mkdirSync(path.join(trustedDir, '.gugo', 'rules'), { recursive: true })
  fs.writeFileSync(path.join(trustedDir, '.claude', 'CLAUDE.md'), 'claude dotfile root rule')
  fs.writeFileSync(path.join(trustedDir, '.claude', 'rules', '01-testing.md'), 'always run npm test')
  fs.writeFileSync(path.join(trustedDir, '.gugo', 'rules', '02-style.md'), 'keep files under 600 lines')
  fs.writeFileSync(path.join(untrustedDir, 'AGENTS.md'), 'untrusted repo rule')

  grantLocalPath({ userId: USER, rootPath: trustedDir, accessMode: 'read_write' })
  setWorkspaceTrust({ userId: USER, rootPath: trustedDir, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
  grantLocalPath({ userId: USER, rootPath: untrustedDir, accessMode: 'read_only' })

  // Unset WORKSPACE_FS_ENABLED (Desktop/Web local-grant mode) loads trusted scoped dirs;
  // explicit WORKSPACE_FS_ENABLED='0' still acts as a hard disable switch.
  const envDefaultDesktop = {}
  const loaded = withTurnProjectDirectory({ userId: USER, projectDirectory: trustedDir }, () => (
    readWorkspaceInstructions({ userId: USER, env: envDefaultDesktop })
  ))
  assert.ok(loaded)
  assert.match(loaded.text, /claude dotfile root rule/)
  assert.match(loaded.text, /always run npm test/)
  assert.match(loaded.text, /keep files under 600 lines/)
  assert.equal(loaded.paths.length, 3)

  const explicitlyDisabled = withTurnProjectDirectory({ userId: USER, projectDirectory: trustedDir }, () => (
    readWorkspaceInstructions({ userId: USER, env: { WORKSPACE_FS_ENABLED: '0' } })
  ))
  assert.equal(explicitlyDisabled, null, 'explicit WORKSPACE_FS_ENABLED=0 kill switch must still disable instructions')

  const blocked = withTurnProjectDirectory({ userId: USER, projectDirectory: untrustedDir }, () => (
    readWorkspaceInstructions({ userId: USER, env: envDefaultDesktop })
  ))
  assert.equal(blocked, null, 'untrusted scoped project directory must not elevate repo instructions')
})

test('buildProjectSnapshotBlock and prepareTurnPromptContext inject compact repo metadata for active scoped project directories', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-snapshot-repo-'))
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))

  execFileSync('git', ['init'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true })
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: 'demo-service',
    type: 'module',
    scripts: { test: 'node --test', lint: 'eslint .' },
  }))
  fs.writeFileSync(path.join(repo, 'src', 'index.js'), 'export const ok = true\n')
  execFileSync('git', ['add', 'package.json', 'src/index.js'], { cwd: repo, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true })
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'dirty\n')

  const snap = buildProjectSnapshotBlock({ projectDirectory: repo })
  assert.ok(snap)
  assert.match(snap.text, /^# Project Snapshot/)
  assert.match(snap.text, /demo-service, ESM/)
  assert.match(snap.text, /scripts: test, lint/)
  assert.match(snap.text, /Git: branch .*1 modified\/untracked/)
  assert.match(snap.text, /src\//)
  assert.doesNotMatch(snap.text, /node_modules/)

  const prepared = withTurnProjectDirectory({ userId: USER, projectDirectory: repo }, () => (
    prepareTurnPromptContext({
      userId: USER,
      sessionId: 'snap-session',
      query: 'inspect repo',
      env: { AGENT_INJECT_ENABLED: '0', WORKSPACE_FS_ENABLED: '0' },
    }, {
      prepareSkillsForPrompt: () => [],
      prepareSkillCatalogForPrompt: () => [],
      prepareMemoryInjectionContext: () => ({ text: '', memoryIds: [] }),
      buildSessionsBlock: () => null,
      renderRuntimePromptBlocks: () => ({ blocks: [], errors: [] }),
    })
  ))
  assert.ok(prepared.messages.some((m) => String(m.content).startsWith('# Project Snapshot')))
})
