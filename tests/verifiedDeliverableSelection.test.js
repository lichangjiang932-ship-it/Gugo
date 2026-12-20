import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createUser } from '../server/db.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { appendTurnArtifact } from '../server/services/turnArtifactStore.js'

const userId = 'multi-delivery-user'
const sessionId = 'multi-delivery-session'
createUser({ id: userId, email: 'multi-delivery@example.invalid' })
upsertSession({ id: sessionId, userId, title: 'Delivery' })
const generators = ['create_docx', 'create_xlsx', 'render_pdf_pages']
const specs = SERVER_TOOL_SPECS.filter(spec => [...generators, 'set_deliverables'].includes(spec.function.name))
const args = {
  create_docx: { title: 'Summary', paragraphs: [{ text: 'Summary' }] },
  create_xlsx: { title: 'Data', sheets: [{ name: 'Data', rows: [['Item']] }] },
  render_pdf_pages: { input: 'source.pdf', dpi: 72, format: 'png' },
}

async function scenario(key, reply, { pages = false, maxIters = 6, loopPolicyMode = 'light', restored } = {}) {
  const prompt = pages ? 'Convert every page of source.pdf to images and deliver all pages.'
    : 'Create a Word document and export an Excel spreadsheet'
  const job = { id: key, userId, sessionId, origin: 'chat', prompt, userPrompt: prompt }
  const requests = []
  const executions = []
  const ids = []
  const outcomes = []
  let final
  const result = await runToolsLoop({
    loadCheckpoint: async () => restored && { state: structuredClone(restored) },
    saveCheckpoint: async state => {
      if (state.final) final = structuredClone(state)
      return true
    },
    job, step: { id: key, kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    toolSpecs: specs, intentMode: 'execute', enableToolHooks: false, maxIters, loopPolicyMode,
    requestToolApproval: async ({ args }) => ({ proceed: true, args }),
    executeTool: async ({ name }) => {
      executions.push(name)
      const type = name === 'render_pdf_pages' ? 'png' : name.slice(7)
      const artifacts = Array.from({ length: pages ? 2 : 1 }, () => {
        const id = key + '-result-' + ids.length
        ids.push(id)
        const filename = id + '.' + type
        const artifact = { id, filename, title: filename, type, url: '/api/artifacts/' + filename }
        appendTurnArtifact({ ...artifact, userId, sessionId, turnId: key })
        return artifact
      })
      return { ok: true, artifactId: artifacts[0].id, artifactIds: artifacts.map(item => item.id), artifacts }
    },
    onToolCompleted: async ({ result }) => outcomes.push(result.code || 'ok'),
    runModel: async ({ toolChoice }) => {
      const n = requests.push(toolChoice?.function?.name || 'auto')
      const tool = (name, input = args[name]) => ({ id: key + '-' + n + '-' + name, type: 'function',
        function: { name, arguments: JSON.stringify(input) } })
      const select = (chosen = ids) => tool('set_deliverables', { artifact_ids: chosen })
      const calls = !restored && n === 1 ? (pages ? [tool('render_pdf_pages')] : [tool('create_docx'), tool('create_xlsx')])
        : n > 7 ? [] : reply({ n, ids, tool, select })
      return { content: calls.length ? '' : 'The files are ready.', toolCalls: calls }
    },
  })
  return { result, requests, executions, ids, outcomes, final }
}

test('a model returning prose after a verified page batch delivers every page in order', async () => {
  const run = await scenario('page-batch', () => [], { pages: true })
  assert.equal(run.ids.length, 2)
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.notEqual(run.result.incomplete, true)
  assert.equal(run.requests.length, 2)
})

test('a model returning prose after two unique verified formats needs no further selection rounds', async () => {
  const run = await scenario('prose-pair', () => [])
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.equal(run.ids.length, 2)
  assert.equal(run.requests.length, 2)
})

test('repeating an accepted selection cannot keep extending the final answer window', async () => {
  const run = await scenario('repeat-selection', ({ select }) => [select()], { maxIters: 2 })
  assert.notEqual(run.result.incomplete, true)
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.ok(run.requests.length <= 4)
})

test('a provider ignoring forced selection cannot regenerate the same verified files', async () => {
  const run = await scenario('duplicate-pair', ({ n, tool, select }) => {
    if (n === 2) return [tool('create_docx'), tool('create_xlsx')]
    return n === 3 ? [select()] : []
  })
  assert.deepEqual(run.executions.sort(), ['create_docx', 'create_xlsx'])
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
})

test('guided mode reviews a complete multi-format selection without repeating generators', async () => {
  const run = await scenario('guided-pair', () => [], { loopPolicyMode: 'guided' })
  assert.notEqual(run.result.incomplete, true)
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.deepEqual(run.executions.sort(), ['create_docx', 'create_xlsx'])
  assert.equal(run.requests.length, 3)
})

test('a changed document is generated and an explicit selection controls the final order', async () => {
  const run = await scenario('revised-pair', ({ n, tool, ids, select }) => {
    if (n === 2) return [tool('create_docx', { ...args.create_docx, title: 'Revised' })]
    if (n === 3) return [select([ids[2], ids[1]])]
    return []
  })
  assert.equal(run.ids.length, 3)
  assert.deepEqual(run.result.deliveryArtifactIds, [run.ids[2], run.ids[1]])
  assert.notEqual(run.result.incomplete, true)
})

test('wrong-owner and partial choices fail before fallback selects the verified pair', async () => {
  const run = await scenario('invalid-pair', ({ n, select, ids }) => {
    if (n === 2) return [select(['foreign', ids[1]])]
    if (n === 3) return [select([ids[0]])]
    return []
  })
  assert.deepEqual(run.outcomes.slice(-2), ['deliverable_artifact_scope_mismatch', 'required_deliverable_not_selected'])
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.notEqual(run.result.incomplete, true)
})

test('a restored partial final selection must be rechecked against the current contract', async () => {
  const original = await scenario('restored-pair', ({ n, select }) => n === 2 ? [select()] : [])
  const restored = structuredClone(original.final)
  restored.deliveryArtifactIds = original.ids.slice(0, 1)
  const run = await scenario('restored-pair', ({ n, select }) => n === 1 ? [select(original.ids)] : [], { restored })
  assert.deepEqual(run.executions, [])
  assert.deepEqual(run.result.deliveryArtifactIds, original.ids)
  assert.equal(run.requests[0], 'set_deliverables')
})

test('a restored page batch survives selection retries without the original model messages', async () => {
  const original = await scenario('restored-pages', ({ n, select }) => n === 2 ? [select()] : [], { pages: true })
  const restored = { ...original.final, final: null, deliveryArtifactIds: [], toolCalls: [], iterations: 0,
    messages: original.final.messages.filter(m => m.role === 'user') }
  const run = await scenario('restored-pages', () => [], { restored, pages: true })
  assert.deepEqual(run.executions, [])
  assert.deepEqual(run.result.deliveryArtifactIds, original.ids)
  assert.notEqual(run.result.incomplete, true)
})

test('two same-format outputs produced together survive alongside a different format', async () => {
  const run = await scenario('batch-pair', ({ n, tool }) => n === 2 ? [
    tool('create_docx', { ...args.create_docx, title: 'Part one' }),
    tool('create_docx', { ...args.create_docx, title: 'Part two' }),
  ] : [])
  assert.equal(run.ids.length, 4)
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids.slice(1))
  assert.notEqual(run.result.incomplete, true)
})

test('failed replacement evidence in a restored selection cannot authorize delivery', async () => {
  const original = await scenario('failed-pair', ({ n, select }) => n === 2 ? [select()] : [])
  const restored = structuredClone(original.final)
  restored.completionGuards.artifactProvenance[1].verified = false
  const run = await scenario('failed-pair', () => [], { restored })
  assert.equal(run.result.incomplete, true)
  assert.deepEqual(run.result.deliveryArtifactIds, [])
})

test('a generator replay after selection reuses the selected files without another write', async () => {
  const run = await scenario('selected-repeat', ({ n, tool, select }) => {
    if (n === 2) return [select()]
    return n === 3 ? [tool('create_xlsx')] : []
  })
  assert.equal(run.ids.length, 2)
  assert.deepEqual(run.result.deliveryArtifactIds, run.ids)
  assert.notEqual(run.result.incomplete, true)
})

test('a changed selection still replaces the earlier order', async () => {
  const run = await scenario('reselect', ({ n, ids, select }) => {
    if (n === 2) return [select()]
    return n === 3 ? [select([...ids].reverse())] : []
  })
  assert.deepEqual(run.result.deliveryArtifactIds, [...run.ids].reverse())
  assert.notEqual(run.result.incomplete, true)
})
