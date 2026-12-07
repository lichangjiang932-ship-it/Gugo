import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { normalizeMutationTarget } from './heuristics/mutationClassification.js'
import { redactSensitiveText } from '../../utils/toolCallHarness.js'

const DIAGNOSTIC_PATH_PATTERN = /(?:[a-z]:[\\/]|\/|\.{1,2}[\\/])?(?:[\p{L}\p{N}_@()[\].-]+[\\/])*[\p{L}\p{N}_@()[\].-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs|c|cc|cpp|h|hpp|rb|php|vue|svelte|json|ya?ml|toml|xml|html?|css|scss|sql|(?:ba|z)?sh|ps1|lua|r|swift|dart|exs?|clj[sc]?|l?hs|mli?|elm|zig|proto|graphql|gql|md|markdown)(?![\p{L}\p{N}])/giu
const PROJECT_WIDE_MUTATION_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  'jsconfig.json',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
])
const GENERIC_PATH_STEMS = new Set(['index', 'main', 'test', 'tests', 'spec', 'lint', 'build'])

function normalizePathList(value, limit = 16) {
  const paths = new Set()
  for (const candidate of Array.isArray(value) ? value : []) {
    const normalized = normalizeMutationTarget(candidate)
    if (!normalized) continue
    paths.add(normalized.slice(0, 2_000))
    if (paths.size >= limit) break
  }
  return [...paths]
}

const MAX_DIAGNOSTIC_SCAN_CHARS = 20_000
// A passing line and a failing line for the same file differ only by this
// marker. Both ends of the log are scanned because a failing check reports at
// the end while an early configuration error prints at the start.
const FAILURE_LINE_RE = /(?:^|\s)(?:FAIL|FAILED|FAILURES|ERROR|AssertionError|Traceback)\b/u

export function diagnosticPaths(result) {
  const text = [result?.stderr, result?.stdout, result?.error]
    .map((value) => String(value || ''))
    .join('\n')
  const window = [
    text.slice(-MAX_DIAGNOSTIC_SCAN_CHARS),
    text.slice(0, MAX_DIAGNOSTIC_SCAN_CHARS),
  ].join('\n')
  // Failure lines take the bounded path budget first: otherwise a long run of
  // passing cases fills it and attribution degrades to every in-scope target.
  const failurePaths = window
    .split('\n')
    .filter((line) => FAILURE_LINE_RE.test(line))
    .join('\n')
    .match(DIAGNOSTIC_PATH_PATTERN) || []
  return normalizePathList([...failurePaths, ...(window.match(DIAGNOSTIC_PATH_PATTERN) || [])])
}

