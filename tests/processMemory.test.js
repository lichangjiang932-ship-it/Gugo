import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { monitorServerMemory, processMemory, recordProcessMemory } from '../server/utils/processMemory.js'

test('processMemory reports byte-denominated process metrics', () => {
  const memory = processMemory()
  assert.equal(memory.pid, process.pid)
  for (const key of ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers', 'heapLimit', 'peakRss']) {
    assert.equal(typeof memory[key], 'number', key)
    assert.ok(memory[key] >= 0, key)
  }
  assert.ok(memory.heapLimit >= memory.heapUsed)
})

test('recordProcessMemory is diagnostics-only and never throws', () => {
  assert.doesNotThrow(() => recordProcessMemory('turn-end'))
  assert.doesNotThrow(() => recordProcessMemory(undefined))
})

test('monitorServerMemory schedules an unref timer and clears it when the server closes', () => {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let created = null
  let cleared = null
  globalThis.setInterval = (callback, ms) => {
    created = { callback, ms, unrefCalled: false, unref() { this.unrefCalled = true } }
    return created
  }
  globalThis.clearInterval = (timer) => { cleared = timer }
  try {
    const server = new EventEmitter()
    monitorServerMemory(server)
    assert.equal(created.ms, 30_000)
    assert.equal(created.unrefCalled, true)
    assert.equal(typeof created.callback, 'function')
    server.emit('close')
    assert.equal(cleared, created)
  } finally {
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
  }
})
