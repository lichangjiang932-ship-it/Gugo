import { parse } from 'acorn'

// Only literal arguments and literal for-of batches can nominate a path.
// Never execute the script or infer a path from unrelated string literals.
export function nodeCleanupPaths(segment) {
  const match = /^\s*node(?:\.exe)?\s+(?:-e|--eval)\s+(?:"([^"]*)"|'([^']*)')\s*$/iu.exec(segment)
  if (!match || segment.length > 65536) return []
  const code = match[1] ?? match[2]
  if (/\bchdir\b/u.test(code)) return []
  let program
  try {
    program = parse(code, { ecmaVersion: 'latest' })
  } catch {
    return []
  }
  const paths = []
  const arrays = new Map()
  function visit(statement, loop = null) {
    if (statement.type === 'BlockStatement') {
      for (const item of statement.body) visit(item, loop)
    } else if (statement.type === 'TryStatement') {
      visit(statement.block, loop)
    } else if (statement.type === 'ForOfStatement' && statement.left.kind === 'const') {
      const variable = statement.left.declarations[0].id
      const array = statement.right.type === 'Identifier' ? arrays.get(statement.right.name) : statement.right
      if (variable.type === 'Identifier' && array?.type === 'ArrayExpression') {
        visit(statement.body, { name: variable.name, values: array.elements })
      }
    } else if (statement.type === 'ExpressionStatement') {
      const call = statement.expression
      const fn = call.callee
      if (call.type !== 'CallExpression' || fn.type !== 'MemberExpression' || fn.computed
        || fn.object.name !== 'fs' || !/^(?:rm|unlink|rmdir)(?:Sync)?$/u.test(fn.property.name)) return
      const arg = call.arguments[0]
      const values = loop && arg?.type === 'Identifier' && arg.name === loop.name ? loop.values : [arg]
      for (const value of values) {
        if (value?.type === 'Literal' && typeof value.value === 'string') paths.push(value.value)
      }
    }
  }
  for (const item of program.body) {
    if (item.type === 'VariableDeclaration' && item.kind === 'const') {
      for (const { id, init } of item.declarations) {
        if (id.type === 'Identifier' && init?.type === 'ArrayExpression') arrays.set(id.name, init)
      }
    }
    visit(item)
  }
  return paths
}
