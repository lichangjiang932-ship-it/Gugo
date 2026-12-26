import { createHash } from 'node:crypto'

export { canonicalizeModelTools, canonicalizeModelToolSet } from '../utils/modelToolCanonicalization.js'

const ANTHROPIC_SHORT_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' })
const ANTHROPIC_LONG_CACHE_CONTROL = Object.freeze({ type: 'ephemeral', ttl: '1h' })

// The public API has not required this beta since 2025-08-13. It remains an
// explicit compatibility option for a configured legacy gateway, not a default.
const ANTHROPIC_LEGACY_CACHE_TTL_BETA_HEADERS = Object.freeze({
  '1h': 'extended-cache-ttl-2025-04-11',
})

/** Merge only the legacy cache beta; preserve caller headers and never mutate them. */
export function anthropicCacheHeaders(headers, cacheControl, profile = {}) {
  const beta = profile.requiresPromptCacheTtlBeta === true
    ? ANTHROPIC_LEGACY_CACHE_TTL_BETA_HEADERS[cacheControl?.ttl] : null
  if (!beta) return headers
  const merged = { ...headers }
  const tokens = []
  for (const name of Object.keys(merged)) {
    if (name.toLowerCase() !== 'anthropic-beta') continue
    tokens.push(...String(merged[name]).split(',').map((value) => value.trim()).filter(Boolean))
    delete merged[name]
  }
  merged['anthropic-beta'] = [...new Set([...tokens, beta])].join(',')
  return merged
}

/** Opt-in Anthropic wire policy; unspecified/unknown values preserve legacy requests. */
export function anthropicPromptCacheControl(env = process.env) {
  const raw = env?.MODEL_PROMPT_CACHE_RETENTION
  const retention = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  // On by default: the marker only tells the provider it may reuse the prefix,
  // and a prefix that never changes costs nothing to reuse. The previous
  // behaviour (nothing sent) is one env value away: `none`.
  if (retention === 'none' || retention === 'off' || retention === 'disabled') return null
  if (retention === 'long') return ANTHROPIC_LONG_CACHE_CONTROL
  return ANTHROPIC_SHORT_CACHE_CONTROL
}

function isOfficialOpenAiEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'https:' && url.hostname === 'api.openai.com'
      && (!url.port || url.port === '443')
  } catch {
    return false
  }
}

/** A routing hint, not a cache-hit promise. Never send retention/breakpoint fields. */
export function promptCacheKeyFor({ config = {}, profile = {}, ownerId } = {}) {
  const owner = typeof ownerId === 'string' ? ownerId.trim() : ''
  if (!owner || profile.supportsPromptCacheKey === false) return null
  if (profile.supportsPromptCacheKey !== true && !isOfficialOpenAiEndpoint(config.baseUrl)) return null
  const digest = createHash('sha256').update(JSON.stringify({
    version: 1,
    owner,
    provider: String(config.providerId || ''),
    model: String(config.modelName || ''),
  })).digest('base64url')
  return `gugo-v1-${digest}`
}
