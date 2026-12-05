# 2026-11-27 / 2026-12-05 硬化与全仓冻证回执（15/15 门禁 + 1,226 文件全量 10,249/10,249 通过）

本目录记录分支 `feat/loop-light-policy-optimization` 已提交源码快照 `4208ff7`（在 `e91fd20` 基础上新增 5 笔原子提交：`f72dbe0` 明确 `desktop-project-path-repair` v2 规范边界、`b78e7f9` 重产物轮次 7 工具精简底盘、`4359b5f` 已删除临时草稿目录子文件后验核验修复 + 循环 9 个微文件减法合并、`2001f7a` 零依赖本地优先 VS Code 扩展、`4208ff7` 恢复压缩消费的 2 个控制 marker 使基线收口为 36；源码工作树 `uncommittedSourceEntriesAtVerification = 0`）在运行全部 14 项静态/安全/许可/性能/契约/评测/构建门禁以及完整 **1,226 文件全仓测试套件** 前后的 SHA-256 冻结清单与实测回执。

## 运行环境与工具链说明

- 验证运行时：**`Node v22.20.0`（`NODE_MODULE_VERSION 127`）**，与 `.nvmrc = 22`、`.github/workflows/ci.yml` 主通道及本地已重编的 `node_modules/better-sqlite3/build/Release/better_sqlite3.node` **完全一致（`nvmrcAligned: true`）**。
- 此前同系列快照（聚合 SHA-256 `caa6a3a084aaf07d72fe6952fa28a7d624989cc9d1eb4f4d0d022939887f9753`）亦已在 `Node v24.22.1`（ABI 137）上完成全量 11 门禁 + 1,216 文件 / 10,212 用例零失败兼容复验。
- 本轮已将 `scripts/run-tests.js` 适配 Node 22/24：批量与隔离执行均强制注入 `--test-reporter=tap`，Windows 隔离 JSX 池默认并发降为 `1`，并补齐 Windows V8 原生崩溃退出码重试（`134`、`0x80000003`、`0xC0000409`）。本次 Node `v22.20.0` 全仓 1,226 文件实测 **`nativeCrashRetriesObserved = 0`**（一次零重试全过）。

## 冻结源码快照

- 清单文件：[frozen-source.json](frozen-source.json)
- 覆盖范围：`server/`、`src/`、`shared/`、`scripts/`、`evals/`、`tests/`、`bin/`、`desktop/`、`sdk/`、`extensions/` 及根级 `.nvmrc`、`package.json`、`package-lock.json`、`tsconfig*.json`、`vite.config.js`、`eslint.config.js`（排除 `docs/`、`output/`、`dist/`、`server-data/`、`node_modules/`）
- 文件总数：**3,474**
- 运行前汇总 SHA-256：`0581109768258f09e499eb390e1758760e0bab57ef932f840cbae209f14d8f08`
- 运行后汇总 SHA-256：`0581109768258f09e499eb390e1758760e0bab57ef932f840cbae209f14d8f08`
- 运行期间零修改：`hashesUnchanged = true`（`changedDuringRun = []`）

## 全部 15 项门禁与全仓测试实测结果（15 / 15 EXIT 0）

