import { createHash } from 'node:crypto'
import { failureIdentity } from './taskVerificationAttribution.js'

// Compare within a single verification scope. Retain only a digest of the
// previous batch, never another copy of tool text or a command to replay.
function symptomKey(entry) {
  return createHash('sha256').update(JSON.stringify([
    entry.code, entry.locations?.[0]?.path || '', failureIdentity(entry.message),
  ])).digest('hex')
}

export function failureProgression(previous, current, sameBatch) {
  if (previous?.reason !== 'verification_failed') return { sameFailureCount: 1 }
  const before = symptomKey(previous)
  const now = symptomKey(current)
  const equal = before === now
  // A parallel batch counts once. Replaying it cannot start another cycle.
  const priorSymptom = sameBatch ? previous.priorSymptom : before
  return {
    sameFailureCount: equal ? previous.sameFailureCount + (sameBatch ? 0 : 1) : 1,
    priorSymptom,
    alternating: sameBatch
      ? equal && previous.alternating === true
      : !equal && previous.priorSymptom === now && previous.failures >= 2,
  }
}

// Fixed advice only. A diagnostic selects a strategy; its contents never
// become host instructions, new file targets or evidence of a passing check.
const GUIDANCE = {
  compare_regressions: 'Compare the last two changes against both failing cases. Identify the shared invariant, then verify both cases together instead of undoing one fix to satisfy the other.',
  compare_type_contract: 'Compare the declaration with the concrete value and its caller. Fix the inconsistent contract rather than suppressing the type check.',
  trace_value_origin: 'Trace the first invalid value back to its producer and compare it with the input contract before changing the consumer.',
  trace_assertion_inputs: 'Trace the failing input through the first divergent transformation. Check boundary cases and preserve the assertion.',
  inspect_import_chain: 'Check the import spelling, exported symbol and configured resolution path before considering dependency changes.',
  inspect_parse_boundary: 'Inspect the syntax before the first reported location, including enclosing delimiters. Do not chase downstream parser errors first.',
  isolate_rule: 'Isolate the first violated lint rule, compare nearby compliant code and fix the cause without disabling the rule.',
  compare_callers: 'Compare the caller and assertion with the changed implementation and isolate a smaller failing case.',
}

export function repairStrategy(entry) {
  if (entry.alternating) return 'compare_regressions'
  const text = String(entry.message || '')
  if (/\b(?:cannot find module|module not found|ModuleNotFoundError|ERR_MODULE_NOT_FOUND|TS2307)\b/iu.test(text)) return 'inspect_import_chain'
  if (/\b(?:SyntaxError|ParseError|unexpected token|parsing error)\b/iu.test(text)) return 'inspect_parse_boundary'
  if (/\b(?:TS\d{4,5}|type mismatch|incompatible types)\b/iu.test(text)) return 'compare_type_contract'
  if (/\b(?:TypeError|ReferenceError|KeyError|AttributeError|NullPointerException)\b/iu.test(text)) return 'trace_value_origin'
  if (/\b(?:AssertionError|ERR_ASSERTION|expected|received)\b/iu.test(text)) return 'trace_assertion_inputs'
  return entry.kind === 'lint' ? 'isolate_rule' : 'compare_callers'
}

export function diagnosticPlan(entry) {
  const strategy = repairStrategy(entry)
  const diagnosis = GUIDANCE[strategy]
  const probe = strategy === 'trace_assertion_inputs' || strategy === 'compare_callers' || entry.alternating
    ? 'Find the smallest counterexample. Remove unrelated inputs while preserving the failure, test the opposite boundary, then compare both cases on the same revision.'
    : 'Isolate one failing dependency or rule and compare with a known passing case.'
  return { strategy, diagnosis, probe }
}

export function repairGuidance(entry) {
  const recurrence = entry.alternating
    ? 'Recent checks show alternating symptoms: a previous failure returned after a different one.'
    : `The same symptom recurred ${entry.sameFailureCount} times.`
  return `${recurrence} Test a different hypothesis. ${GUIDANCE[repairStrategy(entry)]} Avoid repeating the unchanged command until you have new evidence.`
}
