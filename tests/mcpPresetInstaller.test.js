import assert from 'node:assert/strict'
import test from 'node:test'
import { installMcpPreset } from '../src/lib/mcpPresetInstaller.js'

test('MCP preset installer stages disabled, probes, enables, and connects', async () => {
  const calls = []
  const api = {
    upsert: async (payload) => {
      calls.push(['upsert', payload.enabled])
      return { server: { ...payload, id: payload.id || 'server-1' } }
    },
    test: async (id) => {
      calls.push(['test', id])
      return { capabilities: { tools: [{ name: 'inspect_page' }], resources: [], prompts: [] } }
    },
    connect: async (id) => {
      calls.push(['connect', id])
      return { connected: true, toolCount: 1 }
    },
  }

  const installed = await installMcpPreset({ presetId: 'chrome-devtools', api })
  assert.deepEqual(calls, [
    ['upsert', false],
    ['test', 'server-1'],
    ['upsert', true],
    ['connect', 'server-1'],
  ])
  assert.equal(installed.server.enabled, true)
  assert.equal(installed.runtime.connected, true)
  assert.equal(installed.runtime.tools[0].name, 'inspect_page')
})

test('MCP preset installer leaves a failed installation disabled', async () => {
  const enabledStates = []
  const api = {
    upsert: async (payload) => {
      enabledStates.push(payload.enabled)
      return { server: { ...payload, id: 'server-2' } }
    },
    test: async () => { throw new Error('probe failed') },
    connect: async () => { throw new Error('must not connect') },
  }

  await assert.rejects(
    installMcpPreset({ presetId: 'chrome-devtools', api }),
    (error) => error.message === 'probe failed' && error.disabledServer?.enabled === false,
  )
  assert.deepEqual(enabledStates, [false, false])
})

test('desktop MCP cannot download/probe/start before explicit desktop consent', async () => {
  let calls = 0
  const api = { upsert: async () => { calls++; throw Error('must not run') } }
  await assert.rejects(installMcpPreset({ presetId: 'windows-desktop', api }), { code: 'DESKTOP_ACCESS_CONFIRMATION_REQUIRED' })
  assert.equal(calls, 0)
})

test('consented desktop MCP stays disabled if its prerequisites or handshake fail', async () => {
  const states = []
  await assert.rejects(installMcpPreset({ presetId: 'windows-desktop', desktopAccessConfirmed: true, api: {
    upsert: async payload => { states.push(payload.enabled); return { server: { ...payload, id: 'desktop-test' } } },
    test: async () => { throw Error('uvx unavailable') },
    connect: async () => { throw Error('must not connect') },
  } }), error => error.message === 'uvx unavailable' && error.disabledServer.enabled === false)
  assert.deepEqual(states, [false, false])
})

test('a false connection acknowledgement is not installation success', async () => {
  const states = []
  await assert.rejects(installMcpPreset({ presetId: 'chrome-devtools', api: {
    upsert: async payload => { states.push(payload.enabled); return { server: { ...payload, id: 'not-connected' } } },
    test: async () => ({ capabilities: { tools: [] } }),
    connect: async () => ({ connected: false }),
  } }), error => error.code === 'MCP_CONNECTION_NOT_ESTABLISHED' && error.disabledServer.enabled === false)
  assert.deepEqual(states, [false, true, false])
})
