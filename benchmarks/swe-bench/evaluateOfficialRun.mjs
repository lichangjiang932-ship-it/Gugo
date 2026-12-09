import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { evaluateSweBenchEvidence } from '../shared/officialEvidence.mjs'
import { readEvidenceFile, sha256 } from '../shared/readEvidenceFile.mjs'
import { spawnCaptured } from '../shared/runGugoTask.mjs'

function resultCandidates(runDir, runId, modelTag) {
  const tag = modelTag.replaceAll('/', '__')
  return [path.join(runDir, 'logs', 'run_evaluation', runId, 'results.json'),
    ...(/^[A-Za-z0-9_.-]{1,160}$/u.test(tag) ? [path.join(runDir, `${tag}.${runId}.json`)] : [])]
}

/** Only consume this invocation's upstream result. Never extract a score from stdout. */
export async function evaluateOfficialSweBenchRun({ output, predictionsPath, expectedIds, datasetName, modelTag,
  pythonBin, evalWorkers, timeoutMs, runHarness = spawnCaptured }) {
  const runId = `gugo_${randomUUID()}`
  const runDir = path.join(path.resolve(output), runId)
  await fs.mkdir(runDir)
  const predictionsSha256 = sha256(await fs.readFile(predictionsPath))
  const invocation = await runHarness(pythonBin, [
    '-m', 'swebench.harness.run_evaluation',
    '--dataset_name', datasetName,
    '--predictions_path', path.resolve(predictionsPath),
    '--instance_ids', ...expectedIds,
    '--max_workers', String(evalWorkers),
    '--run_id', runId,
  ], { cwd: runDir, timeoutMs: Math.max(timeoutMs * 2, 60 * 60 * 1000) })
  const execution = { exitCode: invocation.code, timedOut: invocation.timedOut }
  const candidates = []
  if (execution.exitCode === 0 && execution.timedOut === false
      && sha256(await fs.readFile(predictionsPath).catch(() => Buffer.alloc(0))) === predictionsSha256) {
    for (const file of resultCandidates(runDir, runId, modelTag)) {
      const evidence = await readEvidenceFile(file)
      if (evidence) candidates.push({ ...evidence, file })
    }
  }
  // Two different layouts for one run are ambiguous, not a reason to choose the higher score.
  const artifact = candidates.length === 1 ? candidates[0] : null
  const source = { runId, predictionsSha256, exitCode: execution.exitCode ?? null, timedOut: execution.timedOut === true,
    ...(artifact ? { reportFile: path.relative(output, artifact.file).split(path.sep).join('/'), reportSha256: artifact.sha256 } : {}),
  }
  return evaluateSweBenchEvidence({ expectedIds, execution, report: artifact?.report, source })
}
