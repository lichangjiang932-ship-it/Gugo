import { resolveProjectHtmlPage, startPreviewServer, stopPreviewServer, waitForPreviewServer } from './previewServerStore.js'
import { requestPageFacts } from './previewPageFacts.js'
import { PREVIEW_TOOL_SPECS } from './previewToolSpecs.js'

export { PREVIEW_TOOL_SPECS }

/**
 * The tools the agent verifies its own work with.
 *
 * They are the dev server and the panel the reader already has, exposed to the
 * model: start the project, look at it, read what it logged, and act on it. The
 * page facts travel through the window that owns the docked view (see
 * previewPageFacts), so what the agent reads is the page the reader is looking at.
 *
 * Every tool answers with the same shape — { ok, code, retryable, success, output,
 * error } — because a model deciding what to do next should not have to learn a
 * different envelope per tool. A page that has no such element is `ok: false`
 * with a stable code and a reason: asking succeeded, but the action did not
 * happen, so the loop must not count it as success. `success` mirrors `ok` for
 * existing consumers.
 */

const DEFAULT_FAILURE_CODE = 'PREVIEW_ACTION_FAILED'

function verdict({ success, output = '', error = '', code = '', ...rest }) {
  if (success) return { ok: true, success: true, output, error, ...rest }
  return {
    ...rest,
    ok: false,
    success: false,
    code: code || DEFAULT_FAILURE_CODE,
    error,
    output,
    retryable: false,
  }
}

function describeServer(state) {
  if (!state || state.status === 'stopped') return 'preview server: stopped'
  const parts = [`preview server: ${state.status}`, `name ${state.name}`, `port ${state.port}`, `url ${state.url}`]
  if (state.error) parts.push(`error ${state.error}`)
  return parts.join(', ')
}

async function runStartServer({ workspaceRoot, userId, args }) {
  const started = await startPreviewServer({ userId, workspaceRoot, name: String(args?.configName || '') })
  if (!started.ok) return verdict({ success: false, code: started.code, error: started.error })
  const ready = await waitForPreviewServer({ userId, workspaceRoot, timeoutMs: 30_000 })
  if (!ready.ok) {
    return verdict({ success: false, code: ready.code, output: describeServer(ready), error: ready.error, log: ready.log || '' })
  }
  return verdict({
    success: true,
    output: `${describeServer(ready)}${started.reused ? ' (already running)' : ''}`,
    url: ready.url,
    port: ready.port,
  })
}

/** Collect the requested facts from the window, or explain why they did not come. */
async function collectPageFacts({ workspaceRoot, userId, ops, signal, requestFacts }) {
  const answer = await requestFacts({ userId, workspaceRoot, ops, signal })
  if (!answer.ok) return { ok: false, error: answer.error, code: answer.code }
  const results = answer.results || []
  const failures = (answer.errors || []).map((entry) => entry.message).filter(Boolean)
  return { ok: true, results, failures }
}

function firstResult(results, kind) {
  return results.find((entry) => entry?.kind === kind) || null
}

async function runScreenshot({ workspaceRoot, userId, signal, requestFacts }) {
  const facts = await collectPageFacts({ workspaceRoot, userId, ops: [{ kind: 'dom' }, { kind: 'screenshot' }, { kind: 'dom' }], signal, requestFacts })
  if (!facts.ok) return verdict({ success: false, code: facts.code, error: facts.error })
  const shot = firstResult(facts.results, 'screenshot')
  if (!shot?.ok || typeof shot.dataUrl !== 'string') {
    return verdict({ success: false, code: 'PREVIEW_SCREENSHOT_FAILED', error: shot?.message || '预览面板没有返回截图' })
  }
  const base64 = shot.dataUrl.split(',')[1] || ''
  const dom = facts.results.filter(entry => entry.kind === 'dom' && entry.ok).map(entry => parseScriptResult(entry.result))
  // A capture is still useful to the model without a URL, but typed host
  // acceptance only sees a stable page identity before and after capture.
  const samePage = dom.length === 2 && dom[0]?.url && dom[0].url === dom[1]?.url
    && dom.every(entry => entry.hasVisibleContent === true && entry.emptyRoot !== true)
  return verdict({
    success: true,
    output: `screenshot ${shot.width}x${shot.height}`,
    image: { data: base64, mimeType: 'image/png' },
    ...(samePage ? { verificationView: { url: dom[0].url, hasVisibleContent: true,
      emptyRoot: false, width: shot.width, height: shot.height } } : {}),
  })
}

/** The page's own answer, parsed out of the host's JSON string. */
function parseScriptResult(result) {
  if (typeof result !== 'string') return result ?? null
  try {
    return JSON.parse(result)
  } catch {
    return null
  }
}

async function runInspectDom({ workspaceRoot, userId, args, signal, requestFacts }) {
  const selector = typeof args?.selector === 'string' && args.selector.trim() ? args.selector.trim() : ''
  const facts = await collectPageFacts({
    workspaceRoot,
    userId,
    ops: [selector ? { kind: 'dom', selector } : { kind: 'dom' }],
    signal,
    requestFacts,
  })
  if (!facts.ok) return verdict({ success: false, code: facts.code, error: facts.error })
  const dom = firstResult(facts.results, 'dom')
  if (!dom?.ok) return verdict({ success: false, code: 'PREVIEW_INSPECT_FAILED', error: dom?.message || '读取页面失败' })
  const parsed = parseScriptResult(dom.result)
  // "That selector matches nothing" is a real answer, and the model can only act
  // on it if it arrives as a failure it can correct.
  if (parsed?.found === false) {
    return verdict({ success: false, code: 'PREVIEW_ELEMENT_NOT_FOUND', error: `页面里没有匹配 ${selector} 的元素` })
  }
  return verdict({ success: true, output: String(dom.result || '').slice(0, 16_000) })
}

