import { deliveryAcceptanceHint, restoreBatchSummary, restoreDeliveryAcceptance, summarizeBatch } from '../../shared/subagentOutcome.js'
import { DEFAULT_CLOUD_CONTEXT_WINDOW } from '../utils/endpointProfile.js'
import { compactionDirectionSection } from './contextCompactionDirections.js'
import {
  collapseSupersededToolResults as collapseSupersededWithCompactor,
  compactionToolOutcome,
  findLatestToolBatchIds,
} from './contextMicroCompaction.js'

export const DEFAULT_ACTIVE_CONTEXT_TOKENS = 128_000
export const MAX_AUTO_COMPACTION_TOKENS = DEFAULT_ACTIVE_CONTEXT_TOKENS
// Context-aware callers pass the selected model's resolved window. Keep a
// conservative cloud-sized fallback for legacy/background entry points that
// do not yet carry model metadata; the former 1M fallback delayed compaction
// far beyond the capacity of most providers.
export const DEFAULT_CONTEXT_WINDOW = DEFAULT_CLOUD_CONTEXT_WINDOW

// A compaction checkpoint is a continuation aid, not a second transcript.
// Keep it substantially smaller than the active surface even when the model
// or the mechanical fallback returns an unexpectedly large body.
export const MAX_COMPACTION_SUMMARY_CHARS = 32_000
export const MAX_COMPACTION_SUMMARY_TOKENS = 8_000
export const MIN_COMPACTION_SUMMARY_TOKENS = 8
const COMPACTION_SUMMARY_CONTEXT_RATIO = 0.25
export const MAX_SEMANTIC_SUMMARY_INPUT_TOKENS = 64_000
export const COMPACTION_ARCHIVE_METADATA_RESERVE_TOKENS = 64
export const MAX_COMPACTION_PASSES = 2
const IMAGE_CONTEXT_TOKENS = 256
const DATA_IMAGE_URL_PATTERN = /data:image\/[a-z0-9.+-]+(?:;[^,\s]*)?;base64,[a-z0-9+/=\r\n]+/giu
const SUMMARY_TRUNCATION_MARKER = [
  '',
  '[Compaction checkpoint shortened to fit the active context budget.',
  'Exact prior content remains in canonical history or its persisted compaction archive.]',
  '',
].join('\n')

// The estimator itself is shared with the interface's context meter, so both
// sides plan against the same rule (see shared/textTokenEstimate.js).
import { characterTokenWeight, textTokens } from '../../shared/textTokenEstimate.js'

export { textTokens }

function isImageContextPart(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const type = String(value.type || '').toLowerCase()
  return type === 'image_url'
    || type === 'input_image'
    || type === 'image'
    || Object.hasOwn(value, 'image_url')
}

function compactContextValueForEstimate(value, state) {
  if (typeof value === 'string') {
    return value.replace(DATA_IMAGE_URL_PATTERN, () => {
      state.imageCount += 1
      return '[inline image]'
    })
  }
  if (Array.isArray(value)) return value.map((item) => compactContextValueForEstimate(item, state))
  if (!value || typeof value !== 'object') return value
  if (isImageContextPart(value)) {
    state.imageCount += 1
    return { type: String(value.type || 'image_url'), image: '[image]' }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, compactContextValueForEstimate(item, state)]),
  )
}

function contextValueTokens(value) {
  const state = { imageCount: 0 }
  const compacted = compactContextValueForEstimate(value, state)
  return textTokens(compacted) + (state.imageCount * IMAGE_CONTEXT_TOKENS)
}

function takePrefixToTokenBudget(value, maxTokens) {
  const text = String(value || '')
  const budget = Math.max(0, Math.floor(Number(maxTokens) || 0))
  if (budget <= 0 || !text) return ''
  let used = 0
  let end = 0
  for (const char of text) {
    const next = used + characterTokenWeight(char)
    if (Math.ceil(next) > budget) break
    used = next
    end += char.length
  }
  return text.slice(0, end)
}

function takeSuffixToTokenBudget(value, maxTokens) {
  const chars = Array.from(String(value || ''))
  const budget = Math.max(0, Math.floor(Number(maxTokens) || 0))
  if (budget <= 0 || chars.length === 0) return ''
  let used = 0
  let start = chars.length
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const next = used + characterTokenWeight(chars[index])
    if (Math.ceil(next) > budget) break
    used = next
    start = index
  }
  return chars.slice(start).join('')
}

