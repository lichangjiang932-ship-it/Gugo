import assert from 'node:assert/strict'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { detectArtifactIntent } from '../shared/artifactIntent.js'
import { buildToolResultMessageBundle } from '../server/utils/toolCallResults.js'
import { executeGeneratedArtifactTool } from '../server/services/loop/heuristics/generatedArtifactExecutor.js'
import { getDefaultToolDispatch } from '../server/services/toolDispatchCapabilities.js'
import { knownFailedSideEffectOutcome } from '../server/services/loop/runtimeToolStop.js'
import { encodeSideEffectOutcome } from '../server/services/sideEffectExecutionSerialization.js'
import { createWindowsTreeKillWorkerManager } from '../server/utils/windowsTreeKillRuntime.js'
import { getMcpServerPreset, createMcpServerFromPreset } from '../src/lib/mcpPresets.js'
import { OUTPUT_CONTRACT_TEXT } from '../server/services/outputContractPrompt.js'
import { issueTestSession } from './helpers/testAuth.js'
import { upsertModelProvider } from '../server/services/modelProviderStore.js'
import { getDb } from '../server/db.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { normalizeExternalAppLaunches, recordExternalAppEvidence } from '../server/services/loop/runtime-recordMutationEvidence.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const userId = issueTestSession({ email: 'external-boundaries@example.test' }).userId
upsertModelProvider({ userId, provider: { key: 'local-image-fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:9/v1', models: ['image'], defaultModel: 'image' } })
const transportError = code => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('fixture'), { code }) })

for (const prompt of ['创建一个学生信息视图 V_Student，写出 CREATE VIEW 语句。', 'MySQL 实验：创建视图并查询视图，附实际操作截图。', '在数据库里生成一个成绩视图']) {
  test(`SQL view is not new image production: ${prompt}`, () => assert.equal(detectArtifactIntent(prompt).image, false))
}
for (const prompt of ['绘制一个城市俯视图', '生成数据库 ER 关系图', '创建 SQL 视图，并生成一张封面图片']) {
  test(`actual visual creation stays available: ${prompt}`, () => assert.equal(detectArtifactIntent(prompt).image, true))
}

test('standard MCP images reach next response without durable base64 duplication', () => {
  const result = { ok: true, content: [{ type: 'text', text: 'Active window: Fixture editor' }, { type: 'image', data: PNG, mimeType: 'image/png' }, { type: 'image', data: PNG, mimeType: 'image/png' }] }
  const bundle = buildToolResultMessageBundle({ id: 'mcp-shot', name: 'mcp__windows_desktop__Screenshot' }, result)
  assert.equal(bundle.ephemeralMessages.length, 1)
  assert.equal(bundle.ephemeralMessages[0].content.filter(p => p.type === 'image_url').length, 2)
  assert.doesNotMatch(JSON.stringify(bundle.durableMessages), new RegExp(PNG.slice(0, 40)))
  assert.match(JSON.stringify(bundle.durableMessages), /Active window/)
  assert.equal(result.content[1].data, PNG, 'caller result is not mutated')
})

test('durable side-effect ledger also stores MCP image receipts, not screen bytes', () => {
  const encoded = encodeSideEffectOutcome({ ok: true, content: [{ type: 'text', text: 'Active window: Fixture' }, { type: 'image', data: PNG, mimeType: 'image/png' }] })
  assert.equal(encoded.includes(PNG), false)
  assert.equal(JSON.parse(encoded).content[1].captured, true)
})

test('unsupported/invalid MCP images are bounded and not retained as opaque text', () => {
  const bundle = buildToolResultMessageBundle({ id: 'bad-shot', name: 'mcp__windows_desktop__Screenshot' }, { ok: true, content: [{ type: 'image', mimeType: 'image/svg+xml', data: 'DO_NOT_PERSIST_INVALID_IMAGE' }] })
  assert.equal(bundle.ephemeralMessages.length, 0)
  assert.doesNotMatch(JSON.stringify(bundle.durableMessages), /DO_NOT_PERSIST_INVALID_IMAGE/)
})

async function generationFailure(fetchImpl) {
  try { await executeGeneratedArtifactTool({ toolDispatch: getDefaultToolDispatch(), name: 'generate_image', args: { prompt: 'fixture', fetchImpl }, job: { userId }, step: {}, requiresLocalArtifactDelivery: false }) }
  catch (error) { return error }
  throw Error('Expected failure')
}