async function runConsoleLogs({ workspaceRoot, userId, signal, requestFacts }) {
  const facts = await collectPageFacts({ workspaceRoot, userId, ops: [{ kind: 'console' }], signal, requestFacts })
  if (!facts.ok) return verdict({ success: false, code: facts.code, error: facts.error })
  const entries = firstResult(facts.results, 'console')?.entries || []
  const errors = entries.filter((entry) => entry.level === 'error' || entry.level === 'warning')
  const lines = entries.map((entry) => `[${entry.level}] ${entry.message}`)
  return verdict({
    success: true,
    output: lines.length ? lines.join('\n').slice(0, 16_000) : 'no console output since the last read',
    errors: errors.length,
    count: entries.length,
  })
}

async function runPageAction({ workspaceRoot, userId, ops, kind, signal, requestFacts }) {
  const facts = await collectPageFacts({ workspaceRoot, userId, ops, signal, requestFacts })
  if (!facts.ok) return verdict({ success: false, code: facts.code, error: facts.error })
  const step = firstResult(facts.results, kind)
  if (!step?.ok) return verdict({ success: false, code: 'PREVIEW_ACTION_FAILED', error: step?.message || step?.reason || `${kind} 未执行` })
  const outcome = parseScriptResult(step.result)
  // The page reports what happened; a selector that matched nothing is a failed
  // action, not a successful call that merely carries bad news.
  if (outcome?.ok === false) {
    const reason = outcome.reason === 'not-found'
      ? `页面里没有匹配 ${outcome.selector || '该选择器'} 的元素`
      : (outcome.reason || `${kind} 未执行`)
    return verdict({
      success: false,
      code: outcome.reason === 'not-found' ? 'PREVIEW_ELEMENT_NOT_FOUND' : 'PREVIEW_ACTION_FAILED',
      error: reason,
    })
  }
  return verdict({ success: true, output: typeof step.result === 'string' ? step.result.slice(0, 4_000) : JSON.stringify(step.result ?? null) })
}

/**
 * A preview address, as an http(s) URL or nothing.
 *
 * Whether it may leave this machine is not decided here: that is the approval
 * policy's question (see explicitConfirmationReason), which asks the reader once
 * for an outside address and remembers the answer. This only refuses what no
 * browser should be pointed at — anything that is not http(s).
 */
function previewUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim())
    return /^https?:$/.test(parsed.protocol) ? parsed.toString() : null
  } catch {
    return null
  }
}

/**
 * One preview tool call.
 *
 * `workspaceRoot` is the project the conversation is in; the page-fact tools need
 * it to know which panel is being asked, and the server tools need it to know
 * which launch.json to read.
 */
export async function executePreviewTool(name, args = {}, {
  userId = null, workspaceRoot = '', signal = null, requestFacts = requestPageFacts,
} = {}) {
  if (!workspaceRoot) {
    return verdict({
      success: false,
      code: 'PREVIEW_WORKSPACE_REQUIRED',
      error: '这次对话还没有绑定项目目录，预览不知道要看哪个工程',
    })
  }
  if (name === 'preview_start_server') return runStartServer({ workspaceRoot, userId, args })
  if (name === 'preview_stop_server') {
    const stopped = await stopPreviewServer({ userId, workspaceRoot })
    return verdict({ success: true, output: stopped.stopped ? 'preview server stopped' : 'preview server was not running' })
  }
  if (name === 'preview_screenshot') return runScreenshot({ workspaceRoot, userId, signal, requestFacts })
  if (name === 'preview_inspect_dom') return runInspectDom({ workspaceRoot, userId, args, signal, requestFacts })
  if (name === 'preview_get_console_logs') return runConsoleLogs({ workspaceRoot, userId, signal, requestFacts })
  if (name === 'preview_click') {
    return runPageAction({ workspaceRoot, userId, kind: 'click', ops: [{ kind: 'click', selector: String(args.selector || '') }], signal, requestFacts })
  }
  if (name === 'preview_type') {
    return runPageAction({
      workspaceRoot,
      userId,
      kind: 'type',
      ops: [{ kind: 'type', selector: String(args.selector || ''), text: String(args.text ?? '') }],
      signal,
      requestFacts,
    })
  }
  if (name === 'preview_navigate') {
    const navigate = url => runPageAction({
      workspaceRoot, userId, kind: 'navigate', ops: [{ kind: 'navigate', url }], signal, requestFacts,
    })
    const absolute = previewUrl(args.url)
    if (absolute) return navigate(absolute)
    try {
      const page = resolveProjectHtmlPage({ userId, workspaceRoot, input: args.url })
      if (!page) return verdict({ success: false, code: 'PREVIEW_URL_INVALID',
        error: '预览只接受 http(s) 地址或已启动项目预览服务的相对 HTML 路径' })
      const result = await navigate(page.url)
      if (!result.ok) return result
      if (!page.isCurrent()) {
        return verdict({ success: false, code: 'PREVIEW_SERVER_CHANGED', error: '导航期间项目预览服务已变更' })
      }
      return { ...result, projectPreviewUrl: page.url }
    } catch (error) {
      if (error?.statusCode !== 403) throw error
      return verdict({ success: false, code: error.code || 'PREVIEW_SHELL_DENIED', error: error.message })
    }
  }
  throw new Error(`Unknown preview tool: ${name}`)
}
