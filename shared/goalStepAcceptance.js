import { parseTaskAcceptanceContract } from './taskAcceptanceContract.js'

export const GOAL_ACCEPTANCE_KINDS = Object.freeze([
  'tool', 'command', 'file', 'artifact', 'verification', 'manual', 'contract',
])

export function cleanGoalEvidenceId(value) {
  return String(value ?? '').trim().slice(0, 200)
}

export function cleanGoalEvidenceText(value) {
  return String(value ?? '').trim().slice(0, 1_000)
}

/** Normalize declared acceptance without loading execution, tool registry, or storage. */
export function normalizeStepAcceptance(value) {
  // An already normalized plan must not drop its checks on the second pass.
  const normalizedInput = value && !Array.isArray(value) && Array.isArray(value.checks)
  const list = normalizedInput ? value.checks : Array.isArray(value) ? value : []
  const notes = []
  if (normalizedInput && Array.isArray(value.notes)) notes.push(...value.notes.map(cleanGoalEvidenceText).filter(Boolean))
  const checks = []
  const entries = list.flatMap(item => item?.kind === 'contract'
    ? parseTaskAcceptanceContract(item).checks.map(check => ({ ...check, contractReceipt: true })) : [item])
  for (const item of entries) {
    if (typeof item === 'string') {
      const text = cleanGoalEvidenceText(item)
      if (text) notes.push(text)
      continue
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('invalid typed goal acceptance')
    const kind = cleanGoalEvidenceId(item.kind).toLowerCase()
    if (!GOAL_ACCEPTANCE_KINDS.includes(kind)) {
      throw new TypeError(`unknown goal acceptance kind: ${kind || '(missing)'}`)
    }
    if (kind === 'command') {
      checks.push(Object.freeze({
        kind,
        tools: (Array.isArray(item.tools) ? item.tools : []).map(cleanGoalEvidenceId).filter(Boolean).slice(0, 16),
        cwd: item.cwd ? cleanGoalEvidenceText(item.cwd) : '',
        command: item.command ? cleanGoalEvidenceText(item.command) : '',
        ...(item.contractReceipt === true ? { contractReceipt: true } : {}),
      }))
      continue
    }
    if (kind === 'file') {
      if (typeof item.path !== 'string' || !item.path.trim()) throw new TypeError('file acceptance requires a path')
      checks.push(Object.freeze({
        kind, path: cleanGoalEvidenceText(item.path), sha256: cleanGoalEvidenceId(item.sha256),
        ...(item.contractReceipt === true ? { contractReceipt: true } : {}),
      }))
      continue
    }
    if (kind === 'artifact') {
      checks.push(Object.freeze({
        kind, artifactId: cleanGoalEvidenceId(item.artifactId), type: cleanGoalEvidenceId(item.type),
      }))
      continue
    }
    checks.push(Object.freeze({ kind, ...(kind === 'verification' && item.contractReceipt === true
      ? { checkKind: item.checkKind, cwd: cleanGoalEvidenceText(item.cwd), contractReceipt: true } : {}) }))
  }
  // Strings are notes only. Preserve the session-bound legacy fallback when
  // the user did not declare a typed gate.
  return Object.freeze({
    checks: Object.freeze(checks.length > 0 ? checks : [{ kind: 'tool' }]),
    notes: Object.freeze(notes),
    declared: normalizedInput && value.declared === false && checks.length === 1 && checks[0].kind === 'tool'
      ? false : checks.length > 0,
  })
}
