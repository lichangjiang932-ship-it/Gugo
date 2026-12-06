# Terminal-Bench 2.0 (Harbor Adapter) Report

> **[ADAPTER CONFORMANCE FIXTURE (NOT A LEADERBOARD SCORE)]** Executed on local protocol-conformance fixtures to verify adapter correctness; NOT an official public leaderboard score.

## Provenance & Runtime

- **Dataset**: `terminal-bench-conformance-fixtures` (version: `2.0`)
- **Subset Policy**: `all_discovered` · Fingerprint: `c3c070da29feb46d`
- **Model**: `magpie` / `auto/gpt-6.1-sol` · Repeat: `1`
- **Harness**: commit `dbb1bbc` · Node `v22.20.0` (ABI `127`, `win32`)

## Reliability, Cost & Latency Summary

| Metric | Value |
|---|---|
| Resolve Rate (strict) | 2 / 2 (100.0%) |
| pass@1 / pass@k | 100.0% / 100.0% |
| False Completion Rate | 0 / 2 (0.0%) |
| Tool Failure Rate | 0 / 25 (0.0%) |
| Wire Drift (Prefix / Tool Schema) | 0 / 1 |
| KV Cache Hit Rate | 83.0% (183194 / 220723 prompt tok) |
| Avg / P95 TTFT | 5556 ms / 5681 ms |
| Avg / P95 Duration | 67681 ms / 76244 ms |
| Tokens (Prompt / Completion) | 220723 / 3746 |
| Estimated Cost (Total / Per Instance) | n/a (pricing not provided) |

## Per-Instance Results

| Instance | Status | Terminal | Tool Calls (Fail) | Wire Drift | Duration (ms) |
|---|---|---|---|---|---|
| `tb-conformance-env-patch` | PASS (1/1) | `turn.completed` | 12 (0) | 0/0 | 59118 |
| `tb-conformance-log-triage` | PASS (1/1) | `turn.completed` | 13 (0) | 0/1 | 76244 |