function comparablePath(value) {
  const normalized = normalizeMutationTarget(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function absolutePathLike(value) {
  return /^(?:[a-z]:\/|\/)/iu.test(String(value || ''))
}

function canonicalPath(value, workspaceRoot = '') {
  const normalized = normalizeMutationTarget(value)
  if (!normalized || normalized === PROJECT_SCOPE_TARGET || absolutePathLike(normalized)) {
    return comparablePath(normalized)
  }
  const root = normalizeMutationTarget(workspaceRoot)
  if (!root) return comparablePath(normalized)
  return comparablePath(normalizeMutationTarget(`${root}/${normalized === '.' ? '' : normalized}`))
}

function sameOrInside(candidate, container) {
  if (!candidate || !container) return false
  return candidate === container || candidate.startsWith(`${container}/`)
}

function pathStem(value) {
  const filename = comparablePath(value).split('/').at(-1) || ''
  const stem = filename
    .replace(/\.[^.]+$/u, '')
    .replace(/(?:[._-](?:test|tests|spec|specs|lint))$/u, '')
  return stem.length >= 3 && !GENERIC_PATH_STEMS.has(stem) ? stem : ''
}

function projectWideMutationTarget(value) {
  const filename = comparablePath(value).split('/').at(-1) || ''
  return PROJECT_WIDE_MUTATION_NAMES.has(filename)
    || /^(?:tsconfig|vite\.config|vitest\.config|jest\.config|eslint\.config)(?:\.[^.]+)*$/u.test(filename)
}

function mutationTargetAffectsScope(target, scope, workspaceRoot = '') {
  const normalizedTarget = normalizeMutationTarget(target)
  if (!normalizedTarget) return false
  // Root dependency/configuration mutations can affect every nested package
  // verifier even though the file itself is outside that verifier's cwd.
  if (normalizedTarget === PROJECT_SCOPE_TARGET || projectWideMutationTarget(normalizedTarget)) return true
  const cwd = String(scope?.cwd || '.').trim().replace(/\\/gu, '/').replace(/\/+$/u, '') || '.'
  const normalizedCwd = process.platform === 'win32' ? cwd.toLowerCase() : cwd
  if (normalizedCwd === '.' && !workspaceRoot) return !absolutePathLike(normalizedTarget)
  return sameOrInside(
    canonicalPath(normalizedTarget, workspaceRoot),
    canonicalPath(normalizedCwd, workspaceRoot),
  )
}

function diagnosticPathMatchesMutation(diagnosticPath, mutationTarget, workspaceRoot = '') {
  if (mutationTarget === PROJECT_SCOPE_TARGET || projectWideMutationTarget(mutationTarget)) return true
  const canonicalDiagnostic = canonicalPath(diagnosticPath, workspaceRoot)
  const canonicalMutation = canonicalPath(mutationTarget, workspaceRoot)
  if (sameOrInside(canonicalDiagnostic, canonicalMutation)
    || sameOrInside(canonicalMutation, canonicalDiagnostic)) return true
  const diagnosticStem = pathStem(diagnosticPath)
  return Boolean(diagnosticStem && diagnosticStem === pathStem(mutationTarget))
}

export function relatedMutationTargets(
  scope,
  paths,
  mutationTargets,
  workspaceRoot = '',
  limit = 64,
) {
  const inScope = normalizePathList(mutationTargets, limit)
    .filter((target) => mutationTargetAffectsScope(target, scope, workspaceRoot))
  if (inScope.length === 0) return []
  if (!Array.isArray(paths) || paths.length === 0) return inScope
  return inScope.filter((target) => paths.some((diagnosticPath) => (
    diagnosticPathMatchesMutation(diagnosticPath, target, workspaceRoot)
  )))
}

const NON_VERDICT_CODES = new Set([
  'approval_denied',
  'tool_budget_exceeded',
  'tool_execution_skipped',
  'tool_execution_superseded_by_steering',
  'tool_arguments_invalid',
  'tool_arguments_validation_failed',
  'tool_call_parse_error',
  'side_effect_outcome_unknown',
  'side_effect_ledger_conflict',
])
const STABLE_VERIFICATION_DIAGNOSTIC_CODES = new Set(['PROCESS_TREE_CLEANUP_FAILED'])
const NON_VERDICT_CODE_PATTERN = /(?:timeout|cancel|denied|permission|authori[sz]|unknown|conflict|invalid|parse)/iu

function hasNonVerdictSignal(result) {
  if (result?.verificationVerdict === 'indeterminate'
    || result?.failureKind === 'infrastructure'
    || result?.passed === null) return true
  if (result?.timedOut === true || result?.cancelled === true || result?.denied === true
    || result?.policyDenied === true || result?.systemFailure === true
    || result?.requiresUserVerification === true || result?.retryable === true) return true
  const code = String(result?.code || '').trim().toLowerCase()
  return NON_VERDICT_CODES.has(code) || NON_VERDICT_CODE_PATTERN.test(code)
}

export function isDeterministicVerificationFailure(result) {
  if (hasNonVerdictSignal(result) || result?.ok !== false) return false
  if (Object.hasOwn(result || {}, 'passed')) return result.passed === false
  if (result?.verificationVerdict) return result.verificationVerdict === 'failed'
  const exitCode = Number(result?.exitCode)
  return Number.isInteger(exitCode) && exitCode !== 0
}

export function isDeterministicVerificationSuccess(result) {
  if (hasNonVerdictSignal(result) || result?.ok !== true || result?.passed === false) return false
  if (Object.hasOwn(result || {}, 'passed')) return result.passed === true
  if (result?.verificationVerdict) return result.verificationVerdict === 'passed'
  if (result?.exitCode == null) return false
  const exitCode = Number(result.exitCode)
  return Number.isInteger(exitCode) && exitCode === 0
}

export function compactVerificationDiagnostic(
  value,
  fallback = 'The verification command returned a failing result.',
) {
  const text = String(value || fallback).trim()
  const compact = [...text].filter((character) => {
    const code = character.codePointAt(0)
    return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)
  }).join('')
  return redactSensitiveText(compact.length > 1_200 ? compact.slice(-1_200) : compact)
}

export function compactVerificationFailure(
  result,
  fallback = 'The verification command returned a failing result.',
) {
  const stableCode = result?.processTreeCleanupFailed === true
    ? 'PROCESS_TREE_CLEANUP_FAILED'
    : String(result?.code || '').trim().toUpperCase()
  if (STABLE_VERIFICATION_DIAGNOSTIC_CODES.has(stableCode)) {
    return compactVerificationDiagnostic(stableCode, fallback)
  }
  const candidates = [result?.stderr, result?.stdout, result?.error]
    .map((value) => String(value || '').trim())
    .filter(Boolean)
  return compactVerificationDiagnostic(candidates[0], fallback)
}
