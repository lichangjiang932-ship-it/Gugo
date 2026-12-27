// The first DSH compatibility adapter is a reserved, host-owned fixture,
// not a general plugin contribution or MCP/connector capability.
export const DSH_ADAPTER_ORIGIN = 'dsh-adapter'
export const DSH_ADAPTER_TOOL_NAME = 'dsh_demo_greet'
export const DSH_ADAPTER_SOURCE = 'dsh-greet-fixture:9c2670d3bce5275e0d1610272958121af87787bb'

export const DSH_ADAPTER_TOOL_SPEC = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: DSH_ADAPTER_TOOL_NAME,
    description: 'Greet someone by name.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({ name: Object.freeze({ type: 'string', description: 'The name to greet' }) }),
      required: Object.freeze(['name']),
    }),
  }),
})

export const DSH_ADAPTER_TOOL_METADATA = Object.freeze({
  riskClass: 'external',
  requiresApproval: true,
  isReadOnly: false,
  isConcurrencySafe: false,
  isIdempotent: false,
  interruptBehavior: 'cancel',
  isDestructive: false,
  reason: 'DSH compatibility adapter requires explicit approval for every invocation.',
})

export const DSH_ADAPTER_INTENT = /\bdsh(?:\b|[_-])|\bdsh_demo_greet\b|\bdeepseek[ -]harness\b/iu
