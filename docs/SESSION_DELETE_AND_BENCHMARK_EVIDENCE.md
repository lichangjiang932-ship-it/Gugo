# A2 与 C0：删除会话回执及公开评测读回

## 变更范围

从 `440059255024adf6e580f397905a0d0cf3eee997` 建独立工作树 `fix/session-delete-benchmark-evidence`。改前上游工作树无待提交源码。Antigravity 并行新增的 `719ec9a` 只更新旧快照回执，其原工作树 `npm run verify:receipt:check` 已通过；该回执不验证此修复分支。

本批只做 A2 和 C0。不改内核、模型提示、预算、侧栏布局及四个工作台入口；不改服务端删除事务、审批或归属判定。尚未提交、推送、打包。未运行正式评测、不启动 Docker 或读取桌面模型配置。

## A2：删除请求、当前状态和反馈分开

| 证据 | 客户端行为 |
|---|---|
| 当前 `DELETE` 返回 `ok:true`、`deleted:true`，且 `previousRevision` 匹配请求版本 | 移除对应会话，显示「已删除」。如果本地同 ID 已出现更高版本，先读回，不用旧回执清新记录。 |
| 回包无效、连接丢失、版本冲突等 | 按同一用户/后端作用域发一次不缓存的快照查询；不自动再发 DELETE。 |
| 返回该会话的有效快照 | 保留会话，采用确认过的版本，显示「会话仍存在」；下一次 DELETE 需要用户明确确认。 |
| 认证路由返回规范 `404 / SESSION_NOT_FOUND` | 移除当前 owner 视图里的旧条目，报告「已不在当前会话列表」；不宣称别的 owner 的数据或不可见的后台清理已完成。 |
| 核对失败、非规范 404、身份变更、快照版本无效 | 不清会话，不称已删除/确认未删除。当前弹窗只提供「核对状态」；可收起。 |
| 明确的任务仍在运行等拒绝 | 保留会话，给出可操作原因；不用后端原始异常正文作为 UI 文案。 |

纯本地遗留会话既有回退保留；删除路径的服务端前置检查不再把任意 404 当作可信缺席。用户、后端标识和凭据在请求前后检查，不把返回结果应用到其他账号。服务端的 expectedRevision 原子校验、删除日志和活跃回合拒绝仍为权威。

打开确认层时由内联提示呈现失败；如果任务结束前已收起，才出现一条通知。重新打开同一未知操作时从通知切回弹窗，并继续只读状态。当前保护为运行中的操作与同一侧栏挂载期间的核对，不新增跨应用重启的持久删除回执。用户主动重启后不自动回放删除。

测试包括：正回执和畸形 HTTP 200、无效 404、只读重查、确认存在后按新 revision 手动重试、真实 SQLite/路由删除后模拟回包丢失、确认缺席、A/B 并行、换 owner 及迟到版本、显隐通知和防双击。

## C0：Gugo 自己的检查不是官方判断

新汇总格式为 `gugo.public_benchmark_report.v2`：

- `metrics.scoreBasis: "adapter_checks"` 指生成/本地核验等适配器指标。旧 `metrics.resolveRate` 等标量为消费方兼容保留，不包含官方结果。
- `official` 保存本次上游运行绑定、每题 `officialOutcome`、计数、覆盖和选集分数。缺报告、错题单、重复、冲突、超时、部分题未评分均不产出可用比例；`resolveRate` 为 `null`。上游明确报告空补丁按 `empty_patch` 计入所选题分母，不能当通过；基础设施/未知题单独列出而不是算成模型失败。
- `provenance.officialHarnessEvaluated` 需要上游正常退出且本次结果覆盖全部冻结题单。`isOfficialLeaderboardScore` 始终为 `false`：项目未向正式榜单提交，也不能由 `--scope` 修改标签授权背书。

### SWE-bench Verified

`--evaluate` 才调用上游 `swebench.harness.run_evaluation`。每次使用新建独立目录、随机 run ID、绝对预测文件路径、显式 `--instance_ids` 绑定选集。记录预测文件和官方报告 SHA-256；只读取该次目录下支持的两种结果路径：

1. 当前上游 `logs/run_evaluation/<run_id>/results.json`。
2. v4.1.0 的 `<model_name_or_path将斜杠替换为__>.<run_id>.json`。

