import { createHash } from 'node:crypto'
import path from 'node:path'
import { targetsMatch } from './heuristics/mutationClassification.js'

// Only explicit outcome requirements, not incidental references to the UI.
// A generic request to verify layout can be geometric or structural (e.g. PDF).
// Keep those requirements in the existing artifact/check guards rather than
// mandating an image receipt for a user who did not ask for visual inspection.
const VISUAL = /(?:visual (?:hierarchy|quality|inspection|verification)|visually (?:attractive|appealing)|attractive layout|no (?:visual )?(?:overlap|clipping)|responsive (?:layout|design|on mobile)|mobile[- ]friendly|mobile layout|verify (?:the )?rendering|(?:界面|页面|侧栏|侧边栏)(?:美观|布局清晰|不重叠|审美)|视觉(?:层级|效果|验收|检查)|(?:排版|布局)(?:美观|清晰|合理|无重叠|不重叠|不截断)|响应式(?:布局|设计)|移动端适配|截图(?:检查|验证))/iu
const INTERACTION = /(?:(?:click(?:ing)?|press(?:ing)?|submit(?:ting)?|select(?:ing)?|toggl(?:e|ing)|typ(?:e|ing))[^.。;；]{0,100}(?:works?|persists?|shows?|displays?|updates?|opens?|closes?|saves?|changes?|navigates?|should|must)|(?:verify|test|validate) (?:the )?(?:button|interaction|browser behaviou?r|form submission)|(?:点击|按下|选择|提交|切换|输入)[^。；;]{0,100}(?:有效|正常|生效|显示|打开|关闭|保存|更新|跳转|成功|可用|无反应|没反应)|(?:验收|验证|测试)(?:页面|网页|按钮|界面)交互)/iu
const RESPONSIVE = /responsive|mobile[- ]friendly|mobile layout|响应式|移动端适配/iu
const NEGATED = /(?:\b(?:do not|don't|no need to|skip|without)\s+(?:verify|test|inspect|check)\b|无需(?:验证|检查|测试)|不用(?:测试|检查|验证)|不要(?:测试|检查|验证))/iu
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const text = value => typeof value === 'string' ? value.trim() : ''
const bound = (value, max = 240) => text(value).slice(0, max)

export function explicitOutcomeCriteria(value) {
  if (typeof value !== 'string') return []
  const rows = new Map()
  for (const clause of value.split(/\r?\n|[。；;]+|[.!?](?=\s|$)/u)) {
    const spec = bound(clause.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/u, ''))
    if (!spec || NEGATED.test(spec)) continue
    for (const [kind, pattern] of [['visual_review', VISUAL], ['interaction_review', INTERACTION]]) {
      if (!pattern.test(spec)) continue
      const type = kind === 'interaction_review' && !(expectedActionLabel(spec) && expectedQuotedText(spec))
        ? 'interaction_observation' : kind
      rows.set(type + ':' + spec, { kind: type, spec })
    }
    if (rows.size >= 8) break
  }
  return [...rows.values()].slice(0, 8)
}

function json(value) {
  if (typeof value !== 'string' || value.length > 24_000) return null
  try { return JSON.parse(value) } catch { return null }
}

function safeLocalUrl(value, base) {
  try {
    const url = new URL(value, base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return ''
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return ''
    // Do not retain query parameters or fragments, which may carry credentials.
    const route = url.hash.startsWith('#/') ? url.hash.split('?')[0] : ''
    return url.origin + url.pathname + route
  } catch { return '' }
}

function visibleDom(result, origin) {
  const dom = json(result?.output)
  const url = safeLocalUrl(dom?.url)
  if (!url || !origin || new URL(url).origin !== origin || dom.emptyRoot === true
    || dom.hasVisibleContent !== true || typeof dom.visibleBodyText !== 'string' || !dom.visibleBodyText.trim()) return null
  const bodyText = bound(dom.visibleBodyText, 600)
  return { url, pageKey: hash(dom.url), bodyText, digest: hash(bodyText) }
}

function expectedQuotedText(spec) {
  // An explicit quoted result is an objective check, not an opinion. Quotes
  // naming the button itself do not qualify; only the result of shows/display.
  return (/\b(?:shows?|displays?|renders?|contains?)\s+(?:the text\s+)?["“]([^"”\r\n]{1,100})["”]/iu.exec(spec)
    || /(?:显示|出现|包含)\s*["“「『]([^"”」』\r\n]{1,100})["”」』]/u.exec(spec))?.[1] || ''
}

function expectedActionLabel(spec) {
  return (/\b(?:click(?:ing)?|press(?:ing)?|select(?:ing)?)\s+(?:the\s+)?["“]([^"”\r\n]{1,100})["”]/iu.exec(spec)
    || /(?:点击|按下|选择)\s*["“「『]([^"”」』\r\n]{1,100})["”」』]/u.exec(spec)
    || /\b(?:click|press|select)\s+(?:the\s+)?([a-z][a-z0-9_-]{0,30})\s+button\b/iu.exec(spec)
    || /(?:点击|按下|选择)\s*([\p{L}\p{N}]{1,8})按钮/u.exec(spec))?.[1] || ''
}

function actualImage(result) {
  // The visual adapter must have returned image bytes, not just metadata or
  // an omitted image. No source text or successful HTTP request is a capture.
  const data = text(result?.image?.data)
  const mime = text(result?.image?.mimeType)
  return data.length >= 48 && /^(?:image\/(?:png|jpeg|webp))$/u.test(mime)
    && (/^iVBORw0KGgo/u.test(data) || /^\/9j\//u.test(data) || /^UklGR/u.test(data))
}

export function makeOutcomeEvidence(s, saved = {}) {
  let origin = '', projectPage = '', baseline = null, action = null
  const generatedTargets = new Set((Array.isArray(saved.generatedTargets) ? saved.generatedTargets : []).filter(x => typeof x === 'string').slice(-20))
  function reset() { origin = ''; projectPage = ''; baseline = null; action = null }
  function rememberArtifact(result) {
    for (const artifact of [result, ...(Array.isArray(result.artifacts) ? result.artifacts : [])]) {
      if (!artifact?.artifactId && !artifact?.id) continue
      for (const target of [artifact.path, artifact.localPath, artifact.absolutePath]) if (text(target)) generatedTargets.add(String(target))
      if (/^[^/\\]+$/u.test(text(artifact.filename)) && !['.', '..'].includes(artifact.filename)) {
        generatedTargets.add(path.resolve(process.cwd(), '.artifacts', artifact.filename))
      }
    }
    while (generatedTargets.size > 20) generatedTargets.delete(generatedTargets.values().next().value)
  }
  function boundTarget(target, argsPath) {
    if (!text(target) || !targetsMatch(target, argsPath, s.executionScope)) return false
    const required = s.requestedMutationContract?.snapshot?.()?.required || []
    const changed = s.progressState?.changedFiles || []
    const candidates = [...required, ...changed, ...generatedTargets]
    return candidates.some(item => targetsMatch(item, target, s.executionScope))
  }
  function observe(call, result) {
    if (result.artifactId && call.name.startsWith('create_')) rememberArtifact(result)
    if (call.name === 'preview_start_server') {
      reset()
      const url = safeLocalUrl(result.url)
      if (url) origin = new URL(url).origin
      return null
    }
    if (call.name === 'preview_navigate' || call.name === 'preview_stop_server') {
      // A new page invalidates the baseline/action sequence, including a
      // navigation to an external site. The start receipt remains authoritative.
      baseline = null; action = null
      projectPage = safeLocalUrl(result.projectPreviewUrl)
      const target = safeLocalUrl(call.args?.url, projectPage ? origin : undefined)
      if (call.name === 'preview_stop_server' || !target || new URL(target).origin !== origin ||
          (projectPage && target !== projectPage)) origin = ''
      return null
    }
    if (call.name === 'inspect_visual_artifact' && actualImage(result)
      && text(result.renderer) && Number(result.bytes) > 0 && !(Number(result.browserExitCode) > 0)
      && boundTarget(result.path, call.args?.path)) {
      return { kind: 'visual_review', tool: call.name, path: result.path, target: result.path,
        digest: hash(result.image.data), width: Number(result.width) || 0, height: Number(result.height) || 0 }
    }
    if (call.name === 'preview_screenshot' && origin && actualImage(result)) {
      const view = result.verificationView
      const url = safeLocalUrl(view?.url)
      if (projectPage && url !== projectPage) return null
      if (!url || new URL(url).origin !== origin || view?.hasVisibleContent !== true || view?.emptyRoot === true) return null
      return { kind: 'visual_review', tool: call.name, path: url, target: url,
        digest: hash(result.image.data), width: Number(view.width) || 0, height: Number(view.height) || 0 }
    }
    if (['preview_click', 'preview_type'].includes(call.name)) {
      const observed = json(result.output)
      if (!baseline || !origin || observed?.ok !== true || observed.selector !== call.args?.selector
        || safeLocalUrl(observed.url) !== baseline.url || hash(observed.url) !== baseline.pageKey) {
        action = null
        return null
      }
      action = { id: call.id, tool: call.name, selector: bound(observed.selector),
        label: bound(observed.text || observed.selector), before: baseline }
      return null
    }
    if (call.name === 'preview_inspect_dom') {
      const after = visibleDom(result, origin)
      if (!after || (projectPage && after.url !== projectPage)) { baseline = null; action = null; return null }
      const prior = action
      baseline = after; action = null
      if (!prior || !prior.selector || prior.before.url !== after.url || prior.before.pageKey !== after.pageKey) return null
      return { kind: 'interaction_review', tool: call.name, path: after.url, target: after.url,
        action: { id: prior.id, tool: prior.tool, selector: prior.selector, label: prior.label },
        before: prior.before.bodyText, after: after.bodyText, beforeDigest: prior.before.digest, afterDigest: after.digest }
    }
    return null
  }
  return { observe, rememberArtifact, reset, snapshot: () => ({ generatedTargets: [...generatedTargets] }) }
}

function explicitFileTargets(spec) {
  const targets = new Set()
  for (const match of spec.matchAll(/(?:^|[\s"'“「(])([\p{L}\p{N}_:./\\-]+\.(?:html?|jsx|tsx|pptx|docx|pdf|png|jpe?g|webp))(?=$|[\s"'”」).,，。;；])/giu)) targets.add(match[1])
  return [...targets]
}

export function receiptMatchesOutcome(row, receipt, receipts, passing = true, scope = {}) {
  if (row.check_type === 'llm_judge') return Boolean(receipt)
  if (receipt?.kind !== row.check_type) return false
  if (row.check_type === 'visual_review') {
    if (!receipt.digest || !receipt.target) return false
    const named = explicitFileTargets(row.check_spec)
    const captures = [...receipts.values()].filter(x => x?.kind === 'visual_review' && x.digest && x.target)
    if (named.length && !named.some(target => targetsMatch(target, receipt.target, scope))) return false
    if (!passing) return true
    const targetCaptures = named.length ? named.map(target => captures.filter(x => targetsMatch(target, x.target, scope)))
      : [captures.filter(x => x.target === receipt.target)]
    // Responsive acceptance needs distinct narrow and desktop observations of
    // every named target, not two copies of one old screenshot or a different file.
    return targetCaptures.every(matches => matches.length > 0 && (!RESPONSIVE.test(row.check_spec)
      || (matches.some(x => x.width > 0 && x.width <= 600) && matches.some(x => x.width >= 900))))
  }
  if (row.check_type === 'interaction_review') {
    const named = explicitFileTargets(row.check_spec)
    const acceptedUrl = safeLocalUrl(receipt.target)
    const urlPath = acceptedUrl ? new URL(acceptedUrl).pathname : ''
    if (named.length && !named.every(target => urlPath.endsWith('/' + path.basename(target.replaceAll('\\', '/'))))) return false
    if (!receipt.action?.id || !receipt.beforeDigest || !receipt.afterDigest) return false
    if (passing && receipt.beforeDigest === receipt.afterDigest) return false
    const marker = expectedQuotedText(row.check_spec)
    const label = expectedActionLabel(row.check_spec).toLowerCase()
    if (label && !String(receipt.action.label || '').toLowerCase().includes(label)) return false
    // Merely observing a changed DOM (for example, a ticking clock) is not a
    // proof that a named action met its required behavior. If the requirement
    // lacks a determinate target or expected marker, keep it unverified.
    return !passing || Boolean(label && marker && String(receipt.after || '').includes(marker)
      && !String(receipt.before || '').includes(marker))
  }
  return false
}
