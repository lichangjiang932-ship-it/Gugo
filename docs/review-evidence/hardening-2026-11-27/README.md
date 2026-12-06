# 2026-11-27 / 2026-12-06 硬化与全仓双跑冻证回执（16/16 门禁 + 连续两次 1,231 文件全量 10,284/10,284 零重试通过 + 公开榜单适配层与前沿模型实测）

本目录记录分支 `feat/loop-light-policy-optimization` 已提交源码快照 `aa18a44`（在 `ed4b70f` 基础上新增 7 笔原子源码/基准适配/测试提交：`f3f3344` 将编码回合工具面由 `16 工具 / 13,540 B` 瘦身至 **`14 工具 / 7,881 B`（-41.8%）**（`light` 编码回合 `20 / 15,750 B → 18 / 10,134 B`，纯会话底盘 `1,381 B → 958 B`）并补齐 `o1/o3/o4/gpt-5/gpt-6` 固定温度省略与 `max_completion_tokens` 兼容；`780e23f`、`1a616ed`、`1f144eb`、`dbb1bbc` 补齐统一公开榜单遥测与 provenance 隔离契约（`benchmarks/shared/`）、**Terminal-Bench 2.0 (Harbor) & 1.x (Tmux)** 适配器（`benchmarks/terminal-bench/`）、**SWE-bench Verified** 适配器与 100 题确定性分层采样器（`benchmarks/swe-bench/`）、**OfficeBench** 多格式独立 OOXML/XLSX/DOCX/PPTX 评估适配器（`benchmarks/office-bench/`）与 `tests/publicBenchmarkAdapters.test.js`；`4afb104` 修复真实 `SWE-bench_Verified` 试跑暴露的 `apply_patch *** Delete File:` 及内联 Python/Node 临时脚本删除未对账缺陷；`aa18a44` 收口 `benchmarks/` 独立 ESLint 规则与交付物/只读边界；验证时源码工作树零脏文件 `uncommittedSourceEntriesAtVerification = 0`）在运行全部 14 项静态/安全/许可/性能/契约/评测/构建门禁以及**连续两遍完整 1,231 文件全仓测试套件（合计 2,462 次文件执行 / 20,568 次用例）**前后的 SHA-256 冻结清单与实测回执。

## 运行环境与工具链说明

- 验证运行时：**`Node v22.20.0`（`NODE_MODULE_VERSION 127`）**，与 `.nvmrc = 22`、`.github/workflows/ci.yml` 主通道及本地已重编的 `node_modules/better-sqlite3/build/Release/better_sqlite3.node` **完全一致（`nvmrcAligned: true`）**。
- 此前同系列快照（聚合 SHA-256 `caa6a3a084aaf07d72fe6952fa28a7d624989cc9d1eb4f4d0d022939887f9753`）亦已在 `Node v24.22.1`（ABI 137）上完成全量 11 门禁 + 1,216 文件 / 10,212 用例零失败兼容复验。
- 本轮进一步加固了 `scripts/run-tests.js`：Windows 默认批次由 `100` 减半至 **`50` 文件**，每批分配独立临时 `YMA_TEST_DATA_ROOT` 并在批末即时回收，避免长跑句柄/临时库堆积；失败摘要由 3 条扩至 10 条并从 TAP `location:` 透出 `failedFiles=`；同时保留 `--test-reporter=tap`、Windows 隔离 JSX 并发 `1` 与原生崩溃重试。本次连续两遍 Node `v22.20.0` 全仓 1,226 文件实测均达到 **`nativeCrashRetriesObserved = 0`**（两次零重试全绿）。

## 冻结源码快照

- 清单文件：[frozen-source.json](frozen-source.json)
- 覆盖范围：`server/`、`src/`、`shared/`、`scripts/`、`evals/`、`benchmarks/`、`tests/`、`types/`、`bin/`、`desktop/`、`sdk/`、`extensions/` 及根级 `.nvmrc`、`package.json`、`package-lock.json`、`tsconfig*.json`、`vite.config.js`、`eslint.config.js`（排除 `docs/`、`output/`、`dist/`、`server-data/`、`node_modules/`）
- 文件总数：**3,551**
- 运行前汇总 SHA-256：`a5bd5eb974dd890352f256a81db5b715214fb49b36438aa8dd8ee1212b881a42`
- 运行后汇总 SHA-256：`a5bd5eb974dd890352f256a81db5b715214fb49b36438aa8dd8ee1212b881a42`
- 运行期间零修改：`hashesUnchanged = true`（`changedDuringRun = []`）