test('trusted initial image connection refusal is known not executed', async () => {
  const error = await generationFailure(async () => { throw transportError('ECONNREFUSED') })
  assert.ok(knownFailedSideEffectOutcome(error))
  assert.equal(knownFailedSideEffectOutcome(error).code, 'IMAGE_REQUEST_NOT_SENT')
})

test('missing image provider fails before dispatch instead of asking about unknown generation', async () => {
  const noProviderUser = issueTestSession({ email: 'no-image-provider@example.test' }).userId
  let failure
  try { await executeGeneratedArtifactTool({ toolDispatch: getDefaultToolDispatch(), name: 'generate_image', args: { prompt: 'fixture' }, job: { userId: noProviderUser }, step: {} }) }
  catch (error) { failure = error }
  assert.ok(knownFailedSideEffectOutcome(failure))
})

test('already-cancelled image work does not dispatch a generation request', async () => {
  const controller = new AbortController()
  controller.abort()
  let requests = 0, failure
  try { await executeGeneratedArtifactTool({ toolDispatch: getDefaultToolDispatch(), name: 'generate_image', args: { prompt: 'fixture', fetchImpl: async () => { requests++; throw Error('must not fetch') } }, job: { userId }, step: {}, signal: controller.signal }) }
  catch (error) { failure = error }
  assert.equal(requests, 0)
  assert.equal(failure.name, 'AbortError')
})

test('a connection reset after dispatch is still unknown', async () => {
  const error = await generationFailure(async () => { throw transportError('ECONNRESET') })
  assert.equal(knownFailedSideEffectOutcome(error), null)
})

test('refused redirect destination does not prove the initial POST was unexecuted', async () => {
  let calls = 0
  const error = await generationFailure(async () => ++calls === 1
    ? new Response(null, { status: 307, headers: { location: '/elsewhere' } })
    : Promise.reject(transportError('ECONNREFUSED')))
  assert.equal(calls, 2)
  assert.equal(knownFailedSideEffectOutcome(error), null)
})

test('image generated but download refused remains unknown, not safe to regenerate', async () => {
  let calls = 0
  const error = await generationFailure(async () => ++calls === 1
    ? Response.json({ data: [{ url: 'https://image.fixture/image.png' }] })
    : Promise.reject(transportError('ECONNREFUSED')))
  assert.equal(calls, 2)
  assert.equal(knownFailedSideEffectOutcome(error), null)
})

test('Windows isolation worker uses an explicit physical cwd rather than ASAR inheritance', async t => {
  const child = new EventEmitter()
  Object.assign(child, { pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} })
  let options
  const manager = createWindowsTreeKillWorkerManager({ spawnProcess: (_p, _a, opts) => { options = opts; return child }, workerArgs: [], workerPayload: null })
  t.after(() => manager.shutdown())
  const pending = manager.ready()
  child.stdout.write('READY\t2\n')
  await pending
  assert.equal(options.cwd, path.dirname(process.execPath))
})

test('desktop MCP is opt-in, version-pinned, telemetry-off and never auto-approved', () => {
  const preset = createMcpServerFromPreset('windows-desktop')
  assert.ok(preset)
  assert.deepEqual(preset.autoApprove, [])
  assert.equal(preset.transport, 'stdio')
  assert.ok(preset.args.some(s => s === 'windows-mcp==0.8.8'))
  assert.equal(preset.env.ANONYMIZED_TELEMETRY, 'false')
  assert.equal(preset.env.WINDOWS_MCP_CONTROL_POLICY, 'strict')
  assert.equal(getMcpServerPreset('windows-desktop').official, false)
  assert.doesNotMatch(preset.env.WINDOWS_MCP_TOOLS, /PowerShell|Registry|FileSystem|Clipboard/)
})

test('response contract asks for evidence and concise status, not public internal reasoning', () => {
  assert.doesNotMatch(OUTPUT_CONTRACT_TEXT, /what you are thinking and why|Each round has exactly this shape/)
  assert.match(OUTPUT_CONTRACT_TEXT, /submitted.*not.*completed/i)
  assert.match(OUTPUT_CONTRACT_TEXT, /window/i)
})

function toolCall(id, name, args) { return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } } }
const spec = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', additionalProperties: true } } })

