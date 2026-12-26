// @ts-check
export const RUN_CODE_NAME = 'run_code'

export const RUN_CODE_TOOL_SPECS = Object.freeze([
  {
    type: 'function',
    function: Object.freeze({
      name: RUN_CODE_NAME,
      description:
        'Run pure JavaScript computation in a fresh, resource-bounded worker. '
        + 'No file, shell, network, environment, module, or host-tool bindings are exposed. '
        + 'This is VM containment, not an operating-system security boundary, so every call requires approval. '
        + 'Use console.log for bounded diagnostics and return a JSON-compatible value.',
      parameters: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          code: Object.freeze({
            type: 'string',
            minLength: 1,
            maxLength: 65536,
            description: 'JavaScript function body. Top-level await and return are supported.',
          }),
          description: Object.freeze({
            type: 'string',
            maxLength: 1024,
            description: 'Short human-readable explanation of the computation.',
          }),
        }),
        required: Object.freeze(['code']),
        additionalProperties: false,
      }),
    }),
  },
])
