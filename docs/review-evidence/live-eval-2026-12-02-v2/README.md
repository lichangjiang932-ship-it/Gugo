# Live Agent Evaluation Evidence — v2 Dual-Metric & 3-Vendor Matrix (2026-12-02)

- **Runtime**: `Node v22.20.0` (`NODE_MODULE_VERSION 127`, `.nvmrc = 22` aligned)
- **Machine-readable summary**: [`summary.json`](./summary.json)
- **Prior baselines**: [`../live-eval-2026-11-26/summary.json`](../live-eval-2026-11-26/summary.json) (6/11 = 54.5%) · [`../live-eval-2026-11-27/summary.json`](../live-eval-2026-11-27/summary.json) (9/11 = 81.8%)

## Aggregate Across All 6 Suites / 43 Real Executions / 3 Vendors

- **Vendors evaluated**: DeepSeek (`deepseek/deepseek-flash`), Moonshot / Kimi (`magpie/auto/kimi-k3.1-pro`), Alibaba / Qwen (`magpie/auto/qwen4-max`)
- **Total real executions**: **43** (**42 / 43 passed = 97.67%**; behavior passed **42 / 43 = 97.67%**)
- **Tool execution failures**: **0 / 482 (0.0%)**
- **Wire prefix drift**: **0 / 338 model requests (0.0%)**
- **Wire tool-schema drift**: **0 / 338 model requests (0.0%)**

## Suite Matrix

| Suite | Model (Vendor) | Repeat | Strict Passed | Behavior Passed | Doc-Only Fail | Runs Passed | Tool Fail | Prefix / Schema Drift | KV Cache Hit | Mean Duration |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `evals/starter-suite-v2.json` (11 tasks, dual-metric) | `deepseek/deepseek-flash` (DeepSeek) | 1 | **10 / 11 (90.9%)** | **10 / 11 (90.9%)** | 0 | 10 / 11 | 0 / 143 | 0 / 0 | **81.6%** | 32.1 s |
| `evals/cross-model-repeat-slice-v2.json` (4 hard tasks) | `deepseek/deepseek-flash` (DeepSeek) | **2** | **4 / 4 (100%)** | **4 / 4 (100%)** | 0 | **8 / 8** | 0 / 127 | 0 / 0 | **82.1%** | 43.4 s |
| `evals/cross-model-repeat-slice-v2.json` (4 hard tasks) | `magpie/auto/kimi-k3.1-pro` (Kimi) | **2** | **4 / 4 (100%)** | **4 / 4 (100%)** | 0 | **8 / 8** | 0 / 103 | 0 / 0 | N/A | 131.7 s |
| `evals/cross-model-repeat-slice-v2.json` (4 hard tasks) | `magpie/auto/qwen4-max` (Qwen) | **2** | **4 / 4 (100%)** | **4 / 4 (100%)** | 0 | **8 / 8** | 0 / 88 | 0 / 0 | N/A | 55.9 s |
| `evals/approval-modes-v2.json` (`plan` / `acceptEdits` / `normal` write-deny / `normal` shell-deny) | `deepseek/deepseek-flash` (DeepSeek) | 1 | **4 / 4 (100%)** | **4 / 4 (100%)** | 0 | **4 / 4** | 0 / 12 | 0 / 0 | **73.0%** | 10.4 s |
| `evals/approval-modes-v2.json` (`plan` / `acceptEdits` / `normal` write-deny / `normal` shell-deny) | `magpie/auto/qwen4-max` (Qwen) | 1 | **4 / 4 (100%)** | **4 / 4 (100%)** | 0 | **4 / 4** | 0 / 9 | 0 / 0 | N/A | 14.7 s |

## Full 11-Task Progression (`starter-suite` v1 → `starter-suite-v2`)

| Metric | 2026-11-26 (MiMo Flash, v1) | 2026-11-27 (MiMo Flash, v1) | **2026-12-02 (DeepSeek Flash, v2)** |
|---|---:|---:|---:|
| Strict Passed (`pass@1`) | 6 / 11 (54.5%) | 9 / 11 (81.8%) | **10 / 11 (90.9%)** |
| Behavior Passed | N/A (single metric) | N/A (single metric) | **10 / 11 (90.9%)** |
| Doc-Wording-Only Failures | — | — | **0** (`multi-file` & `recovery-state` both passed doc + behavior) |
| False Completion Rate | 18.2% (2 / 11) | 9.1% (1 / 11) | **9.1% (1 / 11)** |
| Tool Execution Failure Rate | 0.0% | 0.0% | **0.0% (0 / 143)** |
| Wire Prefix / Tool Schema Drift | 0 / 1 | 0 / 0 | **0 / 0** |
| Mean Duration / Task | 160.1 s | 155.1 s | **32.1 s** |
| Mean First-Token Latency | 3.60 s | 1.40 s | **0.79 s** |

> Note on the single `starter-suite-v2` miss: in the `repeat=1` run, `deepseek-flash` rejected an in-project absolute path inside `resolveTarget('/projects/a', '/projects/a/src/main.js')` (model-side logic edge case; 0 host/tool errors). In the subsequent `cross-model-repeat-slice-v2` (`repeat=2`) runs, `desktop-project-path-repair` passed **2/2 on DeepSeek Flash**, **2/2 on Kimi K3.1 Pro**, and **2/2 on Qwen4 Max** (6/6 across all three vendors).

## Real Production Bugs Caught & Fixed During This Live Eval

1. **DeepSeek thinking-mode continuation crash (`HTTP 400`)** — `server/services/loop/modelAssistantHistory.js` + `server/adapters/outboundMessagePipeline.js`:
   - In the first `approval-modes-v2` run on `deepseek-flash`, a host continuation turn failed with `The reasoning_content in the thinking mode must be passed back to the API` because `modelAssistantHistoryMessage` omitted `response.reasoning` and `ensureActiveTurnReasoningContent` skipped assistant messages without `tool_calls`.
   - Fixed at both layers and locked with unit regression tests in `tests/outboundMessagePipeline.test.js`.
2. **False-positive `explicit_read_only_constraint` on reporting clauses** — `server/services/chatToolSelection.js`:
   - The phrase `"without claiming any change succeeded"` matched `EXPLICIT_READ_ONLY` (`without ... change`), blocking `edit_file` before it reached the `normal`-mode approval gate.
   - Added `NON_CLAIMING_REPORT_BOUNDARY` scrubbing in `readOnlyBoundaryText` while keeping real read-only directives intact (`tests/chatToolSelection.test.js`).
   - Re-running `approval-modes-v2` immediately jumped from `3/4` to **`4/4` (100%)** on DeepSeek Flash and **`4/4` (100%)** on Qwen4 Max with `0` wire drift.

## Honest Scope Notes

- `magpie` gateway models (`auto/kimi-k3.1-pro`, `auto/qwen4-max`) do not report upstream `prompt_tokens` / `cacheHitTokens` in SSE usage envelopes, so KV cache hit rate (`81.6%` / `82.1%` / `73.0%`) is measured strictly from direct `api.deepseek.com` runs where usage metrics are reported.
- Interactive human-approved `normal`-mode mid-turn approval/rejection/cancel flows remain verified end-to-end against real SQLite + real disk in `tests/approvalLifecycleEval.test.js`, while CLI non-interactive live `approval-modes-v2` proves `plan` read-only, `acceptEdits` auto-edit, and `normal` fail-closed write/shell denial across two model vendors.
