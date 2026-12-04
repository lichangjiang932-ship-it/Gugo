# Live Hard Engineering Benchmark Evidence (2026-12-03)

- **Dataset**: `evals/hard-engineering-suite.json` (4 multi-file 10–14 file tasks, symptom-only prompts with zero file-path hints, hidden adversarial verifiers, including a 6-commit Git repository bisection task)
- **Dataset SHA-256 Fingerprint**: `d45fbfe0323f2058a6c06f071896714a259a13b167381e2ac91b3c71de74ed1b` (identical across all 3 vendors)
- **Runtime**: Node `v22.20.0` (ABI `127`, aligned with `.nvmrc = 22`)
- **Aggregate Result**: **12 / 12 (100%)**, **0 / 333 tool failures (0%)**, **0 false completions**, **0 wire prefix/schema drift events**

## 3-Vendor Matrix

| Vendor / Model | Pass Rate | False Completions | Tool Calls | Tool Failures | Wire Drift | Prompt Cache Hit | Mean Duration |
|---|---:|---:|---:|---:|---:|---:|---:|
| `deepseek/deepseek-flash` | **4/4 (100%)** | 0 | 131 | 0 | 0 | **88.82%** | 126.7s |
| `magpie/auto/qwen4-max` | **4/4 (100%)** | 0 | 96 | 0 | 0 | N/A (gateway omits) | 140.2s |
| `magpie/auto/kimi-k3.1-pro` | **4/4 (100%)** | 0 | 106 | 0 | 0 | N/A (gateway omits) | 385.4s |

## Per-Task Breakdown

| Task ID | Scope | DeepSeek Flash | Qwen4-Max | Kimi K3.1 Pro |
|---|---|---|---|---|
| `hard-localize-async-race` | 12-file async singleflight + tenant cache + workerPool race | PASS (96s, 25 tools) | PASS (165s, 23 tools) | PASS (334s, 20 tools) |
| `hard-cross-module-api-refactor` | 14-file billing/ledger float -> integer cents + currency guard | PASS (169s, 46 tools) | PASS (110s, 28 tools) | PASS (381s, 31 tools) |
| `hard-tdd-webhook-dispatcher` | 10-file greenfield SPEC.md + hidden 12-case adversarial suite | PASS (155s, 36 tools) | PASS (204s, 28 tools) | PASS (593s, 31 tools) |
| `hard-git-regression-bisect` | 6-commit git history bisection + composite keyset + HMAC | PASS (86s, 24 tools) | PASS (83s, 17 tools) | PASS (233s, 24 tools) |

## Real Harness Bottlenecks Exposed & Fixed During Benchmarking

1. **Healthy Reasoning Ceiling Too Tight (`turnEngineHost.js`)**: `MODEL_EXECUTION_REASONING_MAX_CHARS: '24000'` aborted non-repetitive multi-file TDD planning on `deepseek-flash` at 23,995 chars. Raised to `'64000'` while keeping `createReasoningLoopDetector` active for `<4k`-char early stopping of genuine repetition loops.
2. **TDD Repair Ceiling Too Tight in `light` Mode (`taskVerificationRepair*.js`)**: `MAX_TASK_VERIFICATION_FAILURES = 3` killed healthy edit-test-fix loops on the 3rd test run. Raised `light`-mode cap to `6` while keeping `guided` mode at `3` (preserving `REPAIR-02`).
