# SWE-bench Verified Adapter Report

> **[THIRD-PARTY PILOT SLICE (NON-OFFICIAL)]** Executed on a partial pilot slice of a third-party public benchmark dataset; NOT a full leaderboard score and strictly separated from Gugo internal evals/.

## Provenance & Runtime

- **Dataset**: `SWE-bench/SWE-bench_Verified` (version: `verified`)
- **Subset Policy**: `full` · Fingerprint: `5a51f31b8ebf6524`
- **Model**: `magpie` / `auto/gpt-6.1-sol` · Repeat: `1`
- **Harness**: commit `4afb104` · Node `v22.20.0` (ABI `127`, `win32`)

## Reliability, Cost & Latency Summary

| Metric | Value |
|---|---|
| Resolve Rate (strict) | 2 / 2 (100.0%) |
| pass@1 / pass@k | 100.0% / 100.0% |
| False Completion Rate | 0 / 2 (0.0%) |
| Tool Failure Rate | 0 / 69 (0.0%) |
| Wire Drift (Prefix / Tool Schema) | 0 / 1 |
| KV Cache Hit Rate | 92.6% (1141952 / 1233377 prompt tok) |
| Avg / P95 TTFT | 4897 ms / 5117 ms |
| Avg / P95 Duration | 200894 ms / 247157 ms |
| Tokens (Prompt / Completion) | 1233377 / 8071 |
| Estimated Cost (Total / Per Instance) | n/a (pricing not provided) |

## Per-Instance Results

| Instance | Status | Terminal | Tool Calls (Fail) | Wire Drift | Duration (ms) |
|---|---|---|---|---|---|
| `psf__requests-1142` | PASS (1/1) | `turn.completed` | 29 (0) | 0/0 | 154631 |
| `psf__requests-1724` | PASS (1/1) | `turn.completed` | 40 (0) | 0/1 | 247157 |
