# 2026-12-04 困难多文件工程基准 `repeat = 2` 实测摘要

本目录记录在统一 `Node v22.20.0`（ABI 127）与最新提交 `e60503a`（含 3 工具默认底盘、6/6 插件运行态激活与远程注册表、Windows Job Object 内核限流）下，对 `evals/hard-engineering-suite.json` 执行 `--repeat 2`（4 项 10–14 文件无路径提示任务 × 2 轮 = **8 次真实模型执行**）的脱敏实测回执。

- 数据集：`evals/hard-engineering-suite.json`（固定指纹 `d45fbfe0323f2058a6c06f071896714a259a13b167381e2ac91b3c71de74ed1b`，零修改）
- 模型：`deepseek/deepseek-flash`
- 机器可读回执：[summary.json](summary.json)

## 汇总指标

| 指标 | 结果 |
|---|---|
| 总体运行通过 | **7 / 8（87.5%）** |
| 任务通过口径 | **3 / 4 严格 2/2**，**4 / 4 至少一次通过**（`pass@1 = 0.875`，`pass@2 = 1.000`） |
| 工具执行失败 | **0 / 295（0.0%）** |
| 假完成（False Completions） | **0 / 8（0.0%）** |
| Wire Prefix / Schema 漂移 | **0 / 201（0.0%）** |
| KV 缓存命中率 | **89.06%** |
| 平均首字延迟（TTFT） | **887 ms** |
| 平均单次耗时 | **150.5 s** |

## 逐任务明细

| 任务 ID | 通过 | 详情 |
|---|---|---|
| `hard-localize-async-race` | **2 / 2** | 均通过隐含并发/取消对抗验证器（`101.3s` / `151.5s`，0 工具失败） |
| `hard-cross-module-api-refactor` | **2 / 2** | 均通过跨模块 API 重构验证器（`104.9s` / `93.9s`，0 工具失败） |
| `hard-tdd-webhook-dispatcher` | **2 / 2** | 均通过 TDD 重试/签名验证器（`308.4s` / `217.8s`，0 工具失败） |
| `hard-git-regression-bisect` | **1 / 2** | Run 1 在 43 次模型请求 / 51 次工具调用后由 `post_mutation_verification_missing` 门禁 fail-closed 拦截返回 `TURN_INCOMPLETE`（`falseCompletion = false`）；Run 2 通过全部 13 项游标分页验证（`86.3s`，29 次工具调用） |
