// @ts-check
/**
 * Which tools a conversation has already been shown.
 *
 * Names are stored sorted and de-duplicated so two turns that disclosed the same
 * set produce the same row — the point is to compare them, not to remember the
 * order they arrived in. Anything unreadable degrades to "nothing disclosed",
 * which costs a cache miss and never a wrong tool set.
 */
const MAX_DISCLOSED_TOOLS = 512

/** @param {unknown} names */
export function normalizeDisclosedToolNames(names) {
  return [...new Set(
    (Array.isArray(names) ? names : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean),
  )].sort().slice(0, MAX_DISCLOSED_TOOLS)
}

/**
 * The set the next request should carry: everything this conversation has already
 * been shown, plus whatever this turn selected.
 *
 * Growth is the whole point — a tool that has been disclosed stays disclosed, so
 * the prefix stops being rewritten every turn. Narrowing still happens when the
 * user turns a tool off, because the caller resolves these names against the
 * current configuration and a disabled tool simply has no spec to resolve to.
 * @param {{disclosed?: string[], selected?: string[]}} [options]
 */
export function unionDisclosedToolNames({ disclosed = [], selected = [] } = {}) {
  return normalizeDisclosedToolNames([...disclosed, ...selected])
}