function truncateHeadAndTailByChars(value, maxChars) {
  const text = String(value || '')
  const limit = Math.max(1, Math.floor(Number(maxChars) || 1))
  if (text.length <= limit) return text
  if (limit <= SUMMARY_TRUNCATION_MARKER.length + 2) {
    return SUMMARY_TRUNCATION_MARKER.slice(0, limit)
  }
  const available = limit - SUMMARY_TRUNCATION_MARKER.length
  const prefixChars = Math.ceil(available * 0.55)
  return `${text.slice(0, prefixChars)}${SUMMARY_TRUNCATION_MARKER}${text.slice(-(available - prefixChars))}`
}

/**
 * Bound a checkpoint while retaining both its opening objective and its most
 * recent continuation state. The canonical archive remains lossless.
 */
function boundSummaryText(value, {
  maxTokens = MAX_COMPACTION_SUMMARY_TOKENS,
  maxChars = MAX_COMPACTION_SUMMARY_CHARS,
} = {}) {
  const tokenLimit = Math.max(1, Math.floor(Number(maxTokens) || 1))
  const charLimit = Math.max(1, Math.floor(Number(maxChars) || 1))
  let text = truncateHeadAndTailByChars(String(value || '').trim(), charLimit)
  if (textTokens(text) <= tokenLimit) return text

  const markerTokens = textTokens(SUMMARY_TRUNCATION_MARKER)
  if (markerTokens + 2 >= tokenLimit) {
    return takePrefixToTokenBudget('[Compacted context; see canonical archive.]', tokenLimit)
  }
  // Leave a two-token rounding margin because ASCII token estimates are
  // rounded independently for the prefix, marker, and suffix.
  const available = Math.max(0, tokenLimit - markerTokens - 2)
  const prefixTokens = Math.ceil(available * 0.55)
  const suffixTokens = Math.max(0, available - prefixTokens)
  text = `${takePrefixToTokenBudget(text, prefixTokens)}${SUMMARY_TRUNCATION_MARKER}${takeSuffixToTokenBudget(text, suffixTokens)}`
  if (textTokens(text) <= tokenLimit) return text
  return takePrefixToTokenBudget(text, tokenLimit)
}

export function boundCompactionSummary(value, options = {}) {
  const text = String(value || '').trim()
  const tokenLimit = Math.max(1, Math.floor(Number(options.maxTokens ?? MAX_COMPACTION_SUMMARY_TOKENS) || 1))
  const charLimit = Math.max(1, Math.floor(Number(options.maxChars ?? MAX_COMPACTION_SUMMARY_CHARS) || 1))
  if (textTokens(text) <= tokenLimit && text.length <= charLimit) return text
  const direction = compactionDirectionSection(text)
  if (direction) {
    const prefix = direction.prefix + '\n\n'
    const remainingTokens = tokenLimit - textTokens(prefix) - 2
    const remainingChars = charLimit - prefix.length
    if (remainingTokens >= 64 && remainingChars >= 256) {
      return prefix + boundSummaryText(direction.remainder, { maxTokens: remainingTokens, maxChars: remainingChars })
    }
  }
  return boundSummaryText(text, { maxTokens: tokenLimit, maxChars: charLimit })
}

const TOOL_RESULT_CONTEXT_RATIO = 0.25
const MAX_ROLLING_TOOL_RESULT_TOKENS = 24_000
const MIN_ROLLING_TOOL_RESULT_TOKENS = 256
const COMPACTED_TOOL_ERROR_CHARS = 600
const COMPACTED_TOOL_PREVIEW_CHARS = 160
const COMPACTED_TOOL_DIAGNOSTIC_TAIL_CHARS = 240
const TOKEN_CALIBRATION_MIN_RATIO = 0.5
const TOKEN_CALIBRATION_MAX_RATIO = 2.5

function boundedSummaryValue(value, maxChars = 320) {
  if (typeof value === 'string') return value.slice(0, maxChars)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  return undefined
}

function tailExcerpt(value, maxChars = COMPACTED_TOOL_DIAGNOSTIC_TAIL_CHARS) {
  const text = String(value || '').trim()
  if (!text) return ''
  return text.length > maxChars ? `…${text.slice(-maxChars)}` : text
}