## 全部 16 项门禁与连续双跑全仓测试实测结果（16 / 16 EXIT 0）

| 门禁 / 套件 | 结果 | 耗时 |
|---|---|---|
| `npm run lint`（全仓 `eslint . --max-warnings 0`，含 `benchmarks/`） | **PASS**（exit 0，0 warnings） | 80.5s |
| `npm run audit:functions -- --check` | **PASS**（exit 0，0 complex violations） | 3.7s |
| `npm run audit:prod`（生产依赖安全审计） | **PASS**（exit 0，0 high/critical） | 5.7s |
| `npm run licenses`（407 生产包许可核验） | **PASS**（exit 0） | 0.9s |
| `npm run deps:check` | **PASS**（exit 0，**`required=19 declared=19`** + 14 相位 AST 端口校验） | 1.0s |
| `npm run typecheck` | **PASS**（exit 0，**20/20** 负向夹具拒绝 + `runtimePhaseSurface.js` strict checkJs） | 8.8s |
| `npm run debt:check` | **PASS**（exit 0，**13 / 13**） | 2.3s |
| `npm run i18n:keys` | **PASS**（exit 0，missing=0） | 0.9s |
| `npm run i18n:check` | **PASS**（exit 0，**23 / 23**） | 1.1s |
| `npm run benchmark:checkpoint` | **PASS**（exit 0） | 21.0s |
| `npm run benchmark:search`（`DEBT-SEARCH-001` 10 万消息基准） | **PASS**（exit 0） | 1.9s |
| `npm run eval:docs` | **PASS**（exit 0，**12 / 12 = 100%**） | 14.7s |
| `npm run eval:offline` | **PASS**（exit 0，**71 / 71**，0 blocked attempts） | 176.9s |
| `npm run build` | **PASS**（exit 0） | 7.2s |
| **全仓回归 Run 1 `node scripts/run-tests.js`** | **PASS**（exit 0，**1,231 / 1,231 文件，10,284 / 10,284 用例，0 失败，0 原生重试**） | 1874.7s |
| **全仓回归 Run 2 `node scripts/run-tests.js`（同哈希连续复跑）** | **PASS**（exit 0，**1,231 / 1,231 文件，10,284 / 10,284 用例，0 失败，0 原生重试**） | 1844.7s |

## 2026-12-06 公开榜单适配层、编码工具面再瘦身与前沿模型实测（`f3f3344`..`aa18a44`）

