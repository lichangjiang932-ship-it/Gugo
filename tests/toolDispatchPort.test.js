import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'acorn'

import {
  createHostToolDispatch,
  getDefaultToolDispatch,
  HOST_TOOL_DISPATCH_FUNCTIONS,
} from '../server/services/toolDispatchCapabilities.js'
import {
  createExternalToolLoopContext,
  createLoopContext,
} from '../server/services/loop/context.js'
import { createToolLoop as createLoopToolLoop, runToolLoop as runLoopToolLoop } from '../server/services/loop/index.js'
import { loopHostServices } from '../server/services/loopHostServices.js'
import { createToolLoop, runToolLoop } from '../server/services/toolLoopRuntime.js'
import { executeServerTool as executeServerToolFacade } from '../server/services/toolLoopHeuristics.js'
import { executeServerTool } from '../server/services/loop/heuristics/toolExecutor.js'

test('host tool dispatch exposes every concrete adapter capability as a frozen table', () => {
  const dispatch = getDefaultToolDispatch()
  assert.equal(Object.isFrozen(dispatch), true)
  assert.equal(dispatch.contractVersion, 2)
  const read = () => null
  let accessCount = 0
  const supplied = createHostToolDispatch({
    get dispatchFsShellTool() { return ++accessCount === 1 ? read : null },
  })
  assert.equal(supplied.dispatchFsShellTool, read)
  assert.equal(accessCount, 1)
  const names = Object.keys(dispatch).filter(name => !['id', 'contractVersion'].includes(name))
  assert.deepEqual(names.sort(), [...HOST_TOOL_DISPATCH_FUNCTIONS].sort())
  for (const name of HOST_TOOL_DISPATCH_FUNCTIONS) {
    assert.equal(typeof dispatch[name], 'function', `${name} must be a function`)
  }
  assert.throws(() => createHostToolDispatch({ unknownCapability: () => null }), /Unknown host tool dispatch capability/u)
  assert.throws(() => createHostToolDispatch({ callMcpTool: 'not-a-function' }), /must be a function/u)
})

test('dispatch rejects incompatible versions and validates legacy tables before use', () => {
  const dispatch = getDefaultToolDispatch()
  const legacy = { ...dispatch, contractVersion: 1 }
  assert.equal(createToolLoop({ toolDispatch: legacy }).context.tools.dispatch, legacy)
  const unversioned = Object.fromEntries(HOST_TOOL_DISPATCH_FUNCTIONS.map(name => [name, dispatch[name]]))
  assert.equal(createToolLoop({ toolDispatch: unversioned }).context.tools.dispatch, unversioned)
  for (const contractVersion of [0, '1', 3, null]) {
    assert.throws(() => createToolLoop({ toolDispatch: { ...dispatch, contractVersion } }), {
      code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.contractVersion', retryable: false,
    })
  }
  assert.throws(() => createToolLoop({ toolDispatch: { ...legacy, isWebSearchReady: null } }), {
    code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.isWebSearchReady',
  })
})

test('the loop core requires an injected dispatch table and prefers it over any module default', async () => {
  await assert.rejects(
    () => executeServerTool({ name: 'mcp__fixture__echo', args: {} }),
    (error) => error?.code === 'TOOL_DISPATCH_UNAVAILABLE' && error?.retryable === false,
  )

  const calls = []
  const dispatch = createHostToolDispatch({
    callMcpTool: async (input) => {
      calls.push(input)
      return { content: 'stubbed' }
    },
  })
  const result = await executeServerTool({
    name: 'mcp__fixture__echo',
    args: { text: 'hello' },
    job: { userId: null },
    toolCallId: 'call-1',
    idempotencyKey: 'idem-1',
    toolDispatch: dispatch,
  })
  assert.deepEqual(calls.map((call) => call.fullToolName), ['mcp__fixture__echo'])
  assert.equal(result.ok, true)
  assert.equal(result.content, 'stubbed')
})

