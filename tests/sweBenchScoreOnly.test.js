import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { sha256 } from '../benchmarks/shared/readEvidenceFile.mjs'
import * as swe from '../benchmarks/swe-bench/run-swe-bench.mjs'

const entry = fileURLToPath(new URL('../benchmarks/swe-bench/run-swe-bench.mjs', import.meta.url))
const ids = ['fixture__project-1', 'fixture__project-2']
const rows = [...ids, 'fixture__project-3'].map(instance_id => ({
  instance_id, repo: 'fixture/project', base_commit: 'a'.repeat(40), problem_statement: `修复 ${instance_id}\u2028下一行`,
  version: '1.0', test_patch: 'held-out test fixture', patch: 'oracle patch fixture',
  FAIL_TO_PASS: '["failing_test"]', PASS_TO_PASS: '["passing_test"]',
  image: 'fixture-image', eval_script: 'echo fixture', log_parser: 'fixture-parser', eval_type: 'fixture-type',
  image_assets: { fixture: { nested: true } },
}))
const predictions = ids.map((instance_id, index) => ({
  instance_id, model_name_or_path: 'fixture/reference', model_patch: index === 0 ? 'synthetic change; not executed\u0085\u2029' : '',
}))
const jsonl = values => `${values.map(value => JSON.stringify(value)).join('\n')}\n`
const parseJsonl = text => text.trim().split('\n').map(line => JSON.parse(line))

async function scoreFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swe-score-fixture-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const opts = { dataset: path.join(dir, '题集.json'), manifestPath: path.join(dir, 'manifest.json'),
    predictionsPath: path.join(dir, '预测.jsonl'), output: path.join(dir, 'score'), pythonBin: path.join(dir, 'never-spawn-this') }
  const { manifest } = await swe.planSweBenchSuite({ dataset: rows.slice(0, 2), subsetSize: 0 })
  await Promise.all([
    fs.writeFile(opts.dataset, JSON.stringify({ rows: [...rows].reverse().map(row => ({ row })) })),
    fs.writeFile(opts.manifestPath, JSON.stringify(manifest)),
    fs.writeFile(opts.predictionsPath, jsonl([...predictions].reverse())),
  ])
  const cli = (...args) => spawnSync(process.execPath, [entry, '--score-only', '--dataset', opts.dataset,
    '--manifest', opts.manifestPath, '--predictions', opts.predictionsPath, '--output', opts.output,
    '--python', opts.pythonBin, ...args], { cwd: dir, encoding: 'utf8', windowsHide: true })
  return { dir, manifest, opts, cli }
}

const mustNotRun = () => assert.fail('an unvalidated or preflight-only score must not invoke the harness')
const cleanExit = { code: 0, timedOut: false, stdout: '100% resolved (not evidence)' }

async function fakeResult(cwd, runId, { partial = false, overrides = {}, legacyTag } = {}) {
  const dir = path.join(cwd, 'logs', 'evaluation', runId)
  const file = legacyTag ? path.join(cwd, `${legacyTag.replaceAll('/', '__')}.${runId}.json`) : path.join(dir, 'results.json')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({
    total_instances: 2, submitted_instances: 2, submitted_ids: ids, completed_ids: partial ? [] : ids.slice(0, 1),
    resolved_ids: partial ? [] : ids.slice(0, 1), unresolved_ids: [], empty_patch_ids: ids.slice(1),
    error_ids: partial ? ids.slice(0, 1) : [], incomplete_ids: [], ...overrides,
  }))
  return cleanExit
}

