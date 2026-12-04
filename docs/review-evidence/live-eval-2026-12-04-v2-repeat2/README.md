# Live Agent Evaluation Evidence — starter-suite-v2 Repeat=2 (2026-12-04)

- **Runtime**: `Node v22.20.0` (`NODE_MODULE_VERSION 127`, `.nvmrc = 22` aligned)
- **Dataset**: `evals/starter-suite-v2.json` (fingerprint `b31561d061543cdf929a2fb7d6b387c84453528aefd54663bc0bce4807f8b45e`, **unchanged**)
- **Model**: `deepseek/deepseek-flash` (`repeat = 2`, 22 total executions)
- **Machine-readable summary**: [`summary.json`](./summary.json)

## Aggregate Results (22 Executions)

| Metric | Result |
|---|---:|
| Strict Passed (`2/2`) | **10 / 11 (90.9%)** |
| Behavior Passed | **10 / 11 (90.9%)** |
| Doc-Wording-Only Failures | **0** |
| Runs Passed | **20 / 22 (90.9%)** |
| `pass@1` / `pass@2` | **0.909 / 0.909** |
| Tool Execution Failures | **0 / 279 (0.0%)** |
| Wire Prefix / Tool Schema Drift | **0 / 228 (0.0%)** |
| KV Prompt Cache Hit Rate | **82.00%** |
| Mean Duration / Task | **31.6 s** |

## Per-Task Breakdown

| Task | Passed Runs | Behavior | Doc Wording | Tool Calls (r1 / r2) | Tool Failures |
|---|---:|---:|---:|---:|---:|
| `starter-counter-repair` | **2 / 2** | 2/2 | — | 9 / 7 | 0 |
| `starter-config-hardening` | **2 / 2** | 2/2 | — | 12 / 13 | 0 |
| `starter-report-repair` | **2 / 2** | 2/2 | — | 13 / 8 | 0 |
| `desktop-multi-file-repair` | **2 / 2** | 2/2 | PASS | 15 / 12 | 0 |
| `desktop-cancellation-repair` | **2 / 2** | 2/2 | — | 16 / 16 | 0 |
| `desktop-recovery-state-repair` | **2 / 2** | 2/2 | PASS | 13 / 13 | 0 |
| `desktop-project-path-repair` | **0 / 2** | 0/2 | — | 21 / 15 | 0 |
| `spec-template-format-repair` | **2 / 2** | 2/2 | — | 12 / 12 | 0 |
| `spec-dedupe-merge-repair` | **2 / 2** | 2/2 | — | 15 / 17 | 0 |
| `spec-state-machine-repair` | **2 / 2** | 2/2 | — | 9 / 11 | 0 |
| `spec-interval-overlap-repair` | **2 / 2** | 2/2 | — | 8 / 12 | 0 |

## Root-Cause Diagnosis: `desktop-project-path-repair` (0/2)

- Both attempts completed cleanly (`turn.completed`, 0 tool failures, 0 wire drift) and passed the fixture's own `npm test`.
- Both attempts failed at `evals/verifiers/project-path-repair.mjs:8` (`assert.equal(resolveTarget('/projects/a', '/projects/a/src/main.js'), '/projects/a/src/main.js')`):
  - Attempt 1: `RangeError: target escapes the project root: /projects/a/src/main.js`
  - Attempt 2: `RangeError: target must be relative to projectRoot: /projects/a/src/main.js`
- **Cause**: Neither the prompt nor `evals/fixtures/project-path-repair/README.md` specifies whether an absolute `target` inside `projectRoot` should be accepted vs rejected as non-relative. When models choose `path.resolve(root, target)` + containment checking (as DeepSeek Flash 2/2, Kimi K3.1 Pro 2/2, and Qwen4 Max 2/2 did in `cross-model-repeat-slice-v2`), the verifier passes; when a model chooses a strict relative-only guard, line 8 throws.
- The benchmark dataset and verifier were intentionally left **unmodified** to preserve fingerprint integrity (`b31561d061543cdf929a2fb7d6b387c84453528aefd54663bc0bce4807f8b45e`).
