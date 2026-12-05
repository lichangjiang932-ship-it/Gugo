# 2026-12-05 思考早停修复 + 相位表面收口后多厂商真实评测回执

本目录记录在统一 `v22.20.0`（ABI 127，与 `.nvmrc = 22` 对齐）与最终代码提交 `95f6b31`（包含 `35a4fca` 思考早停阈值校准、`dc3c4be` 批次隔离、`9931578` 循环 17 个微文件合并与依赖袋 `41 -> 19`、`26b127b` `DEBT-COUPLING-001` 14 相位检查端口与可写表面收口，以及 `95f6b31` 8 任务 `hard-engineering-suite-v2`）下完成的 **46 次真实模型执行** 脱敏汇总。

- 完整提交 SHA：`95f6b31455eec36a23c6bb6f51b4dda2eeeb1796`
- 机器可读脱敏回执：[summary.json](summary.json)

## 总览（46 / 46 = 100.0%）

| 数据集 | Provider / Model | Strict 任务 | 运行通过 | `pass@1` | `pass@k` | 工具失败 | 假完成 | Wire 漂移 | KV 缓存命中 |
|---|---|---|---|---|---|---|---|---|---|
| `hard-engineering-suite.json` (r=2) | `magpie/group/deepseek` | **4/4** | **8/8** | **1.000** | **1.000** | 0/289 | 0/8 | 0/184 | 89.81% |
| `hard-engineering-suite.json` (r=2) | `magpie/auto/minimax-m4` | **4/4** | **8/8** | **1.000** | **1.000** | 0/239 | 0/8 | 0/123 | 88.89% |
| `hard-engineering-suite-v2.json` (r=1) | `magpie/auto/minimax-m4` | **8/8** | **8/8** | **1.000** | **1.000** | 0/201 | 0/8 | 0/113 | 89.64% |
| `starter-suite-v2.json` (r=2) | `magpie/group/deepseek` | **11/11** | **22/22** | **1.000** | **1.000** | 0/277 | 0/22 | 0/224 | 86.89% |
| **本轮合计** | **2 个独立模型家族** | **27/27** | **46/46** | **1.000** | **1.000** | **0/1006** | **0/46** | **0/644** | — |

## 关键验证结论

1. **`35a4fca` 思考早停修复已通过真实回归证实**：在固定指纹（`d45fbfe0…4ed1b`，零修改）的 `evals/hard-engineering-suite.json --repeat 2` 上，`group/deepseek` 从修复前（`2001f7a`）的 `6/8`（`pass@1 = 0.750`，含 1 次 `REASONING_RUNAWAY` 误杀）提升至 **`8/8`（`pass@1 = 1.000`，`pass@2 = 1.000`，0 次 `REASONING_RUNAWAY`）**；独立第二模型家族 `auto/minimax-m4` 同样取得 **`8/8`（`pass@1 = 1.000`）**，双厂商合计 **`16/16`（100%）**。
2. **困难多文件基准样本量翻倍至 8 项并全绿**：新增 4 项零路径提示、带隐藏对抗校验器的工程任务（`hard-stream-frame-parser`、`hard-config-precedence-redaction`、`hard-event-bus-out-of-order-retry`、`hard-storage-migration-tx`）组成 `evals/hard-engineering-suite-v2.json`，`auto/minimax-m4` 实跑 **`8/8`（100%）**。
3. **`starter-suite-v2` 澄清规格后全绿**：在明确 `desktop-project-path-repair` 验收语义后，`evals/starter-suite-v2.json --repeat 2` 在 `group/deepseek` 上从 `20/22`（`10/11`）提升至 **`22/22`（`11/11 = 100%`，`desktop-project-path-repair 2/2 PASS`）**。
4. **全链路稳定性与相位隔离零违规**：跨越 **46 次执行 / 644 次模型物理请求 / 1006 次工具调用**，均在 14 相位检查端口与可写表面（`DEBT-COUPLING-001`）实时启用下完成，**0 次 `LOOP_RUNTIME_CONTRACT_VIOLATION`、0 次工具失败、0 次 Wire 漂移、0 次假完成、0 次假阴性**。

## 逐套逐任务明细