test('score-only CLI preflight checks an exact cohort without touching output or starting a process', async t => {
  const { dir, opts, cli, manifest } = await scoreFixture(t)
  const result = cli('--plan-only')
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.modelRequests, 0)
  assert.equal(plan.officialHarnessEvaluated, false)
  assert.equal(plan.cohortBinding, 'manifest_content_and_scoring')
  assert.equal(plan.scoringDatasetSha256, manifest.scoringDatasetSha256)
  assert.deepEqual(plan.instanceIds, ids)
  assert.equal(plan.instanceContentSha256, manifest.instanceContentSha256)
  assert.equal(plan.inputPredictionsSha256, sha256(await fs.readFile(opts.predictionsPath)))
  assert.match(plan.scoringDatasetSha256, /^[a-f0-9]{64}$/u)
  assert.doesNotMatch(result.stdout, /oracle patch fixture|synthetic change/u)
  await assert.rejects(fs.stat(opts.output), { code: 'ENOENT' })
  assert.equal((await fs.readdir(dir)).length, 3)
  const conflicting = cli('--plan-only', '--evaluate')
  assert.notEqual(conflicting.status, 0)
  assert.match(conflicting.stderr, /--score-only.*--evaluate/u)
})

test('score-only CLI accepts native mini-SWE-agent maps and official JSON arrays without changing the predictions', async t => {
  const { dir, opts, cli } = await scoreFixture(t)
  const pathJson = path.join(dir, 'preds.json')
  const original = JSON.parse(cli('--plan-only').stdout)
  const source = Object.fromEntries([...predictions].reverse().map(row => [row.instance_id, row]))
  source[ids[1]] = { ...source[ids[1]], model_patch: null }
  for (const [format, input] of [['json_map', source], ['json_array', Object.values(source)]]) {
    await fs.writeFile(pathJson, JSON.stringify(input, null, 2))
    const result = cli('--plan-only', '--predictions', pathJson)
    assert.equal(result.status, 0, result.stderr)
    const plan = JSON.parse(result.stdout)
    assert.equal(plan.inputPredictionFormat, format)
    assert.equal(plan.modelRequests, 0)
    assert.equal(plan.officialHarnessEvaluated, false)
    assert.equal(plan.scoringDatasetSha256, original.scoringDatasetSha256)
    assert.equal(plan.scoringPredictionsSha256, original.scoringPredictionsSha256)
    assert.equal(plan.inputPredictionsSha256, sha256(await fs.readFile(pathJson)))
  }
  await assert.rejects(fs.stat(opts.output), { code: 'ENOENT' })
})

test('score-only rejects ambiguous JSON, mismatched map keys and incomplete reference cohorts', async t => {
  const { dir, opts } = await scoreFixture(t)
  const predictionsPath = path.join(dir, 'preds.json')
  const [a, b] = predictions.map(row => JSON.stringify(row))
  const verify = () => swe.scoreExistingSweBenchRun({ ...opts, predictionsPath, runHarness: mustNotRun })
  const key = JSON.stringify(ids[0])
  const escapedKey = String.raw`"\u0066ixture__project-1"`
  for (const [input, error] of [
    [`{${key}:${a},${escapedKey}:${a},"${ids[1]}":${b}}`, /duplicate.*JSON key/iu],
    [`[{"model_patch":"different",${a.slice(1)},${b}]`, /duplicate.*JSON key/iu],
    [JSON.stringify({ [ids[1]]: predictions[0], [ids[0]]: predictions[1] }), /prediction map key.*instance ID/iu],
    [JSON.stringify({ [ids[0]]: predictions[0] }), /exactly one row per selected instance/u],
    [JSON.stringify([predictions[0], predictions[0]]), /duplicate or out-of-cohort/u],
    [JSON.stringify([predictions[0], { ...predictions[1], model_name_or_path: 'another/model' }]), /one consistent.*model tag/u],
    ...['openai//models/../outside', 'https://fixture.invalid/model', 'fake\nmodel'].map(model_name_or_path => [
      JSON.stringify(predictions.map(row => ({ ...row, model_name_or_path }))), /model tag/u,
    ]),
  ]) {
    await fs.writeFile(predictionsPath, input)
    await assert.rejects(verify(), error)
  }
  await assert.rejects(fs.stat(opts.output), { code: 'ENOENT' })
})