test('chat tool output requires an explicit host choice before dispatch', async () => {
  const events = []
  let calls = 0
  const dispatch = createHostToolDispatch({
    getScopedJobProjectDirectory: () => null,
    publishTurnActivity: event => events.push(event),
    dispatchFsShellTool: async (name, args, { onOutput }) => {
      calls++
      onOutput({ stream: 'stdout', chunk: 'fixture' })
      return { ok: true }
    },
  })
  const input = {
    name: 'read_file', args: { path: 'example.txt' }, toolCallId: 'read',
    job: { id: 'turn', userId: 'owner', sessionId: 'session', origin: 'chat' },
  }
  await assert.rejects(
    executeServerTool({ ...input, toolDispatch: { ...dispatch, publishTurnActivity: undefined } }),
    { code: 'TOOL_DISPATCH_UNAVAILABLE', binding: 'publishTurnActivity', retryable: false },
  )
  assert.equal(calls, 0)
  await executeServerTool({ ...input, toolDispatch: dispatch })
  await executeServerTool({ ...input, toolDispatch: { ...dispatch, publishTurnActivity: false } })
  assert.equal(calls, 2)
  assert.deepEqual(events, [{ userId: 'owner', activity: {
    sessionId: 'session', turnId: 'turn', kind: 'tool_output_delta', toolName: 'read_file',
    toolCallId: 'read', stream: 'stdout', chunk: 'fixture',
  } }])
})

test('file mutations require both snapshot operations before writing and skip replay capture', async () => {
  const calls = []
  const job = { userId: 'snapshot-owner', sessionId: 'snapshot-session', id: 'snapshot-turn' }
  const toolDispatch = createHostToolDispatch({
    getScopedJobProjectDirectory: () => null,
    recordPreMutationSnapshot: async ({ toolCallId }) => {
      calls.push(['capture', toolCallId])
      return { id: 'before' }
    },
    dispatchFsShellTool: async (name) => {
      calls.push(['dispatch', name])
      return { ok: true, bytes: 7 }
    },
    finalizePreMutationSnapshot: ({ snapshot, result }) => calls.push(['finish', snapshot.id, result.bytes]),
  })
  const input = { name: 'write_file', args: { path: 'example.txt', content: 'example' }, toolCallId: 'write', job, toolDispatch }
  for (const missing of ['recordPreMutationSnapshot', 'finalizePreMutationSnapshot']) {
    const denied = await executeServerTool({ ...input, toolDispatch: { ...toolDispatch, [missing]: undefined } })
    assert.equal(denied.code, 'TOOL_DISPATCH_UNAVAILABLE')
    assert.equal(denied.retryable, false)
  }
  assert.deepEqual(calls, [])
  assert.equal((await executeServerTool(input)).ok, true)
  assert.deepEqual(calls, [['capture', 'write'], ['dispatch', 'write_file'], ['finish', 'before', 7]])
  calls.length = 0
  await executeServerTool({ ...input, idempotentResume: true })
  await executeServerTool({ ...input, name: 'read_file', args: { path: 'example.txt' } })
  assert.deepEqual(calls, [['dispatch', 'write_file'], ['dispatch', 'read_file']])
})

test('generate_image publishes through the injected host and returns bounded vision feedback', async () => {
  const buffer = Buffer.from('fixture')
  const published = []
  const toolDispatch = createHostToolDispatch({
    getScopedJobProjectDirectory: () => null,
    generateImage: async ({ userId, prompt }) => {
      assert.equal(userId, 'image-owner')
      return { buffer, mimeType: 'image/png', revisedPrompt: prompt }
    },
    createImageArtifact: ({ title, buffer: bytes }) => {
      assert.equal(bytes, buffer)
      return { id: 'generated', title }
    },
    publishGeneratedArtifact: async ({ artifact }) => {
      published.push(artifact)
      return artifact
    },
    publishedArtifactResult: ({ artifact, extra }) => ({ ok: true, artifactId: artifact.id, ...extra }),
  })
  const result = await executeServerTool({
    name: 'generate_image', args: { prompt: 'landscape' }, job: { userId: 'image-owner' },
    allowedArtifactTools: new Set(['generate_image']), toolDispatch,
  })
  assert.deepEqual(published, [{ id: 'generated', title: 'landscape' }])
  assert.deepEqual(result, {
    ok: true, artifactId: 'generated', revisedPrompt: 'landscape',
    image: { data: buffer.toString('base64'), mimeType: 'image/png', bytes: buffer.length },
  })
})

