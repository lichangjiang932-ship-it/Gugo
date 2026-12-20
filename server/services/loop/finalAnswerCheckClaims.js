import { FINAL_ANSWER_AUDIT_CODE as CODE } from '../../../shared/finalAnswerAuditCodes.js'
import { invalidatesScriptReceipts, scriptInvocation } from './scopedVerificationReceipt.js'
import { SHELL_TOOL_NAMES } from '../checkEvidence.js'

const NONCLAIM_EN = /\b(?:(?:if|when|unless|until|whether|assuming|baseline|before|once)(?:\s+that)?|(?:cannot|can't|couldn't|didn't|did\s+not|unable\s+to|not\s+able\s+to|no\s+evidence\s+to)\s+(?:confirm|verify|say|claim|prove|conclude|assert|report|guarantee)(?:\s+that)?|(?:no\s+evidence(?:\s+(?:suggests?|indicates?|shows?))?|not\s+(?:sure|confirmed|clear|true))(?:\s+that)?|before\s+(?:the|these|my)\s+(?:changes|edits)\s*,?)\s*(?:the\s+)?$/iu
const NONCLAIM_ZH = /(?:(?:无法|不能|不可|不敢|尚未|未能|未|还没|没有|尚无|暂无|并非|不是)(?:[^\s，。；：!?！？]{0,20}(?:确认|验证|证据|证明|证实|断言|保证|宣称|声称|判断|说|表明|显示|说明|认定|认为|写成|标记为|视为))?|如果|若|待|等到|只有在|是否|需要|必须|目标是|请确认|请确保|确保|期望|希望)(?:所有|全部|项目|本轮|这些|本次|单元|回归|相关|的){0,4}$/u
const PRE_CHANGE = /^(?:\s+|\s*[(（]\s*)before\s+(?:the|these|my)\s+(?:changes|edits)\b/iu
const TASK_DONE = /(?:\b(?:everything\s+is\s+(?:ready|done|complete)|(?:the\s+)?(?:task|work|job|fix|implementation|project|request|requirements?)\s+(?:(?:is|are|has\s+been|have\s+been)\s+)?(?:complete(?:d)?|done|finished|ready|met)|(?:all\s+)?done|all\s+(?:checks|requirements)\s+(?:passed|met)|(?:I|we)(?:'ve|\s+have)?\s+(?:completed|finished)\s+(?:the\s+)?(?:task|job|work))\b|(?:任务|项目|工作|修复|需求|目标|检查项)(?:已经|已|均|全部|都|全都|完全){0,3}(?:完成|达成|搞定|通过)(?!率|标准|条件|阈值|指标)|(?:全部|所有|全都|均已)(?:已|都|已经)?(?:完成|搞定|通过)(?!率|标准|条件|阈值|指标)|(?:已|已经)(?:完成|搞定)(?:全部|所有|本次|本轮)?(?:任务|工作|需求|目标)|^(?:已完成|完成了|搞定了?)[。！!]?$)/giu
const COUNTED_ASSERTION = /(\d{1,6})\s*(?:(?:\/|out\s+of)\s*(\d{1,6})\s*)?(?:(?:项|条|个|组)\s*)?(?:(?:Node(?:\.js)?|Python3?|DOM|simulated|mock|script|browser|visual|模拟|脚本|浏览器|页面内)\s*){0,3}(?:断言(?:已|均|都|全部|已经){0,3}通过(?!率|标准|条件|阈值|指标)|assertions?\s+(?:(?:all|have)\s+)?passed\b)/giu
const SCRIPT_CONTEXT = /(?:\b(?:Node(?:\.js)?|Python3?|DOM|simulated|mock(?:ed)?|script)\b|模拟|替身|脚本|\.(?:[cm]?js|py)\b)/iu
const VISUAL_CONTEXT = /(?:浏览器|截图|视觉|真实渲染|\b(?:browser|screenshot|visual|rendering|playwright|chrom(?:e|ium)|edge|firefox|webkit)\b)/iu
const VISUAL_PASS = /(?:(?:浏览器|真实浏览器|真实渲染|视觉|截图|页面交互|网页交互|Playwright|Chromium|Chrome|Edge)(?:的|中|内|自动化|里的|真实|实际|功能|行为|交互|端到端){0,4}(?:验证|测试|检查|断言|验收|校验)(?:已|都|全|全部|均|已经|全部|通过了){0,4}\s*[:：]?\s*(?:通过|成功)(?!率|标准|条件|阈值|指标)|\b(?:browser|visual|screenshot|rendering|playwright|chrome|chromium|edge|firefox|webkit)\s+(?:(?:functional|behavioral|behavioural|automated|interactive|end-to-end|acceptance)\s+){0,3}(?:verification|validation|checks?|tests?|assertions?|review|acceptance)(?:\s+(?:all|have|has|were|was|is|are)){0,3}\s*[:：]?\s*(?:passed|succeeded|green)\b|\b(?:tests?|checks?|assertions?)\s+(?:all\s+)?(?:passed|succeeded)\s+(?:in|on|with|using)\s+(?:(?:a|the|real|actual|headless)\s+){0,4}(?:browser|chrome|chromium|edge|playwright|firefox|webkit)\b|\b(?:playwright|selenium)\s+(?:passed|succeeded)\b)/giu
// Common scoped summaries that do not place the verdict immediately after
// "browser verification." Observations about one element or page are distinct.
const VISUAL_SUMMARY_PASS = /(?:\b(?:browser|chrome|chromium|edge|firefox|webkit|playwright)\s+tested\s+(?:ok|successfully)\b|\b(?:tests?|checks?|assertions?)\s+(?:in|on|using|with)\s+(?:(?:a|the|real|actual|headless)\s+){0,4}(?:browser|chrome|chromium|edge|firefox|webkit|playwright)\s+(?:all\s+)?(?:passed|pass|succeeded)\b|\b(?:verified|validated|tested)\s+(?:in|on|using)\s+(?:(?:a|the|real|actual|headless)\s+){0,4}(?:browser|chrome|chromium|edge|firefox|webkit|playwright)\s*[:;,]\s*(?:all|full|every)\s+(?:functionality|features?|interactions?|behaviors?|behaviours?)\s+(?:works?|passes?|passed)\b|\b(?:verified|validated|confirmed)\s+(?:the\s+)?(?:real\s+)?(?:browser|web(?:page)?)\s+(?:functionality|behavior|behaviour)\b|\b(?:playwright|selenium)\s+(?:verified|passed)\s+(?:all|every)\s+(?:assertions?|tests?|checks?)\b|(?:已|已经|成功)?在\s*(?:浏览器|Chrome|Chromium|Edge|Firefox|WebKit|Playwright)(?:\s*浏览器)?[里中内]?\s*(?:验证|测试|检查)[，,：: ]*(?:全部|所有|各项)?功能(?:都|均)?(?:正常|通过)|(?:Chrome|Chromium|Edge|Firefox|WebKit|Playwright)\s*[中下里内]\s*(?:全部|所有|各项)?功能(?:都|均)?(?:正常|通过)[，,：: ]*(?:真实)?(?:验证|测试|检查)(?:已|全部)?(?:完成|通过))/giu
const EXPLICIT_SIMULATION = /(?:\b(?:mock(?:ed)?|simulat(?:ed|ion)|jsdom|headless\s+DOM)\b|模拟|替身|仿真)/iu
const EXPLICIT_REAL_BROWSER = /(?:\b(?:real|actual|headless)\s+(?:browser|chrome|chromium|edge)\b|\b(?:playwright|chromium|selenium)\b|(?:真实|实际|原生)浏览器)/iu
const QUOTED_EXAMPLE_PREFIX = /(?:\b(?:for\s+example|e\.g\.|example|(?:the\s+)?(?:message|log|wording|phrase|quote|claim)(?:\s+(?:says?|said|reads?|read|quote[sd]?))?)|例如|比如|举例|示例|引用|原话|措辞|文案|日志)(?:\s+that)?\s*[:：]?\s*["'“‘\x60]\s*$/iu
const QUOTED_EXAMPLE_SUFFIX = /^\s*["'”’\x60]\s*(?:(?:is|was|would\s+be)\s+(?:not\s+true|incorrect|unsupported|false|misleading)|(?:不实|不正确|不代表|无法确认|不能确定|并未验证))/iu

export function affirmativeClaim(text, index, claim) {
  const originalPrefix = text.slice(Math.max(0, index - 160), index)
  const prefix = originalPrefix.replace(/[\s*_"'“”‘’\x60:：]+$/u, '')
  const suffix = text.slice(index + claim.length, index + claim.length + 100)
  return !QUOTED_EXAMPLE_PREFIX.test(originalPrefix) && !QUOTED_EXAMPLE_SUFFIX.test(suffix)
    && !NONCLAIM_EN.test(prefix) && !NONCLAIM_ZH.test(prefix)
    && !/\b(?:no|not|never|neither|isn['’]t|aren['’]t)(?:\s+(?:all|every|each|real|actual|headless))?\s*$/iu.test(prefix)
    && !/(?:并非|不是)(?:所有|每一项|每项|全部|全都)?$|(?:尚未|未能|并未|没有|没|未)(?:在|于)$/u.test(prefix)
    && !PRE_CHANGE.test(suffix) && !/^[\s*_"'“”\x60]*(?:[?？]|是吗|吗|么|之类|的话|是(?:不实|错误|假的))/u.test(suffix)
}

export function assertsTaskCompletion(lines) {
  return lines.some(line => {
    for (const match of line.trim().matchAll(TASK_DONE)) {
      if (affirmativeClaim(line.trim(), match.index, match[0])) return true
    }
    return false
  })
}

function currentScriptReceipts(entries, mutationTools) {
  const receipts = new Map()
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (invalidatesScriptReceipts(entry, mutationTools)) break
    const invocation = scriptInvocation(entry)
    if (!invocation || receipts.has(invocation.scope)) continue
    receipts.set(invocation.scope, {
      ...invocation, count: entry.succeeded ? entry.scriptAssertions?.count : 0,
    })
  }
  return [...receipts.values()]
}

function scriptSupportsCount(receipts, context, count) {
  const named = context.match(/[\p{L}\p{N}_.-]+\.(?:[cm]?js|py)\b/giu)
    ?.filter(name => !/^node\.js$/iu.test(name))
  const byScript = new Map()
  for (const receipt of receipts) {
    if (named?.length && !named.includes(receipt.filename)) continue
    if (/\bpython3?\b/iu.test(context) && receipt.runtime !== 'python') continue
    if (/\bnode(?:\.js)?\b/iu.test(context) && receipt.runtime !== 'node') continue
    const profiles = byScript.get(receipt.scriptScope) ?? []
    profiles.push(receipt)
    byScript.set(receipt.scriptScope, profiles)
  }
  const nonRenderingClaim = EXPLICIT_SIMULATION.test(context)
    || /\b(?:skip_render|without rendering|rendering (?:was )?skipped)\b|跳过渲染/iu.test(context)
  const matchingScripts = [...byScript.values()].filter(profiles => {
    const skipped = profiles.find(profile => profile.renderSkipped)
    // Once a scoped non-rendering run is recorded, a failing result there
    // cannot borrow a pass from the same script's rendering-enabled profile.
    return nonRenderingClaim && skipped ? skipped.count === count
      : profiles.some(profile => profile.count === count)
  })
  return matchingScripts.length === 1
}

// Resolve scope within the relevant clause. "Browser failed, but Node
// assertions passed" and the reverse must not borrow each other's subject.
function assertionContext(text, index, claim) {
  const clauses = (text.slice(Math.max(0, index - 230), index) + claim)
    .split(/[。；;！？!?]|\b(?:but|however)\b|(?:但|然而)/iu)
    .at(-1)
  const subject = clauses.split(/[,，]/u)
    .findLast(part => SCRIPT_CONTEXT.test(part) || VISUAL_CONTEXT.test(part)) || ''
  // When prose mentions the screenshot and a separate Node assertion in
  // one clause, the explicit runtime nearest the count owns it. A reference to
  // a real browser still takes precedence over a Node wrapper or driver.
  const exactRuntime = [...subject.matchAll(/\b(?:Node(?:\.js)?|Python3?|jsdom)\b/giu)].at(-1)
  const exactVisual = [...subject.matchAll(/\b(?:browser|screenshot|visual|rendering|playwright|chrome|chromium|edge|firefox|webkit)\b|浏览器|截图|视觉|真实渲染/giu)].at(-1)
  const visual = Boolean(exactVisual && (!exactRuntime || exactVisual.index > exactRuntime.index
    || EXPLICIT_REAL_BROWSER.test(subject)))
  return { context: clauses, subject, visual, script: SCRIPT_CONTEXT.test(subject) }
}

// Only the exact count in the explicit script/DOM scope is settled. Keep
// independent claims (including "all tests passed") for the regular audit.
export function inspectScriptClaims(lines, entries, mutationTools) {
  const receipts = currentScriptReceipts(entries, mutationTools)
  const codes = new Set()
  const cleaned = lines.map(line => {
    const unformatted = line.replace(/[*]/gu, '')
    const text = [VISUAL_PASS, VISUAL_SUMMARY_PASS].reduce((remainder, pattern) => (
      remainder.replace(pattern, (claim, index) => {
        if (affirmativeClaim(remainder, index, claim)) {
          // Existing browser receipts report navigation, DOM, interactions or
          // capture, not behavioral verification bound to a delivered version.
          codes.add(CODE.visualVerificationMissing)
        }
        return ' '
      })
    ), unformatted)
    return text.replace(COUNTED_ASSERTION, (claim, passed, total, index) => {
      if (!affirmativeClaim(text, index, claim)) return ' '
      const { context, subject, visual, script } = assertionContext(text, index, claim)
      if (visual && (!EXPLICIT_SIMULATION.test(subject) || EXPLICIT_REAL_BROWSER.test(subject))) {
        codes.add(CODE.visualVerificationMissing)
        return ' '
      }
      if (!script) return claim
      if (!scriptSupportsCount(receipts, context, Number(passed)) || (total && Number(total) !== Number(passed))) {
        codes.add(CODE.scopedAssertionCountMismatch)
      }
      return ' '
    }).replace(/[\x60]/gu, '')
  })
  const violations = [...codes].map(code => ({
    code,
    detail: code === CODE.visualVerificationMissing
      ? 'This turn has no matching real-browser verification receipt for the current output. Script runs, screenshots, or rendering observations do not establish a functional browser pass.'
      : 'The scoped assertion count does not match the most recent successful script report.',
  }))
  return { cleaned, violations }
}

const PACKAGE_SCRIPT = /^(npm|pnpm|yarn|bun)\s+(?:run\s+)?(test|build|lint|typecheck)\b/iu
const TARGET = /(?:^|[\s:：])([\p{L}\p{N}_./\\-]+\.(?:[cm]?[jt]sx?|py|go|rs|java))\s*[:：]?\s*$/iu
const FULL_RUN = /\ball\b|全部|所有|全过/iu

function normalizePath(value) {
  return String(value).replaceAll('\\', '/').replace(/^\.\//u, '')
}

export function matchingCheckReceipts(entries, { family, text, prefix }) {
  const command = PACKAGE_SCRIPT.exec(text)
  const whole = Boolean(command) || FULL_RUN.test(text) || /\b(?:every|each|all\s+current)\s*$/iu.test(prefix)
  const file = !whole ? TARGET.exec(prefix)?.[1] : null
  const relevant = entries.filter(({ checkScope: scope }) => {
    if (family !== 'check' && scope.kind !== family) return false
    if (command) {
      return !scope.environment && scope.verifierFamily === 'package-script:' + command[1].toLowerCase() + ':' + command[2].toLowerCase()
    }
    if (file) return scope.testFiles?.some(path => normalizePath(path) === normalizePath(file))
    return true
  })
  const supported = relevant.length > 0 && relevant.every(entry => entry.succeeded === true)
    && (!whole || relevant.some(({ checkScope }) => checkScope.coverage === 'cwd' && !checkScope.environment))
  return { relevant, supported }
}

const ACTION_EN = /\b(?:(?:I|we)(?:'ve|\u2019ve|\s+have)?\s+(?:successfully\s+)?|successfully\s+)(?:updated|modified|edited|repaired|fixed|created|wrote|saved|changed|added|replaced)\s+/giu
const ACTION_ZH = /(?:我|已|已经|成功)(?:已|已经|成功)?(?:修改|修复|编辑|更新|写入|创建|保存|生成|改动)了?\s*/gu
const QUOTED_PATH = /^(?:[\x60"']([^\x60"'\r\n]+)[\x60"']|“([^”\r\n]+)”|《([^》\r\n]+)》)/u
const TOKEN_PATH = /^(?:(?:[a-z]:)?[\\/])?[\p{L}\p{N}_.@/\\-]+\.[A-Za-z0-9]{1,12}(?![\p{L}\p{N}_/\\-])/iu
const FILE_SUFFIX = /\.[A-Za-z0-9]{1,12}$/u
const ABSOLUTE = /^(?:[a-z]:\/|\/)/iu

function parseObject(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try { return JSON.parse(value) } catch { return null }
}

function claimedPathAt(rest) {
  const absoluteWithSpace = /^(?:(?:[a-z]:)?[\\/])[^“”<>|,，。;；\r\n]{1,360}?[\\/][^\s<>|,，。;；]+\.[a-z0-9]{1,12}(?![\p{L}\p{N}_\\/])/iu.exec(rest)

  const quoted = QUOTED_PATH.exec(rest)
  const token = quoted || TOKEN_PATH.exec(rest) || absoluteWithSpace
  if (!token) return null
  const candidate = (quoted ? (token[1] || token[2] || token[3]) : token[0]).trim()
  return FILE_SUFFIX.test(candidate) && !candidate.includes('://') ? { candidate, length: token[0].length } : null
}

export function extractClaimedMutatedFiles(lines) {
  const files = new Set()
  for (const line of lines) {
    for (const pattern of [ACTION_EN, ACTION_ZH]) {
      for (const action of line.matchAll(pattern)) {
        let rest = line.slice(action.index + action[0].length)
        let item = claimedPathAt(rest)
        if (!item || !affirmativeClaim(line, action.index, action[0] + rest.slice(0, item.length))) continue
        for (let count = 0; item && count < 16; count++) {
          files.add(item.candidate)
          const tail = rest.slice(item.length)
          const join = /^\s*(?:(?:,\s*)?and\s+|[,、，]\s*|以及\s*|和\s*)/iu.exec(tail)
          if (!join) break
          rest = tail.slice(join[0].length)
          item = claimedPathAt(rest)
        }
      }
    }
  }
  return [...files]
}

function canonicalPath(value) {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}*?<>|]/u.test(value)) return ''
  const slashed = value.trim().replaceAll('\\', '/')
  if (slashed.includes('://') || /^(?:[a-z]:[^/])/iu.test(slashed)) return ''
  const prefix = slashed.startsWith('//') ? '//' : slashed.startsWith('/') ? '/' : ''
  const parts = slashed.split('/').filter(part => part && part !== '.')
  // Don't assume path resolution through '..' and filesystem links is lexical.
  if (parts.includes('..') || !parts.length) return ''
  const normalized = prefix + parts.join('/')
  const windowsPath = /^(?:[a-z]:\/|\/\/)/iu.test(normalized) || (!prefix && process.platform === 'win32')
  return windowsPath ? normalized.toLowerCase() : normalized
}

function scopePath(value, workspaceRoot) {
  const target = canonicalPath(value)
  if (!target || ABSOLUTE.test(target) || !workspaceRoot) return target
  return canonicalPath(workspaceRoot + '/' + target)
}

function collectFileReceiptPaths(entry, mutationTools, workspaceRoot) {
  const mutation = mutationTools.has(entry.tool)
  if (entry.succeeded !== true || (!mutation && !SHELL_TOOL_NAMES.has(entry.tool))) return []
  const result = parseObject(entry.result)
  if (result?.ok === false || result?.changed === false || result?.executed === false) return []
  // Absolute paths from the actual executor take precedence over display aliases.
  if (Array.isArray(result?.changedAbsolutePaths) && result.changedAbsolutePaths.length) {
    return result.changedAbsolutePaths.map(item => canonicalPath(item)).filter(item => ABSOLUTE.test(item))
  }
  const shellRoot = canonicalPath(result?.executionCwd)
  const root = !mutation && ABSOLUTE.test(shellRoot) ? shellRoot : workspaceRoot
  const canonicalResult = result?.absolutePath || result?.localPath || result?.path || result?.output_path
  const changes = [
    ...(Array.isArray(result?.changedPaths) ? result.changedPaths : []),
    ...(Array.isArray(result?.changes) ? result.changes.map(change => change?.movedTo || change?.path) : []),
  ]
  if (mutation) {
    const args = parseObject(entry.arguments)
    if (canonicalResult) {
      // A direct write's canonical path is already authoritative for that target.
      const absolute = canonicalPath(canonicalResult)
      if (ABSOLUTE.test(absolute) && entry.tool !== 'apply_patch') return [absolute]
      changes.push(canonicalResult)
    } else if (!changes.length) {
      changes.push(result?.filename || args?.path || args?.output_path)
    }
  }
  return changes.map(item => scopePath(item, root)).filter(Boolean)
}

export function unmatchedMutationClaims(files, snapshot, mutationTools) {
  const root = canonicalPath(snapshot?.workspaceRoot)
  const workspaceRoot = ABSOLUTE.test(root) ? root : ''
  const receipts = Array.isArray(snapshot?.toolEvidence) ? snapshot.toolEvidence : []
  const observed = new Set(receipts.flatMap(
    entry => collectFileReceiptPaths(entry, mutationTools, workspaceRoot),
  ))
  return files.filter(file => {
    if (/[\\/]/u.test(file)) return !observed.has(scopePath(file, workspaceRoot))
    const basename = file.trim()
    const matches = [...observed].filter(candidate => {
      const last = candidate.split('/').at(-1)
      const caseInsensitive = /^(?:[a-z]:\/|\/\/)/iu.test(candidate)
        || (process.platform === 'win32' && !ABSOLUTE.test(candidate))
      return caseInsensitive ? last.toLowerCase() === basename.toLowerCase() : last === basename
    })
    return matches.length !== 1
  })
}
