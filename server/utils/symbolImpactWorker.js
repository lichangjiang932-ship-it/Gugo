import { parentPort } from 'node:worker_threads'
import ts from 'typescript'

let snapshot = new Map()
let project
const queries = new Map()

function createProject(sources) {
  const files = new Map(sources.map(({ file, text }) => [`/project/${file}`, text]))
  const options = {
    allowJs: true, checkJs: true, noLib: true, noEmit: true, types: [],
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10, jsx: ts.JsxEmit.Preserve,
  }
  const current = new Map()
  let reused = 0
  for (const [file, text] of files) {
    const old = snapshot.get(file)
    if (old && old.text === text) {
      current.set(file, old)
      reused++
    } else current.set(file, ts.createSourceFile(file, text, options.target, true))
  }
  const parsed = files.size - reused
  if (project && !parsed && reused === snapshot.size) return { program: project, parsed, reused }
  // Any change can alter alias resolution in another module. Rebind the
  // entire graph, including negative lookups, but parse only changed files.
  queries.clear()
  snapshot = current
  const host = {
    getSourceFile: file => current.get(file),
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '/project',
    getCanonicalFileName: file => file, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', getDirectories: () => [], writeFile() {},
    fileExists: file => files.has(file), readFile: file => files.get(file),
  }
  project = ts.createProgram([...files.keys()], options, host)
  return { program: project, parsed, reused }
}

function location(node) {
  const source = node.getSourceFile()
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
  return { file: source.fileName.slice('/project/'.length), line: line + 1, column: character + 1 }
}

function callerName(node) {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (!ts.isFunctionLike(owner)) continue
    return owner.name?.getText() ?? owner.parent?.name?.getText() ?? null
  }
  return null
}

function referenceKind(node) {
  const parent = node.parent
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent)) return 'import'
  if (ts.isExportSpecifier(parent)) return 'reexport'
  let value = node
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) value = parent
  const use = value.parent
  if (use.expression === value && (ts.isCallExpression(use) || ts.isNewExpression(use))) return 'call'
  if (ts.isJsxOpeningLikeElement(use) && use.tagName === value) return 'call'
  return 'reference'
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/iu

function recordImporter(node, checker, importers) {
  const module = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
    : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0] : null
  if (!module || !ts.isStringLiteral(module) || !module.text.startsWith('.')) return
  const source = checker.getSymbolAtLocation(module)?.valueDeclaration
  if (!source || !ts.isSourceFile(source)) return
  const key = source.fileName.slice('/project/'.length)
  if (!importers.has(key)) importers.set(key, new Set())
  importers.get(key).add(node.getSourceFile().fileName.slice('/project/'.length))
}

// These are candidate tests by module dependency, distinct from direct calls.
function dependentTests(importers, files, directTests) {
  const visited = new Set(files)
  const related = []
  let frontier = [...visited]
  for (let depth = 1; depth <= 3 && frontier.length; depth++) {
    const next = []
    for (const dependency of frontier) {
      for (const file of importers.get(dependency) || []) {
        if (visited.has(file)) continue
        visited.add(file)
        if (TEST_FILE.test(file)) {
          if (!directTests.has(file)) related.push({ file, via: dependency, depth })
        } else next.push(file)
      }
    }
    frontier = next
  }
  return related
}

function findReferences(program, { definitions, name, limit }) {
  const checker = program.getTypeChecker()
  const targets = new Set(definitions.map(hit => `${hit.file}:${hit.line}`))
  const callers = [], references = [], tests = new Set()
  const known = new Map()
  const importers = new Map()
  const consumers = new Set()
  let truncated = false
  function definitionOf(node) {
    const parent = node.parent
    let symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(node)
    if (!symbol) return null
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    if (known.has(symbol)) return known.get(symbol)
    const declaration = symbol.valueDeclaration || symbol.declarations?.[0]
    const position = declaration?.name?.getText() === name ? location(declaration.name) : null
    const hit = position && targets.has(`${position.file}:${position.line}`) ? position : null
    known.set(symbol, hit)
    return hit
  }
  function visit(node) {
    if (!ts.isIdentifier(node)) {
      recordImporter(node, checker, importers)
      return ts.forEachChild(node, visit)
    }
    const parent = node.parent
    if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === node) return
    if (ts.isJsxClosingElement(parent) && parent.tagName === node) return
    const definition = definitionOf(node)
    if (!definition) return
    const site = location(node)
    if (site.file === definition.file && site.line === definition.line && site.column === definition.column) return
    const kind = referenceKind(node)
    const list = kind === 'call' ? callers : references
    if (list.length < limit) list.push({ ...site, kind, local: node.text, caller: callerName(node), definition })
    else truncated = true
    if (TEST_FILE.test(site.file)) tests.add(site.file)
    else if (kind === 'call' || kind === 'reference') consumers.add(site.file)
  }
  const files = program.getSourceFiles().sort((a, b) => a.fileName.localeCompare(b.fileName))
  for (const file of files) {
    if (file.parseDiagnostics?.length) truncated = true
    ts.forEachChild(file, visit)
  }
  const related = dependentTests(importers, consumers, tests)
  return { callers, references, tests: [...tests].slice(0, limit), dependentTests: related.slice(0, limit),
    truncated: truncated || tests.size > limit || related.length > limit }
}

parentPort.on('message', data => {
  const { program, parsed, reused } = createProject(data.sources)
  const key = JSON.stringify([data.definitions, data.name, data.limit])
  const hit = queries.has(key)
  if (!hit) {
    if (queries.size >= 8) queries.delete(queries.keys().next().value)
    queries.set(key, findReferences(program, data))
  }
  parentPort.postMessage({ ...queries.get(key), index: { hit, reused, parsed } })
})
