# 2026-12-05 假阴性修复后困难多文件工程基准 `repeat = 2` 复测摘要

本目录记录在统一 `Node v22.20.0`（ABI 127）与提交 `2001f7a`（含已删除临时草稿目录子文件后验核验修复、9 个循环微文件合并、4 个未读控制 marker 移除、7 工具重产物底盘与 VS Code 扩展）下，对 `evals/hard-engineering-suite.json` 执行 `--repeat 2`（4 项 10–14 文件无路径提示任务 × 2 轮 = **8 次真实模型执行**）的脱敏复测回执。

- 数据集：`evals/hard-engineering-suite.json`（固定指纹 `d45fbfe0323f2058a6c06f071896714a259a13b167381e2ac91b3c71de74ed1b`，零修改）
- 模型：`deepseek/deepseek-flash`
- 机器可读回执：[summary.json](summary.json)

## 关键验证结论

| 指标 | 结果 |
|---|---|
| `post_mutation_verification_missing` 假阴性 | **0 / 8（0.0%）**（较 12-04 的 1/8 = 12.5% 已清零） |
| 曾触发假阴性的 `hard-git-regression-bisect` | **2 / 2 PASS**（`85.2s` / `82.8s`，均一次完整收敛） |
| 总体运行通过 | **6 / 8**（`4 / 4` 任务均至少一次通过，`pass@2 = 1.000`） |
| 工具执行失败 | **0 / 229（0.0%）** |
| 假完成（False Completions） | **0 / 8（0.0%）** |
| Wire Prefix / Schema 漂移 | **0 / 136（0.0%）** |
| KV 缓存命中率 | **86.70%** |

## 逐任务明细

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `hard-localize-async-race` | **2 / 2** | `113.3s` / `113.1s`，0 工具失败 |
| `hard-git-regression-bisect` | **2 / 2** | `85.2s` / `82.8s`，0 工具失败，0 假阴性 |
| `hard-cross-module-api-refactor` | **1 / 2** | Run 1 通过（`93.0s`）；Run 2 触发上游退化思考早停 `REASONING_RUNAWAY`（`68.5s`） |
| `hard-tdd-webhook-dispatcher` | **1 / 2** | Run 1 遇到上游网络/连接中断 `MODEL_REQUEST_OUTCOME_UNKNOWN`（保守未盲目重放）；Run 2 通过（`182.4s`） |
