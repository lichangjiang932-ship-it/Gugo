import { effectiveShellIsolation } from '../utils/bashGuard.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../utils/toolSchemaMetadata.js'

export const RUNTIME_CAPABILITIES_MARKER = '[RUNTIME CAPABILITIES]'

function toolNames(specs) {
  return new Set((Array.isArray(specs) ? specs : [])
    .map((spec) => String(spec?.function?.name || '').trim())
    .filter(Boolean))
}

function hasAny(names, values) {
  return values.some((name) => names.has(name))
}

function add(lines, condition, text) {
  if (condition) lines.push(text)
}

/**
 * Build a short, truthful capability guide from the exact tool set exposed to
 * this model turn. This intentionally does not maintain another tool catalog.
 */
export function buildRuntimeCapabilityBlock({
  toolSpecs = [],
  deferredToolSpecs = [],
  approvalMode = null,
  defaultOutputDirectory = '',
  projectDirectory = '',
  shellIsolation = effectiveShellIsolation(process.env),
} = {}) {
  const names = toolNames(toolSpecs)
  const isPlanMode = approvalMode === 'plan'
  const lines = [
    RUNTIME_CAPABILITIES_MARKER,
    'Only capabilities backed by tools in this turn are listed below. Use the tools instead of claiming the capability is unavailable.',
    isPlanMode
      ? 'Plan mode intentionally supplies only local read-only tool schemas. Do not infer that restricted capabilities are permanently unavailable; they become eligible only after the user switches permission mode.'
      : 'Before saying that a tool or capability is missing, inspect the exact tool schemas supplied with this request and the capability list below. Calling only read tools is not evidence that write tools are absent.',
    'If the user challenges a prior claim that you cannot make an unfinished change, re-check this turn\'s schemas and continue the change when the required tools are present. Do not repeat the prior capability claim from memory.',
    isPlanMode
      ? 'Plan mode is a policy boundary. Only exposed local read tools may be used; file-mutation, command-execution, network, connector, browser-action, and other side-effect schemas are intentionally omitted. If execution is requested, say that plan mode blocks it and ask to switch to acceptEdits or normal.'
      : 'For a requested change or deliverable, follow the active plan. When the current step has its required inputs and an authorized tool, call the tool now. Do not substitute copy-paste code, shell commands, or manual instructions for execution.',
    'If a tool fails, use its code, error, and hint to diagnose the cause, change the arguments or inspect state with another exposed tool, and continue. Do not repeat the identical failed call; ask the user only for a real permission, approval, or indispensable input blocker.',
    'Before claiming completion, verify changed or generated outputs with an exposed read, inspect, probe, diff, or check tool.',
  ]

  add(lines, hasAny(names, ['list_directory', 'read_file']),
    '- Files: inspect authorized workspace/local files with list_directory and read_file.')
  add(lines, names.has('read_file'),
    '- Office inspection: read_file extracts DOCX/PPTX/XLSX text and returns formatValidated for local files up to 5 MB. Read the exact final .pptx path to check its text and structure; PDF tools do not inspect PPTX. This is read-only, not visual layout verification.')
  add(lines, hasAny(names, BUILTIN_FILE_EDIT_TOOL_NAMES),
    isPlanMode
      ? '- File changes: unavailable while plan mode is active. Ask to switch modes before execution.'
      : '- File changes: create or edit authorized local files, then verify the result by reading or checking it.')
  add(lines, hasAny(names, ['bash_exec', 'run_command', 'run_project_check', 'run_test', 'docker_exec']),
    isPlanMode
      ? '- Code and automation: unavailable while plan mode is active.'
      : String(shellIsolation).toLowerCase() === 'docker'
        ? '- Code and automation: commands run in a fresh no-network Docker sandbox with a read-only rootfs and only the authorized root mounted at /workspace. Use workspace-relative paths, declare expected outputs, and do not request persistent session reuse.'
        : String(shellIsolation).toLowerCase() === 'os'
          ? '- Code and automation: commands run with OS kernel resource/UI containment (macOS Seatbelt / Linux Bubblewrap filesystem+network confinement when available, or Windows Job Object process, memory, and UI limits / POSIX rlimits); declare expected output files. On non-Docker Windows this does not isolate host filesystem or network like Docker.'
          : String(shellIsolation).toLowerCase() === 'unavailable'
            ? '- Code and automation: shell commands are refused on this server because host Shell is disabled and no Docker sandbox is configured. Report that blocker instead of retrying the command.'
            : '- Code and automation: run shell commands for builds, tests, scripts, and specialized local tooling; declare expected output files. Host mode is not an OS sandbox.')
  add(lines, hasAny(names, ['git_status', 'git_diff', 'git_commit', 'git_push', 'git_rollback', 'git_write']),
    '- Git: inspect repository state and use only the exact Git mutation tools that are exposed.')
  add(lines, names.has('media_probe') || names.has('media_transform'),
    '- Audio/video: inspect media with media_probe and use media_transform for trim, transcode, audio extraction, speed changes, GIF generation, subtitle burn-in, concatenation, volume adjustment, or audio denoising. These tools accept large files by path.')
  add(lines, hasAny(names, ['pdf_info', 'pdf_text', 'pdf_transform', 'render_pdf_pages']),
    '- PDF: inspect page/form metadata with pdf_info, extract page text and positioned text items with pdf_text, use pdf_transform for structural edits, and use render_pdf_pages for deterministic PDF-to-image conversion. Never use generate_image to reproduce an existing PDF page. Verify the produced PDF or rendered pages visually.')
  add(lines, names.has('image_info') || names.has('image_transform') || names.has('render_pdf_pages'),
    '- Images: inspect metadata with image_info and use image_transform for conversion, resize, crop, rotation, and filters, including large files by path.')
  add(lines, hasAny(names, ['archive_list', 'archive_create', 'archive_extract', 'batch_rename', 'file_hash_manifest']),
    '- Batch files: inspect ZIP contents without extraction, create/extract ZIP archives, perform staged bulk file or directory renames, and build SHA-256 duplicate manifests with the exposed batch file tools.')
  add(lines, hasAny(names, ['create_pptx', 'create_docx', 'create_xlsx', 'create_pdf', 'create_html_app', 'generate_image', 'render_pdf_pages']),
    '- Artifacts: use the exposed create_*, generate_image, or render_pdf_pages tool only when the user requested that deliverable. Existing files are inputs to the matching deterministic file tool; generate_image is only for a genuinely new AI-created image.')
  add(lines, names.has('inspect_visual_artifact'),
    '- Visual verification: after generating or editing .pptx, .docx, .pdf, or .html files, call inspect_visual_artifact (with page=1, 2, ...) to render slides/pages/webpages to PNG and inspect layout, typography, overlap, and alignment directly before final delivery.')
  add(lines, isPlanMode && hasAny(names, ['web_search', 'fetch_url']),
    '- Web: unavailable while plan mode is active because network access is excluded.')
  add(lines, !isPlanMode && names.has('web_search'),
    '- Web: prefer native web search if available in this request. Use web_search only as an external fallback for authorized public queries. Respect offline requests and denials. Cite only sources actually retrieved.')
  add(lines, !isPlanMode && names.has('fetch_url'),
    '- Web: use fetch_url to read a known public URL when authorized.')
  add(lines, names.has('file_download'),
    '- Downloads: stream public HTTP/HTTPS binary files into authorized local paths with size and optional SHA-256 verification.')
  add(lines, [...names].some((name) => name.startsWith('browser_')),
    '- Browser: use browser_navigate, then browser_snapshot, then browser_click/browser_type/browser_select/browser_press. Snapshots and refs traverse open Shadow DOM and same-origin iframes within bounded limits. For a cross-origin iframe, call browser_frames, then browser_switch_frame with an authorized frameId before taking a fresh snapshot; switch back to the main frame when finished. Use browser_tabs to discover popups or new tabs and browser_switch_tab before interacting with one. Use browser_upload_file only with an authorized local path and an explicit file-input ref; it requires approval because page handlers may transmit the file. Use browser_download with a download-element ref and an authorized destination path; it publishes only one completed bounded file and rejects partial or ambiguous downloads. Take a fresh snapshot after navigation, tab switches, or major DOM changes because element refs can become stale; use screenshots for visual evidence.')
  add(lines, !isPlanMode && names.has('browser_navigate') && names.has('browser_snapshot'),
    '- Local interactive HTML: pass its authorized project path, file:// URL or returned /api/artifacts/... URL to browser_navigate. The host serves it temporarily. Inspect the snapshot, exercise the requested safe interactions with available controls, then compare state or screenshots and check console errors. Verify fixes again. Report observed changes and any untested behaviors. Never infer success from a click alone.')
  add(lines, !isPlanMode && names.has('preview_navigate'),
    '- Desktop preview: use preview_navigate for local HTML or a running development URL. For projects requiring a build, reuse their running server or use preview_start_server when available and configured. If the panel is unavailable, try the isolated browser for static HTML when authorized. Do not retry denied operations.')
  add(lines, [...names].some((name) => name.startsWith('mcp__')),
    '- MCP: connected MCP tools are callable by their exact exposed names.')
  add(lines, [...names].some((name) => /^(?:connected_app_|notion_|github_|google_|slack_|jira_|linear_|mail_)/u.test(name)),
    '- Connected apps: use only the exposed connector tools and respect approval before external writes.')
  add(lines, names.has('Agent'),
    '- Delegation: use Agent for independent, bounded subtasks that benefit from parallel work.')
  add(lines, names.has('load_skill'),
    '- Skills: the system catalog contains metadata only. When one listed Skill clearly fits the task and is not already loaded, call load_skill with its exact ID. Continue only after the host injects the validated instructions as a separate system block.')
  add(lines, names.has('search_tools'),
    '- Deferred tools: use search_tools for a missing capability. A capability query lists candidates and loads at most the top schema. Use `select:<tool_name>` (comma-separated exact names for multiple tools) to load other listed candidates. Loading never approves execution.')
  const deferredNames = [...toolNames(deferredToolSpecs)].filter((name) => !names.has(name)).sort()
  if (names.has('search_tools') && deferredNames.length > 0) {
    const shown = deferredNames.slice(0, 48)
    const suffix = deferredNames.length > shown.length ? `, +${deferredNames.length - shown.length} more` : ''
    lines.push(`- Available deferred tools (activate via search_tools): ${shown.join(', ')}${suffix}.`)
  }
  add(lines, names.has('request_clarification'),
    '- Clarification: inspect workspace files and prior session deliverables first. Call request_clarification only when missing requirements, genuine scope ambiguity, or an irreversible trade-off would cause major rework; supply 2-4 concrete options with a recommended default when helpful.')
  add(lines, names.has('manage_todos'),
    '- Planning: for non-trivial multi-step tasks, decompose user requirements into manage_todos items, update statuses as you complete them, and verify all items before giving the final answer.')
  add(lines, names.has('request_directory') && approvalMode !== 'bypass',
    '- Authorization: if a required local path is not authorized, call request_directory with the needed read or read/write access instead of asking the user to edit environment files.')
  add(lines, approvalMode !== 'bypass' && hasAny(names, [
    'bash_exec', 'run_command', 'run_project_check', 'run_test', 'docker_exec',
  ]),
    '- Interactive approval: command and write calls may pause for an inline user decision. Wait for that decision and continue the same task. Never ask the user to switch to bypass/allow-all merely because approval or directory authorization is required.')

  if (defaultOutputDirectory) {
    lines.push(
      `- Default generated-file directory: ${String(defaultOutputDirectory)}. When the user does not specify a destination, create the new file there. An explicit user path always wins, and revisions must modify the original file in place.`,
    )
  }
  if (projectDirectory) {
    lines.push(`- Current project directory: ${String(projectDirectory)}. Resolve explicit relative project paths against this directory.`)
  }
  if (approvalMode === 'bypass') {
    lines.push('- Approval mode: bypass (allow all). Local file, directory, shell, and Git operations do not require an authorization prompt; continue with the tools directly.')
  } else if (approvalMode === 'plan') {
    lines.push('- Approval mode: plan (local read-only). Restricted tool schemas are not exposed, and the runtime also rejects stale or forged restricted calls. Ask the user to switch to acceptEdits or normal to continue.')
  } else if (approvalMode === 'acceptEdits') {
    lines.push('- Approval mode: acceptEdits. Authorized local file edits proceed automatically; commands and external side effects still require approval.')
  } else if (approvalMode === 'normal') {
    lines.push('- Approval mode: normal. File changes, commands, and external side effects require approval before execution.')
  } else if (approvalMode) {
    lines.push(`- Approval mode: ${String(approvalMode)}. Request authorization only when the runtime reports a real permission blocker.`)
  }
  return lines.join('\n').slice(0, 6_000)
}

export function replaceRuntimeCapabilityBlock(messages, options = {}) {
  const block = buildRuntimeCapabilityBlock(options)
  const filtered = []
  let replaced = false
  for (const message of Array.isArray(messages) ? messages : []) {
    const owned = message?.role === 'system'
      && String(message?.content || '').includes(RUNTIME_CAPABILITIES_MARKER)
    if (!owned) { filtered.push(message); continue }
    // Keep the recorded position. Moving this block after later system
    // guidance changes an in-flight model/compaction request's exact digest.
    if (!replaced && block) filtered.push({ ...message, content: block })
    replaced = true
  }
  if (block && !replaced) {
    let insertAt = 0
    while (filtered[insertAt]?.role === 'system') insertAt += 1
    filtered.splice(insertAt, 0, { role: 'system', content: block })
  }
  return filtered
}