test('score-only keeps the original provider model ID but stages a portable legacy report tag', async t => {
  const { dir, opts } = await scoreFixture(t)
  const predictionsPath = path.join(dir, 'preds.json')
  for (const modelNameOrPath of ['openrouter/provider/model:free@2026', 'openai//models/Qwen', String.raw`openai/C:\Models\本地模型`]) {
    const input = JSON.stringify(Object.fromEntries(predictions.map(row => [row.instance_id, { ...row, model_name_or_path: modelNameOrPath }])))
    await fs.writeFile(predictionsPath, input)
    let stagedTag
    const receipt = await swe.scoreExistingSweBenchRun({ ...opts, predictionsPath, runHarness: async (_bin, args, { cwd }) => {
      const staged = parseJsonl(await fs.readFile(args[args.indexOf('--predictions_path') + 1], 'utf8'))
      stagedTag = staged[0].model_name_or_path
      assert.match(stagedTag, /^score_[a-f0-9]{64}$/u)
      assert.deepEqual(staged, predictions.map(row => ({ ...row, model_name_or_path: stagedTag })))
      return fakeResult(cwd, args.at(-1), { legacyTag: stagedTag })
    } })
    assert.equal(receipt.official.resolveRate, 0.5)
    assert.equal(receipt.modelNameOrPath, modelNameOrPath)
    assert.equal(receipt.scoringModelNameOrPath, stagedTag)
    assert.equal(await fs.readFile(predictionsPath, 'utf8'), input)
  }
})

test('score-only CLI persists a failed evaluator attempt without claiming a score', async t => {
  const { opts, cli } = await scoreFixture(t)
  const result = cli()
  assert.equal(result.status, 1, result.stderr)
  const receipt = JSON.parse(result.stdout)
  assert.equal(receipt.official.status, 'harness_failed')
  assert.equal(receipt.official.resolveRate, null)
  assert.equal(receipt.modelRequests, 0)
  assert.equal(receipt.officialHarnessEvaluated, false)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(opts.output, receipt.receiptFile), 'utf8')), receipt)
  assert.deepEqual(await fs.readdir(opts.output), [receipt.official.source.runId])
})

