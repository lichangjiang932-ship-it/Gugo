import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { createUser, closeDb } from '../server/db.js'
import { withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { extractAndStoreAutoMemories } from '../server/services/autoMemoryService.js'
import { prepareMemoryInjectionContext } from '../server/services/memoryContextService.js'
import { consolidateMemoryPass } from '../server/services/memoryConsolidation.js'
import { getMemory, upsertMemory } from '../server/services/memoryStore.js'
import { dispatchMemoryTool } from '../server/utils/memoryTools.js'
import { createAgent } from '../server/services/agentStore.js'

test.after(() => closeDb())
function owner(id) {
  const userId = 'memory-continuity-' + id
  createUser({ id: userId, email: userId + '@fixture.invalid' })
  return userId
}

function remember(userId, projectDirectory, body) {
  return withTurnProjectDirectory({ userId, projectDirectory }, () =>
    dispatchMemoryTool('remember', { title: 'Build policy', type: 'project', body }, { userId }))
}

function learn(userId, projectDirectory, body, title = 'Package choice') {
  return withTurnProjectDirectory({ userId, projectDirectory: path.resolve(projectDirectory) }, () =>
    extractAndStoreAutoMemories({
      userId, messages: [{ role: 'user', content: 'Remember the build policy for future work.' }],
      callModel: async () => JSON.stringify({ memories: [
        { type: 'project', title, body, confidence: 0.9, provenance: { workspace: '/wrong', source: 'manual' } },
      ] }),
    }))
}

test('the same title in two workspaces creates separate identities and a later update finds the right one', () => {
  const userId = owner('writes')
  const a = remember(userId, 'C:/Code/Alpha', 'Alpha compiles with Rust')
  const b = remember(userId, 'C:/Code/Beta', 'Beta uses Python')
  assert.ok(a.ok && b.ok)
  assert.notEqual(a.id, b.id)
  const updated = remember(userId, 'c:\\code\\ALPHA\\', 'Alpha uses Cargo')
  assert.equal(updated.id, a.id)
  assert.equal(updated.updated, true)
  assert.equal(getMemory(userId, b.id).body, 'Beta uses Python')
  const unbound = remember(userId, '', 'Generic guidance')
  assert.notEqual(unbound.id, updated.id)
  assert.notEqual(unbound.id, b.id)
})

test('automatic learning binds to host workspace, ignores model-supplied scope, and respects matching manual notes', async () => {
  const userId = owner('learning')
  const a = await learn(userId, '/a', 'Use the package lock')
  const b = await learn(userId, '/b', 'Use the package lock')
  assert.equal(a.stored[0].frontmatter.workspace, path.resolve('/a'))
  assert.equal(a.stored[0].frontmatter.source, 'auto_chat')
  assert.notEqual(a.stored[0].id, b.stored[0].id)
  const updated = await learn(userId, '/a', 'Use a frozen lockfile')
  assert.equal(updated.stored[0].id, a.stored[0].id)
  assert.equal(getMemory(userId, b.stored[0].id).body, 'Use the package lock')
  remember(userId, path.resolve('/a'), 'Build manually')
  assert.equal((await learn(userId, '/a', 'Automatic override', 'Build policy')).stored.length, 0)
  assert.equal((await learn(userId, '/b', 'Other build policy', 'Build policy')).stored.length, 1)
})

test('unrelated and unselected roots cannot seed recall or gain usage; unscoped preferences stay visible', () => {
  const userId = owner('recall')
  const visible = { id: 'global', type: 'user', body: 'Keep replies concise' }
  const scoped = { id: 'local', type: 'project', pinned: true, body: 'Only Alpha', frontmatter: { workspace: '/repo/Alpha' } }
  for (const projectDirectory of ['', '/repo', '/repo/Alpha/nested', '/repo/alpha', '/repo/Beta']) {
    const touched = []
    const result = prepareMemoryInjectionContext({ userId, projectDirectory }, {
      selectActiveMemoriesForInjection: () => ({ memories: [scoped, visible] }),
      traverseMemoryGraph: ({ seedIds }) => {
        touched.push(...seedIds)
        return { memories: [scoped] }
      },
      buildMemorySystemBlock: rows => rows.map(row => row.body).join(' '),
      touchMemoryUsage: (_, ids) => touched.push(...ids),
    })
    assert.deepEqual(result.memoryIds, ['global'], projectDirectory)
    assert.deepEqual(touched, ['global', 'global'])
    assert.doesNotMatch(result.text, /Alpha/u)
    assert.deepEqual(result.diagnostics.suppressedMemoryIds, ['local'])
  }
  const saved = remember(userId, path.resolve('/repo/Alpha'), 'Build with Meson.')
  const inside = prepareMemoryInjectionContext({ userId, projectDirectory: path.resolve('/repo/Alpha/') + '/', query: 'Meson', touch: false })
  assert.ok(inside.memoryIds.includes(saved.id))
  const generic = prepareMemoryInjectionContext({ userId, query: 'Meson', touch: false })
  assert.ok(!generic.memoryIds.includes(saved.id))
})

test('consolidation never merges or reports contradictions across projects or agents', () => {
  const userId = owner('merge')
  const agentId = createAgent({ userId, name: 'Other', soulMd: 'Other', identityMd: 'Fixture' }).id
  const save = (workspace, body, agentId = null) => upsertMemory({
    userId, type: 'project', title: 'Policy', body, agentId, frontmatter: { workspace },
  })
  const preserved = [save('/a', 'A'), save('/b', 'A'), save('/c', 'C'), save('/a', 'A', agentId)]
  const report = consolidateMemoryPass({ userId, dryRun: false })
  assert.deepEqual(report.removed, [])
  assert.deepEqual(report.contradictions, [])
  assert.ok(preserved.every(item => getMemory(userId, item.id)))
  save('/a/', 'A')
  assert.equal(consolidateMemoryPass({ userId }).merged.length, 1)
})