| 门禁 / 套件 | 结果 | 耗时 |
|---|---|---|
| `npm run lint`（全仓 `eslint . --max-warnings 0`） | **PASS**（exit 0，0 warnings） | 78.8s |
| `npm run audit:functions -- --check` | **PASS**（exit 0，0 complex violations） | 3.7s |
| `npm run audit:prod`（生产依赖安全审计） | **PASS**（exit 0，0 high/critical） | 2.6s |
| `npm run licenses`（407 生产包许可核验） | **PASS**（exit 0） | 0.7s |
| `npm run deps:check` | **PASS**（exit 0） | 1.0s |
| `npm run typecheck` | **PASS**（exit 0，18/18 负向夹具拒绝） | 7.8s |
| `npm run debt:check` | **PASS**（exit 0，**13 / 13**） | 2.2s |
| `npm run i18n:keys` | **PASS**（exit 0，missing=0） | 0.9s |
| `npm run i18n:check` | **PASS**（exit 0，**23 / 23**） | 1.0s |
| `npm run benchmark:checkpoint` | **PASS**（exit 0） | 19.2s |
| `npm run benchmark:search`（`DEBT-SEARCH-001` 10 万消息基准） | **PASS**（exit 0） | 1.9s |
| `npm run eval:docs` | **PASS**（exit 0，**12 / 12 = 100%**） | 13.3s |
| `npm run eval:offline` | **PASS**（exit 0，**71 / 71**，0 blocked attempts） | 164.7s |
| `npm run build` | **PASS**（exit 0） | 6.4s |
| **全仓完整回归 `node scripts/run-tests.js`** | **PASS**（exit 0，**1,226 / 1,226 文件，10,249 / 10,249 用例，0 失败，0 原生重试**） | 1635.9s |

## 2026-12-05 假阴性清零、重产物工具瘦身、循环减法与 VS Code 扩展（`f72dbe0`..`4208ff7`）

10. **已删除临时草稿目录后验核验假阴性清零（0% 假完成 / 0% 假阴性）**：定位 `hard-git-regression-bisect` 12.5% 假阴性的根因（模型写入 `.tmp-bisect/package.json` 后经复合命令 `rmdir /s /q .tmp-bisect && git status --short` 清理临时目录，该子文件滞留 `pendingMutationTargets` 触发 `post_mutation_verification_missing`），在 `mutationClassification.js`、`mutationVerification.js`、`runtime-createOutcomeRecorder.js` 与 `lightMutationDiskVerifier.js` 中补齐已删目录子路径清理、完整祖先目录 `list_directory` 缺席证明及非必需临时草稿删除对账（对显式交付目标与 `requestedMutationContract` 严格维持 fail-closed，新增 `tests/postMutationDeletedScratch.test.js`）。真实模型复测 `hard-git-regression-bisect` 达到 **2/2 PASS（`85.2s` / `82.8s`）**、`post_mutation_verification_missing` 假阴性降至 **0/8**。
11. **重产物轮次 7 工具精简底盘（`-51.5%` PPT Wire 字节）**：收窄 `server/services/chatToolSelection.js` 在未引用本地源码的纯产物创作轮次挂载集——`"Create a PowerPoint about Q3"` 由 14 工具 / `20,689 B`（未过滤 20 工具 / `29,757 B`）压降至 **7 工具 / `13,977 B` canonical / `10,033 B` wire（-51.5%）**（Word 文档 7 工具 / `5,219 B`，Excel 7 工具 / `5,531 B`），同时保持 `search_tools` 增量恢复与 `light` 模式缓存稳定。
12. **`server/services/loop/` 真实减法重构**：合并删除 9 个过细循环微文件（**105 → 96 文件**），移除 2 个真正只写未读的控制 marker（`DIRECTORY_AUTHORIZATION_REFRESH_MARKER`、`SKILL_TRUNCATION_MARKER`，`CONTROL_MARKER_COUNT_BASELINE` **38 → 36**，完整保留 `compactionService.js` 消费的瞬态护栏前缀），共享依赖袋由 **243 → 242**。
13. **v2 评测规范边界澄清与零依赖本地优先 VS Code 扩展**：在 `evals/starter-suite-v2.json`、`evals/cross-model-repeat-slice-v2.json` 与 `evals/fixtures/project-path-repair/README.md` 中明确 `desktop-project-path-repair` 需规范化接受项目根内绝对路径并拒绝根外越界路径（保持 v1 `evals/starter-suite.json` 零修改）；新建零运行依赖本地优先 VS Code 扩展 `extensions/gugo-vscode/`（严格 CSP nonce SSE 侧栏、当前文件/选区编辑器命令、工作区根透传、取消回合与 HTTP+SSE E2E 自动化测试 `tests/vscodeExtension.test.js`）。

