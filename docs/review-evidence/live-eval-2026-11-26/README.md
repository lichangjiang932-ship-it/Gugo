# Live Agent Evaluation Evidence (2026-11-26)

- **Dataset**: `evals/starter-suite.json` (11 tasks, disposable fixture workspaces, external tamper-proof verifiers)
- **Dataset Fingerprint**: `c41d2e374b7bbfe1e2e971f0bb467bf00c94763337840d0cdb6e9ffc28db9db2`
- **Model**: `mimo-v2.6-flash`
- **Machine-readable summary**: [`summary.json`](./summary.json)

## Full 11-Task Run (`summary.json#fullRun`)

| Metric | Value |
|---|---|
| Strict Passed | 6 / 11 (54.5%) |
| False Completions | 2 (`desktop-multi-file-repair`, `desktop-recovery-state-repair`: code passed, README paraphrased required literal phrase) |
| KV Cache Hit Rate (mean across 11 tasks) | 83.2% (multi-round tasks 86.2%–90.6%) |
| Tool Execution Failure Rate | 0% (0 / 120 calls) |
| Wire Prefix Changes | 0 / 80 model requests |
| Wire Tool Schema Changes | 1 / 80 model requests |
| Mean First-Token Latency | 3.6s |
| Measured `create_pptx` Schema Size | 13,114 bytes |

## Failure Breakdown & Follow-Up Fixes

1. **`spec-template-format-repair` & `spec-dedupe-merge-repair`** (2 tasks): Both originally failed with `EXPLICIT_READ_ONLY_CONSTRAINT` because `"Do not mutate template or values"` / `"Do not mutate the inputs"` falsely triggered file-level read-only detection.
   - Added narrowed `CODE_IMMUTABILITY_CONTRACT` in `server/services/chatToolSelection.js` (excluding broad words like `state`, verified by adversarial read-only tests).
   - Targeted live re-verification (`summary.json#targetedReverifyAfterCodeImmutabilityFix`): `spec-template-format-repair` passed (86.3% cache hit, 0 prefix changes); `spec-dedupe-merge-repair` uncovered a long-span verb miss in `readOnlyBoundaryText`, which was subsequently fixed and covered by unit regression tests.
2. **`desktop-multi-file-repair` & `desktop-recovery-state-repair`** (2 tasks): Code passed; README verifier expected exact regex phrases (`/negative amounts are included/iu`, `/unknown remains unknown/iu`).
3. **`desktop-project-path-repair`** (1 task): Upstream model stall/timeout (`600s`, 3 model failures / 2 failovers).

## Subsequent Correctness Hardening (Post-Baseline)

- Restored host-side deterministic disk SHA-256 + Office OOXML verification in `light` mode (`server/services/loop/lightMutationDiskVerifier.js`) instead of clearing `pendingMutationTargets` blindly.
- Hardened `evaluateTaskAcceptance` prose fallback (`server/services/jobTaskAcceptance.js`) to return `blocked` when zero execution/verification evidence is present.
- Note: A fresh full 11-task re-run on the hardened tree is still needed before claiming a higher full-suite pass rate than the measured 6 / 11 (54.5%) baseline.
