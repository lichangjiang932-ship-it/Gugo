import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as XLSX from '@e965/xlsx'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-selected-delivery-')))
assert.equal(path.dirname(root), tmp)
const project = path.join(root, 'project')
const alternate = path.join(root, 'alternate')
const denied = path.join(root, 'denied')
const cache = path.join(root, 'artifacts')
for (const directory of [project, alternate, denied, cache]) fs.mkdirSync(directory)
process.env.APP_DATA_DIR = path.join(root, 'data')
process.env.APP_DB_PATH = path.join(root, 'data', 'app.db')
process.env.APP_CONFIG_PATH = path.join(root, 'config.json')
process.env.GUGO_LOAD_DOTENV = '0'
process.env.ARTIFACT_DIR = cache
process.env.WORKSPACE_ROOT = project
process.env.WORKSPACE_SHARED_TRUSTED = '0'
delete process.env.GUGO_CLI_WORKSPACE_ROOT

const { closeDb, createUser } = await import('../server/db.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
const { readArtifactSourceSnapshot } = await import('../server/services/artifactSourceStore.js')
const {
  grantLocalPath, resolveTurnProjectDirectory, withTurnProjectDirectory,
  setDefaultOutputDirectory, getScopedSelectedProjectDirectory,
} = await import('../server/services/localFileAccessService.js')
const { setWorkspaceTrust } = await import('../server/services/workspaceTrustService.js')
const { createJobWorkspaceBinding, withJobWorkspaceBinding } = await import('../server/services/jobWorkspaceBinding.js')
const { recoverTurnDirectory } = await import('../server/services/turnExistingEditBinding.js')
const { createTurnSchedulingRuntime } = await import('../server/services/turnSchedulingRuntime.js')

test.after(() => {
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-selected-delivery-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

const userId = 'selected-project-delivery-user'
const sessionId = 'selected-project-delivery-session'
createUser({ id: userId, email: 'selected-project-delivery@example.invalid' })
upsertSession({ id: sessionId, userId, title: 'Selected project fixture', workspacePath: project })
for (const rootPath of [project, alternate, cache]) {
  grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  setWorkspaceTrust({ userId, rootPath, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
}
setDefaultOutputDirectory({ userId, rootPath: alternate })
const selected = resolveTurnProjectDirectory({ userId, workspacePath: project })
const make = async (id, hint, prompt = 'Create a sample spreadsheet.') => executeServerTool({
  name: 'create_xlsx',
  args: { title: id, sheets: [{ name: 'Samples', rows: [['Total', 24], ['Example', 7]] }],
    ...(hint === undefined ? {} : { output_directory: hint }) },
  job: { id, userId, sessionId, origin: 'chat', prompt, userPrompt: prompt },
  step: { id, kind: 'chat' },
  allowedArtifactTools: new Set(['create_xlsx']),
  requiresLocalArtifactDelivery: true,
})
const inProject = (operation) => withTurnProjectDirectory({ userId, ...selected }, operation)
const verify = (receipt, expectedDirectory) => {
  assert.equal(receipt.ok, true, receipt.error)
  assert.equal(receipt.deliveryStatus, 'delivered')
  assert.equal(receipt.deliveryMetadataPersisted, true)
  assert.equal(receipt.localPath, receipt.path)
  assert.equal(receipt.outputPath, receipt.path)
  assert.equal(path.dirname(receipt.path), expectedDirectory)
  const delivered = fs.readFileSync(receipt.path)
  const managed = fs.readFileSync(path.join(cache, receipt.filename))
  assert.deepEqual(delivered, managed)
  assert.equal(receipt.size, delivered.length)
  const record = readArtifactSourceSnapshot(receipt.artifactId)
  assert.equal(record.deliveryPath, receipt.path)
  assert.equal(record.deliveryDigest, crypto.createHash('sha256').update(delivered).digest('hex'))
  const workbook = XLSX.read(delivered, { type: 'buffer' })
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets.Samples, { header: 1 }), [['Total', 24], ['Example', 7]])
}

test('host-selected project wins over an authorized alternate directory and managed cache hints', async () => {
  assert.equal(selected.defaultOutputDirectory, project)
  for (const [id, hint] of [['alternate-hint', alternate], ['cache-hint', cache], ['traversal-hint', '../alternate']]) {
    const receipt = await inProject(() => make(id, hint))
    assert.equal(receipt.outputDirectoryAdjusted, true)
    verify(receipt, project)
  }
  assert.deepEqual(fs.readdirSync(alternate), [])
})

test('a scoped, nested project directory remains valid; outside junction traversal does not', async () => {
  const nested = await inProject(() => make('nested-hint', 'reports/monthly'))
  verify(nested, path.join(project, 'reports', 'monthly'))
  assert.equal(nested.outputDirectoryAdjusted, undefined)
  const junction = path.join(project, 'external-link')
  fs.symlinkSync(alternate, junction, 'junction')
  const escape = await inProject(() => make('junction-hint', path.join(junction, 'reports')))
  assert.equal(escape.outputDirectoryAdjusted, true)
  verify(escape, project)
  assert.equal(fs.existsSync(path.join(alternate, 'reports')), false)
})

test('explicit user destination has priority and must remain independently authorized', async () => {
  const receipt = await inProject(() => make('explicit-destination', cache, `Create a spreadsheet and save to "${alternate}"`))
  verify(receipt, alternate)
  assert.equal(receipt.outputDirectoryAdjusted, undefined)
  const rejected = await inProject(() => make('denied-destination', project, `Create a spreadsheet and save to "${denied}"`))
  assert.equal(rejected.ok, false)
  assert.equal(rejected.deliveryStatus, 'managed_only')
  assert.equal(fs.readdirSync(denied).length, 0)
  assert.equal(rejected.path, undefined)
})

test('a nonselected configured default caller retains legitimate authorized alternate hints', async () => {
  const noSelection = resolveTurnProjectDirectory({ userId })
  assert.equal(noSelection.workspacePath, null)
  const receipt = await withTurnProjectDirectory({ userId, ...noSelection }, () => make('unselected-hint', project))
  assert.equal(receipt.outputDirectoryAdjusted, undefined)
  verify(receipt, project)
})

test('the saved scope is reapplied on recovery, without consulting a new default directory', async () => {
  const recovered = await recoverTurnDirectory({ resolveProjectDirectory: resolveTurnProjectDirectory }, userId, {
    workspacePath: selected.workspacePath, projectDirectory: selected.projectDirectory,
  })
  const active = new Map()
  const scheduling = new Set()
  let observed
  const schedule = createTurnSchedulingRuntime({
    active, scheduling, leaseReleaseRetries: new Set(), isClosing: () => false,
    acquireLease: async () => ({ controller: new AbortController(), release: async () => {} }),
    runWithProjectDirectory: withTurnProjectDirectory,
    executeTurn: async () => { observed = { scope: getScopedSelectedProjectDirectory({ userId }), receipt: await make('resumed-selection', alternate) } },
  })
  assert.equal(await schedule({ userId, sessionId, turnId: 'recovered', ...recovered }), true)
  await Promise.all([...active.values()].map(entry => entry.promise))
  assert.equal(observed.scope, project)
  verify(observed.receipt, project)
  assert.equal(observed.receipt.outputDirectoryAdjusted, true)
})

test('a persisted selected job binding supplies the same project fence', async () => {
  const workspaceBinding = createJobWorkspaceBinding({ userId, workspacePath: project })
  assert.equal(workspaceBinding.selectedProject, true)
  const receipt = await withJobWorkspaceBinding({ userId, workspaceBinding }, () => make('job-selected-hint', alternate))
  verify(receipt, project)
  assert.equal(receipt.outputDirectoryAdjusted, true)
})