23. **编码回合工具面瘦身与 GPT-5/6 固定温度兼容（`f3f3344` / `aa18a44`）**：移除编码默认回合冗余的 `run_command` 与纯代码非交付物轮次 `set_deliverables`（仍可通过 `search_tools` 按需恢复），并精简内建编码工具 Schema 措辞（完整保留全部字段、约束与安全校验规则），将引导模式编码回合由 `16 工具 / 13,540 B` 压降至 **`14 工具 / 7,881 B`（-41.8%）**、`light` 编码回合由 `20 / 15,750 B` 降至 **`18 / 10,134 B`（-35.7%）**、纯会话底盘由 `1,381 B` 降至 **`958 B`（-30.6%）**；并在 `server/adapters/modelRequestBuilder.js` 为 `o1/o3/o4/gpt-5/gpt-6` 推理模型自动省略 `temperature` 并将上限映射为 `max_completion_tokens`。
24. **三大公开榜单适配器与统一 provenance 遥测（`780e23f`..`dbb1bbc`）**：新增 [benchmarks/shared/](../../../benchmarks/shared/benchmarkTelemetry.mjs)（强制隔离 `third_party_public` / `third_party_pilot` / `adapter_conformance_fixture` 口径，统一产出解决率、假完成率、工具失败率、Wire 漂移、KV 缓存命中、TTFT、Token 与可选费率估算）、[benchmarks/terminal-bench/](../../../benchmarks/terminal-bench/README.md)（Python `GugoHarborAgent` + Terminal-Bench 1.x `GugoTerminalBenchAgent` + `npm run bench:terminal`）、[benchmarks/swe-bench/](../../../benchmarks/swe-bench/README.md)（标准 3 字段 `predictions.jsonl`、100 题按仓比例确定性分层采样器 + SHA-256 `subsetFingerprint`、隔离 Git 检出与 `git diff HEAD` 提取、可选 `--evaluate` 调官方 Docker `swebench.harness.run_evaluation`、`npm run bench:swebench`）与 [benchmarks/office-bench/](../../../benchmarks/office-bench/README.md)（兼容 `zlwang-cs/OfficeBench` 目录结构与独立 XLSX/DOCX/PPTX/PDF/OOXML 校验器、`npm run bench:office`），完整单测见 `tests/publicBenchmarkAdapters.test.js`。
25. **真实 SWE-bench 试跑暴露的临时脚本删除对账修复（`4afb104`）与前沿模型实测归档**：在真实未修改 `SWE-bench_Verified` 样本（`psf__requests-1142`、`psf__requests-1724`）试跑中捕获并修复 `apply_patch *** Delete File:` 及内联 Python/Node 清理临时测试脚本触发多余重试的缺陷（`deletionTargets.js`、`runtime-createOutcomeRecorder.js`、`lightMutationDiskVerifier.js`）；修复后在 `magpie / auto/gpt-6.1-sol` 上取得严格分口径实测证据（详见 [benchmark-adapters-2026-12-06/README.md](../benchmark-adapters-2026-12-06/README.md)）：`SWE-bench_Verified` 2 题试跑 **2/2 干净 `turn.completed` + 2/2 有效补丁**（92.6% 缓存命中、0/69 工具失败，`officialHarnessEvaluated=false` 因本机 Docker 未启动），Terminal-Bench 适配一致性 **2/2**，OfficeBench 适配一致性 **2/3**（XLSX/PPTX 全过、DOCX OOXML 合法但未命中 `"23 minutes"`），内部困难套件 `hard-engineering-suite-v2` **8/8（100%）**（0/187 工具失败、0 假完成、87.6% 缓存命中）。

## 2026-12-06 `DEBT-LINK-001` 关闭、默认安全 OS 隔离、逐需求语义验收、深度 IDE 扩展与循环净减（`19b956b`..`ed4b70f`）

