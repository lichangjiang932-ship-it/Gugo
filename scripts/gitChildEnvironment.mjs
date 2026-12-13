import { execFileSync } from 'node:child_process'

/** Keep Git subprocesses bound to their explicit cwd, not the parent hook's repository. */
export function gitChildEnvironment(cwd, source = process.env) {
  const localKeys = new Set(execFileSync('git', ['rev-parse', '--local-env-vars'], {
    cwd, env: source, encoding: 'utf8', windowsHide: true,
  }).trim().split(/\s+/u))
  return Object.fromEntries(Object.entries(source).filter(([key]) => !localKeys.has(key.toUpperCase())))
}