test('host composition injects the default dispatch outside the loop entry; external adapters never receive it', async () => {
  const dispatch = createHostToolDispatch({ callMcpTool: async () => ({ content: 'stub' }) })
  const sessionToolDisclosures = { read: () => [], write: ({ names }) => names }
  const getDefaultLedger = () => assert.fail('the factory must remain lazy')
  const context = createLoopContext({ job: { userId: 'user-1' }, toolDispatch: dispatch, sessionToolDisclosures, getDefaultLedger })
  assert.equal(createToolLoop(context).context.runtime.getDefaultLedger, getDefaultLedger)
  assert.equal(createToolLoop(context).context.runtime.sessionToolDisclosures, sessionToolDisclosures)
  assert.equal(createToolLoop({ sessionToolDisclosures: false }).context.runtime.sessionToolDisclosures, false)
  assert.throws(() => createLoopContext({ sessionToolDisclosures: { read: () => [] } }), /requires read and write/)
  assert.equal(context.tools.dispatch, dispatch)
  assert.equal(context.withOverrides({ maxIters: 3 }).tools.dispatch, dispatch)

  const external = createExternalToolLoopContext(createToolLoop(context).context)
  assert.equal(external.runtime.services, undefined)
  assert.equal(external.withOverrides({ hostServices: loopHostServices }).runtime.services, undefined)
  assert.equal(external.tools.dispatch, null)
  assert.equal(external.runtime.bindPlugins, undefined)
  assert.equal(external.runtime.dispatchHooks, undefined)
  assert.equal(external.runtime.writeToolAudit, undefined)
  assert.equal(external.runtime.getDefaultLedger, undefined)
  assert.equal(external.withOverrides({ getDefaultLedger }).runtime.getDefaultLedger, undefined)
  assert.equal(external.runtime.sessionToolDisclosures, undefined)
  assert.equal(external.withOverrides({ sessionToolDisclosures }).runtime.sessionToolDisclosures, undefined)

  const loopEntry = createLoopToolLoop({
    hostServices: loopHostServices,
    sessionToolDisclosures,
    getDefaultLedger,
    toolDispatch: dispatch,
    bindRuntimePlugins: false,
    dispatchHooks: false,
    writeToolAudit: () => {},
  })
  assert.equal(loopEntry.context.tools.dispatch, dispatch)
  assert.throws(
    () => createLoopToolLoop({}),
    (error) => error?.code === 'TOOL_DISPATCH_UNAVAILABLE' && error?.retryable === false,
    'the loop entry must not assemble host defaults',
  )
  await assert.rejects(
    () => runLoopToolLoop({}),
    (error) => error?.code === 'TOOL_DISPATCH_UNAVAILABLE' && error?.retryable === false,
  )

  const hostController = createToolLoop({})
  assert.equal(typeof hostController.context.tools.dispatch.callMcpTool, 'function')
  assert.equal(hostController.context.tools.dispatch.contractVersion, 2)
  assert.equal(typeof hostController.context.runtime.bindPlugins, 'function')
  assert.equal(typeof hostController.context.runtime.dispatchHooks, 'function')
  assert.equal(typeof hostController.context.runtime.sessionToolDisclosures.read, 'function')
  assert.equal(typeof hostController.context.runtime.sessionToolDisclosures.write, 'function')
  assert.equal(typeof hostController.context.runtime.writeToolAudit, 'function')

  const customController = createToolLoop({ toolDispatch: dispatch })
  assert.equal(customController.context.tools.dispatch, dispatch)
  assert.equal(typeof runToolLoop, 'function')
})