18. **关闭 `DEBT-LINK-001`（受信任跨轮文件索引，开放债务 `10 → 9`，`19b956b`）**：新增 `src/lib/trustedSessionFileIndex.js` 并接入 `sessionArtifactReferences.js`、`ChatMessages.jsx`、`MessageRow.jsx`，严格以 `(backendId, ownerId, sessionId)` 作用域与持久回执身份（`durableReceiptId`）索引持久化结构化回执（永不扫描正文或渲染期读盘），完整覆盖冷重载、文件替换、权威删除墓碑、回执/回合/路径/目录根撤销、同名歧义 fail-closed、乱序陈旧响应拦截与跨后端/跨租户/跨会话负向隔离；新增 `tests/trustedSessionFileIndex.test.js` 与 `tests/unit/TrustedSessionFileLinks.test.jsx`。
19. **默认安全 OS 隔离升级（`SHELL_SANDBOX_MODE=auto` 默认开启 + Seatbelt / Bubblewrap，`7f88bbb`）**：将 `resolveShellSandboxMode` 默认由 `host` 切为 `auto`（显式 `host` 仍可退出），在自动选中已钉扎 Docker 之外补齐原生 macOS Apple Seatbelt（`sandbox-exec` SBPL 写根约束 + 默认 `(deny network*)`）与 Linux Bubblewrap（`bwrap --ro-bind / /` + 自动 `:ro`/`:rw` + `--unshare-net`），并与 Windows Job Object 内核限制协同；`DEBT-NET-002` 对非 Docker Windows 仍诚实保持 Open。
20. **逐需求语义目标级验收（`DEBT-ACCEPT-001` P1 推进，`523aebd`）**：新增 `server/services/semanticGoalAcceptance.js` 并接入 `taskReviewer.js`、`jobTaskAcceptance.js` 与 `finalAnswerEvidenceReview.js`，确定性拆解结构化目标/验收项（`test_check` / `deliverable` / `error_code` / `preserve` / `behavior`），拒绝陈旧与跨作业/跨会话证据，要求独立 Reviewer 输出逐项 `requirementVerdicts`，并在任一需求缺失、遗漏、不可验证或与宿主实测回执矛盾时 fail-closed 覆写橡皮图章 `pass`（`tests/semanticGoalAcceptance.test.js`；开放式自然语言普遍证明仍诚实保持 `DEBT-ACCEPT-001` Open）。
21. **VS Code 扩展深度集成 v0.2.0（零外部运行时依赖，`43f9d14`）**：在 `extensions/gugo-vscode/` 中新增 `src/diffProvider.cjs`（`gugo-diff:` `TextDocumentContentProvider` + 原生 `vscode.diff` 并排预览）、`src/contextBridge.cjs`（实时工作区诊断 `gugo.fixDiagnostics` + 多文件 QuickPick 上下文选择器 `gugo.pickContextFiles` 与侧栏 chips），并在侧栏接入 `approval.required` 交互审批卡片直连 `POST /api/approvals/:id/decide`（保持严格 CSP nonce，端到端覆盖见 `tests/vscodeExtension.test.js`）。
22. **循环内核实质净减法（`80 → 73` 文件、`20,748 → 19,432` 非空行，`ed4b70f`）**：合并 `workspaceGitBaseline`、`toolSearchActivation`、`pptxRepairRuntime`、`runtime-pdfLayoutCompletion`、`outputContinuation`、`presentationPromptContext`、`heuristics/preMutationSnapshot` 7 个模块并收紧 `runtimePhaseSurface.js`、`sideEffectExecution.js`、`completionPolicy.js`、`runtime-toolCallExecution.js`、`lightMutationDiskVerifier.js`、`heuristics/toolSelection.js` 冗余样板，使 `server/services/loop/` 净降至 **`73` 文件 / `19,432` 非空行**（较 `96 文件 / 21,583 非空行` 累计净减 `-23` 文件 / `-2,151` 非空行），同时保持 `0` 循环、`0` `audit:functions` 复杂违规与 14 相位全量严格契约。

## 2026-12-05 `DEBT-COUPLING-001` 正式关闭、循环收口与 46/46 双厂商复测（`9931578`..`45bf928`）

16. **关闭 `DEBT-COUPLING-001`（全 14 相位检查端口与可写表面）与循环再减负（`9931578` / `26b127b` / `45bf928`）**：再合并 17 个循环微模块（`server/services/loop/` 累计从 105 → **80 文件**，含新增 `runtimePhaseSurface.js`），再迁出 22 项静态工具/常量导入使共享 `s.d` 依赖袋降至 **`19` 项**（较最初 243 净降 **`-92.2%`**）；新增 `server/services/loop/runtimePhaseSurface.js`（`// @ts-check` 纳入 `tsconfig.protocol-pilot.json` + `types/loop-phase-surface.ts` + 2 个新增负向 TS 夹具 `phase-port-key.ts` / `phase-surface-name.ts`，总计 20 项负向夹具）与 `scripts/generate-loop-dependency-manifest.mjs#validatePhaseDependencyPorts`，让 `runtime.js` 全部 14 个阶段（含 `finalizeRuntime`）在生产路径强制经由 `surfaceForPhase` 获取每阶段 0–6 键只读依赖端口与受控可写状态代理，未声明读取或跨阶段越界写入均 fail-closed 抛出 `LOOP_RUNTIME_CONTRACT_VIOLATION`；配套独立阶段单测 `tests/loopPhaseSurfaces.test.js`，正式关闭 `DEBT-COUPLING-001`（开放债务 **11 → 10**）。
17. **思考早停修复与相位隔离后 46/46 真实模型全绿确认 + 8 任务困难套件 v2（`95f6b31` / `4759ae5`）**：新建 8 任务零路径提示、带隐藏对抗校验器的 `evals/hard-engineering-suite-v2.json`（保留 v1 4 任务指纹 `d45fbfe0…4ed1b` 零修改，新增 `hard-stream-frame-parser`、`hard-config-precedence-redaction`、`hard-event-bus-out-of-order-retry`、`hard-storage-migration-tx`）。在提交 `95f6b31` 上实跑 **46 / 46（100.0%）** 全部通过、**0 / 1,006** 工具失败、**0 / 644** Wire 漂移、**0 / 46** 假完成、**0** 次 `REASONING_RUNAWAY` 误杀、**0** 次 `LOOP_RUNTIME_CONTRACT_VIOLATION`：详见 [live-eval-2026-12-05-post-runaway-fix/README.md](../live-eval-2026-12-05-post-runaway-fix/README.md) · [summary.json](../live-eval-2026-12-05-post-runaway-fix/summary.json)。

