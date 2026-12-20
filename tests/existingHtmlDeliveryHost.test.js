import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-existing-handoff-')))
const dir = path.join(root, 'project')
const out = path.join(root, 'deliveries')
fs.mkdirSync(dir)
fs.mkdirSync(out)
process.env.APP_DATA_DIR = path.join(root, 'data')
process.env.ARTIFACT_DIR = path.join(root, 'artifacts')
process.env.WORKSPACE_ROOT = dir

const { closeDb, createUser } = await import('../server/db.js')
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { withTurnProjectDirectory, grantLocalPath } = await import('../server/services/localFileAccessService.js')
const { createTurnResolutionRuntime } = await import('../server/services/turnResolutionRuntime.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { getArtifactDir } = await import('../server/services/artifactGen.js')
const { listSessionTurnArtifacts } = await import('../server/services/turnArtifactStore.js')
const { callStreamingModelWithTools } = await import('../server/adapters/modelProxy.js')

test.after(() => {
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-existing-handoff-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

const name = 'pelican-bicycle.html'
const header = '<!doctype html>\n<html><head><title>Bicycle</title></head><body><main>\n'
const footer = '\n</main></body></html>'
const lines = 'a'.repeat(48).concat('\n').repeat(1627)
const html = header + lines + 'b'.repeat(88530 - lines.length - header.length - footer.length) + footer
const target = path.join(dir, name)
const prompt = '请生成一个单文件、自包含的 HTML 页面，画面中是一辆自行车。必须有车轮，必须有车架，必须离线运行。'
const freshHtml = '<!doctype html><html><head><title>New bicycle</title></head><body><main>A new bicycle</main></body></html>'

function call(id, tool, args) {
  return { content: '', toolCalls: [
    { id, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } },
  ] }
}

test('real host pauses once, reopens the exact 88,530-byte original and delivers a distinct authorized artifact', () => runCase(true))
test('real host regeneration blocks a copied draft and selects only the fresh HTML', () => runCase(false))

for (const policy of ['guided', 'light']) {
  test(policy + ' page request plans, drafts and delivers a real file with host acceptance', () => runShortPage(policy))
}

async function runShortPage(loopPolicyMode) {
  const userId = 'short-page-user-' + loopPolicyMode
  const sessionId = 'short-page-session-' + loopPolicyMode
  const userPrompt = '用svg画一个鹈鹕骑自行车的html网站'
  createUser({ id: userId, email: userId + '@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Short page' })
  for (const rootPath of [dir, out]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  const todos = ['绘制 SVG', '交付网页'].map((content, index) => ({
    content, activeForm: content, status: index ? 'pending' : 'in_progress',
  }))
  const requests = []
  const limits = []
  const parts = ['<!doctype html><html><head><title>骑行</title></head><body>',
    '<svg viewBox="0 0 500 300"><circle id="wheel" r="10"/></svg>',
    '<script>document.getElementById("wheel").setAttribute("cx", "10")</script></body></html>']
  const checkpoints = []
  const result = await withTurnProjectDirectory({ userId, projectDirectory: dir, defaultOutputDirectory: out },
    () => runToolsLoop({
      job: { id: 'short-page-turn-' + loopPolicyMode, userId, sessionId, origin: 'chat', prompt: userPrompt, userPrompt },
      step: { id: 'short-page-step', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
      intentMode: 'auto', loopPolicyMode, toolSpecs: SERVER_TOOL_SPECS, maxIters: 16,
      requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
      enableToolHooks: false,
      saveCheckpoint: async state => { checkpoints.push(structuredClone(state)); return true },
      runModel: async request => {
        const { tools, messages } = request
        requests.push(tools.map(tool => tool.function.name))
        const last = messages.findLast(message => message.role === 'tool')
        if (!last) return call('plan', 'manage_todos', { todos, update: '先绘图，再检查成品。', next_tool: 'auto' })
        const receipt = JSON.parse(last.content)
        assert.equal(receipt.ok, true, last.name + ' ' + receipt.code)
        if (requests.length === 2) {
          limits.push(tools[0].function.parameters.properties.text.maxLength)
          const reasoning_content = Array.from({ length: 200 }, (_, n) => createHash('sha256').update('step-' + n).digest('hex')).join('')
          return callStreamingModelWithTools({ ...request, reasoningStepMaxChars: 12000,
            env: { MODEL_BASE_URL: 'https://model.invalid/v1', MODEL_NAME: 'draft-test', MODEL_EXECUTION_REASONING_MAX_CHARS: '96000' },
            fetchImpl: async () => new Response(new ReadableStream({
              start(controller) {
                const frame = { choices: [{ delta: { reasoning_content }, finish_reason: null }] }
                controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
              },
            }), { headers: { 'content-type': 'text/event-stream' } }),
          })
        }
        if (requests.length <= 5) {
          const spec = tools[0].function
          assert.equal(spec.name, 'draft_text')
          const key = spec.parameters.properties.key.enum[0]
          if (requests.length === 3) {
            assert.equal(request.singlePhysicalAttempt, true)
            limits.push(spec.parameters.properties.text.maxLength)
          }
          return call('part-' + key, 'draft_text', { key, text: parts[requests.length - 3] })
        }
        if (last.name === 'draft_text') return call('publish', 'create_html_app', { title: 'Short page', html: '@draft(page_head,page_body,page_end)' })
        if (last.name === 'create_html_app') return call('select', 'set_deliverables', { artifact_ids: [receipt.artifactId] })
        if (last.name === 'set_deliverables') return call('done', 'manage_todos', {
          todos: todos.map(todo => ({ ...todo, status: 'completed' })),
        })
        return { content: '网页已生成。', toolCalls: [] }
      },
    }))
  assert.deepEqual(requests.slice(0, 5), [['manage_todos'], ['draft_text'], ['draft_text'], ['draft_text'], ['draft_text']])
  assert.ok(limits[1] < limits[0] && limits[0] < 24000)
  assert.ok(!result.incomplete, result.reason)
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 1)
  assert.deepEqual(result.deliveryArtifactIds, [artifacts[0].id])
  assert.equal(fs.readFileSync(path.join(getArtifactDir(), artifacts[0].filename), 'utf8'), parts.join(''))
  assert.ok(checkpoints.some(item => item.completionGuards.acceptance?.criteria[0]?.status === 'pending'))
  assert.equal(result.acceptanceReport[0].status, 'passed')
  assert.deepEqual(checkpoints.at(-1).final.acceptanceReport, result.acceptanceReport)
}

test('HTML and Word: long live reasoning reaches both real writers without cancelling or replaying the model', async () => {
  const userId = 'dual-owner', sessionId = 'dual-session', turnId = 'dual-turn'
  const userPrompt = '写一个html和word再介绍一下'
  const modelName = 'group/deepseek'
  createUser({ id: userId, email: 'dual@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Two artifacts' })
  for (const rootPath of [dir, out]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  const todos = ['整理资料', '制作网页', '生成 Word', '交付'].map((content, index) => ({
    content, activeForm: content, status: index ? 'pending' : 'in_progress',
  }))
  const reasoning = Array.from({ length: 1600 }, (_, i) => createHash('sha256').update('dual-' + i).digest('hex')).join('')
  const frame = (delta, finish_reason = null, usage) => new TextEncoder().encode('data: ' + JSON.stringify({
    choices: [{ index: 0, delta, finish_reason }], usage,
  }) + '\n\n')
  const ids = [], windows = []
  let generations = 0, cancelled = 0, deliveredChars = 0
  const result = await withTurnProjectDirectory({ userId, projectDirectory: dir, defaultOutputDirectory: out }, () => runToolsLoop({
    job: { id: turnId, userId, sessionId, origin: 'chat', prompt: userPrompt, userPrompt, modelName,
      actionProfile: { model: modelName, fixedEffort: 'max' } },
    step: { id: 'dual', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
    loopPolicyMode: 'light', intentMode: 'auto', toolSpecs: SERVER_TOOL_SPECS, maxIters: 12,
    contextWindow: 1000000, enableToolHooks: false, saveCheckpoint: async () => true,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
    runModel: async request => {
      windows.push(request.reasoningStepMaxChars)
      const last = request.messages.findLast(m => m.role === 'tool')
      if (!last) return call('plan', 'manage_todos', { todos, next_tool: 'auto', update: '先整理资料，再分别制作和交付。' })
      const receipt = JSON.parse(last.content)
      assert.equal(receipt.ok, true, receipt.code)
      if (last.name === 'create_html_app' || last.name === 'create_docx') ids.push(receipt.artifactId)
      if (last.name === 'create_docx') return call('delivery', 'set_deliverables', { artifact_ids: ids })
      if (last.name === 'set_deliverables') return call('finish', 'manage_todos', { todos: todos.map(t => ({ ...t, status: 'completed' })) })
      if (ids.length === 2) return { content: '网页和 Word 文档已交付。', toolCalls: [] }
      const writer = ids.length ? 'create_docx' : 'create_html_app'
      assert.ok(request.tools.some(tool => tool.function.name === writer))
      const args = ids.length ? { title: 'Report', paragraphs: [{ text: 'Example report' }] } : { title: 'Web', html: freshHtml }
      const response = await callStreamingModelWithTools({ ...request, modelName, budgetScope: { userId, sessionId, turnId },
        env: { MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', MODEL_NAME: modelName, MODEL_API_KEY: 'test' },
        onReasoningDelta: delta => { deliveredChars += delta.length },
        fetchImpl: async (url, init) => {
          if (url.endsWith('/models')) return Response.json({ data: [{ id: modelName, magpie_label: 'fixture',
            context_window: 1000000, max_output_tokens: 393216, reasoning_levels: ['max'] }] })
          const body = JSON.parse(init.body)
          assert.equal(body.max_tokens, 131072)
          assert.equal(body.reasoning_effort, 'max')
          generations++
          let timer
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(frame({ reasoning_content: reasoning }))
              timer = setTimeout(() => {
                controller.enqueue(frame({ tool_calls: [{ index: 0, id: writer, type: 'function',
                  function: { name: writer, arguments: JSON.stringify(args) } }] }, 'tool_calls', {
                  prompt_tokens: 6000, completion_tokens: 43000, completion_tokens_details: { reasoning_tokens: 42000 },
                }))
                controller.close()
              }, 350)
            },
            cancel() { clearTimeout(timer); cancelled++ },
          }), { headers: { 'content-type': 'text/event-stream' } })
        },
      })
      assert.equal(response.finishReason, 'tool_calls')
      assert.equal(response.usage.reasoningTokens, 42000)
      assert.equal(response.usage.completionTokens, 43000)
      assert.equal(response.budgetFailure, undefined)
      return response
    },
  }))
  assert.ok(!result.incomplete, result.reason)
  assert.ok(windows.every(value => value === undefined), JSON.stringify(windows))
  assert.equal(generations, 2)
  assert.equal(cancelled, 0)
  assert.equal(deliveredChars, reasoning.length * 2)
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 2)
  assert.deepEqual(new Set(result.deliveryArtifactIds), new Set(artifacts.map(item => item.id)))
  for (const item of artifacts) {
    const bytes = fs.readFileSync(path.join(getArtifactDir(), item.filename))
    if (item.filename.endsWith('.html')) assert.equal(bytes.toString(), freshHtml)
    else assert.equal(bytes.toString('ascii', 0, 2), 'PK')
  }
})

test('a report without a configured search provider can use authorized URLs without advertising broken search', async () => {
  const userId = 'report-owner', sessionId = 'report-session'
  createUser({ id: userId, email: 'report@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Research' })
  const userPrompt = '请联网搜索资料并制作一份 PPT 报告，核实来源。'
  const todos = ['核对来源', '生成报告'].map((content, index) => ({
    content, activeForm: content, status: index ? 'pending' : 'in_progress',
  }))
  for (const rootPath of [dir, out]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  const requests = []
  const result = await withTurnProjectDirectory({ userId, projectDirectory: dir, defaultOutputDirectory: out }, () => runToolsLoop({
    job: { id: 'report-turn', userId, sessionId, origin: 'chat', prompt: userPrompt, userPrompt },
    step: { id: 'report', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
    toolSpecs: SERVER_TOOL_SPECS, intentMode: 'execute', enableToolHooks: false, maxIters: 10,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
    runModel: async ({ tools, messages }) => {
      requests.push(tools.map(tool => tool.function.name))
      const last = messages.findLast(m => m.role === 'tool')
      if (!last) return call('plan', 'manage_todos', { todos, update: '先核对资料。', next_tool: 'auto' })
      if (last.name === 'create_pptx') return call('deliver', 'set_deliverables', { artifact_ids: [JSON.parse(last.content).artifactId] })
      if (last.name === 'set_deliverables') return call('updated', 'manage_todos', { todos: todos.map(t => ({ ...t, status: 'completed' })) })
      if (requests.length === 2) return call('report', 'create_pptx', { title: 'Research', slides: [{
        title: 'Sources', elements: [{ type: 'text', text: 'Fixture', x: 0.08, y: 0.15, w: 0.84, h: 0.3 }],
      }] })
      return { content: '演示文稿已生成。', toolCalls: [] }
    },
  }))
  assert.deepEqual(requests[0], ['manage_todos'])
  assert.ok(requests[1].includes('create_pptx') && requests[1].includes('fetch_url'), requests[1].join(','))
  assert.ok(!requests[1].includes('web_search'))
  assert.ok(!result.incomplete, result.reason)
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 1)
  assert.deepEqual(result.deliveryArtifactIds, [artifacts[0].id])
})

test('fixed maximum effort suggests a page template and executes the model checklist before publication', async () => {
  const userId = 'max-only-owner'
  const sessionId = 'max-only-session'
  const userPrompt = '用svg画一个鹈鹕骑自行车的html网站'
  const modelName = 'group/deepseek'
  createUser({ id: userId, email: userId + '@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Max-only' })
  for (const rootPath of [dir, out]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  const requests = []
  const sections = {
    page_head: header, page_body: '<svg viewBox="0 0 10 10">',
    page_section_1: '<rect width="10" height="10" fill="skyblue"/>',
    page_section_2: '<g id="bike"><circle r="3"/></g>',
    page_section_3: '<path d="M0 9H10"/></svg>',
    page_section_4: '<style>#bike{fill:navy}</style>', page_end: footer,
  }
  const keys = Object.keys(sections)
  const drafted = []
  let checklist
  const result = await withTurnProjectDirectory({ userId, projectDirectory: dir, defaultOutputDirectory: out }, () => runToolsLoop({
    job: { id: 'max-only-page', userId, sessionId, origin: 'chat', prompt: userPrompt, userPrompt,
      modelName, actionProfile: { model: modelName, fixedEffort: 'max' } },
    step: { id: 'page', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
    intentMode: 'auto', loopPolicyMode: 'light', toolSpecs: SERVER_TOOL_SPECS, maxIters: 15,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
    enableToolHooks: false,
    runModel: async ({ messages, tools }) => {
      requests.push(tools.map(item => item.function.name))
      const last = messages.findLast(m => m.role === 'tool')
      if (!last) {
        assert.ok(messages.some(m => m.role === 'system' && m.content.includes('Suggested page milestones')))
        const todos = ['设计自行车构图', '绘制车轮', '检查布局', '交付网页'].map((content, index) => ({
          content, activeForm: content, status: index ? 'pending' : 'in_progress',
        }))
        return call('model-plan', 'manage_todos', { todos, update: '先设计自行车构图。', next_tool: 'draft_text' })
      }
      const receipt = JSON.parse(last.content)
      assert.equal(receipt.ok, true, receipt.code)
      if (requests.length === 2) checklist = receipt.todos
      if (tools.length === 1 && tools[0].function.name === 'draft_text') {
        const key = tools[0].function.parameters.properties.key.enum[0]
        drafted.push(key)
        assert.ok(tools[0].function.parameters.properties.text.maxLength <= 3000)
        return call(key, 'draft_text', { key, text: sections[key] })
      }
      if (last.name === 'draft_text') {
        const reference = '@draft(' + keys.join(',') + ')'
        assert.ok(messages.some(m => m.role === 'system' && m.content.includes(reference)))
        return call('publish', 'create_html_app', { title: 'Max page', html: reference })
      }
      if (last.name === 'create_html_app') return call('select', 'set_deliverables', { artifact_ids: [receipt.artifactId] })
      if (last.name === 'set_deliverables') return call('done', 'manage_todos', { todos: checklist.map(item => ({ ...item, status: 'completed' })) })
      return { content: '网页已生成。', toolCalls: [] }
    },
  }))
  assert.deepEqual(requests.slice(0, 2), [['manage_todos'], ['draft_text']])
  assert.equal(checklist[0].content, '设计自行车构图')
  assert.equal(result.workCyclePlanning, 'succeeded')
  assert.deepEqual(drafted, keys)
  assert.equal(checklist.length, 4)
  assert.equal(checklist[0].status, 'in_progress')
  assert.ok(!result.incomplete, result.reason)
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 1)
  assert.deepEqual(result.deliveryArtifactIds, [artifacts[0].id])
  assert.equal(fs.readFileSync(path.join(getArtifactDir(), artifacts[0].filename), 'utf8'), Object.values(sections).join(''))
})

async function runCase(reuse) {
  const userId = 'html-handoff-user-' + reuse
  const sessionId = 'html-handoff-session-' + reuse
  const job = { id: 'handoff-' + reuse, userId, sessionId, origin: 'chat', locale: 'zh', prompt, userPrompt: prompt }
  fs.writeFileSync(target, html)
  createUser({ id: userId, email: userId + '@example.com' })
  upsertSession({ id: sessionId, userId, title: 'HTML handoff' })
  for (const rootPath of [dir, out]) grantLocalPath({ userId, rootPath, accessMode: 'read_write' })
  let checkpoint
  const loop = (runModel, initial = null) => withTurnProjectDirectory({
    userId, projectDirectory: dir, defaultOutputDirectory: out,
  }, () => runToolsLoop({
    job, step: { id: 'html-handoff-step', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    intentMode: 'execute', toolSpecs: SERVER_TOOL_SPECS, maxIters: 16,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'handoff-test' }),
    enableToolHooks: false, runModel,
    loadCheckpoint: async () => initial,
    saveCheckpoint: async state => { checkpoint = structuredClone(state); return true },
  }))
  const observed = []
  const record = messages => {
    const last = messages.findLast(m => m.role === 'tool')
    if (last) {
      const r = JSON.parse(last.content)
      observed.push([last.name, r.ok, r.code, r.scope, r.hasMore, r.publishedFromExisting])
    }
  }
  let calls = 0
  const first = await loop(async ({ messages }) => {
    record(messages)
    calls++
    if (calls === 1) return call('plan', 'manage_todos', {
      todos: ['Read project', 'Deliver page'].map((content, i) => ({
        content, activeForm: content, status: i ? 'pending' : 'in_progress',
      })), next_tool: 'read_file',
    })
    if (calls < 4) return call('read' + calls, 'read_file', { path: name, offset: (calls - 2) * 60, limit: 60 })
    if (calls < 13) return call('copy' + calls, 'draft_text', { key: 'part' + calls, text: html.slice(0, 1700) })
    return { content: '没有完成。', toolCalls: [] }
  })
  assert.equal(first.paused, true, JSON.stringify({ calls, observed, reason: first.reason, final: first.text?.slice(0, 40) }))
  assert.equal(calls, 4)
  assert.ok(checkpoint.final.existingHtmlOffer)
  assert.equal(listSessionTurnArtifacts({ userId, sessionId }).length, 0)
  const restored = createTurnResolutionRuntime({ normalizePath: p => path.resolve(p) }).applyToCheckpoint(checkpoint, {
    pausedSequence: 42, resolution: { type: 'clarification_response', response: reuse ? '交付 ' + name : '重新生成', paused_sequence: 42 },
  })
  let publications = 0
  let oldAttempted = false
  const finished = await loop(async ({ messages, tools }) => {
    record(messages)
    const source = tools?.find(t => t.function.name === 'create_html_app')?.function.parameters.properties.html.enum?.[0]
    if (!reuse && !oldAttempted) {
      assert.equal(source, undefined)
      oldAttempted = true
      return call('repeat', 'draft_text', { key: 'part4', text: html.slice(0, 1700) })
    }
    if (!reuse && !publications) {
      assert.equal(source, undefined)
      publications++
      return call('new', 'create_html_app', { title: 'Fresh bicycle', html: freshHtml })
    }
    if (source && !publications) {
      publications++
      return call('publish', 'create_html_app', { title: 'Bicycle', html: source })
    }
    const last = messages.findLast(m => m.role === 'tool')
    if (!reuse && last?.name === 'create_html_app' && JSON.parse(last.content).artifactId) {
      return call('select', 'set_deliverables', { artifact_ids: [JSON.parse(last.content).artifactId] })
    }
    if (publications && ['create_html_app', 'set_deliverables'].includes(last?.name)) {
      return call('done', 'manage_todos', {
        todos: ['Read project', 'Deliver page'].map(content => ({ content, activeForm: content, status: 'completed' })),
      })
    }
    return { content: reuse ? '这是你指定使用的现有 HTML 文件。' : '这是新的 HTML 文件。', toolCalls: [] }
  }, restored)
  assert.equal(publications, 1, JSON.stringify({ observed, reason: finished.reason }))
  const artifacts = listSessionTurnArtifacts({ userId, sessionId })
  assert.equal(artifacts.length, 1, JSON.stringify({ observed, reason: finished.reason }))
  const artifact = artifacts[0]
  assert.notEqual(path.join(getArtifactDir(), artifact.filename), target)
  assert.equal(fs.readFileSync(path.join(getArtifactDir(), artifact.filename), 'utf8'), reuse ? html : freshHtml)
  assert.equal(fs.readFileSync(target, 'utf8'), html)
  assert.equal(observed.some(([tool, ok, , , , existing]) => tool === 'create_html_app' && ok && existing), reuse)
  if (!reuse) assert.ok(observed.some(([, , code]) => code === 'EXISTING_HTML_COPY_BLOCKED'), JSON.stringify(observed))
  assert.deepEqual(finished.deliveryArtifactIds, [artifact.id])
  assert.ok(!finished.incomplete)
}