test('the built-in loop fails closed when a host binding is missing and supports explicit opt-outs', () => {
  const dispatch = createHostToolDispatch({ callMcpTool: async () => ({ content: 'stub' }) })
  const expectMissing = (binding, options) => assert.throws(
    () => createLoopToolLoop({ toolDispatch: dispatch, ...options }),
    (error) => error?.code === 'LOOP_HOST_BINDING_UNAVAILABLE'
      && error?.binding === binding
      && error?.retryable === false,
  )
  expectMissing('writeToolAudit', {})
  expectMissing('bindPlugins', { writeToolAudit: () => {} })
  expectMissing('dispatchHooks', { writeToolAudit: () => {}, bindRuntimePlugins: () => () => {} })

  // Scoped policy checks remain mandatory even when event hooks are disabled.
  for (const dispatchHooks of [false, () => ({ allow: true })]) {
    expectMissing('toolDispatch.dispatchHooks', {
      toolsConfig: { editExistingPaths: ['src/main.js'] },
      toolDispatch: {},
      dispatchHooks,
      writeToolAudit: () => {},
    })
  }

  const bindings = { writeToolAudit: () => {}, bindRuntimePlugins: false, dispatchHooks: false }
  expectMissing('sessionToolDisclosures', bindings)
  expectMissing('sessionToolDisclosures', { ...bindings, sessionToolDisclosures: null })
  expectMissing('getDefaultLedger', { ...bindings, sessionToolDisclosures: false })
  expectMissing('toolDispatch.publishTurnActivity', {
    ...bindings, sessionToolDisclosures: false, sideEffectLedger: null, toolDispatch: {},
  })

  expectMissing('hostServices.approvals.revalidateToolPermission', {
    ...bindings, sessionToolDisclosures: false, sideEffectLedger: null,
    hostServices: { ...loopHostServices, approvals: { ...loopHostServices.approvals, revalidateToolPermission: null } },
  })

  const withHooksDisabled = createLoopToolLoop({
    hostServices: loopHostServices,
    sessionToolDisclosures: false,
    sideEffectLedger: null,
    toolDispatch: dispatch,
    writeToolAudit: () => {},
    bindRuntimePlugins: () => () => {},
    enableToolHooks: false,
  })
  assert.equal(withHooksDisabled.context.runtime.dispatchHooks, undefined)

  const optedOut = createLoopToolLoop({
    hostServices: loopHostServices,
    sessionToolDisclosures: false,
    sideEffectLedger: null,
    toolDispatch: createHostToolDispatch({ publishTurnActivity: false }),
    writeToolAudit: () => {},
    bindRuntimePlugins: false,
    dispatchHooks: false,
  })
  assert.equal(optedOut.context.tools.dispatch.publishTurnActivity, false)
  assert.equal(optedOut.context.runtime.bindPlugins, false)
  assert.equal(optedOut.context.runtime.dispatchHooks, false)
})

test('the built-in executor validates each dispatch capability before the first model request', async () => {
  const dispatch = getDefaultToolDispatch()
  for (const name of HOST_TOOL_DISPATCH_FUNCTIONS) {
    const toolDispatch = { ...dispatch, [name]: undefined }
    assert.throws(() => createToolLoop({ toolDispatch }), {
      code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.' + name, retryable: false,
    })
  }
  let requests = 0
  const loop = createToolLoop({
    runModel: async () => { requests++; return { content: 'unexpected' } },
  })
  await assert.rejects(loop.run({ toolDispatch: { ...dispatch, createPreviewVerification: false } }), {
    code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.createPreviewVerification',
  })
  assert.equal(requests, 0)
})

