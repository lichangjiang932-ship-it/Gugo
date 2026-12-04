import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { issueTestSession } from './helpers/testAuth.js'
import { upsertServer } from '../server/mcp/mcpStore.js'
import { listUserToolSpecs, shutdownAll } from '../server/mcp/mcpManager.js'
import { runToolsLoop } from '../server/services/jobTools.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='

test('authorized desktop MCP transport reaches the loop vision channel, with owner and denial isolation', async t => {
  const owner = issueTestSession({ email: 'desktop-mcp-owner@example.test' }).userId
  const other = issueTestSession({ email: 'desktop-mcp-other@example.test' }).userId
  let inspections = 0
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const message = JSON.parse(Buffer.concat(chunks).toString())
    if (message.id === undefined) { res.writeHead(202); res.end(); return }
    let result = {}
    if (message.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture-desktop', version: '1' } }
    if (message.method === 'tools/list') result = { tools: [{ name: 'Snapshot', description: 'Inspect the authorized fixture desktop window', inputSchema: { type: 'object', properties: {} } }] }
    if (message.method === 'resources/list') result = { resources: [] }
    if (message.method === 'prompts/list') result = { prompts: [] }
    if (message.method === 'tools/call') {
      inspections++
      result = { isError: false, content: [{ type: 'text', text: 'Active Window: Fixture editor' }, { type: 'image', data: PNG, mimeType: 'image/png' }] }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await shutdownAll(); await new Promise(resolve => server.close(resolve)) })
  upsertServer({ userId: owner, name: 'windows_desktop', transport: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, enabled: true, autoApprove: [] })
  const discovered = await listUserToolSpecs(owner)
  const specs = Array.isArray(discovered) ? discovered : discovered.specs
  const snapshot = specs.find(spec => /Snapshot$/i.test(spec.function.name))
  assert.ok(snapshot)
  const otherSpecs = await listUserToolSpecs(other)
  assert.equal((Array.isArray(otherSpecs) ? otherSpecs : otherSpecs.specs).length, 0)
  async function run(approved) {
    let round = 0
    return runToolsLoop({
      job: { id: `mcp-desktop-${approved}`, userId: owner, origin: 'api', prompt: 'Inspect fixture window using MCP', userPrompt: 'Inspect fixture window using MCP' },
      step: { id: 'mcp-fixture-step', kind: 'chat' }, messages: [{ role: 'user', content: 'Inspect fixture window using MCP' }],
      toolSpecs: [snapshot], maxIters: 3, enableToolHooks: false, saveCheckpoint: async () => true,
      requestToolApproval: async ({ args }) => ({ proceed: approved, args, approvalId: 'approved-synthetic-desktop' }),
      runModel: async ({ messages }) => {
        if (++round === 1) return { content: '', toolCalls: [{ id: 'snapshot-call', type: 'function', function: { name: snapshot.function.name, arguments: '{}' } }] }
        assert.ok(messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')))
        const receipts = messages.filter(message => message.role === 'tool').map(message => message.content).join('\n')
        assert.equal(receipts.includes(PNG), false)
        return { content: 'Inspected the synthetic fixture window.', toolCalls: [] }
      },
    })
  }
  const accepted = await run(true)
  assert.notEqual(accepted.incomplete, true, JSON.stringify(accepted))
  assert.equal(inspections, 1)
  const denied = await run(false)
  assert.equal(denied.incomplete, true)
  assert.equal(inspections, 1, 'denial never invokes the desktop tool')
})
