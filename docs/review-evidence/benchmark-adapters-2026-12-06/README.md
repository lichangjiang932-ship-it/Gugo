# Public Benchmark Adapters & Frontier-Model Evidence (2026-12-06)

> **Strict Provenance Notice**: This evidence bundle intentionally separates three distinct evaluation scopes. Only unmodified third-party datasets graded by their official external evaluators count as official leaderboard scores. Local conformance fixtures and Gugo internal suites are reported separately and never conflated with leaderboard numbers.

## Runtime & Harness

- **Harness Commit**: `4afb104` (branch `feat/loop-light-policy-optimization`)
- **Frontier Model**: `magpie / auto/gpt-6.1-sol` (`GUGO_LOOP_POLICY=light`, `MODEL_STREAM_USAGE=1`)
- **Node Runtime**: `v22.20.0` (ABI `127`, aligned with `.nvmrc = 22`)
- **Platform**: `win32` (Docker Desktop daemon offline during this session; official container graders are wired in CLI flags and documented in each adapter README)

## Summary Matrix (Strictly Scoped)

| Scope | Suite / Dataset | Model | Outcome | Tool Failures | Wire Drift (Prefix / Schema) | KV Cache Hit | Avg TTFT | Evidence |
|---|---|---|---|---:|---:|---:|---:|---|
| `adapter_conformance_fixture` (NOT leaderboard) | Terminal-Bench 2.0 Harbor adapter fixtures (`2` tasks) | `auto/gpt-6.1-sol` | **2/2 (100%)** · 0 false completions | 0 / 25 | 0 / 1 | 83.0% | 5,556 ms | [summary.json](terminal-bench-conformance/summary.json), [README.md](terminal-bench-conformance/README.md) |
| `adapter_conformance_fixture` (NOT leaderboard) | OfficeBench multi-format adapter fixtures (`3` tasks: XLSX/DOCX/PPTX) | `auto/gpt-6.1-sol` | **2/3 (66.7%)** · XLSX 11/11 cells+OOXML PASS, PPTX 4 slides+OOXML+8/8 PASS, DOCX OOXML valid but missed literal `"23 minutes"` | 0 / 30 | 0 / 1 | 81.0% | 5,045 ms | [summary.json](office-bench-conformance/summary.json), [README.md](office-bench-conformance/README.md) |
| `third_party_pilot` (NOT official container score) | Unmodified `SWE-bench/SWE-bench_Verified` (`psf__requests-1142`, `psf__requests-1724`) | `auto/gpt-6.1-sol` | **2/2 clean `turn.completed` + 2/2 valid `git diff HEAD` patches** (`officialHarnessEvaluated: false` — Docker Desktop stopped) | 0 / 69 | 0 / 1 | 92.6% | 4,897 ms | [predictions.jsonl](swebench-verified-pilot/predictions.jsonl), [summary.json](swebench-verified-pilot/summary.json), [README.md](swebench-verified-pilot/README.md) |
| `internal_evals` (Gugo self-built, separate) | `evals/hard-engineering-suite-v2.json` (`8` zero-hint multi-file tasks) | `auto/gpt-6.1-sol` | **8/8 strict (100%)**, `pass@1 = 1.000`, 0 false completions | 0 / 187 | 0 / 1 | 87.6% | 5,829 ms | [internal-hard-v2-gpt61-sol.json](internal-hard-v2-gpt61-sol.json) |

## Real Runtime Defect Caught & Fixed by Pilot (`4afb104`)

On the first live `SWE-bench_Verified` pilot run (`dbb1bbc`), `auto/gpt-6.1-sol` produced accurate fixes for both `psf__requests-1142` and `psf__requests-1724` (patch generated `2/2`, 0 tool failures), but hit post-mutation verification retries after deleting its temporary local Python test shims via `apply_patch` (`*** Delete File:`) / inline Python removal. Commit `4afb104` fixed `deletionTargets.js`, `runtime-createOutcomeRecorder.js`, and `lightMutationDiskVerifier.js` to reconcile explicit patch deletes and inline Python/Node scratch cleanup cleanly while preserving fail-closed rejection on missing deliverables. On the post-fix rerun (`4afb104`), both real `SWE-bench_Verified` instances completed cleanly (`turn.completed`, exit 0) with wall time dropping from `518.5s` to `404.0s` (`-22.1%`).

## Official Leaderboard Next Command (Requires Docker Engine Running)

- **Terminal-Bench 2.0**: `PYTHONPATH=benchmarks/terminal-bench harbor run --dataset terminal-bench@2.0 --agent-import-path gugo_harbor_agent:GugoHarborAgent --model magpie:auto/gpt-6.1-sol`
- **SWE-bench Verified (100-slice or full 500)**: `npm run bench:swebench -- --dataset swe_bench_verified.jsonl --subset-size 100 --provider magpie --model auto/gpt-6.1-sol --evaluate --output output/swebench-100`
- **OfficeBench**: `npm run bench:office -- --tasks-dir /path/to/OfficeBench/tasks --scope third_party_public --provider magpie --model auto/gpt-6.1-sol --output output/officebench`
