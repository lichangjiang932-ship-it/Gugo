import fs from 'node:fs/promises'
import path from 'node:path'
import { spawnCaptured } from '../shared/runGugoTask.mjs'
import {
  encodeScoringJsonl,
  loadSweBenchDatasetRows,
  normalizeSweBenchInstance,
  parseSweBenchPredictions,
  selectStratifiedSubset,
  validatePredictionRecord,
} from './datasetLoader.mjs'
import { evaluateOfficialSweBenchRun } from './evaluateOfficialRun.mjs'
import { readEvidenceFile, sha256 } from '../shared/readEvidenceFile.mjs'
import { FULL_GIT_OID } from './sweBenchGit.mjs'

export const SCORING_DATASET_FORMAT = 'canonical_jsonl_v1'
export const DEFAULT_SWE_TIMEOUT_MS = 20 * 60 * 1000
const MIN_SWE_TIMEOUT_MS = 10_000
// The official scorer's process watchdog can use twice the configured deadline.
const MAX_SWE_TIMEOUT_MS = Math.floor(2_147_483_647 / 2)

export function requireSweTimeoutMs(value) {
  if (!Number.isSafeInteger(value) || value < MIN_SWE_TIMEOUT_MS || value > MAX_SWE_TIMEOUT_MS) {
    throw Object.assign(new RangeError(`--timeout-ms requires an integer from ${MIN_SWE_TIMEOUT_MS} to ${MAX_SWE_TIMEOUT_MS} milliseconds`), {
      code: 'SWE_TIMEOUT_INVALID',
    })
  }
  return value
}

export function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/iu.test(value)
}

/** Validate and fingerprint a comparison cohort without checkout, model or evaluator I/O. */
export async function planSweBenchSuite({ dataset, datasetName = 'SWE-bench/SWE-bench_Verified', datasetVersion = 'verified',
  subsetSize, subsetSeed = 'gugo-swebench-verified-100-v1', expectedContentSha256 = '', expectedScoringDatasetSha256 = '' } = {}) {
  const rawRows = Array.isArray(dataset) ? dataset : await loadSweBenchDatasetRows(dataset)
  const allInstances = rawRows.map(normalizeSweBenchInstance)
  if (!allInstances.length) throw new Error('SWE-bench dataset must contain at least one instance')
  const size = subsetSize ?? Math.min(100, allInstances.length)
  if (!Number.isSafeInteger(size) || size < 0 || size > allInstances.length) {
    throw new Error('SWE-bench subset size must be an integer within the dataset; use exactly 0 for the full dataset')
  }
  const ids = new Set()
  for (const row of allInstances) {
    if (!/^[a-z0-9][a-z0-9._-]{0,159}$/iu.test(row?.instance_id || '') || ids.has(row.instance_id.toLowerCase())) {
      throw new Error('SWE-bench dataset has an invalid or duplicate instance ID')
    }
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/iu.test(row.repo || '')) throw new Error('SWE-bench dataset has an invalid repository')
    if (!FULL_GIT_OID.test(row.base_commit || '')) throw new Error('SWE-bench dataset requires full base commit IDs')
    if (typeof row.problem_statement !== 'string' || !row.problem_statement.trim()) throw new Error('SWE-bench problem statement is missing')
    ids.add(row.instance_id.toLowerCase())
  }
  const selection = selectStratifiedSubset(allInstances, { size, seed: subsetSeed })
  const instanceContentSha256 = sha256(JSON.stringify([datasetName, datasetVersion, selection.instances.map((row) => [
    row.instance_id, row.repo, row.base_commit.toLowerCase(), row.problem_statement, row.hints_text || '', row.test_patch || '',
    row.version || '', row.environment_setup_commit || '', row.FAIL_TO_PASS ?? [], row.PASS_TO_PASS ?? [],
  ])]))
  if (expectedContentSha256 && expectedContentSha256.toLowerCase() !== instanceContentSha256) {
    throw new Error('SWE-bench selected task content does not match the pinned SHA-256')
  }
  const instanceIds = selection.instances.map(row => row.instance_id)
  const rawById = new Map(allInstances.map((row, index) => [row.instance_id, rawRows[index]]))
  const scoringDataset = encodeScoringJsonl(instanceIds.map(id => rawById.get(id)))
  const scoringDatasetSha256 = sha256(scoringDataset)
  if (expectedScoringDatasetSha256 && expectedScoringDatasetSha256.toLowerCase() !== scoringDatasetSha256) {
    throw new Error('SWE-bench selected rows do not match the pinned scoring dataset SHA-256')
  }
  return { selection, scoringDataset, manifest: {
    datasetName, datasetVersion, subsetPolicy: selection.subsetPolicy, subsetSeed: selection.seed,
    subsetFingerprint: selection.subsetFingerprint, instanceContentSha256, totalSourceInstances: allInstances.length,
    scoringDatasetSha256, scoringDatasetFormat: SCORING_DATASET_FORMAT,
    selectedCount: selection.instances.length, repoDistribution: selection.repoDistribution, instanceIds,
  } }
}