## 2026-12-04 顶尖 Agent 三项结构短板收口（工具面 / 插件生态 / OS 内核隔离）

7. **默认会话工具面瘦身至 3 工具底盘（`-77.7%` Schema 体积）**：将 `server/services/chatToolSelection.js` 默认纯会话轮次工具集由 9 个 / `6,201 B` 降至 **3 个 / `1,381 B`**（`load_skill`、`search_tools`、`web_search`），联网查询稳定在 **4 工具 / `1,655 B`**，仓库文档读请求（如 `summarize the README`、`show me package.json`）挂载 **6 工具 / `3,790 B`**；`search_tools` 按需增量激活与 `light` 模式 KV 缓存稳定性保持不变。
8. **插件生态由 1/6 扩展至 6/6 全类型运行态激活 + 签名远程注册表**：新增 `server/services/runtimePluginResourceActivation.js` 零 JS 执行声明式资源槽位，全面解锁 `ppt-theme`、`prompt-template`、`asset-pack`、`agent-template`、`skill-bundle` 与沙箱化 `transformer` 全部 6 类插件的 enable / hot-reload / disable / rollback / 重启恢复（同时严守宿主运行态保护与 `run-sandbox` 仅限 `transformer` 边界）；新增 `server/plugins/remotePluginRegistry.js`、`server/services/remotePluginRegistryService.js`、`server/routes/remotePluginRegistryRoutes.js`，支持 HTTPS-only、DNS 钉扎出网、Ed25519 签名目录校验、SHA-256 压缩包完整性 + 防 zip-slip 与事务化安装（永不自动激活，`GUGO_PURE_LOCAL_MODE=1` 默认阻断）。
9. **默认 OS 级 Shell 隔离配置与 Windows Job Object 内核限流**：升级 `server/utils/windowsTreeKillNativeSource.js` / `windowsTreeKillWorkerSource.js` / `windowsTreeKillRuntime.js` / `processGroup.js`，默认在 `bash_exec` 上由 Windows 内核强制施加 `ActiveProcessLimit`（默认 64）、`JobMemoryLimit`（默认 2 GiB）、`DieOnUnhandledException` 与 `JobObjectBasicUIRestrictions`（阻断剪贴板/桌面/关机逃逸，真机内核测试已实证 `ActiveProcessLimit=3` 拦截第 4 进程创建）；新增 `server/utils/shellIsolationProfile.js`，提供 `SHELL_SANDBOX_MODE=auto|os|docker|host`、POSIX `ulimit` 约束包装，以及 Docker 沙箱对只读命令（如 `git status`、`ls`）与 `SHELL_SANDBOX_WORKSPACE_ACCESS=ro` 自动挂载 `/workspace:ro`。

## 2026-12-03 顶尖编码 Agent 6 项核心能力升级

