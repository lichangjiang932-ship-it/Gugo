# SWE-bench Verified Adapter & 100-Instance Stratified Slice Runner

This adapter runs Gugo headlessly over unmodified **SWE-bench Verified** instances in isolated per-instance Git workspaces, extracts clean `git diff HEAD` patches into the official 3-field JSONL format (`instance_id`, `model_name_or_path`, `model_patch`), and pairs predictions with Gugo's full reliability/cost/latency telemetry (`summary.json` + `README.md`).

## 1. Export SWE-bench Verified Dataset (Standard HuggingFace Schema)

```bash
python -c "from datasets import load_dataset; import json
ds = load_dataset('princeton-nlp/SWE-bench_Verified', split='test')
with open('swe_bench_verified.jsonl', 'w', encoding='utf-8') as f:
    for row in ds:
        f.write(json.dumps(dict(row)) + '\n')"
```

## 2. Generate Predictions on a Deterministic 100-Instance Stratified Slice (or Full 500)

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

## 3. Score with Official SWE-bench Docker Harness

Requires Docker Desktop / Docker Engine running and `pip install swebench`:

```bash
python -m swebench.harness.run_evaluation \
  --dataset_name SWE-bench/SWE-bench_Verified \
  --predictions_path output/swebench-verified-100/predictions.jsonl \
  --max_workers 8 \
  --run_id gugo_gpt61_verified_100
```

Or pass `--evaluate` directly to `npm run bench:swebench` to invoke `swebench.harness.run_evaluation` automatically right after `predictions.jsonl` is generated.