function readScoreManifest(manifest) {
  const { datasetName, datasetVersion, instanceIds, selectedCount, instanceContentSha256, subsetFingerprint,
    scoringDatasetSha256, scoringDatasetFormat } = manifest || {}
  const pinned = Object.hasOwn(manifest || {}, 'instanceContentSha256')
  const scoringPinned = scoringDatasetSha256 !== undefined || scoringDatasetFormat !== undefined
  if (typeof datasetName !== 'string' || !datasetName.trim() || typeof datasetVersion !== 'string' || !datasetVersion.trim()
      || !Array.isArray(instanceIds) || !instanceIds.length || selectedCount !== instanceIds.length) {
    throw new Error('Invalid SWE-bench score manifest: dataset identity and selected instance IDs are required')
  }
  if (pinned && !isSha256(instanceContentSha256)) throw new Error('Invalid SWE-bench score manifest content SHA-256')
  if (scoringPinned && (!pinned || !isSha256(scoringDatasetSha256) || scoringDatasetFormat !== SCORING_DATASET_FORMAT)) {
    throw new Error('Invalid SWE-bench score manifest scoring dataset SHA-256 or format')
  }
  return { datasetName, datasetVersion, instanceIds, subsetFingerprint,
    cohortBinding: scoringPinned ? 'manifest_content_and_scoring' : pinned ? 'task_content_only' : 'legacy_ids_only',
    expectedContentSha256: instanceContentSha256, expectedScoringDatasetSha256: scoringDatasetSha256,
  }
}

function selectedScoringRows(rawRows, instanceIds) {
  const available = new Map()
  for (const row of rawRows) {
    const id = row?.instance_id
    if (typeof id !== 'string' || !id || id !== id.trim() || available.has(id.toLowerCase())) {
      throw new Error('SWE-bench scoring dataset contains an invalid or duplicate instance ID')
    }
    available.set(id.toLowerCase(), row)
  }
  return instanceIds.map(id => {
    const row = typeof id === 'string' ? available.get(id.toLowerCase()) : null
    if (!row || row.instance_id !== id) throw new Error('SWE-bench scoring dataset does not contain every manifest instance')
    const normalized = normalizeSweBenchInstance(row)
    if (row.repo !== normalized.repo || row.base_commit !== normalized.base_commit || typeof row.problem_statement !== 'string'
        || normalized.repo.split('/').some(part => part === '.' || part === '..')) {
      throw new Error('SWE-bench scoring dataset has invalid selected row fields')
    }
    return row
  })
}

export function isPredictionModelTag(tag, inputPredictionFormat) {
  if (tag.trim() !== tag || tag.split(/[/\\]/u).some(part => part === '.' || part === '..')) return false
  if (inputPredictionFormat === 'jsonl') {
    return /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,159}$/u.test(tag) && tag.split('/').every(Boolean)
  }
  // Reference agents can emit a local serving model path as a label. This is
  // metadata only; never resolve it as a file or accept endpoint URLs here.
  return /^[\p{L}\p{N}/][\p{L}\p{M}\p{N} _./\\:@+-]{0,255}$/u.test(tag) && !tag.includes('://')
}

function portableScoringTag(modelTag) {
  // Upstream replaces slashes and uses the result as a directory or report filename.
  const stem = modelTag.replaceAll('/', '__')
  const deviceName = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/iu
  if (/^[A-Za-z0-9_.-]{1,160}$/u.test(stem) && modelTag.split('/').every(Boolean)
      && !stem.endsWith('.') && !deviceName.test(stem)) return modelTag
  return `score_${sha256(modelTag)}`
}

export function predictionSnapshot({ entries, inputPredictionFormat }, instanceIds) {
  const expected = new Set(instanceIds)
  const records = new Map()
  let modelTag
  for (const [key, row] of entries) {
    // The upstream scorer treats explicit JSON null and an empty patch equally.
    const record = validatePredictionRecord(inputPredictionFormat !== 'jsonl' && row?.model_patch === null
      ? { ...row, model_patch: '' } : row)
    const tag = record.model_name_or_path
    if (!isPredictionModelTag(tag, inputPredictionFormat) || (modelTag && modelTag !== tag)) {
      throw new Error('SWE-bench predictions require one consistent model tag with no URL or parent-path segments')
    }
    modelTag = tag
    if (key !== null && key !== record.instance_id) throw new Error('SWE-bench prediction map key must match its instance ID')
    if (!expected.has(record.instance_id) || records.has(record.instance_id)) {
      throw new Error('SWE-bench prediction has a duplicate or out-of-cohort instance ID')
    }
    records.set(record.instance_id, record)
  }
  if (records.size !== expected.size) throw new Error('SWE-bench predictions must include exactly one row per selected instance')
  const scoringTag = portableScoringTag(modelTag)
  const ordered = instanceIds.map(id => ({ ...records.get(id), model_name_or_path: scoringTag }))
  return { modelTag, scoringTag, predictions: encodeScoringJsonl(ordered),
    emptyPatchIds: ordered.filter(record => record.model_patch === '').map(record => record.instance_id) }
}

