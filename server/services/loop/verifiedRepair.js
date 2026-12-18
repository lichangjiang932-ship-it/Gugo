import path from 'node:path'
import { repairStrategy } from './repairProgression.js'

const bindings = new WeakMap()
const rules = {
  trace_assertion_inputs: ['从最小失败输入定位预期与实际的首个分歧，修复后同时复跑边界样例和原检查。','Reduce to the smallest counterexample, locate the first divergent transformation, then rerun the boundary case and original check.'],
  compare_type_contract: ['先核对声明、实际输入和调用方，不要靠屏蔽类型检查解决问题。','Compare declarations, actual inputs and callers; preserve type checks.'],
  trace_value_origin: ['沿数据流回溯首个无效值，同时覆盖缺失值和合法的零值。','Trace the first invalid value and distinguish missing inputs from valid zeroes.'],
  inspect_import_chain: ['从导出符号、引用拼写和模块解析边界逐层定位。','Check the export, import spelling and module resolution boundary in order.'],
  inspect_parse_boundary: ['优先核对首个语法错误附近的定界符，再处理下游错误。','Check delimiters near the first parse error before downstream diagnostics.'],
  isolate_rule: ['先隔离首条失败规则，按项目已有写法修正，不禁用规则。','Isolate the first failing lint rule and preserve its enforcement.'],
  compare_regressions: ['将交替出现的两种失败保留为回归样例，在同一次复验中覆盖两者。','Retain both alternating symptoms and test them together against the same revision.'],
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
