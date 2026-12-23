// @ts-check
export const CODEX_MODELS_TOOL_NAME = 'codex_models'

export const CODEX_APP_SERVER_TOOL_SPECS = Object.freeze([{
  type: 'function',
  function: Object.freeze({
    name: CODEX_MODELS_TOOL_NAME,
    description:
      'List a bounded, sanitized model catalog from the already-running opt-in OpenAI Codex app-server bridge. '
      + 'Use only when the user asks about Codex models or verifies this bridge. The request may cause the external '
      + 'Codex CLI to access the network, so every call requires explicit user approval.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        cursor: Object.freeze({
          type: 'string',
          maxLength: 2048,
          description: 'Opaque next_cursor returned by an earlier codex_models call.',
        }),
        limit: Object.freeze({ type: 'integer', minimum: 1, maximum: 50, default: 20 }),
        include_hidden: Object.freeze({ type: 'boolean', default: false }),
      }),
      additionalProperties: false,
    }),
  }),
}])