1. **写后即时诊断与 Codex 级编辑/补丁体验**：新增 `<5ms` 零 Shell 写后 AST/JSON/YAML 语法诊断（`server/utils/postWriteDiagnostics.js`）；`apply_patch` 升级 4 级无歧义匹配（exact → rstrip → trim → unicode_trim）、`@@ <anchor>` 定位、`*** Move to:` 重命名及事务回滚、逐文件 `sha256`/`changedPaths` 与 `rewind_files` 快照覆盖（`applyPatchMatching.js`、`applyPatch.js`、`preMutationSnapshot.js`）；`edit_file` 支持空白/缩进无歧义回退与原子 `edits[]` 多段编辑（`fsEditHelpers.js`、`fsFileTools.js`）。
2. **只读 Shell 并行与流式截断可复读**：`bash_exec` 只读命令启用 `executionMode: 'parallel'`（`run_command` 严格保持 `exclusive` 守住 `SAFE-03` 审批边界）；开放 `APP_DATA_DIR/tool-logs` 与 `background-logs` 的范围化只读读取（`localFileAccessAuthorization.js`）；Shell 回执按 `stdout`/`stderr` 独立去 ANSI 并执行 20% 头部 / 80% 尾部截断（`toolCallResults.js`），压缩阶段保留 `fullOutputPath` 与双流尾部（`contextCompactionMetrics.js`）。
3. **语义微压缩与结构化状态延续**：新增过期文件读与重复命令/查询语义折叠（`contextMicroCompaction.js`）；滚动压缩水位降至 `0.75` 且优先走无损微压缩避免触发全量压缩（`contextCompactionExecution.js`）；压缩摘要显式分离 `modifiedFiles` 与 `readFiles`、保留失败诊断、`manage_todos` 清单及未闭环验证债（`compactionStateSummary.js`）。
4. **子代理工具对等、并发写安全与 Git Worktree 隔离**：为 `explore`/`plan` 补齐纯只读 `git_status`/`git_diff`/`git_log`/`git_blame`（同时严禁写工具），`light` 模式显式只读回合保留只读 `Agent`；批量子代理自动串行化同工作区 `general` 写任务，同时并行运行 `explore`/`plan` 及 `worktree` 隔离任务（`subagentBatchRuntime.js`）；新增 `max_turns` 与 `isolation: 'worktree'` 独立 detached Git worktree 隔离、diff 采集与 `finally` 自动清理（`subagentWorktreeIsolation.js`）。
5. **记忆精度、项目规则发现与 Turn-0 项目快照**：修复 `buildMemorySystemBlock` 标题缺失新鲜度警告标签（`memoryPromptRendering.js`）；新增中英文停用词过滤（`memoryRelevance.js`）与 `project` 记忆工作区隔离（`memoryTools.js`、`memoryContextService.js`）；支持受信任项目目录直接发现 `.claude/CLAUDE.md` 与 `.claude/.gugo/rules/*.md` 模块化规则（`workspaceInstructions.js`）；新增缓存友好的 Turn-0 `# Project Snapshot`（`projectSnapshotPrompt.js`）。
6. **10–14 文件无提示困难工程基准与实测暴露的 2 项宿主瓶颈修复**：新建 4 任务、零路径提示的困难工程套件 `evals/hard-engineering-suite.json`（含 6 提交 Git 回归二分 `setupScript` 与隐藏对抗验证器），在 3 家前沿模型上取得 **12/12（100%）**、`0/333` 工具失败、`0` 假完成、`0` Wire 漂移（DeepSeek Flash KV 缓存命中 **88.82%**）；并修复实测暴露的健康长推理 24k 误截断（`turnEngineHost.js` 提高至 `64k`，保留 `<4k` 重复退化早停）与 `light` 模式 TDD 正常迭代 3 次上限过紧问题（放宽至 `6`，`guided` 模式维持 `3`）。

## 本轮全量清零修复汇总