export function compactToolResultContent(value, extraFields = null, toolName) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* non-JSON tool output */ }

  const { executed, failed } = compactionToolOutcome(parsed, toolName)
  const summary = {
    ok: failed ? false : executed ? true : null,
    contextCompacted: true,
    originalChars: text.length,
    note: 'Earlier tool output was compacted. Re-read the source if exact content is needed.',
    ...(extraFields && typeof extraFields === 'object' ? extraFields : {}),
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.batchOutcome || (parsed.team?.members && parsed.runs)) {
      const batch = summarizeBatch(parsed.runs) || restoreBatchSummary(parsed.batchOutcome)
      if (batch) {
        summary.batchOutcome = batch
        if (batch.completed < batch.total) summary.ok = false
        if (batch.needsVerification) summary.requiresUserVerification = true
        summary.note = 'Delegated member states are in original task order. Do not replay completed work. Check unresolved outcomes before proceeding.'
      }
    }
    const acceptance = restoreDeliveryAcceptance(parsed.deliveryAcceptance)
    if (acceptance) {
      summary.deliveryAcceptance = acceptance
      summary.note = deliveryAcceptanceHint(acceptance)
    }
    const preservedKeys = [
      'code', 'artifactId', 'filename', 'path', 'url', 'sha256', 'scope',
      'command', 'cwd', 'exitCode', 'exit_code', 'statusCode', 'replacedCount', 'bytes',
      'totalLines', 'lineCount', 'offset', 'returnedLines', 'matchCount',
      'logPath', 'fullLogPath', 'fullOutputPath',
    ]
    for (const key of preservedKeys) {
      const bounded = boundedSummaryValue(parsed[key])
      if (bounded !== undefined && bounded !== '') summary[key] = bounded
    }
    for (const flag of ['executed', 'changed', 'requiresUserVerification', 'denied', 'deniedByUser',
      'cancelled', 'interrupted', 'aborted', 'timedOut', 'dryRun', 'dry_run', 'retryable']) {
      if (typeof parsed[flag] === 'boolean' && summary[flag] === undefined) summary[flag] = parsed[flag]
    }
    if (Array.isArray(parsed.changedAbsolutePaths) && !parsed.changedAbsolutePaths.length) summary.changed = false
    if (failed && parsed.error) {
      summary.error = String(parsed.error).slice(0, COMPACTED_TOOL_ERROR_CHARS)
    }
    if (failed) {
      const stderrTail = tailExcerpt(parsed.stderrTail || parsed.stderr)
      const stdoutTail = tailExcerpt(parsed.stdoutTail || parsed.stdout)
      if (stderrTail) summary.stderrTail = stderrTail
      if (stdoutTail && stdoutTail !== stderrTail) summary.stdoutTail = stdoutTail
    }
    if (Array.isArray(parsed.artifactIds)) {
      summary.artifactIds = parsed.artifactIds.map(String).slice(0, 8)
    }
    if (Array.isArray(parsed.artifacts)) {
      summary.artifacts = parsed.artifacts.slice(0, 8).map((artifact) => ({
        ...(artifact?.id ? { id: String(artifact.id) } : {}),
        ...(artifact?.filename ? { filename: String(artifact.filename).slice(0, 240) } : {}),
        ...(artifact?.type ? { type: String(artifact.type).slice(0, 80) } : {}),
        ...(artifact?.url ? { url: String(artifact.url).slice(0, 320) } : {}),
      }))
    }
  } else if (text) {
    summary.preview = text.slice(0, COMPACTED_TOOL_PREVIEW_CHARS)
  }
  return JSON.stringify(summary)
}

/**
 * Calibrate a heuristic token estimate against the most recent provider-measured
 * prompt token count. The correction factor is clamped to [0.5, 2.5] so a single
 * anomalous response cannot collapse or explode the context budget.
 */
export function calibrateTokenEstimate(estimatedTokens, {
  observedInputTokens,
  observedEstimatedTokens,
} = {}) {
  const estimate = Number(estimatedTokens)
  if (!Number.isFinite(estimate) || estimate <= 0) return 0
  const actual = Number(observedInputTokens)
  const baseline = Number(observedEstimatedTokens)
  if (!Number.isFinite(actual) || actual <= 0 || !Number.isFinite(baseline) || baseline <= 0) {
    return Math.ceil(estimate)
  }
  const rawRatio = actual / baseline
  // Ignore implausible order-of-magnitude under-reports (e.g., gateways that
  // exclude cached prefix/tool tokens or stubbed test fixtures) so context
  // safety compaction is never suppressed by an incomplete prompt_tokens count.
  if (rawRatio < 0.35) return Math.ceil(estimate)
  const ratio = Math.min(TOKEN_CALIBRATION_MAX_RATIO, Math.max(TOKEN_CALIBRATION_MIN_RATIO, rawRatio))
  return Math.max(1, Math.ceil(estimate * ratio))
}

export function collapseSupersededToolResults(messages = [], options = {}) {
  return collapseSupersededWithCompactor(messages, {
    ...options,
    compactContent: compactToolResultContent,
  })
}