## 2026-12-05 可复现全绿、早停校准、循环净减千行、重产物瘦身与 VS Code 扩展（`f72dbe0`..`8c68a5d`）

10. **已删除临时草稿目录后验核验假阴性清零（0% 假完成 / 0% 假阴性）**：定位 `hard-git-regression-bisect` 12.5% 假阴性的根因（模型写入 `.tmp-bisect/package.json` 后经复合命令 `rmdir /s /q .tmp-bisect && git status --short` 清理临时目录，该子文件滞留 `pendingMutationTargets` 触发 `post_mutation_verification_missing`），在 `mutationClassification.js`、`mutationVerification.js`、`runtime-createOutcomeRecorder.js` 与 `lightMutationDiskVerifier.js` 中补齐已删目录子路径清理、完整祖先目录 `list_directory` 缺席证明及非必需临时草稿删除对账（对显式交付目标与 `requestedMutationContract` 严格维持 fail-closed，新增 `tests/postMutationDeletedScratch.test.js`）。真实模型复测 `hard-git-regression-bisect` 达到 **2/2 PASS（`85.2s` / `82.8s`）**、`post_mutation_verification_missing` 假阴性降至 **0/8**。
11. **重产物轮次 7 工具精简底盘（`-51.5%` PPT Wire 字节）**：收窄 `server/services/chatToolSelection.js` 在未引用本地源码的纯产物创作轮次挂载集——`"Create a PowerPoint about Q3"` 由 14 工具 / `20,689 B`（未过滤 20 工具 / `29,757 B`）压降至 **7 工具 / `13,977 B` canonical / `10,033 B` wire（-51.5%）**（Word 文档 7 工具 / `5,219 B`，Excel 7 工具 / `5,531 B`），同时保持 `search_tools` 增量恢复与 `light` 模式缓存稳定。
12. **`server/services/loop/` 真实减法重构与依赖袋大幅解耦**：合并删除 9 个过细循环微文件（**105 → 96 文件**），移除 2 个真正只写未读的控制 marker（`CONTROL_MARKER_COUNT_BASELINE` **38 → 36**，完整保留 `compactionService.js` 消费的瞬态护栏前缀），并将 **201 项静态模块导入从共享 `s.d` 依赖袋迁出为直接 ES 导入**——共享依赖袋由 **243 → 41 项（`-83.1%`）**，`server/services/loop/` 净行数由 `21,517` 非空行降至 **`20,585` 非空行（净减 `-932` 非空行 / `-1,021` 总行，`runtime.js` 从 587 行降至 308 行）**，显著推进 `DEBT-COUPLING-001`（该债务因阶段共享可变状态 `s` 仍诚实保持 Open）。
13. **早停误杀根因修复与高熵长推理校准（`35a4fca`）**：逐字回放 `hard-cross-module-api-refactor` Run 2 原始 14,809 条流式推理事件（`59,406` 字），定位误杀根因：`detectRepeatingClause` 先折叠换行再按裸点号 `.` 切分，将多文件重构中跨 4 个文件出现的 `ledger.js: \`\`\`js import { billingError } from './errors.js'` 拆成 40 字片段误判 `repeated_clause`，而该窗口真实 shingle 唯一率高达 **`1.000`（131/131）**。修复分句边界（仅在句末空白处按 `.` 切分，不撕裂文件名与成员访问）并要求 `repeated_clause` 伴随真实熵降（`uniqueRatio <= 0.72`）或窗口覆盖率 `>= 22%`；回放全部 14,809 条 Run 2 真实事件 **`0` 误杀**，同时保留中英文单句与多句退化循环 `< 4,500` 字早停，并将 `turnEngineHost.js` 高熵安全上限由 `64k` 升至 `96k` 字。
14. **测试运行器按批隔离与连续双跑可复现全绿（`dc3c4be`）**：将 Windows 默认批次由 `100` 减半至 **`50` 文件**、每批使用独立 `YMA_TEST_DATA_ROOT` 并在批末清理、失败摘要扩至 10 项并输出 `failedFiles=`；为 `tests/taskVerificationRepair.test.js` 补齐独立临时 `WORKSPACE_ROOT` 与 `closeDb()`。在干净冻结快照 `8c68a5d` 上连续完成 **2 遍 1,226 文件全量回归（20,502 / 20,502 用例全部通过，0 失败，0 原生重试）**，并在 Batch 10 三连压测中取得 `3/3 PASS`。
15. **v2 评测规范边界澄清与零依赖本地优先 VS Code 扩展**：在 `evals/starter-suite-v2.json`、`evals/cross-model-repeat-slice-v2.json` 与 `evals/fixtures/project-path-repair/README.md` 中明确 `desktop-project-path-repair` 需规范化接受项目根内绝对路径并拒绝根外越界路径（保持 v1 `evals/starter-suite.json` 零修改）；新建零运行依赖本地优先 VS Code 扩展 `extensions/gugo-vscode/`（严格 CSP nonce SSE 侧栏、当前文件/选区编辑器命令、工作区根透传与 HTTP+SSE E2E 测试 `tests/vscodeExtension.test.js`）。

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
- **思考早停修复 + 相位表面启用后全套真实模型复测（最新，46/46 = 100%）**：详见 [live-eval-2026-12-05-post-runaway-fix/README.md](../live-eval-2026-12-05-post-runaway-fix/README.md) · [summary.json](../live-eval-2026-12-05-post-runaway-fix/summary.json)（提交 `95f6b31`，含 `35a4fca` + `26b127b`：`hard-engineering-suite.json --repeat 2` 双厂商 `group/deepseek` **8/8** + `auto/minimax-m4` **8/8** = **16/16**，`pass@1 = 1.000`；8 任务 `hard-engineering-suite-v2.json` `auto/minimax-m4` **8/8**；澄清后 `starter-suite-v2.json --repeat 2` `group/deepseek` **22/22（11/11 strict，`desktop-project-path-repair` 2/2 PASS）**；合计 **46/46 PASS**、**0/1,006** 工具失败、**0/644** Wire 漂移、**0** 假完成、**0** `REASONING_RUNAWAY`、**0** 相位表面违约）。
- **原子提交状态**：已按模块分批提交至 `feat/loop-light-policy-optimization`（前序 `735c845`..`ed4b70f` + 本轮 `f3f3344`、`780e23f`、`1a616ed`、`1f144eb`、`dbb1bbc`、`4afb104`、`aa18a44` + 本回执文档提交）。
- **开放债务**：[docs/DEBT.md](../../DEBT.md) 剩余 **9** 项开放债务（`DEBT-COUPLING-001` 与 `DEBT-LINK-001` 均已关闭；仍透明保留 `DEBT-ACCEPT-001` P1、`DEBT-NET-002` 非 Docker Windows OS 断网沙箱与依赖发布者正式证书密钥的 Windows 代码签名 `DEBT-RELEASE-001/002`）。

完整机器可读回执见 [verification.json](verification.json)。
