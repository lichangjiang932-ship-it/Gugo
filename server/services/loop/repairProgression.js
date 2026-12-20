import { createHash } from 'node:crypto'
import { failureIdentity, relatedMutationTargets } from './taskVerificationAttribution.js'
import path from 'node:path'
import { targetsMatch } from './heuristics/mutationClassification.js'
import { isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'
import { messageTextContent } from './runtimeState.js'

const MAX_DIAGNOSTICS = 8
const digest = value => createHash('sha256').update(value).digest('hex')
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

// Only attach this to a conclusive project failure. The receipt supplies the
// scope (including inferred test command / package manager), while the digest
// identifies the exact invocation that produced it, independent of call ID.
export function verificationAttempt(call) {
  if (call.dynamicToolRegistrationId || call.args?.expected_outputs?.length || call.args?.session === 'reuse') return null
  if (call.name !== 'run_project_check' && call.name !== 'run_test' && !isCommandExecutionTool(call)) return null
  const args = Object.keys(call.args || {}).sort().map(key => [key, call.args[key]])
  return digest(JSON.stringify([call.name, args]))
}

export function restoreRetryEvidence(value) {
  if (!validDigest(value?.attempt)) return {}
  const diagnostics = Array.isArray(value.diagnostics) ? value.diagnostics.slice(0, MAX_DIAGNOSTICS).filter(validDigest) : []
  return { attempt: value.attempt, diagnostics, ...(value.freshDiagnostic === true ? { freshDiagnostic: true } : {}) }
}

// A successful inspection can test a hypothesis once. Reading the same text
// again (including after checkpoint restore) cannot buy another retry.
export function observeDiagnosticRead(state, call, result, workspaceRoot) {
  if (!['read_file', 'grep_code', 'find_symbol'].includes(call?.name) || call.dynamicToolRegistrationId || result?.ok !== true
    || result.executed === false || result.dryRun || result.dry_run || result.truncated || result._truncated
    || result.denied || result.cancelled || result.interrupted || result.requiresUserVerification) return
  if (!state.pending.size && !state.candidates.size) return
  const entries = [...state.pending.values(), ...state.candidates.values()].filter(entry => entry.attempt)
  const scope = { projectDirectory: workspaceRoot }
  if (call.name === 'read_file') {
    if (result.binary || result.extractionStatus || typeof result.content !== 'string') return
    const offset = Number(result.offset ?? call.args?.offset ?? 0)
    const lines = result.returnedLines ?? result.content.split('\n').length
    recordWindow(entries, scope, result.absolutePath || result.path, offset + 1, offset + lines, result.content)
    return
  }
  const hits = call.name === 'grep_code' ? result.matches : result.symbols
  if (!Array.isArray(hits)) return
  for (const hit of hits.slice(0, 32)) {
    recordWindow(entries, scope, hit?.file, hit?.line, hit?.line, call.name === 'grep_code' ? hit?.text : hit?.definition)
  }
}

function recordWindow(entries, scope, file, start, end, text) {
  if (!file || !Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start
    || typeof text !== 'string' || !text.trim()) return
  const contentKey = digest(text)
  for (const entry of entries) {
    if (entry.diagnostics.length >= MAX_DIAGNOSTICS) continue
    const target = [...entry.diagnosticPaths, ...entry.mutationTargets].find(path => targetsMatch(path, file, scope))
    if (!target) continue
    const locations = entry.locations.filter(site => site.path === target)
    if (locations.length && !locations.some(site => site.line >= start && site.line <= end)) continue
    const key = digest(JSON.stringify([target, contentKey]))
    if (entry.diagnostics.includes(key)) continue
    entry.diagnostics = [...entry.diagnostics, key]
    entry.freshDiagnostic = true
  }
}

function explicitRerun(text) {
  return text.split(/[。！？.!?;；\n]/u).some(clause =>
    !/(?:不要|别|禁止|无需|不得|\b(?:never|don't|do not|without)\b)/iu.test(clause)
    && /(?:重跑|复跑|再跑|再测|重新(?:跑|执行|运行|测试|检查)|(?:运行|执行|跑)(?:两|[2-9])次|\bre-?run\b|\b(?:run|test|check)\b.{0,80}\b(?:again|twice|[2-9] times)\b)/iu.test(clause))
}

// A test selector identifies the suite, not all its imported sources. An edit
// in the check's cwd permits another attempt without expanding verdict coverage.
function hasNewerScopeMutation(entry, checks, workspaceRoot) {
  if (entry.coverage !== 'targeted' || checks.mutationEpoch <= entry.failureEpoch) return false
  const changed = checks.mutationTargets.filter(item => item.epoch > entry.failureEpoch).map(item => item.target)
  return relatedMutationTargets(entry, [], changed, workspaceRoot).length > 0
}

export function unchangedVerification(state, call) {
  const attempt = verificationAttempt(call)
  if (!attempt || call.checkpointStatus === 'executing') return null
  const checks = state.taskWork?.verificationSnapshot?.()
  if (!checks || checks.verificationOverflowed) return null
  const prior = [...checks.pending, ...checks.candidates].filter(entry => entry.attempt === attempt)
  const workspaceRoot = state.verificationProjectDirectory || state.outputDirectoryContext?.projectDirectory || ''
  if (!prior.length || prior.some(entry => entry.freshDiagnostic || entry.requiredEpoch > entry.failureEpoch
    || hasNewerScopeMutation(entry, checks, workspaceRoot)
    || (entry.reason === 'verification_failed' && !checks.consecutiveFailures)
    || checks.indeterminate.some(item => item.scope === entry.scope))) return null
  const user = state.convo?.findLast(message => message.role === 'user')
  if (explicitRerun(messageTextContent(user?.content) || state.executionIntentText || '')) return null
  return {
    ok: false, executed: false, retryable: false, code: 'verification_no_new_evidence',
    error: state.locale === 'zh'
      ? '上次相同检查已失败，本次未执行。请先查看失败位置或修复相关代码。'
      : 'The same check already failed. Skipped this attempt. Inspect the failure site or repair the affected code first.',
  }
}

// Compare within a single verification scope. Retain only a digest of the
// previous batch, never another copy of tool text or a command to replay.
function symptomKey(entry) {
  return digest(JSON.stringify([
    entry.code, entry.locations?.[0]?.path || '', failureIdentity(entry.message),
  ]))
}

export function failureProgression(previous, current, sameBatch, oneAttemptLeft) {
  if (previous?.reason !== 'verification_failed') return { sameFailureCount: 1 }
  const before = symptomKey(previous)
  const now = symptomKey(current)
  const equal = before === now
  // A parallel batch counts once. Replaying it cannot start another cycle.
  const priorSymptom = sameBatch ? previous.priorSymptom : before
  return {
    sameFailureCount: equal ? previous.sameFailureCount + (sameBatch ? 0 : 1) : 1,
    priorSymptom,
    // A third failure can confirm A-B-A but exhaust the guided repair budget.
    // Compare the two observed cases while a correction can still be tested.
    compareSymptoms: sameBatch ? equal && previous.compareSymptoms : oneAttemptLeft && !equal,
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
  if (entry.alternating || entry.compareSymptoms) return 'compare_regressions'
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
  const probe = strategy === 'trace_assertion_inputs' || strategy === 'compare_callers' || strategy === 'compare_regressions'
    ? 'Find the smallest counterexample. Remove unrelated inputs while preserving the failure, test the opposite boundary, then compare both cases on the same revision.'
    : 'Isolate one failing dependency or rule and compare with a known passing case.'
  return { strategy, diagnosis, probe }
}

export function repairGuidance(entry) {
  const recurrence = entry.alternating
    ? 'Recent checks show alternating symptoms: a previous failure returned after a different one.'
    : entry.compareSymptoms ? 'This check exposed two different symptoms.'
      : `The same symptom recurred ${entry.sameFailureCount} times.`
  return `${recurrence} Test a different hypothesis. ${GUIDANCE[repairStrategy(entry)]} Avoid repeating the unchanged command until you have new evidence.`
}

const bindings = new WeakMap()
const rules = {
  trace_assertion_inputs: ['从最小失败输入定位预期与实际的首个分歧，修复后同时复跑边界样例和原检查。','Reduce to the smallest counterexample, locate the first divergent transformation, then rerun the boundary case and original check.'],
  compare_type_contract: ['先核对声明、实际输入和调用方，不要靠屏蔽类型检查解决问题。','Compare declarations, actual inputs and callers; preserve type checks.'],
  trace_value_origin: ['沿数据流回溯首个无效值，同时覆盖缺失值和合法的零值。','Trace the first invalid value and distinguish missing inputs from valid zeroes.'],
  inspect_import_chain: ['从导出符号、引用拼写和模块解析边界逐层定位。','Check the export, import spelling and module resolution boundary in order.'],
  inspect_parse_boundary: ['优先核对首个语法错误附近的定界符，再处理下游错误。','Check delimiters near the first parse error before downstream diagnostics.'],
  isolate_rule: ['先隔离首条失败规则，按项目已有写法修正，不禁用规则。','Isolate the first failing lint rule and preserve its enforcement.'],
  compare_regressions: ['将两种失败保留为回归样例，在同一次复验中覆盖两者。','Retain both symptoms and test them together against the same revision.'],
  compare_callers: ['将调用方约束和实现对照，保留最小回归用例。','Compare the caller contract against the implementation and retain a minimal regression case.'],
}

// Opaque local receipts are short-lived. A model response, replayed JSON or
// stale checkpoint cannot grant itself a write to project memory.
export function createRepairRecorder({ userId, workspaceRoot, checks }) {
  let receipt = null
  function clear() {
    if (receipt) bindings.delete(receipt)
    receipt = null
  }
  function observe(outcome) {
    if (outcome.failed || outcome.indeterminate) clear()
    const prior = outcome.cleared?.find(item => item.reason === 'verification_failed'
      && item.failures > 0 && item.requiredEpoch > item.failureEpoch
      && item.requiredEpoch === checks.mutationEpoch
      && checks.verified.get(item.scope)?.verifiedEpoch === checks.mutationEpoch
      && ['test','lint','typecheck','build'].includes(item.kind))
    if (prior && userId && workspaceRoot && path.isAbsolute(workspaceRoot)) {
      clear()
      receipt = Object.freeze({ kind: prior.kind, strategy: repairStrategy(prior) })
      bindings.set(receipt, { userId, workspaceRoot: path.resolve(workspaceRoot) })
    }
    return outcome
  }
  return { clear, observe, current: () => checks.pending.size || checks.indeterminate.size || checks.verificationOverflowed ? null : receipt }
}

export function lessonFromReceipt(receipt, { userId, workspaceRoot, locale }) {
  const proof = bindings.get(receipt)
  if (!proof || !workspaceRoot || proof.userId !== userId || path.resolve(workspaceRoot) !== proof.workspaceRoot) return null
  const en = locale === 'en'
  const rule = rules[receipt.strategy][en ? 1 : 0]
  return {
    type: 'project', confidence: 0.95,
    title: (en ? 'Repair pattern' : '复验经验') + ' · ' + receipt.kind + ' · ' + receipt.strategy,
    body: en ? 'A failing ' + receipt.kind + ' check passed after a related change and same-scope retest. Suggested approach: ' + rule + ' Always verify the current revision.'
      : '本项目曾出现 ' + receipt.kind + ' 失败，相关修改后同范围复验已通过。建议：' + rule + ' 新版本仍须重新验证。',
  }
}
