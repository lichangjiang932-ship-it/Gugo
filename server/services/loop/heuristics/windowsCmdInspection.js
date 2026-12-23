// @ts-check
// Evidence for the mutation tracker only. Shell authorization uses bashGuard.
const CHANGE_DIRECTORY = /^cd \/d (?:"[\p{L}\p{N}_.:\\/ ()~-]+"|[\p{L}\p{N}_.:\\/~-]+)$/iu
const DIRECTORY_LISTING = /^dir(?: \/[bs])*(?: [\p{L}\p{N}_.\\*?-]+)?(?: 2> *nul)?$/iu
const LITERAL_WORD = /^[\p{L}\p{N}_.-]+$/u
const EXISTENCE_LOOP = /^for (%[a-z]) in \(([^()]+)\) do @?if exist (%[a-z]) \(([^()]+)\) else \(([^()]+)\)$/i

/** @param {string} command @param {string} [variable] */
function isLiteralEcho(command, variable) {
  const [verb, ...words] = command.split(' ')
  return /^echo$/i.test(verb) && words.length > 0
    && words.every(word => word === variable || LITERAL_WORD.test(word))
}

/** @param {string} command */
function isExistenceLoop(command) {
  const match = EXISTENCE_LOOP.exec(command)
  if (!match) return false
  const [, variable, files, target, present, absent] = match
  // FOR variables are case-sensitive. Wildcards could substitute arbitrary
  // filenames into the IF body, so allow only literal list entries.
  return target === variable && files.split(' ').every(file => LITERAL_WORD.test(file))
    && isLiteralEcho(present, variable) && isLiteralEcho(absent, variable)
}

/** @param {string} command */
function isInspection(command) {
  if (DIRECTORY_LISTING.test(command)) return true
  if (!command.startsWith('(') || !command.endsWith(')')) return isExistenceLoop(command)
  const group = command.slice(1, -1).trim()
  const branches = group.split('||')
  if (branches.length === 1) return isExistenceLoop(group)
  return branches.length === 2 && DIRECTORY_LISTING.test(branches[0].trim())
    && isLiteralEcho(branches[1].trim())
}

/** @param {string} script */
export function isWindowsCmdInspectionChain(script) {
  if (!/^[ \t]*(?:cd[ \t]+\/d[ \t]+|\(?for[ \t]+%)/i.test(script)) return false
  // Match every segment in full, including both sides of a conditional.
  const commands = script.replace(/[ \t]+/g, ' ').split('&&').map(part => part.trim())
  if (CHANGE_DIRECTORY.test(commands[0])) commands.shift()
  let inspected = false
  for (const command of commands) {
    if (isLiteralEcho(command)) continue
    if (!isInspection(command)) return false
    inspected = true
  }
  return inspected
}