async function launchTurn({ inspect = false, window = 'MySQL Workbench 8.0 CE' } = {}) {
  let round = 0
  return runToolsLoop({
    job: { id: `launch-${inspect}-${window}`, userId, origin: 'api', prompt: '启动 MySQL Workbench 应用窗口', userPrompt: '启动 MySQL Workbench 应用窗口' },
    step: { id: 'launch-step', kind: 'chat' },
    messages: [{ role: 'user', content: '启动 MySQL Workbench 应用窗口' }],
    toolSpecs: [spec('bash_background'), spec('mcp__windows_desktop__Snapshot')],
    maxIters: 4, enableToolHooks: false, saveCheckpoint: async () => true,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'approved-fixture' }),
    runModel: async () => {
      if (++round === 1) return { content: '', toolCalls: [toolCall('launch', 'bash_background', { command: 'cmd /c start "" "C:\\Apps\\MySQL Workbench 8.0 CE.lnk"' })] }
      if (inspect && round === 2) return { content: '', toolCalls: [toolCall('inspect', 'mcp__windows_desktop__Snapshot', {})] }
      return { content: 'MySQL Workbench 已启动。', toolCalls: [] }
    },
    executeTool: async ({ name }) => name === 'bash_background'
      ? { ok: true, processId: 'launcher-shell', pid: 1234, status: 'running' }
      : { ok: true, content: [{ type: 'text', text: `Active window: ${window}` }] },
  })
}

test('background shell running cannot complete an application launch task', async () => {
  const result = await launchTurn()
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'execution_evidence_missing')
})

test('an unrelated window cannot verify the requested application', async () => {
  assert.equal((await launchTurn({ inspect: true, window: 'Notepad' })).incomplete, true)
})

test('restored launch debt is not cleared by file text, launcher pid or unrelated MCP prose', () => {
  const s = { externalAppLaunches: normalizeExternalAppLaunches([{ label: 'MySQL Workbench 8.0 CE', verified: false }]) }
  recordExternalAppEvidence(s, { name: 'process_list' }, { ok: true, processes: [{ status: 'running' }] })
  recordExternalAppEvidence(s, { name: 'read_file' }, { ok: true, content: [{ type: 'text', text: 'Active window: MySQL Workbench' }] })
  recordExternalAppEvidence(s, { name: 'mcp__windows_desktop__Snapshot' }, { ok: true, content: [{ type: 'text', text: 'Requested MySQL Workbench, but Active Window: Notepad' }] })
  assert.equal(s.externalAppLaunches[0].verified, false)
  recordExternalAppEvidence(s, { name: 'mcp__windows_desktop__Snapshot' }, { ok: true, content: [{ type: 'text', text: 'Active Window: MySQL Workbench' }] })
  assert.equal(s.externalAppLaunches[0].verified, true)
})

test('trusted image refusal finishes the real loop side-effect record as failure, not unknown', async t => {
  let requests = 0, round = 0
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw transportError('ECONNREFUSED') })
  const result = await runToolsLoop({
    job: { id: 'real-image-refusal-fixture', userId, origin: 'api', prompt: '生成一张封面图片' },
    step: { id: 'image-step', kind: 'chat' }, messages: [{ role: 'user', content: '生成一张封面图片' }],
    toolSpecs: [SERVER_TOOL_SPECS.find(spec => spec.function.name === 'generate_image')],
    maxIters: 2, enableToolHooks: false, saveCheckpoint: async () => true,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'approved-image-fixture' }),
    runModel: async () => ++round === 1
      ? { content: '', toolCalls: [toolCall('image-refused', 'generate_image', { prompt: 'fixture' })] }
      : { content: '图片服务当前不可用。', toolCalls: [] },
  })
  assert.equal(requests, 1)
  assert.equal(result.incomplete, true)
  assert.notEqual(result.reason, 'side_effect_outcome_unknown')
  const receipts = getDb().prepare('SELECT status, outcome_json FROM side_effect_executions WHERE owner_id = ? AND job_id = ?').all(userId, 'real-image-refusal-fixture')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].status, 'failed')
  assert.equal(JSON.parse(receipts[0].outcome_json).code, 'IMAGE_REQUEST_NOT_SENT')
})

test('authorized MCP target-window readback can verify the launch', async () => {
  const result = await launchTurn({ inspect: true })
  assert.notEqual(result.incomplete, true, JSON.stringify(result))
})
