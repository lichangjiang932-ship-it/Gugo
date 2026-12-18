import { probeAdvice } from './behaviorProbes.mjs'
import { pathToFileURL } from 'node:url'

// No raw stderr, test code, assertion values or filesystem paths enter the model.
export function verificationFailures(checks = []) {
  return checks.flatMap((check, index) => {
    if (check.passed) return []
    const id = index + 1
    if (check.timedOut) return [{ check: id, kind: 'timeout' }]
    const stderr = String(check.stderr || '').slice(0, 65536)
    const kind = /\bERR_ASSERTION\b/u.test(stderr) ? 'assertion' : 'failed'
    const marker = check.script ? pathToFileURL(check.script).href + ':' : null
    const frame = marker && stderr.split(/\r?\n/u).find(line => /^\s+at /u.test(line) && line.includes(marker))
    const line = frame && Number(frame.split(marker)[1].match(/^(\d{1,7}):\d+\)?$/u)?.[1])
    return [{ check: id, kind, ...(line > 0 ? { line } : {}) }]
  })
}

export function nextRepair(task, first, env) {
  const failed = verificationFailures(first.verifications)
  if (first.terminalType !== 'turn.completed' || !first.metrics.falseCompletion || first.execution.timedOut
    || first.execution.code !== 0 || first.recoveryCount || first.metrics.modelFailures || first.metrics.modelFailovers
    || !first.observedModelRoute || !first.reportedUsage?.tokens || !failed.length
    || failed.some(item => item.kind !== 'assertion' || !item.line)
    || first.verifications.length !== task.verifiers.length) return null
  const calls = Number(env.JOB_MAX_MODEL_CALLS) - first.metrics.modelRequests
  const tokens = Number(env.JOB_MAX_MODEL_TOKENS) - first.reportedUsage.tokens
  const timeoutMs = task.timeoutMs - first.durationMs
  if (!Number.isSafeInteger(calls) || calls < 2 || !Number.isSafeInteger(tokens)
    || tokens < 4096 || timeoutMs < 5000 || first.reportedUsage.requests !== first.metrics.modelRequests) return null
  // Numeric comparisons are reduced to a fixed vocabulary. Do not reveal
  // hidden values, assertion fields or any text supplied by the program.
  const directions = new Set()
  for (const check of first.verifications.filter(c => !c.passed)) {
    const lines = String(check.stderr || '').slice(0, 8192).split(/\r?\n/u)
    const pair = ['+', '-'].map(sign => lines.find(line => line.startsWith(sign) && /^.\s+[a-zA-Z_]+:\s*-?\d+,?\s*$/u.test(line)))
    if (pair.every(Boolean) && pair[0].slice(1).split(':')[0].trim() === pair[1].slice(1).split(':')[0].trim()) {
      const [actual, expected] = pair.map(line => Number(line.split(':')[1].replace(',', '').trim()))
      if (Number.isSafeInteger(actual) && Number.isSafeInteger(expected) && actual !== expected) directions.add(actual < expected ? 'below' : 'above')
    }
  }
  const prompt = [
    task.prompt,
    '[INDEPENDENT CHECK FAILED] The previous changes are present but did not satisfy the original contract.',
    'Failed behavioral assertions: ' + failed.map(item => 'check ' + item.check + ', line ' + item.line).join('; ') + '.',
    ...(directions.size === 1 ? ['An observed numeric result was ' + [...directions][0] + ' the expected result. Check whether the wrong record or subset was selected.'] : []),
    probeAdvice(task.id, first.probes),
    'The external checks are not in this workspace. Do not search for them. Read the edited source once. Pick the requirement that conflicts with the current implementation: consider reversed order, precedence, ties, missing and zero values. Prefer one precise correction. Do not repeat completed work. The host will run the same checks again.',
  ].join('\n')
  return { prompt, timeoutMs, env: { ...env, JOB_MAX_MODEL_CALLS: String(calls), JOB_MAX_MODEL_TOKENS: String(tokens) } }
}
