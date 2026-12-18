import { createRequire } from 'node:module'

const snapshots = createRequire(import.meta.url)('../../config/models.capabilities.json')

/**
 * @typedef {object} ModelCapability
 * @property {string} provider
 * @property {string} modelId
 * @property {number} contextWindow
 * @property {number} maxOutputTokens
 * @property {'adaptive'|'fixed_budget'|'effort_only'|'none'} thinkingMode
 * @property {string[]} effortLevels
 * @property {Record<string,number>} [effortToBudget]
 * @property {Record<string,string>} [effortAlias]
 * @property {{effort?:string,maxOutputTokens?:number,safetyMargin?:number}} defaults
 * @property {'api'|'snapshot'|'fallback'} source
 */

/** @returns {ModelCapability|null} */
export function snapshotCapability(modelId, provider) {
  const id = String(modelId ?? '').trim()
  if (!Object.hasOwn(snapshots, id)) return null
  const snapshot = snapshots[id]
  return {
    ...structuredClone(snapshot), modelId: id,
    provider: String(provider ?? '').trim() || snapshot.provider,
    source: 'snapshot',
  }
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0
}

function readLevels(value) {
  if (!Array.isArray(value) || !value.every(level => typeof level === 'string' && level.trim())) return null
  return [...new Set(value.map(level => level.trim().toLowerCase()))]
}

/** @returns {ModelCapability} */
export function mergeModelCapability(modelId, provider, profile, row) {
  const cap = snapshotCapability(modelId, provider) ?? {
    modelId, provider: provider || profile.kind,
    contextWindow: profile.contextWindow,
    maxOutputTokens: profile.maxOutputTokens || 4096,
    thinkingMode: 'none', effortLevels: [], defaults: { safetyMargin: 4096 },
    source: 'fallback',
  }
  const windows = [row?.context_length, row?.context_window, row?.max_input_tokens].filter(positive)
  const output = row?.max_output_tokens
  const levels = readLevels(row?.effort_levels ?? row?.reasoning_levels ?? row?.effortLevels)
  const mode = row?.thinking_mode ?? row?.thinkingMode
  const validMode = ['adaptive', 'fixed_budget', 'effort_only', 'none'].includes(mode)
  if (windows.length || positive(output) || levels || validMode) cap.source = 'api'
  if (windows.length) cap.contextWindow = Math.min(...windows)
  if (positive(output)) cap.maxOutputTokens = output
  if (['model_context_windows', 'provider_override', 'global', 'model_profile', 'endpoint_discovered', 'manual'].includes(profile.contextWindowSource)) {
    cap.contextWindow = windows.length ? Math.min(cap.contextWindow, profile.contextWindow) : profile.contextWindow
    if (positive(profile.maxOutputTokens)) cap.maxOutputTokens = Math.min(profile.maxOutputTokens, cap.maxOutputTokens)
  }
  if (levels) cap.effortLevels = levels
  if (validMode) cap.thinkingMode = mode
  else if (levels?.length && cap.thinkingMode === 'none') cap.thinkingMode = 'effort_only'
  if (!cap.effortLevels.length || cap.thinkingMode === 'none') {
    cap.thinkingMode = 'none'
    cap.effortLevels = []
    delete cap.defaults.effort
  } else if (!cap.effortLevels.includes(cap.defaults.effort)) {
    cap.defaults.effort = cap.effortLevels[0]
  }
  if (cap.effortAlias) {
    cap.effortAlias = Object.fromEntries(Object.entries(cap.effortAlias)
      .filter(([key, target]) => !cap.effortLevels.includes(key) && cap.effortLevels.includes(target)))
  }
  if (cap.thinkingMode === 'fixed_budget') {
    const budgets = row?.effort_to_budget ?? row?.effortToBudget
    cap.effortToBudget = Object.fromEntries(cap.effortLevels.map(level => [
      level, positive(budgets?.[level]) ? budgets[level] : cap.effortToBudget?.[level],
    ]).filter(([, budget]) => positive(budget)))
    cap.defaults.maxOutputTokens = cap.maxOutputTokens
  } else delete cap.effortToBudget
  return cap
}
