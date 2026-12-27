import test from 'node:test'
import assert from 'node:assert/strict'
import { createDshGreetRuntime, DSH_GREET_FIXTURE, name, inject } from '../server/plugins/dsh/greetFixture.js'
import { createTrustedDshRegistry, defineTool } from '../server/plugins/dsh/toolAbi.js'

const GREET_SCHEMA = {
  name: 'greet', description: 'Greet someone by name.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The name to greet' } },
    required: ['name'],
  },
}

function fixtureOptions(overrides = {}) {
  return {
    name: 'fixture',
    description: 'Reviewed test fixture',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) { return args.name },
    ...overrides,
  }
}

function assertFailure(result, code) {
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, code)
  assert.ok(Array.isArray(result.content))
  assert.equal(result.content[0].type, 'text')
  assert.match(result.content[0].text, /^Error: /)
  assert.equal(Object.hasOwn(result, 'value'), false)
}

test('official DSH 0.2.2-rc.5 greet fixture preserves identity, real DSL projection, canonical result and render content', async () => {
  assert.deepEqual(DSH_GREET_FIXTURE, {
    name: 'greet-tool',
    version: 'dsh-v0.2.2-rc.5',
    revision: '9c2670d3bce5275e0d1610272958121af87787bb',
    toolName: 'dsh_demo_greet',
  })
  assert.equal(name, 'greet-tool')
  assert.deepEqual(inject, ['tools'])
  const runtime = createDshGreetRuntime()
  try {
    assert.deepEqual(Object.keys(runtime).sort(), ['dispose', 'execute', 'listTools'])
    assert.deepEqual(runtime.listTools(), [GREET_SCHEMA])
    assert.deepEqual(await runtime.execute('greet', { name: 'Ada' }), {
      isError: false,
      value: 'Hello, Ada!',
      content: [{ type: 'text', text: 'Hello, Ada!' }],
    })
    assert.equal((await runtime.execute('greet', { name: '张三', ignored: true })).value, 'Hello, 张三!')
    assert.equal((await runtime.execute('greet', { name: '' })).value, 'Hello, !')
    assertFailure(await runtime.execute('dsh_demo_greet', { name: 'Ada' }), 'UNKNOWN_TOOL')
  } finally {
    runtime.dispose()
  }
})

test('schema inspection returns detached JSON without functions and cannot mutate registered schema', () => {
  const runtime = createDshGreetRuntime()
  const listed = runtime.listTools()
  listed[0].name = 'other'
  listed[0].parameters.properties.name.type = 'number'
  listed[0].parameters.required.length = 0
  assert.deepEqual(runtime.listTools(), [GREET_SCHEMA])
  assert.equal(JSON.stringify(runtime.listTools()), JSON.stringify([GREET_SCHEMA]))
  runtime.dispose()
})

test('official required name validation rejects missing, wrong types and non-lossless input before execution', async () => {
  const runtime = createDshGreetRuntime()
  let getterCalls = 0
  const getter = Object.defineProperty({}, 'name', { enumerable: true, get() { getterCalls += 1; return 'bad' } })
  const cyclic = { name: 'Ada' }
  cyclic.loop = cyclic
  const invalid = [
    {}, { name: 1 }, { name: null }, { name: ['Ada'] }, [], null, undefined,
    { name: 'Ada', ignored: undefined }, { name: 'Ada', ignored: Infinity },
    { name: 'Ada', ignored: 1n }, { name: 'Ada', ignored: new Date() },
    { name: 'Ada', ignored: Array(2) }, { name: 'Ada', ignored: -0 },
    { name: 'a'.repeat(65_537) }, cyclic, getter,
  ]
  for (const args of invalid) assertFailure(await runtime.execute('greet', args), 'INVALID_ARGS')
  assert.equal(getterCalls, 0)
  runtime.dispose()
})

test('unknown tool, invalid signal and disposed fixture never run a callback', async () => {
  const runtime = createDshGreetRuntime()
  assertFailure(await runtime.execute('anything', { name: 'Ada' }), 'UNKNOWN_TOOL')
  assertFailure(await runtime.execute('greet', { name: 'Ada' }, { signal: {} }), 'INVALID_ARGS')
  runtime.dispose()
  runtime.dispose()
  assert.deepEqual(runtime.listTools(), [])
  assertFailure(await runtime.execute('greet', { name: 'Ada' }), 'UNKNOWN_TOOL')
})

test('unknown schema types, keys, output modes and dynamic registration definitions fail closed', () => {
  assert.throws(() => defineTool(fixtureOptions({ parameters: { name: { type: 'array', items: { type: 'string' } } } })), /Unsupported DSH/)
  assert.throws(() => defineTool(fixtureOptions({ parameters: { name: { type: 'string', required: 'yes' } } })), /must be boolean/)
  assert.throws(() => defineTool(fixtureOptions({ parameters: { name: { type: 'string', description: 1 } } })), /must be string/)
  assert.throws(() => defineTool(fixtureOptions({ parameters: { name: { type: 'string', minLength: 1 } } })), /Unsupported DSH/)
  assert.throws(() => defineTool(fixtureOptions({ output: { schema: { type: 'object' }, render: () => [] } })), /Unsupported DSH/)
  assert.throws(() => defineTool(fixtureOptions({ timeoutMs: 1 })), /Unsupported DSH/)
  const registry = createTrustedDshRegistry()
  assert.throws(() => registry.context.tools.register({ name: 'unexpected', execute() {} }), /Invalid trusted DSH/)
  registry.dispose()
})

