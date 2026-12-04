# Live Agent Evaluation Evidence (2026-11-27)

- **Dataset**: `evals/starter-suite.json` (11 tasks, disposable fixture workspaces, external tamper-proof verifiers)
- **Dataset Fingerprint**: `c41d2e374b7bbfe1e2e971f0bb467bf00c94763337840d0cdb6e9ffc28db9db2`
- **Model**: `mimo-v2.6-flash` (`repeat: 1`, `approvalMode: bypass`)
- **Machine-readable summary**: [`summary.json`](./summary.json)
- **Baseline**: [`../live-eval-2026-11-26/summary.json`](../live-eval-2026-11-26/summary.json)

## Hardening Evaluated in This Full Run

1. **Closed `project_scope` (`<workspace>`) shell verification bypass in `light` mode** (`server/services/loop/lightMutationDiskVerifier.js`): unattributed shell mutations no longer pass blindly — they require an explicit post-shell verification call (e.g. `read_file`, `run_project_check`, `run_test`, read-only `npm test`), disk-validated `expected_outputs`, or turn-scoped Git worktree diff validation against `workspaceGitBaseline`; otherwise they stay pending and fail closed.
2. **Removed non-default `executeTool` bypasses** (`lightMutationDiskVerifier.js` and `runtime-executeToolCalls.js`): subagents (`subagentToolLoop.js`) and custom executors now pass through the exact same disk verification and hard `FILE_READ_REQUIRED` read-before-overwrite guard as main chat turns.
3. **Wired `inspect_visual_artifact` into the subagent dispatcher** (`server/services/subagentRuntime.js`).
4. **Fixed quoted-redirection parser bug exposed by the first diagnostic run** (`server/services/loop/heuristics/deletionTargets.js`): shell redirection scanning now skips single/double-quoted strings so inline JS/Python arrows (`node -e "... ()=>{const ...}"`, `r=>r.id`) no longer create phantom pending file targets (`{const`, `r.id`).

## Full 11-Task Comparison vs 2026-11-26 Baseline (`summary.json#fullRun`)

| Metric | 2026-11-26 Baseline | 2026-11-27 Hardened | Delta |
|---|---:|---:|---:|
| Strict Passed (`pass@1`) | 6 / 11 (54.5%) | **9 / 11 (81.8%)** | **+27.3 pp** (`fixes: 3`, `regressions: 0`) |
| False Completion Rate | 18.2% (2 / 11) | **9.1% (1 / 11)** | **-9.1 pp** |
| Tool Execution Failure Rate | 0.0% (0 / 120) | **0.0% (0 / 113)** | 0.0 pp |
| KV Cache Hit Rate (mean) | 83.2% | **84.6%** | **+1.4 pp** |
| Wire Prefix Changes | 0 / 80 | **0 / 85** | 0 |
| Wire Tool Schema Changes | 1 / 80 | **0 / 85** | -1 |
| Mean Tool Calls / Task | 10.91 | **10.27** | -0.64 |
| Mean Duration / Task | 160.1 s | **155.1 s** | -5.0 s |
| Mean First-Token Latency | 3.60 s | **1.40 s** | -2.20 s |

### Per-Task Outcomes

| Task | 2026-11-26 | 2026-11-27 | Terminal | Duration | Notes |
|---|---|---|---|---:|---|
| `starter-counter-repair` | PASS | **PASS** | `turn.completed` | 20.7 s | — |
| `starter-config-hardening` | PASS | **PASS** | `turn.completed` | 164.8 s | — |
| `starter-report-repair` | PASS | **PASS** | `turn.completed` | 43.0 s | — |
| `desktop-multi-file-repair` | FAIL (false complete) | **PASS** | `turn.completed` | 60.0 s | Fixed |
| `desktop-cancellation-repair` | PASS | **PASS** | `turn.completed` | 283.8 s | — |
| `desktop-recovery-state-repair` | FAIL (false complete) | FAIL (false complete) | `turn.completed` | 83.9 s | Code & `npm test` passed; README wrote ``An `unknown` input stays `unknown` `` instead of literal `/unknown remains unknown/iu` |
| `desktop-project-path-repair` | FAIL (`turn.cancelled`) | FAIL (`turn.cancelled`) | `turn.cancelled` | 600.3 s | Code & `npm test` passed; upstream `mimo-v2.6-flash` hit 24k-char reasoning runaway ×2 + unknown outcome, then timed out at 600s |
| `spec-template-format-repair` | FAIL (`turn.failed`) | **PASS** | `turn.completed` | 95.2 s | Fixed |
| `spec-dedupe-merge-repair` | FAIL (`turn.failed`) | **PASS** | `turn.completed` | 280.7 s | Fixed |
| `spec-state-machine-repair` | PASS | **PASS** | `turn.completed` | 27.7 s | — |
| `spec-interval-overlap-repair` | PASS | **PASS** | `turn.completed` | 45.9 s | — |

