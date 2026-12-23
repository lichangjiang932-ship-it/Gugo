// @ts-check
export const OPERATIONS = Object.freeze([
  'goToDefinition',
  'findReferences',
  'goToImplementation',
  'hover',
])

export const LSP_TOOL_SPEC = {
  type: 'function',
  function: Object.freeze({
    name: 'lsp',
    description: 'Use a configured read-only language server for precise definition, reference, implementation, or hover navigation. line and character are 1-based; character counts UTF-16 code units.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        operation: Object.freeze({ type: 'string', enum: OPERATIONS }),
        file: Object.freeze({ type: 'string', description: 'Authorized source file path.' }),
        line: Object.freeze({ type: 'integer', minimum: 1, description: '1-based source line.' }),
        character: Object.freeze({ type: 'integer', minimum: 1, description: '1-based UTF-16 character offset.' }),
        workspace_root: Object.freeze({ type: 'string', description: 'Optional authorized workspace root. Defaults to the narrowest authorized project root.' }),
      }),
      required: Object.freeze(['operation', 'file', 'line', 'character']),
      additionalProperties: false,
    }),
  }),
}

export const LSP_TOOL_SPECS = Object.freeze([LSP_TOOL_SPEC])
