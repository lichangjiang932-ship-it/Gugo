#!/usr/bin/env node
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateHarborEvidence } from '../shared/officialEvidence.mjs'
import { readEvidenceFile } from '../shared/readEvidenceFile.mjs'

/** Offline readback; the caller owns and records the actual upstream process. */
export async function inspectHarborResult({ manifestFile, resultFile, executionFile }) {
  const [manifest, job, execution] = await Promise.all([manifestFile, resultFile, executionFile].map(readEvidenceFile))
  const receipt = execution?.report
  const bound = !!manifest && !!job && receipt?.resultSha256 === job.sha256
    && receipt?.manifestSha256 === manifest.sha256
  const official = evaluateHarborEvidence({
    expectedIds: manifest?.report?.taskIds,
    runId: receipt?.jobId,
    report: bound ? job.report : null,
    execution: { exitCode: receipt?.exitCode, timedOut: receipt?.timedOut },
    source: { jobId: receipt?.jobId ?? null, manifestSha256: manifest?.sha256 ?? null,
      reportSha256: job?.sha256 ?? null, bound },
  })
  return { dataset: manifest?.report?.dataset ?? null, scope: 'third_party_pilot',
    officialHarnessEvaluated: official.status === 'complete', isOfficialLeaderboardScore: false, official }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [manifestFile, resultFile, executionFile] = process.argv.slice(2)
  if (!manifestFile || !resultFile || !executionFile) {
    console.error('Usage: node inspect-harbor-result.mjs <task-manifest.json> <upstream-result.json> <execution-receipt.json>')
    process.exitCode = 2
  } else {
    const report = await inspectHarborResult({ manifestFile, resultFile, executionFile })
    console.log(JSON.stringify(report, null, 2))
    if (!report.officialHarnessEvaluated) process.exitCode = 1
  }
}
