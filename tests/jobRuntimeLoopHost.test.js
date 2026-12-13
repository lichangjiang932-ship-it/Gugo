import assert from 'node:assert/strict'
import test from 'node:test'

import { createJobRuntimeLoopHost } from '../server/services/jobRuntimeLoopHost.js'

test('approval maintenance runs outside occupied execution slots and stops with the host', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let sweepCount = 0
  let releaseTick
  const host = createJobRuntimeLoopHost({
    tickMs: 1, maxConcurrency: 1, approvalSweepMs: 10,
    runTick: () => new Promise((resolve) => { releaseTick = resolve }),
    sweepApprovals: () => { sweepCount += 1 },
  })
  assert.equal(host.start(), true)
  assert.equal(host.start(), false)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(host.activeTicks.size, 1)
  t.mock.timers.tick(9)
  assert.equal(sweepCount, 1)
  host.stop()
  t.mock.timers.tick(20)
  assert.equal(sweepCount, 1)
  assert.equal(host.start(), true)
  t.mock.timers.tick(10)
  assert.equal(sweepCount, 2)
  const closing = host.shutdown()
  t.mock.timers.tick(20)
  assert.equal(sweepCount, 2)
  releaseTick(true)
  await closing
})

test('job runtime loop host tracks active ticks and coalesces shutdown', async () => {
  let releaseTick
  const host = createJobRuntimeLoopHost({
    runTick: () => new Promise((resolve) => { releaseTick = resolve }),
  })

  const tick = host.runOneTick()
  assert.equal(host.activeTicks.size, 1)

  const firstShutdown = host.shutdown()
  const secondShutdown = host.shutdown()
  assert.strictEqual(secondShutdown, firstShutdown)
  assert.equal(host.shutdownRequested, true)
  assert.equal(await host.runOneTick(), false)

  releaseTick(true)
  assert.equal(await tick, true)
  await firstShutdown
  assert.equal(host.activeTicks.size, 0)
  assert.equal(host.start(), false)
})

test('job runtime loop host drains until no work remains', async () => {
  const outcomes = [true, true, false]
  const host = createJobRuntimeLoopHost({
    runTick: async () => outcomes.shift(),
  })

  await host.drain()
  assert.deepEqual(outcomes, [])
  assert.equal(host.activeTicks.size, 0)
})

test('job runtime loop host preserves the bounded drain failure', async () => {
  const host = createJobRuntimeLoopHost({ runTick: async () => true })

  await assert.rejects(
    host.drain({ maxTicks: 2 }),
    /job runtime drain exceeded max ticks/u,
  )
  assert.equal(host.activeTicks.size, 0)
})
