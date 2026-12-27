// Official DeepSeek Harness "Build a tool" tutorial, dsh-v0.2.2-rc.5:
// https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/user/develop/basic/tool.md
// Copyright (c) 2026 DeepSeek, MIT (see fixtures/LICENSE.deepseek).
// Adaptation: remove the type-only Cordis import and bind defineTool to
// Gugo's intentionally narrow, statically reviewed compatibility adapter.

import { defineTool, createTrustedDshRegistry } from './toolAbi.js'

export const name = 'greet-tool'
export const inject = Object.freeze(['tools'])

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'greet',
    description: 'Greet someone by name.',
    parameters: {
      name: { type: 'string', required: true, description: 'The name to greet' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return `Hello, ${args.name}!`
    },
  }))
}

export const DSH_GREET_FIXTURE = Object.freeze({
  name,
  version: 'dsh-v0.2.2-rc.5',
  revision: '9c2670d3bce5275e0d1610272958121af87787bb',
  toolName: 'dsh_demo_greet',
})

/** Expose just the audited builtin, not a public arbitrary registration API. */
export function createDshGreetRuntime() {
  const runtime = createTrustedDshRegistry()
  apply(runtime.context)
  return Object.freeze({
    listTools: runtime.listTools,
    execute: runtime.execute,
    dispose: runtime.dispose,
  })
}