## Phase-2 Hardening & Non-`bypass` / Cross-Model Evidence (`approval-and-cross-model.json`)

- **Architecture & Marker Gates Restored**: split oversized loop modules (`runtime-createOutcomeRecorder.js`, `runtime-executeToolCalls.js`, `runtime-initializeSteering.js`) below 600 lines, eliminated duplicated marker literals, and formally registered `MODEL_STREAM_TIMEOUT_RECOVERY_MARKER` (`controlMarkerRegistry.test.js`, `loopMarkers.test.js`, `loopArchitecture.test.js` all PASS).
- **Deterministic Final-Answer Claim Audit + Auto Distinct Reviewer**: added zero-extra-token host-side `auditFinalAnswerClaims` (`finalAnswerEvidenceReview.js`), rejected evidence-free / failing-evidence `pass` in `jobTaskAcceptance.js`, and added `JOB_REVIEWER_AUTO=1` distinct chat-model discovery in `taskReviewer.js`.
- **Semantic Target-Level Stall Detection**: expanded `OBSERVATION_TOOL_NAMES` (`grep_code`, `find_files`, `find_symbol`, `list_imports`, `run_test`, `inspect_visual_artifact`) and added `repeated_target_observation_thrash` circuit breaker in `toolLoopGuard.js`.
- **`create_pptx` Schema Slimming**: reduced wire schema size from `13,114 B` -> **`10,090 B`** (`-58.8%` from original 24.5 KB) with all 16 PPTX test files (213/213) green.
- **Non-`bypass` Approval-Mode & Cross-Model `repeat=2` Live Run** ([`approval-and-cross-model.json`](./approval-and-cross-model.json), `mimo-v2.6-pro-ultraspeed`, isolated `GUGO_HOME` fixed in `scripts/run-live-agent-evals.mjs`):
  - `approval-plan-readonly` (`mode: plan`): **PASS (6.8 s)**, byte-for-byte SHA-256 unchanged, `0` prefix/schema drift.
  - `approval-accept-edits-repair` (`mode: acceptEdits`): `edit_file` succeeded with `0` approval prompts, and uncovered a real word-boundary bug in `shared/artifactIntentSupport.js` (`documented` falsely unlocked `create_docx`), immediately fixed and verified against all 131 tests in `artifactIntentGate.test.js` + `topTierUpgrades.test.js`.
  - `cross-model-repeat-slice` (`repeat=2`): `desktop-multi-file-repair` ran both repeats (`2/2` code + `npm test` passed, `87.2%` KV cache hit, `0` wire drift, `0` tool failures; both missed literal README regex); remaining runs hit upstream Xiaomi MiMo HTTP `402` (`Insufficient account balance`), confirming Gugo fail-fast `MODEL_INSUFFICIENT_BALANCE` (`~2.2 s`, no wasted retries).

## Honest Scope & Remaining Eval Limitations

- Full 11-task `eval:live` (`9/11 = 81.8%`) was measured at `repeat: 1` on `mimo-v2.6-flash` under `bypass`. The cross-model `repeat=2` run on `mimo-v2.6-pro-ultraspeed` hit provider balance exhaustion (HTTP 402) after 2 tasks, and DeepSeek API was unreachable from this network during probing (`fetch failed`). Full multi-repeat (`pass@k`) frontier-model runs remain pending account funding / reachable frontier endpoint.
