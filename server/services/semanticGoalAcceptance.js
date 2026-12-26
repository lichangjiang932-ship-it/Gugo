import { extractMutationTargets, extractPatchDeletionTargets } from './loop/heuristics/deletionTargets.js'
import { targetsMatch } from './loop/heuristics/mutationClassification.js'
import { PROJECT_SCOPE_TARGET } from './loop/heuristics/constants.js'
import { BUILTIN_ARTIFACT_TOOL_SPECS } from './builtinArtifactToolSpecs.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../utils/toolSchemaMetadata.js'
import { checkFamily, isFailingText, latestCheckEvidence, SHELL_TOOL_NAMES } from './checkEvidence.js'

const MAX_EXPLICIT_REQUIREMENTS = 24
const MAX_OBJECTIVE_CLAUSES = 10
const MAX_REQUIREMENT_TEXT = 400

const TEST_CHECK_RE = /(?:\b(?:tests?|unit\s+tests?|integration\s+tests?|npm\s+test|pnpm\s+test|pytest|vitest|jest|lint|eslint|typecheck|tsc|build|check(?:s)?)\s*(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?|green|clean|zero\s+errors?)|\b(?:run|verify)\s+(?:the\s+)?(?:tests?|build|lint|typecheck)\b|(?:单元|集成|回归)?测试(?:全部|均)?通过|构建(?:成功|通过)|检查通过|lint\s*通过)/iu
const DELIVERABLE_RE = /(?:\b(?:report|artifact|document|deck|slides?|workbook|spreadsheet|file|export|output|summary\s+file)\b|\.[a-z0-9]{2,6}\b|报告|文档|产物|交付物|导出|生成.*?(?:文件|报告|文档|表格|演示|页面|PDF|PPT|DOCX|XLSX|HTML))/iu
const ERROR_CODE_RE = /\b(?:ERR_[A-Z0-9_]{2,}|E_[A-Z0-9_]{2,}|HTTP\s+[45]\d\d|[A-Z]{2,}_(?:ERROR|FAILED|DENIED|INVALID|REQUIRED|TIMEOUT|MISMATCH))\b/gu
const PRESERVE_RE = /(?:\b(?:preserve|keep|retain|do\s+not\s+(?:break|modify|change|remove)|don't\s+(?:break|modify)|backward\s+compatib|unchanged)\b|保留|不要(?:破坏|修改|删除)|保持兼容|不得改动)/iu
const FILE_TARGET_RE = /(?:^|[\s`"'([:（：《])([\p{L}\p{N}_./\\-]+\.(?:md|txt|json|yaml|yml|toml|js|mjs|cjs|ts|tsx|jsx|py|html|htm|pdf|docx|pptx|xlsx|csv|sql|css|sh))(?=$|[\s`"'`),.;:!?，。；：！？》])/giu
const EVIDENCE_PASS_RE = /(?:\b(?:pass(?:ed|es|ing)?|succeeded|exit(?:Code)?\s*[=:]\s*0|0\s+failed|fail(?:ed)?\s*[:=]\s*0|all\s+\d+\s+tests?\s+pass|ok\s*:\s*true)\b|全部通过|测试通过|验证通过|构建成功|已通过)/iu
// A positive verdict must never hide a conflicting one for the same requirement.
const REVIEW_PRIORITY = new Map([['satisfied', 0], ['missing', 1], ['contradicted', 2], ['unverifiable', 3]])

function clean(value, max = MAX_REQUIREMENT_TEXT) {
  return String(value || '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function extractFileTargets(text) {
  const targets = new Set()
  FILE_TARGET_RE.lastIndex = 0
  for (const match of String(text || '').matchAll(FILE_TARGET_RE)) {
    const candidate = String(match[1] || '').trim().replace(/^[./\\]+/u, '')
    if (!candidate || /^https?:/iu.test(candidate)) continue
    targets.add(candidate.toLowerCase())
  }
  return [...targets]
}

function extractErrorCodes(text) {
  const codes = new Set()
  ERROR_CODE_RE.lastIndex = 0
  for (const match of String(text || '').matchAll(ERROR_CODE_RE)) {
    const code = String(match[0] || '').trim()
    if (code) codes.add(code)
  }
  return [...codes]
}

function classifyRequirementKind(text, fileTargets, errorCodes) {
  if (TEST_CHECK_RE.test(text)) return 'test_check'
  if (PRESERVE_RE.test(text)) return 'preserve'
  if (errorCodes.length > 0) return 'error_code'
  if (fileTargets.length > 0 || DELIVERABLE_RE.test(text)) return 'deliverable'
  return 'behavior'
}

const CHECK_START_RE = new RegExp(`^(?:类型)?${TEST_CHECK_RE.source}`, 'iu')

// Only split a conjunction when it introduces another explicit check.
function splitCheckInstructions(text) {
  const parts = []
  let start = 0
  for (const match of text.matchAll(/(?:\.\s+|[,，]\s*|\band\s+)(?:then\s+)?/giu)) {
    const next = match.index + match[0].length
    if (!CHECK_START_RE.test(text.slice(next, next + MAX_REQUIREMENT_TEXT))) continue
    parts.push(text.slice(start, match.index))
    start = next
  }
  parts.push(text.slice(start))
  return parts
}

function splitObjectiveClauses(objective = '') {
  const raw = String(objective || '').trim()
  if (!raw) return []
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, '').trim())
    .filter(Boolean)
  const clauses = []
  for (const line of lines) {
    const parts = line.split(/[;；。]+|(?:[,，]\s*(?=(?:并且|而且|同时|且|并|不要|不得|保留|确保|保证)))/u)
    for (const part of parts.flatMap(splitCheckInstructions)) {
      const cleaned = clean(part)
      const minLen = /[\u3400-\u9fff]/u.test(cleaned) ? 4 : 6
      if (cleaned.length >= minLen) clauses.push(cleaned)
    }
  }
  return clauses.slice(0, MAX_OBJECTIVE_CLAUSES)
}

/**
 * Deterministically extract bounded structured requirements from explicit
 * acceptance criteria and multi-clause user objectives.
 */
export function extractObjectiveRequirements(objective = '', acceptanceCriteria = []) {
  const requirements = []
  const seenNormalized = new Set()

  const pushRequirement = (rawText, source) => {
    const text = clean(rawText)
    if (!text) return
    const key = text.toLowerCase()
    if (seenNormalized.has(key)) return
    seenNormalized.add(key)
    const fileTargets = extractFileTargets(text)
    const errorCodes = extractErrorCodes(text)
    const kind = classifyRequirementKind(text, fileTargets, errorCodes)
    requirements.push(Object.freeze({
      id: `R${requirements.length + 1}`,
      text,
      kind,
      source,
      fileTargets: Object.freeze(fileTargets),
      errorCodes: Object.freeze(errorCodes),
    }))
  }

  for (const criterion of (Array.isArray(acceptanceCriteria) ? acceptanceCriteria : []).slice(0, MAX_EXPLICIT_REQUIREMENTS)) {
    pushRequirement(criterion, 'acceptance_criteria')
  }

  for (const clause of splitObjectiveClauses(objective)) {
    const fileTargets = extractFileTargets(clause)
    const errorCodes = extractErrorCodes(clause)
    const alreadyCoveredByCriteria = requirements.length > 0
      && (!TEST_CHECK_RE.test(clause) || requirements.some((r) => r.kind === 'test_check' && checkFamily(r.text) === checkFamily(clause)))
      && (!PRESERVE_RE.test(clause) || requirements.some((r) => r.kind === 'preserve'))
      && errorCodes.every((code) => requirements.some((r) => r.errorCodes.includes(code)))
      && fileTargets.every((target) => requirements.some((r) => r.fileTargets.includes(target)))
    if (alreadyCoveredByCriteria) continue
    const isStructuredClause = TEST_CHECK_RE.test(clause)
      || PRESERVE_RE.test(clause)
      || errorCodes.length > 0
      || fileTargets.length > 0
      || requirements.length === 0
    if (isStructuredClause) pushRequirement(clause, 'objective')
  }

  return Object.freeze(requirements)
}

function isForeignOrStaleRecord(item, expectedScope = null) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  if (item.stale === true || item.invalidated === true) return true
  if (!expectedScope || typeof expectedScope !== 'object') return false
  for (const field of ['jobId', 'turnId', 'sessionId']) {
    const expected = clean(expectedScope[field], 160)
    const actual = clean(item[field], 160)
    if (expected && actual && actual !== expected) return true
  }
  return false
}

function evidenceRecordText(item) {
  if (typeof item === 'string') return item.trim()
  if (!item || typeof item !== 'object') return ''
  return [
    item.type,
    item.command,
    item.path,
    item.filename,
    item.artifactId,
    item.status,
    item.summary,
    item.output,
    item.diagnostic,
    item.detail,
  ].filter(Boolean).join(' ')
}

function parseEvidenceJson(raw) {
  if (raw && typeof raw === 'object') return raw
  try { return JSON.parse(String(raw || '')) } catch { return null }
}

function collectFileEvidence(entries, verifiedFiles) {
  const touched = new Set(verifiedFiles)
  const outputs = new Set(verifiedFiles)
  for (const entry of entries) {
    if (entry?.succeeded !== true) continue
    const name = entry.tool
    const artifact = typeof name === 'string' && name.startsWith('create_')
      && Object.hasOwn(BUILTIN_ARTIFACT_TOOL_SPECS, name)
    if (!artifact && !BUILTIN_FILE_EDIT_TOOL_NAMES.includes(name)) continue

    const args = parseEvidenceJson(entry.arguments)
    const result = parseEvidenceJson(entry.result)
    if (args?.dry_run || result?.dry_run || result?.ok === false || result?.executed === false) continue
    const call = { name, args }
    const removed = extractPatchDeletionTargets(call, result)
    for (const path of removed) {
      touched.add(path)
      for (const output of outputs) {
        if (targetsMatch(path, output)) outputs.delete(output)
      }
    }
    const paths = extractMutationTargets(call, result)
    paths.delete(PROJECT_SCOPE_TARGET)
    if (result?.localPath) paths.add(result.localPath)
    if (!paths.size && artifact && result?.filename) paths.add(result.filename)
    if (!paths.size && artifact && args?.output_path && !Array.isArray(result?.changedPaths)) {
      paths.add(args.output_path)
    }
    for (const path of paths) {
      if (removed.has(path) && !Array.isArray(result?.changes)) continue
      outputs.add(path)
      if (result?.changed !== false) touched.add(path)
    }
  }
  return { outputs, touched }
}

function gitOutputPaths(text) {
  const paths = []
  let inHunk = false
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) inHunk = false
    if (line.startsWith('@@')) inHunk = true
    if (inHunk) continue
    const header = /^(?:---|\+\+\+)\s+(.+?)(?:\t.*)?$/u.exec(line)
    const status = /^[ MADRCUT?!]{1,2}\s+(.+)$/u.exec(line)
    const rename = /^(?:rename|copy) (?:from|to) (.+)$/u.exec(line)
    if (header) paths.push(header[1].replace(/^"?([ab])\//u, ''))
    else if (status) paths.push(...status[1].split(' -> '))
    else if (rename) paths.push(rename[1])
    else if (/^[\p{L}\p{N}_./\\-]+\.[A-Za-z0-9]{1,8}$/u.test(line.trim())) paths.push(line.trim())
  }
  return paths.map(value => value.replace(/^"|"$/gu, '')).filter(value => value && value !== '/dev/null')
}

function extractGitDiffChangedPaths(toolEvidence = []) {
  const paths = []
  let observed = false
  for (const entry of toolEvidence) {
    if (entry?.succeeded !== true) continue
    const tool = String(entry?.tool || '')
    const command = parseEvidenceJson(entry.arguments)?.command ?? entry.arguments
    if (!['git_diff', 'git_status'].includes(tool)
      && !(SHELL_TOOL_NAMES.has(tool) && /\bgit\s+(?:diff|status)\b/iu.test(command))) continue
    const parsed = parseEvidenceJson(entry.result)
    const text = parsed?.stdout ?? parsed?.diff ?? parsed?.porcelain ?? (parsed ? null : entry.result)
    const files = Array.isArray(parsed?.files) ? parsed.files : []
    for (const file of files) {
      if (typeof file === 'string') paths.push(file)
      if (file?.path) paths.push(file.path)
      if (file?.originalPath) paths.push(file.originalPath)
    }
    if (typeof text === 'string') paths.push(...gitOutputPaths(text))
    if (parsed?.clean === true || (typeof text === 'string' && !text.trim()) || Array.isArray(parsed?.files)) observed = true
  }
  return { observed, paths }
}

function targetMatchedInPaths(target, paths) {
  const norm = String(target || '').replaceAll('\\', '/').replace(/^\.\//u, '').toLowerCase()
  const hasDirectory = norm.includes('/')
  return paths.some((candidate) => {
    const lower = String(candidate || '').replaceAll('\\', '/').replace(/^\.\//u, '').toLowerCase()
    if (!lower) return false
    if (lower === norm) return true
    const absolute = /^(?:[a-z]:\/|\/)/u.test(lower)
    return (!hasDirectory || absolute) && lower.endsWith(`/${norm}`)
  })
}

function evaluateSingleRequirementCoverage(req, signals) {
  const {
    deliverablePool,
    mutatedPaths = [],
    gitDiffObserved = false,
    toolEvidence,
    latestChecks,
    passingEvidenceLines,
  } = signals

  if (req.kind === 'test_check') {
    const family = checkFamily(req.text)
    const matches = value => family === 'check' || checkFamily(value) === family
    const checks = family === 'check' ? [...latestChecks.values()] : [latestChecks.get(family)]
    const failedTool = checks.find(entry => entry?.succeeded === false)
    const failedHostChecks = signals.failedHostChecks.filter(check => matches(check.kind || check.command))
    const failingEvidenceLines = signals.failingEvidenceLines.filter(line => matches(line) || checkFamily(line) === 'check')
    if (failedHostChecks.length > 0) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'contradicted',
        reason: `Host verification check failed (${failedHostChecks.map((c) => c.kind || c.status).join(', ')}).`,
      })
    }
    if (failedTool) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'contradicted',
        reason: `Latest check tool (${failedTool.tool}) failed.`,
      })
    }
    if (failingEvidenceLines.length > 0 && !checks.some(entry => entry?.succeeded === true)) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'contradicted',
        reason: `Evidence reports check failure: ${clean(failingEvidenceLines[0], 180)}`,
      })
    }
    if (signals.passedHostChecks.some(check => matches(check.kind || check.command))
      || checks.some(entry => entry?.succeeded === true) || passingEvidenceLines.some(matches)) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'verified',
        reason: 'Grounded passing verification/test evidence observed.',
      })
    }
    return Object.freeze({
      id: req.id,
      kind: req.kind,
      status: 'unverified',
      reason: 'No passing test or verification receipt was recorded.',
    })
  }

  if (req.kind === 'deliverable') {
    if (req.fileTargets.length > 0) {
      const missingTargets = req.fileTargets.filter((target) => !targetMatchedInPaths(target, deliverablePool))
      if (missingTargets.length === 0) {
        return Object.freeze({
          id: req.id,
          kind: req.kind,
          status: 'verified',
          reason: `Deliverable targets grounded (${req.fileTargets.join(', ')}).`,
        })
      }
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'contradicted',
        reason: `Required deliverable target(s) not found in verified receipts/artifacts: ${missingTargets.join(', ')}.`,
      })
    }
    if (deliverablePool.length > 0) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'verified',
        reason: 'At least one persisted artifact or verified local file receipt exists.',
      })
    }
    return Object.freeze({
      id: req.id,
      kind: req.kind,
      status: 'unverified',
      reason: 'Deliverable mentioned without a concrete filename target; requires reviewer verification against outputs.',
    })
  }

  if (req.kind === 'error_code') {
    const combinedPassing = [
      ...passingEvidenceLines,
      ...toolEvidence.filter((e) => e?.succeeded === true).map((e) => `${e.arguments} ${e.result}`),
    ].join('\n')
    const matchedCodes = req.errorCodes.filter((code) => combinedPassing.includes(code))
    if (matchedCodes.length === req.errorCodes.length && matchedCodes.length > 0) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'verified',
        reason: `Observed required code(s) in passing receipts: ${matchedCodes.join(', ')}.`,
      })
    }
    return Object.freeze({
      id: req.id,
      kind: req.kind,
      status: 'unverified',
      reason: `Required error/status code(s) not directly observed in passing evidence: ${req.errorCodes.join(', ')}.`,
    })
  }

  if (req.kind === 'preserve' && req.fileTargets.length > 0) {
    const touched = req.fileTargets.filter((target) => targetMatchedInPaths(target, mutatedPaths))
    if (touched.length > 0) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'contradicted',
        reason: `Preserved file target(s) were modified: ${touched.join(', ')}.`,
      })
    }
    if (gitDiffObserved || mutatedPaths.length > 0) {
      return Object.freeze({
        id: req.id,
        kind: req.kind,
        status: 'verified',
        reason: `Preserved file target(s) remained unmodified (${req.fileTargets.join(', ')}).`,
      })
    }
  }

  return Object.freeze({
    id: req.id,
    kind: req.kind,
    status: 'unverified',
    reason: 'Semantic behavior requires independent verification against concrete evidence.',
  })
}

