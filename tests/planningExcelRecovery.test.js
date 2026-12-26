import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as XLSX from '@e965/xlsx'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-plan-excel-')))
assert.equal(path.dirname(root), tmp)
assert.match(path.basename(root), /^gugo-plan-excel-[a-zA-Z0-9]+$/u)
const workspace = path.join(root, 'workspace')
const output = path.join(root, 'output')
fs.mkdirSync(workspace)
fs.mkdirSync(output)
process.env.APP_DATA_DIR = path.join(root, 'data')
process.env.APP_DB_PATH = path.join(root, 'data', 'app.db')
process.env.APP_CONFIG_PATH = path.join(root, 'config.json')
process.env.GUGO_LOAD_DOTENV = '0'
process.env.ARTIFACT_DIR = path.join(root, 'artifacts')
process.env.WORKSPACE_ROOT = workspace

const { createUser, closeDb } = await import('../server/db.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { grantLocalPath, withTurnProjectDirectory } = await import('../server/services/localFileAccessService.js')
const { listSessionTurnArtifacts } = await import('../server/services/turnArtifactStore.js')
const { getArtifactDir } = await import('../server/services/artifactGen.js')

test.after(() => {
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-plan-excel-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const response = (id, name, args) => ({ content: '', finishReason: 'tool_calls', toolCalls: [toolCall(id, name, args)] })

test('completed conflicting first-step plan is corrected once and a real Excel workbook is delivered', async () => {
  const userId = 'planning-excel-user'
  const sessionId = 'planning-excel-session'
  const turnId = 'planning-excel-turn'
  createUser({ id: userId, email: 'planning-excel@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Planning Excel fixture' })
  for (const rootPath of [workspace, output]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  const prompt = 'Create a sample Excel workbook with a header and two example rows.'
  const todos = ['Plan example rows', 'Create Excel workbook', 'Verify and deliver'].map((content, n) => ({
    content, activeForm: content, status: n === 0 ? 'in_progress' : 'pending',
  }))
  const conflicting = [
    toolCall('plan-three', 'manage_todos', { todos, update: 'Plan, create, verify.', next_tool: 'search_tools' }),
    toolCall('plan-one', 'manage_todos', { todos: todos.slice(0, 1), update: 'Prepare the workbook.', next_tool: 'search_tools' }),
  ]
  const requests = [], checkpoints = [], publicText = [], scheduled = []
  const rows = [['Item', 'Count'], ['Example A', 2], ['Example B', 3]]
  const result = await withTurnProjectDirectory({ userId, projectDirectory: workspace, defaultOutputDirectory: output }, () =>
    runToolsLoop({
      job: { id: turnId, userId, sessionId, origin: 'chat', prompt, userPrompt: prompt },
      step: { id: 'plan-excel-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
      toolSpecs: SERVER_TOOL_SPECS.filter(spec => ['manage_todos', 'search_tools', 'list_directory', 'create_xlsx', 'set_deliverables'].includes(spec.function.name)),
      intentMode: 'execute', loopPolicyMode: 'light', maxIters: 10, enableToolHooks: false,
      saveCheckpoint: async state => { checkpoints.push(structuredClone(state)); return true },
      requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture' }),
      onModelDelta: async delta => publicText.push(delta.text),
      onToolCall: async call => scheduled.push(call.id),
      runModel: async request => {
        requests.push({ id: request.modelRequestId, tools: request.tools.map(t => t.function.name), single: request.singlePhysicalAttempt, choice: request.toolChoice })
        const last = request.messages.findLast(m => m.role === 'tool')
        if (requests.length === 1) {
          assert.deepEqual(requests[0].tools, ['manage_todos'])
          assert.ok(!request.tools[0].function.parameters.properties.next_tool.enum?.includes('search_tools'))
          await request.onTextDelta?.('Discardable initial plan narration.')
          await request.onToolCallProgress?.({ toolArgumentsChars: 100 })
          return { content: 'Discardable initial plan narration.', finishReason: 'tool_calls', toolCalls: conflicting }
        }
        if (requests.length === 2) {
          assert.equal(last, undefined)
          assert.deepEqual(requests[1].tools, ['manage_todos'])
          assert.equal(request.singlePhysicalAttempt, true)
          assert.equal(request.toolChoice, undefined)
          assert.ok(request.messages.some(m => m.role === 'system' && m.content.includes('conflicting checklists')))
          assert.equal(scheduled.length, 0)
          return response('correct-plan', 'manage_todos', { todos, next_tool: 'auto', update: 'Create one sample workbook.' })
        }
        const receipt = JSON.parse(last.content)
        assert.equal(receipt.ok, true, last.name + ': ' + receipt.code)
        if (last.tool_call_id === 'correct-plan') {
          assert.ok(request.tools.some(t => t.function.name === 'create_xlsx'))
          return response('generate-workbook', 'create_xlsx', { title: 'Planning Recovery Workbook', sheets: [{ name: 'Samples', rows }] })
        }
        if (last.name === 'create_xlsx') return response('deliver-workbook', 'set_deliverables', { artifact_ids: [receipt.artifactId] })
        if (last.name === 'set_deliverables') return response('done-checklist', 'manage_todos', { todos: todos.map(t => ({ ...t, status: 'completed' })) })
        return { content: 'The sample workbook is ready.', toolCalls: [], finishReason: 'stop' }
      },
    }))
  assert.ok(!result.incomplete, result.reason)
  assert.equal(result.workCyclePlanning, 'succeeded')
  assert.notEqual(requests[0].id, requests[1].id)
  assert.ok(!publicText.join('').includes('Discardable initial plan narration.'))
  assert.deepEqual(scheduled, ['correct-plan', 'generate-workbook', 'deliver-workbook', 'done-checklist'])
  const initial = checkpoints.find(s => s.modelInvocation?.id === requests[0].id && s.modelInvocation.status === 'completed')
  assert.deepEqual(initial.modelInvocation.response.toolCalls, conflicting)
  assert.equal(initial.toolCalls.length, 0)
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0].type, 'xlsx')
  assert.deepEqual(result.deliveryArtifactIds, [artifacts[0].id])
  const workbook = XLSX.read(fs.readFileSync(path.join(getArtifactDir(), artifacts[0].filename)), { type: 'buffer' })
  assert.deepEqual(workbook.SheetNames, ['Samples'])
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets.Samples, { header: 1 }), rows)
  assert.ok(result.acceptanceReport?.some(criterion => criterion.check_type === 'artifact'
    && criterion.status === 'passed' && criterion.description.includes('XLSX')))
  assert.ok(result.acceptanceReport.every(criterion => criterion.status === 'passed'))
})
