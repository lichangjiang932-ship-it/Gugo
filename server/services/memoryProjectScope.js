import { projectWorkspaceKey } from '../../shared/projectWorkspaceKey.js'

// A query that does not request project scoping retains the legacy retrieval API.
// An explicitly unbound or malformed selected root can retrieve only unbound notes.
export function memoryProjectScopeKey(projectDirectory) {
  return projectDirectory === undefined ? undefined : projectWorkspaceKey(projectDirectory) || ''
}

function storedWorkspaceKey(frontmatterJson) {
  // Match row2memory's handling of legacy absent/invalid JSON; explicit invalid
  // workspace values return NULL and must never be treated as an unbound note.
  let frontmatter = {}
  try { frontmatter = frontmatterJson ? JSON.parse(frontmatterJson) : {} } catch { /* legacy malformed JSON */ }
  return projectWorkspaceKey(frontmatter?.workspace)
}

const registered = new WeakSet()

// Pure deterministic scalar; owner/agent and active-root bindings are always SQL
// parameters. No connection-local mutable scope state, migration or path IO.
export function memoryProjectPredicate(db, alias, projectDirectory, params) {
  const scope = memoryProjectScopeKey(projectDirectory)
  if (scope === undefined) return ''
  if (!/^[a-z_]+$/u.test(alias)) throw new TypeError('Invalid memory table alias')
  if (!registered.has(db)) {
    db.function('gugo_memory_workspace_key', { deterministic: true }, storedWorkspaceKey)
    registered.add(db)
  }
  params.push(scope)
  return ` AND gugo_memory_workspace_key(${alias}.frontmatter_json) IN ('', ?)`
}