/**
 * Keep the newest tool evidence verbatim while replacing older large results
 * with protocol-safe structured summaries. First collapses semantically
 * superseded tool outputs (stale file reads, repeated identical shell runs),
 * then enforces the rolling token budget on remaining older tool outputs.
 */
export function applyRollingToolResultBudget(messages = [], {
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  activeContextTokens,
  maxTokens,
  legacyPaths = false,
} = {}) {
  const source = Array.isArray(messages) ? messages : []
  const threshold = getAutoCompactionThreshold(contextWindow, activeContextTokens)
  const configuredMax = Number(maxTokens)
  const budgetTokens = Number.isFinite(configuredMax) && configuredMax > 0
    ? Math.floor(configuredMax)
    : Math.max(
        MIN_ROLLING_TOOL_RESULT_TOKENS,
        Math.min(MAX_ROLLING_TOOL_RESULT_TOKENS, Math.floor(threshold * TOOL_RESULT_CONTEXT_RATIO)),
      )
  const latestBatchIds = findLatestToolBatchIds(source)
  const superseded = collapseSupersededToolResults(source, {
    protectedToolCallIds: latestBatchIds, legacyPaths,
  })
  const supersededIndexSet = new Set(superseded.supersededIndexes)
  const working = superseded.messages
  const output = working.slice()
  let remainingTokens = budgetTokens
  let retainedFullCount = 0
  let budgetCompactedCount = 0

  for (let index = working.length - 1; index >= 0; index -= 1) {
    const message = working[index]
    if (message?.role !== 'tool') continue
    const originalTokens = 6 + textTokens(message.content)
    if (supersededIndexSet.has(index)) {
      remainingTokens = Math.max(0, remainingTokens - originalTokens)
      continue
    }
    if (originalTokens <= remainingTokens || retainedFullCount === 0 || latestBatchIds.has(message.tool_call_id)) {
      remainingTokens = Math.max(0, remainingTokens - originalTokens)
      retainedFullCount += 1
      continue
    }

    const compactedContent = compactToolResultContent(message.content, null, message.name)
    const compactedTokens = 6 + textTokens(compactedContent)
    if (compactedTokens >= originalTokens) {
      remainingTokens = Math.max(0, remainingTokens - originalTokens)
      continue
    }
    output[index] = { ...message, content: compactedContent }
    remainingTokens = Math.max(0, remainingTokens - compactedTokens)
    budgetCompactedCount += 1
  }

  const totalCompactedCount = superseded.compactedCount + budgetCompactedCount
  return {
    messages: totalCompactedCount > 0 ? output : source,
    compactedCount: totalCompactedCount,
    supersededCount: superseded.compactedCount,
    retainedFullCount,
    budgetTokens,
  }
}

export function estimateContextTokens(messages = [], tools = []) {
  const messageTokens = (Array.isArray(messages) ? messages : [])
    .reduce((total, message) => total + 6 + contextValueTokens(message), 0)
  return messageTokens + contextValueTokens(Array.isArray(tools) ? tools : []) + 16
}

export function getAutoCompactionThreshold(
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  activeContextTokens = process.env.MODEL_ACTIVE_CONTEXT_TOKENS,
) {
  const window = Number(contextWindow)
  // ★ 原来 `>= 4096` 的硬下限,会把「真的只有 2k/4k 窗口的小模型」
  // 悄悄换成 DEFAULT_CONTEXT_WINDOW —— 阈值算出来比实际窗口大好几倍,
  // 于是压缩永远不触发,每个请求都必然溢出。
  // 现在只要是正数就认(下限统一在 endpointProfile.MIN_CONTEXT_WINDOW 兜底)。
  const safeWindow = Number.isFinite(window) && window > 0 ? window : DEFAULT_CONTEXT_WINDOW
  const configuredActiveLimit = Number(activeContextTokens)
  const activeLimit = Number.isFinite(configuredActiveLimit) && configuredActiveLimit > 0
    ? Math.floor(configuredActiveLimit)
    : DEFAULT_ACTIVE_CONTEXT_TOKENS
  return Math.min(Math.floor(safeWindow * 0.8), activeLimit)
}

export function getCompactionSummaryTokenLimit(
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  activeContextTokens,
) {
  const threshold = getAutoCompactionThreshold(contextWindow, activeContextTokens)
  return Math.max(
    MIN_COMPACTION_SUMMARY_TOKENS,
    Math.min(MAX_COMPACTION_SUMMARY_TOKENS, Math.floor(threshold * COMPACTION_SUMMARY_CONTEXT_RATIO)),
  )
}