/**
 * Deterministically ground each extracted requirement against non-stale,
 * in-scope host evidence (verification checks, tool receipts, artifacts, and
 * verified local files). Never invents verification where evidence is absent.
 */
export function verifyRequirementEvidenceCoverage(requirements = [], context = {}) {
  const list = Array.isArray(requirements) ? requirements : []
  const expectedScope = context.expectedScope || null
  let rejectedForeignOrStale = 0
  function inScope(items) {
    if (!Array.isArray(items)) return []
    return items.filter((item) => {
      if (!isForeignOrStaleRecord(item, expectedScope)) return true
      rejectedForeignOrStale += 1
      return false
    })
  }

  const trustedEvidenceTexts = inScope(context.evidence).map(evidenceRecordText).filter(Boolean)
  const trustedChecks = inScope(context.taskVerification?.checks).filter(check => check && typeof check === 'object')
  const toolEvidence = inScope(context.toolEvidence)
  const artifactIds = inScope(context.artifactIds).map((id) => clean(id, 200)).filter(Boolean)
  const verifiedFiles = inScope(context.verifiedLocalFiles)
    .map((file) => clean(typeof file === 'string' ? file : (file?.path || file?.filename || ''), 300)).filter(Boolean)
  const { outputs, touched } = collectFileEvidence(toolEvidence, verifiedFiles)
  const gitDiffInfo = extractGitDiffChangedPaths(toolEvidence)
  const isPassStatus = (s) => ['pass', 'passed', 'success', 'succeeded', 'complete', 'completed', 'ok'].includes(String(s || '').toLowerCase())
  const signals = {
    deliverablePool: [...artifactIds, ...outputs],
    mutatedPaths: [...touched, ...gitDiffInfo.paths],
    gitDiffObserved: gitDiffInfo.observed,
    toolEvidence,
    latestChecks: latestCheckEvidence(toolEvidence),
    failedHostChecks: trustedChecks.filter((check) => !isPassStatus(check.status)),
    passedHostChecks: trustedChecks.filter((check) => isPassStatus(check.status)),
    failingEvidenceLines: trustedEvidenceTexts.filter(isFailingText),
    passingEvidenceLines: trustedEvidenceTexts.filter((line) => EVIDENCE_PASS_RE.test(line) && !isFailingText(line)),
  }

  const coverage = list.map((req) => evaluateSingleRequirementCoverage(req, signals))
  const summary = Object.freeze({
    total: coverage.length,
    verified: coverage.filter((c) => c.status === 'verified').length,
    unverified: coverage.filter((c) => c.status === 'unverified').length,
    contradicted: coverage.filter((c) => c.status === 'contradicted').length,
    rejectedForeignOrStale,
  })
  return Object.freeze({
    requirements: Object.freeze(list),
    coverage: Object.freeze(coverage),
    summary,
  })
}