test('host facade fills only unset bindings and preserves explicit values and opt-outs', () => {
  const dispatch = createHostToolDispatch({ callMcpTool: async () => ({ content: 'stub' }) })
  const audit = () => {}
  const customBind = () => () => {}
  const explicit = createLoopContext({
    job: { userId: 'user-1' },
    toolDispatch: dispatch,
    bindRuntimePlugins: customBind,
    dispatchHooks: false,
    writeToolAudit: audit,
  })
  const filled = createToolLoop(explicit)
  assert.equal(filled.context.runtime.bindPlugins, customBind)
  assert.equal(filled.context.runtime.dispatchHooks, false)
  assert.equal(filled.context.runtime.writeToolAudit, audit)

  const partial = createLoopContext({
    job: { userId: 'user-1' },
    toolDispatch: dispatch,
    dispatchHooks: false,
  })
  const completed = createToolLoop(partial)
  assert.equal(completed.context.runtime.dispatchHooks, false)
  assert.equal(typeof completed.context.runtime.bindPlugins, 'function')
  assert.equal(typeof completed.context.runtime.writeToolAudit, 'function')
})

test('the host facade injects the default dispatch for legacy direct executeServerTool callers', async () => {
  const result = await executeServerToolFacade({
    name: 'definitely_not_a_real_tool',
    args: {},
    job: { userId: null },
  })
  assert.deepEqual(result, { ok: false, error: 'unknown tool: definitely_not_a_real_tool' })
})

test('no module under server/services/loop imports the host dispatch implementation or host facades', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const loopRoot = path.join(repoRoot, 'server', 'services', 'loop')
  const forbidden = new Set([
    'server/services/sideEffectExecutionLedger.js',
    'server/services/sideEffectExecutionSafety.js',
    'server/services/sessionToolDisclosureStore.js',
    'server/services/fileMutationSnapshots.js',
    'server/services/fileSnapshotStore.js',
    'server/services/turnArtifactStore.js',
    'server/services/turnEventStore.js',
    'server/services/artifactPublishing.js',
    'server/services/artifactLocalPublication.js',
    'server/services/localToolArtifacts.js',
    'server/services/jobStore.js',
    'server/services/localFileAccessService.js',
    'server/utils/agenticTools.js',
    'server/services/toolDispatchCapabilities.js',
    'server/services/localToolDispatch.js',
    'server/services/artifactToolDispatch.js',
    'server/services/toolLoopHeuristics.js',
    'server/services/toolLoopRuntime.js',
    'server/services/loopHostServices.js',
  ])
  const files = []
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(?:[cm]?js)$/u.test(entry.name)) files.push(full)
    }
  }
  walk(loopRoot)
  const resolveRelative = (fromFile, specifier) => {
    const target = path.resolve(path.dirname(fromFile), specifier)
    const candidates = path.extname(target)
      ? [target]
      : [target, `${target}.js`, `${target}.mjs`, `${target}.cjs`, path.join(target, 'index.js')]
    return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? target
  }
  const offenders = []
  const visit = (node, fromFile, specifiers) => {
    if (!node || typeof node !== 'object') return
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && typeof node.source?.value === 'string'
      && node.source.value.startsWith('.')
    ) {
      specifiers.push(node.source.value)
    }
    if (node.type === 'ImportExpression') {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string' && node.source.value.startsWith('.')) {
        specifiers.push(node.source.value)
      } else {
        offenders.push(`${path.relative(loopRoot, fromFile)}: non-literal dynamic import`)
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach((child) => visit(child, fromFile, specifiers))
      else if (value && typeof value === 'object') visit(value, fromFile, specifiers)
    }
  }
  for (const file of files) {
    const specifiers = []
    visit(parse(fs.readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }), file, specifiers)
    for (const specifier of specifiers) {
      const target = path.relative(repoRoot, resolveRelative(file, specifier)).split(path.sep).join('/')
      if (forbidden.has(target)) {
        offenders.push(`${path.relative(loopRoot, file)} -> ${target}`)
      }
    }
  }
  assert.deepEqual(offenders, [], 'host dispatch and host facades must stay outside server/services/loop/**')
})
