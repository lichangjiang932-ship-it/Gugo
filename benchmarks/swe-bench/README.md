# SWE-bench Verified Adapter & 100-Instance Stratified Slice Runner

This adapter runs Gugo headlessly over unmodified **SWE-bench Verified** instances in isolated per-instance Git workspaces, exports patches against each instance's specified base commit in the official 3-field JSONL format (`instance_id`, `model_name_or_path`, `model_patch`), and pairs predictions with Gugo's reliability/cost/latency telemetry (`summary.json` + `README.md`).

## 1. Export a Pinned SWE-bench Verified Dataset

For the v5 harness, use the [Verified export with grader metadata](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/blob/78f471bf655a3137b2e8a75af1501690ec009ec3/README.md), not an older export that omits `image`, `eval_script`, `log_parser` and `eval_type`. Keep the dataset revision with the run evidence. Keep gold patches and evaluator fields out of solver prompts.

```bash
python -c "from datasets import load_dataset; import json
ds = load_dataset('SWE-bench/SWE-bench_Verified', revision='78f471bf655a3137b2e8a75af1501690ec009ec3', split='test')
with open('swe_bench_verified.jsonl', 'w', encoding='utf-8') as f:
    for row in ds:
        f.write(json.dumps(dict(row)) + '\n')"
```

## 2. Pin the Comparison Cohort Before Running Models

`--plan-only` validates the local dataset, records the selected IDs and hashes the selected task content and base commits. It does not check out repositories, call a model or start Docker.

```bash
npm run bench:swebench -- --plan-only --dataset swe_bench_verified.jsonl --subset-size 100 --output output/swebench-plan
```

Keep `subset_manifest.json` with the comparison. Reuse the same dataset, selection arguments, and model/budget settings when comparing runs. Pass `--expected-content-sha256` with `instanceContentSha256` and `--expected-scoring-dataset-sha256` with `scoringDatasetSha256` to reject changed task inputs or scoring rows before making any model calls. The scoring digest covers every field of every selected row, including grader metadata; it never includes unselected rows. `--subset-size 0` explicitly requests the full dataset; invalid or out-of-range values are rejected.

The benchmark uses separate runtime data, database and artifact directories for each attempt. If you need a saved provider configuration, set `GUGO_HOME` explicitly to a directory prepared for the benchmark rather than relying on implicit personal settings. A submitted patch is checked by Git against the selected base using a disposable index; that check does not imply the fix passes the official tests.

## 3. Generate Predictions on a Deterministic 100-Instance Stratified Slice (or Full 500)

```bash
# 100-instance proportional stratified slice (deterministic seed + SHA-256 subsetFingerprint)
npm run bench:swebench -- \
  --dataset swe_bench_verified.jsonl \
  --subset-size 100 \
  --subset-seed gugo-swebench-verified-100-v1 \
  --repos-cache .cache/swebench-repos \
  --provider magpie \
  --model auto/gpt-6.1-sol \
  --loop-policy light \
  --scope third_party_pilot \
  --output output/swebench-verified-100

# Full 500-instance SWE-bench Verified run
npm run bench:swebench -- \
  --dataset swe_bench_verified.jsonl \
  --subset-size 0 \
  --repos-cache .cache/swebench-repos \
  --provider magpie \
  --model auto/gpt-6.1-sol \
  --scope third_party_public \
  --output output/swebench-verified-500
```

For a restricted pilot, add `--file-tools-only`. It uses `acceptEdits`, allows only file navigation/read/write tools, and hands project tests to the benchmark host. It cannot be combined with a different `--mode` or `--verify-cmd`. The pilot keeps tasks with missing scope receipts or out-of-scope tool calls in the denominator, but submits empty patches for them. Without a separate official score, host test handoff does **not** mean tests ran. Keep this policy separate from shell-enabled results.

## 4. Score with Official SWE-bench Docker Harness

Use `--score-only` to send saved predictions to the [official evaluator](https://www.swebench.com/SWE-bench/guides/evaluation/) without starting Gugo, checking out task repos in Gugo, or making model requests. It accepts Gugo `predictions.jsonl`, official JSON arrays, and the keyed `preds.json` emitted by [mini-SWE-agent v2.4.6](https://github.com/SWE-agent/mini-swe-agent/blob/a83fcae82d2a08f0ee0c688f9d137b3566c097f8/src/minisweagent/run/benchmarks/swebench.py). Pass the saved file directly with `--predictions`; do not hand-convert or combine runs. Adding `--plan-only` validates the inputs without launching Python or Docker.

Each manifest ID needs exactly one prediction, using an empty `model_patch` (or explicit `null` in a JSON file) when no fix was produced. Duplicate or missing IDs, disagreeing map keys, and mixed model tags are rejected. The input file and original model name are preserved in the provenance; when a provider name is not portable as a filename, only the staged scoring label is replaced, recorded as `scoringModelNameOrPath`. A matching model label is not evidence that model revision, budget or permissions matched.

```bash
npm run bench:swebench -- \
  --score-only \
  --dataset swe_bench_verified.jsonl \
  --manifest output/swebench-verified-100/subset_manifest.json \
  --predictions output/swebench-verified-100/predictions.jsonl \
  --eval-workers 4 \
  --output output/swebench-scores
```

For scoring (without `--plan-only`), use Linux or WSL with local Docker and a pinned SWE-bench Python environment. The scoring child inherits only essential OS variables, not the model-generation environment or ambient Docker endpoint/credential overrides. The evaluator's local input is a JSON array, accepted by the loaders in [v3.0.17](https://github.com/SWE-bench/SWE-bench/blob/3f01bd622c0a22c00406139f69a234ef08225f22/swebench/harness/utils.py) and [v5.0.1](https://github.com/SWE-bench/SWE-bench/blob/87ab1f6ced28f75ba73ca899dc759b019310944a/swebench/harness/utils.py). Use a dataset revision that matches that evaluator's schema. Preflight does not prove that the configured Python package or Docker images can run the export.

The adapter stages `dataset.json` and `predictions.jsonl` in a fresh run directory and retains the upstream report and `score_receipt.json`. `scoringDatasetSha256` still identifies the selected rows in canonical JSONL format; `official.source.harnessDatasetSha256` identifies the exact staged JSON array bytes. Incomplete or invalid evaluation returns a nonzero exit and no resolution rate. The input files and generation reports are not rewritten.

Compare scores only when the selected task content and `scoringDatasetSha256` match, the scorer revision and environment are the same, and the original generation logs establish the same model, budget and permissions. A manifest that pins both is marked `manifest_content_and_scoring`; older manifests are `task_content_only` or `legacy_ids_only`. An old manifest cannot establish the original bytes of fields it did not pin. No local result is a leaderboard submission.

`--evaluate` runs the same snapshot-only scorer immediately after generation: it stages the selected local dataset bytes prepared before the model run and a copy of the just-generated predictions, not a remote dataset name. Use `--score-only` to score existing files without regenerating predictions.