test('score-only uses isolated copies and leaves generation evidence untouched', async t => {
  const { opts } = await scoreFixture(t)
  const original = await Promise.all([opts.dataset, opts.predictionsPath, opts.manifestPath].map(file => fs.readFile(file)))
  process.env.GUGO_SCORE_FIXTURE_TOKEN = 'not-a-real-credential'
  t.after(() => { delete process.env.GUGO_SCORE_FIXTURE_TOKEN })
  let calls = 0
  const runHarness = async (bin, args, { cwd, env }) => {
    assert.equal(bin, opts.pythonBin)
    assert.equal(Object.hasOwn(env, 'GUGO_SCORE_FIXTURE_TOKEN'), false)
    assert.deepEqual(args.slice(0, 2), ['-m', 'swebench.harness.run_evaluation'])
    assert.deepEqual(args.slice(args.indexOf('--instance_ids') + 1, args.indexOf('--max_workers')), ids)
    const datasetFile = args[args.indexOf('--dataset_name') + 1]
    const patchesFile = args[args.indexOf('--predictions_path') + 1]
    assert.equal(path.dirname(datasetFile), cwd)
    assert.equal(path.dirname(patchesFile), cwd)
    const datasetText = await fs.readFile(datasetFile, 'utf8')
    const predictionText = await fs.readFile(patchesFile, 'utf8')
    assert.doesNotMatch(datasetText + predictionText, /[\u0085\u2028\u2029]/u, 'keep special line separators escaped')
    assert.deepEqual(parseJsonl(predictionText), predictions)
    assert.equal(env.PYTHONUTF8, '1')
    const decoded = spawnSync('python', ['-c', [
      'import json, sys',
      'from pathlib import Path',
      '# SWE-bench v3.0.17 calls json.loads on the whole file even for .jsonl.',
      'dataset = json.loads(Path(sys.argv[1]).read_text())',
      'with open(sys.argv[2]) as predictions:',
      '    print(json.dumps([dataset, [json.loads(line) for line in predictions]]))',
    ].join('\n'), datasetFile, patchesFile], { cwd, env, encoding: 'utf8', windowsHide: true })
    assert.equal(decoded.status, 0, decoded.stderr)
    assert.deepEqual(JSON.parse(decoded.stdout), [rows.slice(0, 2), predictions])
    assert.equal(path.extname(datasetFile), '.json', 'v5 chooses the single-JSON parser by filename')
    const runId = args.at(-1)
    assert.equal(path.basename(cwd), runId)
    return fakeResult(cwd, runId, { legacyTag: calls++ === 0 ? undefined : 'fixture/reference' })
  }
  const first = await swe.scoreExistingSweBenchRun({ ...opts, runHarness })
  const second = await swe.scoreExistingSweBenchRun({ ...opts, runHarness })
  assert.equal(first.officialHarnessEvaluated, true)
  assert.equal(first.isOfficialLeaderboardScore, false)
  assert.equal(first.modelRequests, 0)
  assert.equal(first.official.resolveRate, 0.5)
  assert.equal(first.official.selectedCount, 2)
  assert.equal(first.official.source.predictionsSha256, sha256(await fs.readFile(
    path.join(opts.output, first.official.source.runId, 'predictions.jsonl'),
  )))
  assert.equal(first.official.source.scoringDatasetSha256, first.scoringDatasetSha256)
  const stagedDataset = path.join(opts.output, first.official.source.runId, 'dataset.json')
  assert.equal(first.official.source.harnessDatasetSha256, sha256(await fs.readFile(stagedDataset)))
  assert.notEqual(first.official.source.harnessDatasetSha256, first.scoringDatasetSha256)
  assert.equal(second.official.resolveRate, first.official.resolveRate)
  assert.match(second.official.source.reportFile, /fixture__reference\.gugo_.*\.json$/u)
  assert.notEqual(first.official.source.runId, second.official.source.runId)
  const receipt = path.join(opts.output, first.official.source.runId, 'score_receipt.json')
  assert.deepEqual(JSON.parse(await fs.readFile(receipt, 'utf8')), first)
  const after = await Promise.all([opts.dataset, opts.predictionsPath, opts.manifestPath].map(file => fs.readFile(file)))
  assert.deepEqual(after, original)
})

test('score-only rejects malformed/mixed/out-of-cohort predictions and same-ID dataset edits before harness launch', async t => {
  const { opts, manifest } = await scoreFixture(t)
  const score = () => swe.scoreExistingSweBenchRun({ ...opts, runHarness: mustNotRun })
  for (const bad of [jsonl(predictions.slice(1)), jsonl([predictions[0], predictions[0]]),
    jsonl([predictions[0], { ...predictions[1], instance_id: 'fixture__project-3' }]),
    jsonl([{ ...predictions[0], model_name_or_path: 'other/model' }, predictions[1]]),
    jsonl(predictions.map(row => ({ ...row, model_name_or_path: '../unsafe' }))),
    jsonl([{ ...predictions[0], model_patch: null }, predictions[1]]), '{not json}\n']) {
    await fs.writeFile(opts.predictionsPath, bad)
    await assert.rejects(score(), /prediction|model tag/iu)
  }
  await fs.writeFile(opts.predictionsPath, jsonl(predictions))
  await fs.writeFile(opts.dataset, JSON.stringify([rows[0], { ...rows[1], test_patch: 'changed held-out test' }]))
  await assert.rejects(score(), /pinned SHA-256/u)
  await fs.writeFile(opts.dataset, JSON.stringify([rows[0], rows[0], rows[1]]))
  await assert.rejects(score(), /duplicate/u)
  await fs.writeFile(opts.dataset, JSON.stringify(rows))
  await fs.writeFile(opts.manifestPath, JSON.stringify({ ...manifest, subsetFingerprint: '0'.repeat(64) }))
  await assert.rejects(score(), /manifest.*fingerprint/u)
  await assert.rejects(fs.stat(opts.output), { code: 'ENOENT' })
})