test('trusted ABI registration is effect-owned and duplicate/stale disposers cannot affect replacement', async () => {
  const registry = createTrustedDshRegistry()
  const first = defineTool(fixtureOptions())
  const unregister = registry.context.tools.register(first)
  assert.throws(() => registry.context.tools.register(first), /Duplicate DSH tool name/)
  unregister()
  assertFailure(await registry.execute('fixture', { name: 'Ada' }), 'UNKNOWN_TOOL')
  registry.context.tools.register(defineTool(fixtureOptions({ execute: async () => 'replacement' })))
  unregister()
  assert.equal((await registry.execute('fixture', { name: 'Ada' })).value, 'replacement')
  registry.dispose()
  assert.throws(() => registry.context.tools.register(first), /Invalid trusted DSH/)
})

test('arguments are detached, deeply frozen, and the trusted callback receives only the cooperative signal', async () => {
  const registry = createTrustedDshRegistry()
  const original = { name: 'Ada', extra: { foo: ['object'] } }
  const tool = defineTool(fixtureOptions({
    async execute(args, exec) {
      assert.notEqual(args, original)
      assert.notEqual(args.extra, original.extra)
      assert.equal(Object.isFrozen(args), true)
      assert.equal(Object.isFrozen(args.extra.foo), true)
      assert.deepEqual(Object.keys(exec), ['signal'])
      assert.ok(exec.signal instanceof AbortSignal)
      assert.throws(() => { args.name = 'changed' }, TypeError)
      return args.name
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: 'Rendered ' + value }] },
  }))
  registry.context.tools.register(tool)
  const result = await registry.execute('fixture', original)
  assert.deepEqual(result, { isError: false, value: 'Ada', content: [{ type: 'text', text: 'Rendered Ada' }] })
  assert.equal(Object.isFrozen(result.content[0]), true)
  assert.equal(original.name, 'Ada')
  registry.dispose()
})

test('canonical output and renderer failures are normal error results with no successful value or leaked raw callback error', async () => {
  const registry = createTrustedDshRegistry()
  const cases = [
    [fixtureOptions({ execute: async () => 9 }), 'INVALID_TOOL_OUTPUT'],
    [fixtureOptions({ output: { schema: { type: 'string' }, render: () => [{ type: 'image', data: 'secret' }] } }), 'INVALID_TOOL_OUTPUT'],
    [fixtureOptions({ execute: async () => { throw new Error('private-key=do-not-expose') } }), 'TOOL_EXECUTION_FAILED'],
    [fixtureOptions({ output: { schema: { type: 'string' }, render: () => { throw new Error('secret') } } }), 'INVALID_TOOL_OUTPUT'],
  ]
  for (const [options, code] of cases) {
    const dispose = registry.context.tools.register(defineTool(options))
    const result = await registry.execute('fixture', { name: 'Ada' })
    assertFailure(result, code)
    assert.doesNotMatch(JSON.stringify(result), /private-key|secret/)
    dispose()
  }
  registry.dispose()
})

test('pre-aborted calls never invoke execute', async () => {
  const registry = createTrustedDshRegistry()
  let invoked = 0
  registry.context.tools.register(defineTool(fixtureOptions({ execute: async () => { invoked += 1; return 'bad' } })))
  const controller = new AbortController()
  controller.abort(new Error('private reason'))
  const result = await registry.execute('fixture', { name: 'Ada' }, { signal: controller.signal })
  assertFailure(result, 'ABORTED_BEFORE_DISPATCH')
  assert.equal(invoked, 0)
  assert.doesNotMatch(JSON.stringify(result), /private reason/)
  registry.dispose()
})

test('disposal or per-registration revoke during execution prevents late success', async () => {
  for (const revoke of ['registry', 'entry', 'caller']) {
    const registry = createTrustedDshRegistry()
    let signal
    let finish
    const unregister = registry.context.tools.register(defineTool(fixtureOptions({
      execute(_args, exec) {
        signal = exec.signal
        return new Promise((resolve) => { finish = resolve })
      },
    })))
    const controller = new AbortController()
    const pending = registry.execute('fixture', { name: 'Ada' }, { signal: controller.signal })
    assert.ok(signal instanceof AbortSignal)
    if (revoke === 'registry') registry.dispose()
    else if (revoke === 'entry') unregister()
    else controller.abort()
    assert.equal(signal.aborted, true)
    finish('late success')
    assertFailure(await pending, 'ABORTED')
    registry.dispose()
  }
})
