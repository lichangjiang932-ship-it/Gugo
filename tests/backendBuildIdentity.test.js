import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  readBackendBuildIdentity,
  STARTUP_CORE_BUILD_INPUTS,
} from '../server/services/backendBuildIdentity.js'

const TEMP_PREFIX = 'gugo-backend-id-'
const BUILD_IDENTITY_MODULE = 'server/services/backendBuildIdentity.js'
const CORE_BEHAVIOR_MODULE = 'server/services/loop/runtime-processModelResult.js'
const FIXTURE_DRIVER = 'probe.mjs'
const FIXTURE_PACKAGE = '{"name":"gugo","version":"9.9.9","type":"module"}\n'
const DRIVER = [
  'import { readBackendBuildIdentity } from "./' + BUILD_IDENTITY_MODULE + '"',
  'import { fixtureBehavior } from "./' + CORE_BEHAVIOR_MODULE + '"',
  'const report = () => process.send({ build: readBackendBuildIdentity(), fixtureBehavior })',
  'process.on("message", report)',
  'report()',
].join('\n')

function writeFixtureFile(root, entry, contents) {
  const destination = path.join(root, entry)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.writeFileSync(destination, contents)
}

async function disposeBoot(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  if (child.connected) child.disconnect()
  await exited
}

function prepareCodeFixture(t) {
  const tempDir = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(tempDir, TEMP_PREFIX))
  const children = []
  t.after(async () => {
    await Promise.all(children.map(disposeBoot))
    assert.equal(path.dirname(root), tempDir)
    assert.ok(path.basename(root).startsWith(TEMP_PREFIX))
    fs.rmSync(root, { recursive: true, force: true })
  })

  for (const entry of STARTUP_CORE_BUILD_INPUTS) {
    writeFixtureFile(root, entry, '// synthetic bounded core source\n')
  }
  writeFixtureFile(root, BUILD_IDENTITY_MODULE,
    fs.readFileSync(new URL('../server/services/backendBuildIdentity.js', import.meta.url)))
  writeFixtureFile(root, 'server/utils/serverApplicationRoot.js',
    fs.readFileSync(new URL('../server/utils/serverApplicationRoot.js', import.meta.url)))
  writeFixtureFile(root, 'package.json', FIXTURE_PACKAGE)
  writeFixtureFile(root, FIXTURE_DRIVER, DRIVER)
  writeFixtureFile(root, CORE_BEHAVIOR_MODULE, 'export const fixtureBehavior = "before"\n')
  return { root, tempDir, children }
}

function readProbe(child) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', onMessage)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    const onMessage = (message) => { cleanup(); resolve(message) }
    const onError = (error) => { cleanup(); reject(error) }
    const onExit = (code) => { cleanup(); reject(new Error('Code fixture exited before reporting: ' + code)) }
    child.once('message', onMessage)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

async function startBoot({ root, tempDir, children }) {
  const child = fork(path.join(root, FIXTURE_DRIVER), [], { cwd: tempDir, execArgv: [] })
  children.push(child)
  return {
    first: await readProbe(child),
    sample: () => {
      const received = readProbe(child)
      child.send('read')
      return received
    },
  }
}

test('backend build identity is captured and frozen at module startup', () => {
  const build = readBackendBuildIdentity()
  assert.equal(build, readBackendBuildIdentity())
  assert.equal(Object.isFrozen(build), true)
  assert.equal(build.source, 'startup-core')
  assert.match(build.id, /^sha256:[0-9a-f]{64}$/u)
  assert.ok(Date.parse(build.startedAt) <= Date.now())
})

test('same-version builds differ after restart but the old process keeps its receipt', async (t) => {
  const fixture = prepareCodeFixture(t)
  const first = await startBoot(fixture)
  assert.equal(first.first.fixtureBehavior, 'before')
  assert.match(first.first.build.id, /^sha256:[0-9a-f]{64}$/u)

  // A new process alone changes only the instance metadata, even when launched
  // from a different cwd or the project has unrelated data/config changes.
  writeFixtureFile(fixture.root, 'unrelated.txt', 'local data intentionally outside fingerprint scope')
  const sameBuild = await startBoot(fixture)
  assert.equal(sameBuild.first.fixtureBehavior, 'before')
  assert.equal(sameBuild.first.build.id, first.first.build.id)
  assert.notEqual(sameBuild.first.build.instanceId, first.first.build.instanceId)

  writeFixtureFile(fixture.root, CORE_BEHAVIOR_MODULE, 'export const fixtureBehavior = "after"\n')
  assert.equal(fs.readFileSync(path.join(fixture.root, 'package.json'), 'utf8'), FIXTURE_PACKAGE)
  assert.deepEqual(await first.sample(), first.first)
  assert.deepEqual(await sameBuild.sample(), sameBuild.first)

  const next = await startBoot(fixture)
  assert.equal(next.first.fixtureBehavior, 'after')
  assert.match(next.first.build.id, /^sha256:[0-9a-f]{64}$/u)
  assert.notEqual(next.first.build.id, first.first.build.id)
  assert.notEqual(next.first.build.instanceId, first.first.build.instanceId)
  assert.ok(Date.parse(next.first.build.startedAt) >= Date.parse(first.first.build.startedAt))
})

test('missing or oversized startup input is unknown, with only correlation fields', async (t) => {
  const fixture = prepareCodeFixture(t)
  const input = path.join(fixture.root, 'server/services/checkEvidence.js')
  fs.unlinkSync(input)
  const { first: missing } = await startBoot(fixture)
  assert.deepEqual(Object.keys(missing.build).sort(), ['id', 'instanceId', 'source', 'startedAt'])
  assert.equal(missing.build.id, null)
  assert.equal(missing.build.source, 'unknown')
  assert.match(missing.build.instanceId, /^[0-9a-f-]{36}$/u)

  fs.writeFileSync(input, Buffer.alloc(2 * 1024 * 1024 + 1))
  const { first: oversized } = await startBoot(fixture)
  assert.equal(oversized.build.id, null)
  assert.equal(oversized.build.source, 'unknown')
})