test('score-only pins all selected scoring fields without pinning the unselected complement or JSON key order', async t => {
  const { opts, manifest } = await scoreFixture(t)
  const plan = () => swe.scoreExistingSweBenchRun({ ...opts, planOnly: true, runHarness: mustNotRun })
  const reordered = Object.fromEntries(Object.entries(rows[0]).reverse())
  await fs.writeFile(opts.dataset, JSON.stringify([{ ...rows[2], eval_script: 'unused' }, rows[1], reordered]))
  assert.equal((await plan()).scoringDatasetSha256, manifest.scoringDatasetSha256)
  await assert.rejects(swe.runSweBenchSuite({ dataset: rows.slice(0, 2), subsetSize: 0,
    expectedScoringDatasetSha256: '0'.repeat(64), executor: mustNotRun }), /pinned scoring dataset SHA-256/u)
  for (const [field, value] of Object.entries({ image: 'changed-image', eval_script: 'changed test command',
    log_parser: 'changed parser', eval_type: 'changed type', image_assets: { fixture: { nested: false } } })) {
    await fs.writeFile(opts.dataset, JSON.stringify([rows[0], { ...rows[1], [field]: value }]))
    await assert.rejects(plan(), /pinned scoring dataset SHA-256/u)
  }
})

test('legacy manifests disclose which original content was not pinned', async t => {
  const { opts, manifest } = await scoreFixture(t)
  delete manifest.scoringDatasetSha256
  delete manifest.scoringDatasetFormat
  await fs.writeFile(opts.manifestPath, JSON.stringify(manifest))
  const taskOnly = await swe.scoreExistingSweBenchRun({ ...opts, planOnly: true, runHarness: mustNotRun })
  assert.equal(taskOnly.cohortBinding, 'task_content_only')
  delete manifest.instanceContentSha256
  await fs.writeFile(opts.manifestPath, JSON.stringify(manifest))
  const result = await swe.scoreExistingSweBenchRun({ ...opts, planOnly: true, runHarness: mustNotRun })
  assert.equal(result.cohortBinding, 'legacy_ids_only')
  assert.match(result.instanceContentSha256, /^[a-f0-9]{64}$/u)
  assert.equal(result.officialHarnessEvaluated, false)
  await assert.rejects(fs.stat(opts.output), { code: 'ENOENT' })
})

test('score-only rejects upstream totals or empty-patch outcomes inconsistent with its exact snapshots', async t => {
  const { opts } = await scoreFixture(t)
  for (const overrides of [
    { total_instances: 3, incomplete_ids: [rows[2].instance_id] },
    { resolved_ids: ids, completed_ids: ids, empty_patch_ids: [] },
    { resolved_ids: [], completed_ids: [], empty_patch_ids: ids },
  ]) {
    const result = await swe.scoreExistingSweBenchRun({ ...opts, runHarness: (_bin, args, { cwd }) =>
      fakeResult(cwd, args.at(-1), { overrides }) })
    assert.equal(result.official.status, 'invalid_evidence')
    assert.equal(result.officialHarnessEvaluated, false)
    assert.equal(result.official.resolveRate, null)
  }
})

test('score-only never publishes a rate for partial grading or changed staged inputs', async t => {
  const { opts } = await scoreFixture(t)
  for (const changedFlag of [null, '--dataset_name', '--predictions_path']) {
    const score = await swe.scoreExistingSweBenchRun({ ...opts, runHarness: async (_bin, args, { cwd }) => {
      if (changedFlag) await fs.appendFile(args[args.indexOf(changedFlag) + 1], '\n')
      return fakeResult(cwd, args.at(-1), { partial: !changedFlag })
    } })
    assert.equal(score.officialHarnessEvaluated, false)
    assert.equal(score.official.status, changedFlag ? 'invalid_evidence' : 'partial')
    assert.equal(score.official.resolveRate, null)
  }
})