async function prepareExistingScore({ dataset, manifestPath, predictionsPath }) {
  const [manifestFile, rawRows, predictionBytes] = await Promise.all([
    readEvidenceFile(manifestPath), loadSweBenchDatasetRows(dataset), fs.readFile(predictionsPath),
  ])
  const pinned = readScoreManifest(manifestFile?.report)
  const selected = selectedScoringRows(rawRows, pinned.instanceIds)
  const { manifest, scoringDataset } = await planSweBenchSuite({ ...pinned, dataset: selected, subsetSize: 0 })
  if (pinned.subsetFingerprint !== manifest.subsetFingerprint) throw new Error('SWE-bench score manifest subset fingerprint does not match the dataset')
  const predictionText = new TextDecoder('utf-8', { fatal: true }).decode(predictionBytes)
  const source = parseSweBenchPredictions(predictionText, { jsonFile: path.extname(predictionsPath).toLowerCase() === '.json' })
  const { predictions, modelTag, scoringTag, emptyPatchIds } = predictionSnapshot(source, manifest.instanceIds)
  return { snapshot: { dataset: scoringDataset, predictions, emptyPatchIds }, modelTag, scoringTag, evidence: {
    datasetName: manifest.datasetName, datasetVersion: manifest.datasetVersion, cohortBinding: pinned.cohortBinding,
    instanceIds: manifest.instanceIds, selectedCount: manifest.selectedCount, subsetFingerprint: manifest.subsetFingerprint,
    instanceContentSha256: manifest.instanceContentSha256, manifestSha256: manifestFile.sha256,
    inputPredictionFormat: source.inputPredictionFormat, inputPredictionsSha256: sha256(predictionBytes),
    scoringModelNameOrPath: scoringTag, scoringPredictionsSha256: sha256(predictions),
    scoringDatasetSha256: manifest.scoringDatasetSha256, scoringDatasetFormat: manifest.scoringDatasetFormat,
  } }
}

/** No checkout, model runtime, or regeneration: score exactly the validated saved artifacts. */
export async function scoreExistingSweBenchRun({ dataset, manifestPath, predictionsPath, output, planOnly = false,
  pythonBin = 'python', evalWorkers = 4, timeoutMs = DEFAULT_SWE_TIMEOUT_MS, runHarness = spawnCaptured }) {
  requireSweTimeoutMs(timeoutMs)
  const { snapshot, modelTag, scoringTag, evidence } = await prepareExistingScore({ dataset, manifestPath, predictionsPath })
  const preflight = { scoreOnly: true, planOnly, modelRequests: 0, officialHarnessEvaluated: false,
    isOfficialLeaderboardScore: false, modelNameOrPath: modelTag, ...evidence }
  if (planOnly) return preflight
  await fs.mkdir(output, { recursive: true })
  const official = await evaluateOfficialSweBenchRun({ output, snapshot, expectedIds: evidence.instanceIds,
    modelTag: scoringTag, pythonBin, evalWorkers, timeoutMs, runHarness })
  const receiptFile = `${official.source.runId}/score_receipt.json`
  const result = { ...preflight, officialHarnessEvaluated: official.status === 'complete', official, receiptFile }
  await fs.writeFile(path.join(output, receiptFile), JSON.stringify(result, null, 2), { flag: 'wx' })
  return result
}

export async function evaluateGeneratedSweBenchRun({ output, scoringDataset, predictions, selectedIds, pythonBin, evalWorkers, timeoutMs, runHarness }) {
  const staged = predictionSnapshot({ entries: predictions.map(record => [null, record]), inputPredictionFormat: 'jsonl' }, selectedIds)
  return evaluateOfficialSweBenchRun({
    output, snapshot: { dataset: scoringDataset, predictions: staged.predictions, emptyPatchIds: staged.emptyPatchIds },
    expectedIds: selectedIds, modelTag: staged.scoringTag, pythonBin, evalWorkers, timeoutMs, runHarness,
  })
}

export async function writeSubsetManifest(output, manifest) {
  await fs.mkdir(output, { recursive: true })
  await fs.writeFile(path.join(output, 'subset_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
}
