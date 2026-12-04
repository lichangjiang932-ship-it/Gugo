// Gugo reads its LLM providers and active default model from ~/.gugo/settings.yaml
// (hot-reloaded by mtime on every request). Registering Gugo as a Magpie agent lets
// Magpie manage the `llm.providers.magpie` provider catalog and `agent-default-model`
// cleanly while preserving every other provider and setting in settings.yaml.

const GUGO_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSI+IDxyZWN0IHg9IjMiIHk9IjMiIHdpZHRoPSI0MiIgaGVpZ2h0PSI0MiIgcng9IjE0IiBmaWxsPSIjZDg1ZjM2Ii8+IDxwYXRoIGQ9Ik0zMS44IDE3LjNhMTEgMTEgMCAxIDAgMS4yIDEyLjloLTguNCIgc3Ryb2tlPSIjZmZmYWYyIiBzdHJva2Utd2lkdGg9IjQuMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+IDxwYXRoIGQ9Im0zNC4yIDkuOC45IDIuOCAyLjguOS0yLjguOS0uOSAyLjgtLjktMi44LTIuOC0uOSAyLjgtLjkuOS0yLjhaIiBmaWxsPSIjZjdiMjY3Ii8+IDwvc3ZnPg=='

const DEFAULT_GATEWAY_CONTEXT_WINDOW = 128_000

export const agent = {
  id: 'gugo',
  name: 'Gugo',
  icon: GUGO_ICON,
  bin: 'gugo',
  config: '~/.gugo/settings.yaml',
  format: 'yaml',
  model: 'agent-default-model.model',
  ua: ['gugo'],
  notice: 'Gugo hot-reloads ~/.gugo/settings.yaml automatically on the next request.',
}

export function connect({ gateway, models }) {
  const catalog = (models ?? []).map((m) => {
    const context = Number(m?.context)
    const output = Number(m?.output)
    const entry = {
      id: m.id,
      displayName: m.name || m.id,
      contextWindow: Number.isFinite(context) && context > 0 ? context : DEFAULT_GATEWAY_CONTEXT_WINDOW,
      contextWindowSource: Number.isFinite(context) && context > 0 ? 'magpie' : 'magpie-default',
      enabled: true,
    }
    if (Number.isFinite(output) && output > 0) entry.maxTokens = output
    return entry
  })

  return {
    'agent-default-model.provider': 'magpie',
    'llm.providers.magpie': {
      displayName: 'Magpie',
      api: 'openai-completions',
      baseURL: gateway.v1,
      apiKeyEnv: '',
      custom: true,
      models: catalog,
    },
  }
}