1. **测试运行器可信度与 Windows 稳定性**（`scripts/run-tests.js`、`tests/runTestsHarness.test.js`）：强制 `--test-reporter=tap` 防止 Node 24 下退出回调掩盖失败；Windows 隔离 JSX 池默认 `concurrency=1` 并支持 `134`/`0x80000003`/`0xC0000409` 原生崩溃重试；`tests/runTestsHarness.test.js` 全部通过。
2. **核心后端与安全契约恢复**：
   - `server/adapters/reasoningLoopDetector.js`：增加自然语言多字符/分隔符结构门槛，保留真实中英文退化循环早停，修复 `tests/modelProxy.test.js` 纯单字符填充误伤回归。
   - `server/adapters/wireToolProjection.js`：从可剥离键移除 `additionalProperties` 与 `pattern`，消除线缆 Schema 与宿主 Ajv 校验漂移（`create_pptx` wire 体积 `10,090 B -> 6,146 B` 创作 / `7,202 B` 修复）。
   - `server/services/turnStreamTimeoutRecovery.js` & `server/adapters/modelRequestOutcome.js`：恢复 `DEFAULT_HOST_AUTO_RECOVER_MAX = 0`（默认严禁对未知上游结果盲目重放）并移除 `STALE_SOCKET_RESET_CODES` 预发送放宽，恢复全部 `modelRequestRetry.e2e`、`modelProgress.e2e` 与 `modelWireRequestChain` 契约。
   - `server/services/turnTerminalProjection.js`：仅保留有界显式签名（HTTP 402 余额、上下文超限、`No models loaded`），恢复通用 HTTP 400/401/5xx 保持 `TURN_FAILED` 的契约。
   - `server/services/loop/readBeforeWriteGuard.js` & `runtime-initializeExecution.js` / `runtime-executeToolCalls.js`：在 `completionGuards.knownReadOrOwnedPaths` 中跨上下文压缩与 checkpoint 持久记录本轮已读/已创建路径，修复长回合压缩后覆写自建脚本误报 `FILE_READ_REQUIRED`；`fsFileTools.js` 对 `<=5MB` 图片文件返回安全元数据；`contextCompactionMetrics.js` 忽略 `<0.35x` 明显低报 `prompt_tokens` 以保护上下文压缩触发；`localTurnTraceService.js` 仅在观测到真实耗时样本时附加 `totalMs`/`maxMs`。
   - `server/adapters/browserOutboundProxy.js`、`codingAgentDownload.js`、`toolProxy.js`、`outboundNetworkGuard.js`（`DEBT-NET-001`）：彻底修复 Node 24 下设置 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY` 时 `http.globalAgent` 抢先接管连接并绕过 `lookup: pinnedLookup(lockedIp)` 的安全缺陷（改用 `agent: false` + 直连 `lockedIp` 的 `createConnection` + TLS `servername` + `pinnedLookup` 纵深防御），新增带 `NODE_USE_ENV_PROXY=1` 子进程回归用例。
   - `server/utils/toolSchemaIssues.js`：将 `format` 校验错误拆出并透出安全格式标识（如 `uri`、`date-time`），闭合线缆裁剪与宿主 Ajv 反馈差距；`workspaceFsBaseline.js` / `lightMutationDiskVerifier.js` / `runtime-processModelResult.js` 将非 Git 扫描上限提升至 5,000 文件 / 深度 10 并扩充常见构建缓存忽略目录，超限时保留 `fs_baseline_truncated`/`fs_scan_truncated` 原因并在 `light` 模式修复提示中明确引导回读或声明 `expected_outputs`。
3. **前端隐私边界、交互契约与尺寸/字号门禁**：
   - 修复 `src/lib/turnClient/sessionSnapshot.js` 在会话冷恢复快照中泄露私密推理（`PRIVATE-REASONING-MUST-NOT-RESTORE`）的隐私回归，并清理 `AssistantAnswer.jsx` / `ExecutionTimeline.jsx` 中的私密推理块。
   - 恢复完成态执行步骤自动折叠、`ToolCallTrace` 最新 4 条历史折叠与命令详情默认收起；限制 `MarkdownControls.jsx` 换行按钮仅在含超长行（`>80` 字符）时展示；修复 `ChatMessageDeepLink.test.jsx` 同步 `act()` 竞态；清零 4 个 JSX 文件的非缩放 `text-[Npx]`；拆分 `ChatPrimaryView.jsx` 与复用 `chatReplayActions.js` 使 `ChatSplit/index.jsx` 与 `ChatSplitView.jsx` 均回归 300 行以内。

## 仍透明保留项

- **主套件 `starter-suite-v2` `repeat=2` 基线**：详见 [live-eval-2026-12-04-v2-repeat2/README.md](../live-eval-2026-12-04-v2-repeat2/README.md) 与 [summary.json](../live-eval-2026-12-04-v2-repeat2/summary.json)（11 项 × 2 轮 = **20/22 通过**，10/11 任务 2/2，`pass@1 = 0.909` / `pass@2 = 0.909`，`0/279` 工具失败，`0/228` Wire 漂移，KV 缓存命中 **82.0%**；唯一未过项 `desktop-project-path-repair` 在 `project-path-repair.mjs:8` 拒收项目根内绝对路径，源于提示词/README 未明确该边界，保持基准未修改）。
- **多厂商困难多文件工程基准**：详见 [live-eval-2026-12-03-hard/README.md](../live-eval-2026-12-03-hard/README.md) 与 [summary.json](../live-eval-2026-12-03-hard/summary.json)（3 厂商 × 4 项 10–14 文件无提示困难任务：**12/12 = 100%**、`0/333` 工具失败、`0` 假完成、`0` Wire 漂移，DeepSeek Flash KV 缓存命中 **88.82%**）。
- **困难工程套件 `repeat=2` 复测（假阴性修复前后对比）**：
  - 2026-12-05 修复后复测：[live-eval-2026-12-05-hard-repeat2/README.md](../live-eval-2026-12-05-hard-repeat2/README.md) · [summary.json](../live-eval-2026-12-05-hard-repeat2/summary.json)（DeepSeek Flash，提交 `2001f7a`：`hard-git-regression-bisect` **2/2 PASS**，**0/8** `post_mutation_verification_missing` 假阴性，总体 **6/8** 通过、`4/4` anyPassed、`pass@2 = 1.000`、**0/229** 工具失败、**0** 假完成、**0/136** Wire 漂移、KV 缓存命中 **86.70%**；其余 2 次非通过为外部上游退化早停 `REASONING_RUNAWAY` 与连接中断 `MODEL_REQUEST_OUTCOME_UNKNOWN`）。
  - 2026-12-04 修复前复测：[live-eval-2026-12-04-hard-repeat2/README.md](../live-eval-2026-12-04-hard-repeat2/README.md) · [summary.json](../live-eval-2026-12-04-hard-repeat2/summary.json)（7/8 通过，KV 缓存命中 89.06%，平均首字 887 ms，1/8 假阴性已于 12-05 闭环）。
- **主套件 `starter-suite-v2` 规范澄清后复测说明**：澄清 `desktop-project-path-repair` 后在 2026-12-05 启动重跑时，前 4 项正常执行（`starter-counter-repair` 2/2、`starter-config-hardening` 2/2、`starter-report-repair` 1/2、`desktop-multi-file-repair` 1/2），随后本机 DeepSeek API Key 返回 HTTP 401 `AUTHENTICATION_ERROR` 中止；待更换有效 Key 后补跑完整 `starter-suite-v2 --repeat 2`。
- **多厂商真实模型 v2 基线**：详见 [live-eval-2026-12-02-v2/README.md](../live-eval-2026-12-02-v2/README.md) 与 [summary.json](../live-eval-2026-12-02-v2/summary.json)（6 组 / 43 轮 / 3 厂商：DeepSeek Flash + Kimi K3.1 Pro + Qwen4 Max，总计 **42/43 = 97.7%** 通过、`0/482` 工具失败、`0/338` Wire 漂移；全部五批合计 **87/93** 次真实模型实测、**0 次工具失败**、**0 次 Wire 漂移**）。
- **原子提交状态**：已按模块分批提交至 `feat/loop-light-policy-optimization`（前序 `735c845`..`e91fd20` + 本轮 `f72dbe0`、`b78e7f9`、`4359b5f`、`2001f7a`、`4208ff7` + 本回执文档提交）。
- **开放债务**：[docs/DEBT.md](../../DEBT.md) 剩余 **11** 项开放债务（含 `DEBT-ACCEPT-001` P1 与 Windows 代码签名 `RELEASE-001/002`，透明保留不虚标关闭）。

完整机器可读回执见 [verification.json](verification.json)。