export function normalizeRequirementVerdicts(raw) {
  if (!Array.isArray(raw)) return []
  const byId = new Map()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = clean(item.id, 32).toUpperCase()
    const status = clean(item.status, 32).toLowerCase()
    if (!id || !REVIEW_PRIORITY.has(status)) continue
    const previous = byId.get(id)
    if (previous && REVIEW_PRIORITY.get(previous.status) >= REVIEW_PRIORITY.get(status)) continue
    if (!previous && byId.size >= MAX_EXPLICIT_REQUIREMENTS + MAX_OBJECTIVE_CLAUSES) continue
    byId.set(id, Object.freeze({
      id,
      status,
      ...(clean(item.evidence, 300) ? { evidence: clean(item.evidence, 300) } : {}),
      ...(clean(item.reason, 300) ? { reason: clean(item.reason, 300) } : {}),
    }))
  }
  return Object.freeze([...byId.values()])
}

/**
 * Reconcile an independent reviewer's acceptance decision with per-requirement
 * verdicts and deterministic host evidence coverage. Fails closed: any missing,
 * contradicted, omitted, or host-contradicted requirement overrides `pass`.
 */
export function reconcileSemanticReviewVerdict(acceptance, {
  requirements = [],
  coverageResult = null,
  requireExplicitVerdicts = false,
} = {}) {
  if (!acceptance || typeof acceptance !== 'object') return acceptance
  const reqList = Array.isArray(requirements) ? requirements : []
  const verdicts = normalizeRequirementVerdicts(acceptance.requirementVerdicts)
  const verdictById = new Map(verdicts.map((entry) => [entry.id, entry]))
  const coverageEntries = Array.isArray(coverageResult?.coverage) ? coverageResult.coverage : []
  const coverageById = new Map(coverageEntries.map((entry) => [entry.id, entry]))

  const requiredIds = new Set(reqList.map(req => req.id))
  const lacksCheckReceipt = req => requireExplicitVerdicts && req.kind === 'test_check'
    && coverageById.get(req.id)?.status === 'unverified'
  const vetoIssues = []
  let blockedVeto = false

  // 1. Deterministic host contradictions always veto a rubber-stamp `pass`.
  if (acceptance.verdict === 'pass') {
    for (const entry of coverageEntries) {
      if (entry.status === 'contradicted') {
        vetoIssues.push(`host_evidence_contradicts_${entry.id}: ${entry.reason}`)
      }
    }
  }

  // 2. When reviewer supplies per-requirement verdicts, enforce complete and consistent satisfaction.
  if (verdicts.length > 0 && acceptance.verdict === 'pass') {
    for (const verdict of verdicts) {
      if (requireExplicitVerdicts && !requiredIds.has(verdict.id)) {
        vetoIssues.push(`unknown_requirement_verdict_${verdict.id}: reviewer returned an unknown requirement ID`)
      }
      if (verdict.status === 'missing' || verdict.status === 'contradicted') {
        vetoIssues.push(`requirement_${verdict.status}_${verdict.id}: ${verdict.reason || 'unmet requirement'}`)
      } else if (verdict.status === 'unverifiable') {
        blockedVeto = true
        vetoIssues.push(`requirement_unverifiable_${verdict.id}: ${verdict.reason || 'cannot be verified'}`)
      }
    }
    for (const req of reqList) {
      if ((requireExplicitVerdicts || req.source === 'acceptance_criteria') && !verdictById.has(req.id)) {
        vetoIssues.push(`missing_requirement_verdict_${req.id}: reviewer omitted requirement "${req.text}"`)
      } else if (lacksCheckReceipt(req) && verdictById.get(req.id)?.status === 'satisfied') {
        vetoIssues.push(`missing_check_evidence_${req.id}: no passing receipt for "${req.text}"`)
      }
    }
  } else if (requireExplicitVerdicts && reqList.length > 0 && acceptance.verdict === 'pass') {
    vetoIssues.push('missing_requirement_verdicts: reviewer returned pass without per-requirement verdicts')
  }

  const missingIds = reqList.filter(req => {
    const verdict = verdictById.get(req.id)
    if (!verdict) return requireExplicitVerdicts || (verdicts.length > 0 && req.source === 'acceptance_criteria')
    return verdict.status === 'missing' || verdict.status === 'unverifiable' || lacksCheckReceipt(req)
  }).map(req => req.id)
  const contradictedIds = [...new Set([
    ...verdicts.filter((v) => v.status === 'contradicted').map((v) => v.id),
    ...coverageEntries.filter((c) => c.status === 'contradicted').map((c) => c.id),
  ])]
  const overridden = vetoIssues.length > 0 && acceptance.verdict === 'pass'

  const semanticAcceptance = Object.freeze({
    requirementsCount: reqList.length,
    satisfiedCount: reqList.filter(req => verdictById.get(req.id)?.status === 'satisfied'
      && coverageById.get(req.id)?.status !== 'contradicted' && !lacksCheckReceipt(req)).length,
    missingIds: Object.freeze(missingIds),
    contradictedIds: Object.freeze(contradictedIds),
    overridden,
    ...(verdicts.length > 0 ? { requirementVerdicts: verdicts } : {}),
  })

  if (!overridden) {
    return {
      ...acceptance,
      ...(reqList.length > 0 || verdicts.length > 0 ? { semanticAcceptance } : {}),
    }
  }

  return {
    ...acceptance,
    verdict: blockedVeto ? 'blocked' : 'fixable',
    summary: `Per-requirement semantic acceptance rejected pass (${vetoIssues.length} unmet/contradicted requirement(s)).`,
    issues: [...new Set([...(Array.isArray(acceptance.issues) ? acceptance.issues : []), ...vetoIssues])].slice(0, 50),
    source: 'semantic_acceptance_reconciler',
    semanticAcceptance,
  }
}
