# OfficeBench Multi-Format Document Adapter Report

> **[ADAPTER CONFORMANCE FIXTURE (NOT A LEADERBOARD SCORE)]** Executed on local protocol-conformance fixtures to verify adapter correctness; NOT an official public leaderboard score.

## Provenance & Runtime

- **Dataset**: `officebench-conformance-fixtures` (version: `officebench-v1`)
- **Subset Policy**: `all_discovered` · Fingerprint: `84e8fc61df2b192a`
- **Model**: `magpie` / `auto/gpt-6.1-sol` · Repeat: `1`
- **Harness**: commit `dbb1bbc` · Node `v22.20.0` (ABI `127`, `win32`)

## Reliability, Cost & Latency Summary

| Metric | Value |
|---|---|
| Resolve Rate (strict) | 2 / 3 (66.7%) |
| pass@1 / pass@k | 66.7% / 66.7% |
| False Completion Rate | 1 / 3 (33.3%) |
| Tool Failure Rate | 0 / 30 (0.0%) |
| Wire Drift (Prefix / Tool Schema) | 0 / 1 |
| KV Cache Hit Rate | 81.0% (209330 / 258307 prompt tok) |
| Avg / P95 TTFT | 5045 ms / 5271 ms |
| Avg / P95 Duration | 65365 ms / 77627 ms |
| Tokens (Prompt / Completion) | 258307 / 3881 |
| Estimated Cost (Total / Per Instance) | n/a (pricing not provided) |

## Per-Instance Results

| Instance | Status | Terminal | Tool Calls (Fail) | Wire Drift | Duration (ms) |
|---|---|---|---|---|---|
| `ob-conformance-docx-memo/0` | FAIL (0/1) | `turn.completed` | 11 (0) | 0/1 | 77627 |
| `ob-conformance-pptx-brief/0` | PASS (1/1) | `turn.completed` | 9 (0) | 0/0 | 62322 |
| `ob-conformance-xlsx-summary/0` | PASS (1/1) | `turn.completed` | 10 (0) | 0/0 | 56147 |
