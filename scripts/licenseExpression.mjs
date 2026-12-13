/** Evaluate SPDX identifiers and grouped AND/OR with AND binding first. */
export function licenseAllowed(expression, allowed) {
  const tokens = String(expression || '').match(/[^\s()]+|[()]/gu) || []
  let cursor = 0
  let valid = true
  function atom() {
    const token = tokens[cursor++]
    if (!token || token === ')' || /^(?:AND|OR)$/iu.test(token)) valid = false
    if (token !== '(') return allowed.has(token)
    const value = alternatives()
    if (tokens[cursor++] !== ')') valid = false
    return value
  }
  function required() {
    let value = atom()
    while (tokens[cursor]?.toUpperCase() === 'AND') {
      cursor++
      const next = atom()
      value = value && next
    }
    return value
  }
  function alternatives() {
    let value = required()
    while (tokens[cursor]?.toUpperCase() === 'OR') {
      cursor++
      const next = required()
      value = value || next
    }
    return value
  }
  return alternatives() && valid && cursor === tokens.length
}