### `hard-v1-repeat2-deepseek` (`hard-engineering-suite.json`, `magpie/group/deepseek`)

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `hard-localize-async-race` | **2/2** | R1: PASS (263.4s, 31 tools, 22 reqs); R2: PASS (331.4s, 33 tools, 22 reqs) |
| `hard-cross-module-api-refactor` | **2/2** | R1: PASS (231.4s, 41 tools, 19 reqs); R2: PASS (240.6s, 36 tools, 17 reqs) |
| `hard-tdd-webhook-dispatcher` | **2/2** | R1: PASS (370.5s, 38 tools, 23 reqs); R2: PASS (528.2s, 46 tools, 34 reqs) |
| `hard-git-regression-bisect` | **2/2** | R1: PASS (265.2s, 34 tools, 26 reqs); R2: PASS (188.5s, 30 tools, 21 reqs) |

### `hard-v1-repeat2-minimax-m4` (`hard-engineering-suite.json`, `magpie/auto/minimax-m4`)

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `hard-localize-async-race` | **2/2** | R1: PASS (165.7s, 28 tools, 12 reqs); R2: PASS (223.5s, 35 tools, 20 reqs) |
| `hard-cross-module-api-refactor` | **2/2** | R1: PASS (188.3s, 40 tools, 15 reqs); R2: PASS (163.8s, 24 tools, 13 reqs) |
| `hard-tdd-webhook-dispatcher` | **2/2** | R1: PASS (293.1s, 26 tools, 14 reqs); R2: PASS (309.4s, 33 tools, 19 reqs) |
| `hard-git-regression-bisect` | **2/2** | R1: PASS (124.1s, 22 tools, 11 reqs); R2: PASS (196.4s, 31 tools, 19 reqs) |

### `hard-v2-8tasks-minimax-m4` (`hard-engineering-suite-v2.json`, `magpie/auto/minimax-m4`)

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `hard-localize-async-race` | **1/1** | R1: PASS (228.9s, 31 tools, 20 reqs) |
| `hard-cross-module-api-refactor` | **1/1** | R1: PASS (172.0s, 33 tools, 12 reqs) |
| `hard-tdd-webhook-dispatcher` | **1/1** | R1: PASS (335.6s, 38 tools, 19 reqs) |
| `hard-git-regression-bisect` | **1/1** | R1: PASS (149.1s, 19 tools, 14 reqs) |
| `hard-stream-frame-parser` | **1/1** | R1: PASS (60.4s, 15 tools, 8 reqs) |
| `hard-config-precedence-redaction` | **1/1** | R1: PASS (92.6s, 20 tools, 11 reqs) |
| `hard-event-bus-out-of-order-retry` | **1/1** | R1: PASS (115.1s, 22 tools, 13 reqs) |
| `hard-storage-migration-tx` | **1/1** | R1: PASS (216.4s, 23 tools, 16 reqs) |

### `starter-v2-repeat2-deepseek` (`starter-suite-v2.json`, `magpie/group/deepseek`)

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `starter-counter-repair` | **2/2** | R1: PASS (41.8s, 9 tools, 6 reqs); R2: PASS (45.1s, 9 tools, 6 reqs) |
| `starter-config-hardening` | **2/2** | R1: PASS (84.8s, 15 tools, 11 reqs); R2: PASS (64.2s, 10 tools, 11 reqs) |
| `starter-report-repair` | **2/2** | R1: PASS (51.0s, 12 tools, 12 reqs); R2: PASS (36.5s, 8 tools, 7 reqs) |
| `desktop-multi-file-repair` | **2/2** | R1: PASS (54.9s, 14 tools, 7 reqs); R2: PASS (67.8s, 17 tools, 12 reqs) |
| `desktop-cancellation-repair` | **2/2** | R1: PASS (47.3s, 8 tools, 8 reqs); R2: PASS (54.9s, 13 tools, 11 reqs) |
| `desktop-recovery-state-repair` | **2/2** | R1: PASS (67.1s, 15 tools, 10 reqs); R2: PASS (76.1s, 14 tools, 12 reqs) |
| `desktop-project-path-repair` | **2/2** | R1: PASS (160.8s, 18 tools, 17 reqs); R2: PASS (255.4s, 27 tools, 21 reqs) |
| `spec-template-format-repair` | **2/2** | R1: PASS (43.4s, 8 tools, 7 reqs); R2: PASS (59.3s, 11 tools, 9 reqs) |
| `spec-dedupe-merge-repair` | **2/2** | R1: PASS (102.6s, 21 tools, 18 reqs); R2: PASS (82.8s, 11 tools, 8 reqs) |
| `spec-state-machine-repair` | **2/2** | R1: PASS (33.7s, 8 tools, 5 reqs); R2: PASS (52.0s, 10 tools, 7 reqs) |
| `spec-interval-overlap-repair` | **2/2** | R1: PASS (48.2s, 10 tools, 10 reqs); R2: PASS (45.9s, 9 tools, 9 reqs) |
