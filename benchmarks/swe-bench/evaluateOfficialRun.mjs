import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sanitizeChildEnv } from '../../server/utils/sensitiveEnv.js'
import { evaluateSweBenchEvidence } from '../shared/officialEvidence.mjs'
import { readEvidenceFile, sha256 } from '../shared/readEvidenceFile.mjs'
import { spawnCaptured } from '../shared/runGugoTask.mjs'

const SCORER_OS_ENV_KEYS = new Set([
  'APPDATA', 'HOME', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'WINDIR',
])

function scorerEnvironment() {
  // Model credentials can use arbitrary names. Start with a fixed OS allowlist
  // instead of passing the whole generation environment through a name denylist.
  const inherited = Object.keys(process.env)
    .filter(key => SCORER_OS_ENV_KEYS.has(process.platform === 'win32' ? key.toUpperCase() : key))
    .map(key => [key, process.env[key]])
  return { ...sanitizeChildEnv({}, { sourceEnv: Object.fromEntries(inherited) }), PYTHONUTF8: '1' }
}

function resultCandidates(runDir, runId, modelTag) {
  const tag = modelTag.replaceAll('/', '__')
  return [
    path.join(runDir, 'logs', 'evaluation', runId, 'results.json'),
    path.join(runDir, 'logs', 'run_evaluation', runId, 'results.json'),
    ...(/^[A-Za-z0-9_.-]{1,160}$/u.test(tag) ? [path.join(runDir, `${tag}.${runId}.json`)] : []),
  ]
}

async function stageHarnessInputs(runDir, snapshot) {
  const predictionsFile = path.join(runDir, 'predictions.jsonl')
  const datasetArg = path.join(runDir, 'dataset.json')
  // SWE-bench v3.0.17 parses the whole dataset as JSON even with a .jsonl suffix.
  // Keep the manifest's canonical JSONL identity, but pass a JSON array to either loader.
  const datasetJson = `[\n${snapshot.dataset.trimEnd().split('\n').join(',\n')}\n]\n`
  await Promise.all([
    fs.writeFile(predictionsFile, snapshot.predictions, { flag: 'wx' }),
    fs.writeFile(datasetArg, datasetJson, { flag: 'wx' }),
  ])
  return { predictionsFile, datasetArg, predictionsSha256: sha256(snapshot.predictions),
    scoringDatasetSha256: sha256(snapshot.dataset), harnessDatasetSha256: sha256(datasetJson) }
}

async function matchesFileSha256(file, expected) {
  return fs.readFile(file).then(bytes => sha256(bytes) === expected, () => false)
}

function matchesScoringSnapshot(report, expectedIds, emptyPatchIds) {
  if (report?.total_instances !== expectedIds.length || !Array.isArray(report.incomplete_ids) || report.incomplete_ids.length !== 0) return false
  const actual = report.empty_patch_ids
  return Array.isArray(actual) && actual.length === emptyPatchIds.length && new Set(actual).size === actual.length
    && emptyPatchIds.every(id => actual.includes(id))
}

/** Only consume this invocation's upstream result. Never extract a score from stdout. */
export async function evaluateOfficialSweBenchRun({ output, expectedIds, modelTag,
  pythonBin, evalWorkers, timeoutMs, runHarness = spawnCaptured, snapshot }) {
  if (typeof snapshot?.dataset !== 'string' || !snapshot.dataset.trim() || typeof snapshot.predictions !== 'string'
    || !snapshot.predictions.trim() || !Array.isArray(snapshot.emptyPatchIds)) {
    throw new TypeError('Official SWE-bench scoring requires a pinned dataset and prediction snapshot')
  }
  const runId = `gugo_${randomUUID()}`
  const runDir = path.join(path.resolve(output), runId)
  await fs.mkdir(runDir)
  const { predictionsFile, datasetArg, predictionsSha256, scoringDatasetSha256, harnessDatasetSha256 } =
    await stageHarnessInputs(runDir, snapshot)
  const invocation = await runHarness(pythonBin, [
    '-m', 'swebench.harness.run_evaluation',
    '--dataset_name', datasetArg,
    '--predictions_path', predictionsFile,
    '--instance_ids', ...expectedIds,
    '--max_workers', String(evalWorkers),
    '--run_id', runId,
  ], { cwd: runDir, timeoutMs: Math.max(timeoutMs * 2, 60 * 60 * 1000),
    env: scorerEnvironment(),
  })
  const execution = { exitCode: invocation.code, timedOut: invocation.timedOut }
  const candidates = []
  if (execution.exitCode === 0 && execution.timedOut === false
      && await matchesFileSha256(predictionsFile, predictionsSha256)
      && await matchesFileSha256(datasetArg, harnessDatasetSha256)) {
    for (const file of resultCandidates(runDir, runId, modelTag)) {
      const evidence = await readEvidenceFile(file)
      if (evidence) candidates.push({ ...evidence, file })
    }
  }
  // Two different layouts for one run are ambiguous, not a reason to choose the higher score.
  const artifact = candidates.length === 1 ? candidates[0] : null
  const snapshotReportMatches = artifact ? matchesScoringSnapshot(artifact.report, expectedIds, snapshot.emptyPatchIds) : null
  const source = { runId, predictionsSha256, exitCode: execution.exitCode ?? null, timedOut: execution.timedOut === true,
    scoringDatasetSha256, harnessDatasetSha256, snapshotReportMatches,
    ...(artifact ? { reportFile: path.relative(output, artifact.file).split(path.sep).join('/'), reportSha256: artifact.sha256 } : {}),
  }
  return evaluateSweBenchEvidence({ expectedIds, execution, report: snapshotReportMatches === false ? null : artifact?.report, source })
}
