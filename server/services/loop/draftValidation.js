import { JSDOM, VirtualConsole } from 'jsdom'
import { collectPostWriteDiagnostics } from '../../utils/postWriteDiagnostics.js'

// Parse only. No resource loader, browser invocation or execution of user code.
// Keep source, diagnostics and paths out of the failure returned to the model.
function checkScripts(source) {
  if (!/<script\b/iu.test(source)) return null
  const doc = new JSDOM(source,{includeNodeLocations:true,virtualConsole:new VirtualConsole()})
  try {
    for (const node of doc.window.document.scripts) {
      const kind = (node.getAttribute('type') || '').trim().toLowerCase()
      if (node.hasAttribute('src') || !['','text/javascript','application/javascript','module'].includes(kind)) continue
      const loc = doc.nodeLocation(node)?.startTag
      if (!loc) continue
      const [issue] = collectPostWriteDiagnostics(kind === 'module' ? 'inline.mjs' : 'inline.js',node.textContent)
      if (issue) return {...issue,line:loc.endLine+(issue.line||1)-1}
    }
    return null
  } finally { doc.window.close() }
}

function locate(keys, saved, line) {
  let preceding = 0
  for (const key of keys) {
    const text = saved.get(key)
    const end = preceding + text.split(/\r\n?|\n/u).length
    if (line < end || key === keys.at(-1)) return key + ':' + Math.max(1,line-preceding)
    preceding = end-1
  }
  return 'unknown'
}

export function draftDiagnostic(call,text,keys,saved) {
  const target = call.name === 'create_html_app' ? 'index.html' : call.name === 'write_file' ? call.args.path : null
  if (!target || typeof target !== 'string') return null // replacement fragments are not files
  let issue
  try {
    issue = /\.html?$/iu.test(target) ? checkScripts(text) : collectPostWriteDiagnostics(target,text)[0]
  } catch { issue = {message:'parse unavailable'} }
  if (!issue) return null
  const line = issue.line || 1
  const duplicate = /already been declared/iu.test(issue.message)
  return {ok:false, executed:false, retryable:false, code:'DRAFT_SYNTAX_ERROR',
    error:'No file written. ' + (duplicate ? 'Duplicate declaration' : 'Syntax check failed')
      + ' at output line ' + line + ' (draft ' + locate(keys,saved,line) + '). '
      + 'Inspect that part with draft_text(key, line) or replace an exact excerpt with draft_text(key, replace, text). Then retry the same writer with the same ordered keys.'}
}