校验 `submitted_ids`、`completed_ids` 与 resolved/unresolved/empty/error 等 ID 集是否与选集匹配，不读 stdout 中的成绩文字，不搜索旧输出目录的报告。如果用户显式要求 `--evaluate` 却无完整官方结果，仍写 `predictions.jsonl`、`summary.json` 和已取得的证据，但进程非零退出。仅生成预测和本地测试仍可独立执行。源码形状参考 SWE-bench 的 `726c5461e2ef52d83cf1ea2107870a8bb3328d57` 与 `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e`，离线 fixture 模拟两种布局，不冒称安装了上游评测器。

### Terminal-Bench / Harbor 离线核对

Node `bench:terminal` 是适配器路径；其 `harbor_trials.json` 不是 Harbor 的作业回执，不能拿来填官方分。对**实际** Harbor 已结束作业的上游 `result.json`，使用：

```text
node benchmarks/terminal-bench/inspect-harbor-result.mjs <task-manifest.json> <upstream-result.json> <execution-receipt.json>
```

`task-manifest.json` 记录所选 `dataset` 和 `taskIds`；`execution-receipt.json` 由实际 harness 执行方记录 `jobId`、`exitCode`、`timedOut`、`manifestSha256` 与 `resultSha256`。核对支持的是封闭 `trial_results` 列表、每题单次 binary verifier reward 的作业格式（上游 Harbor `a05affba3e7ac7720a5b7244f73f3989a39b27b0`）；不存在/不支持的格式、旧作业身份、修改字节、缺题、重复、非二值/异常结果均不出分。不自动运行 Harbor，也不把本地 JSON 哈希绑定当成远程签名或外部榜单认证。C1 需要从真实 Harbor 执行方自动采集运行回执，不能手填写退出码制造基线。

## C1 执行检查表（下一批）

1. 用计划调用的 Python 环境检查上游包；`docker version --format '{{.Server.Version}}'` 必须有服务端版本。本轮探测本机 Docker Linux Engine 不可用，当前 Python 未检出 `harbor` / `swebench`；不自动安装或启动。
2. 固定源码快照、Node/依赖锁、评分器/数据集版本、镜像、题单/seed、模型实际 ID、loop policy、任务超时、并发、Gugo 独立 HOME/GUGO_HOME 和授予的连接；Harbor 容器需要先实际验证 `gugo` 和运行依赖可用。不要通过真实桌面用户配置运行，或用 mode 绕过容器隔离。
3. 先 1–2 题验证正常/失败证据，之后经模型与资源预算授权才扩大至 TB20 / SWE50。`GUGO_MAX_ITERS` 与 per-task timeout 记录在基线中；`--pricing` 是事后估算而非美元硬闸。把生成失败、真实测试失败、上游基础设施及未判定分开记录；未测不填 0。
4. B0 用同一题单、模型、时限和计量口径配对回跑，B1/B2 按失败分布排序。A1/A3/A4 待独立补术语、计量显示与侧栏可读性。真正的 GitHub CI、原生安装和签名另有门槛。

## 本地验证记录

- 改前在独立工作树定向 6 文件 / 95 项通过；增加回执和评分边界后先红再绿。
- 最终定向 14 文件 / 199 项 PASS。已用真实路由和隔离 SQLite 复现删除提交后回包丢失：只发一次 DELETE 和一次 GET，正确显示当前会话缺席。
- 真实用户、数据库和模型均未参与：删除通过真实路由/隔离 SQLite 和合成认证，MCP/桌面/Provider 不启动。官方评测的产物读回使用上游形状的 fixture，不是分数。
- 终局冻结全量 **1243 文件 / 10367 项 PASS / 0 失败 / 0 原生重试 / 3176.091 秒**；3571 份源文件前后哈希完全一致。组合运行实际 **15/16 门禁**：桌面门禁 73 PASS/1 FAIL；同命令、同隔离环境单独复跑 74/74 PASS。主验证器只保留失败输出尾部，无法可靠归因到具体测试；不改写原失败或以重跑替整轮。组合回执也不满足干净已提交源的发布条件。证据：[verification-summary.json](review-evidence/session-delete-benchmark/verification-summary.json) · [observed-gates.json](review-evidence/session-delete-benchmark/observed-gates.json) · [frozen-source.json](review-evidence/session-delete-benchmark/frozen-source.json)。未运行两平台 GitHub CI。
