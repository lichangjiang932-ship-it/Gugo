# 工程历史记录

各节描述当时的工作树。当前契约见 [当前工程状态](CURRENT_STATE.md)。

## Windows 缩放比例滞后与计时口径（2026-12-20，第八轮）

本机复测环境为 Windows 11 家庭中文版 x64（10.0.26300）、Electron 43.3.0、Node 22.20.0。复现时用隔离配置打开 512 条历史消息，窗口展示最近 80 条，关闭动效。在 120 秒回环流式输出期间，交替把窗口调到 1060 和 1250 像素宽、高度 760，再放大至 110% 并复原。命令见[长会话流式压测与文档视觉检查](OPERATION_GUIDE.md#长会话流式压测与文档视觉检查)。

第七轮探针修改前，4 次运行中 3 次出现宿主 `getZoomFactor() = 1.1`、页面 `devicePixelRatio = 2.0`（预期 2.2），末条消息已可见。该比例仅适用于原始像素比为 2.0 的现场。按每个阶段开始时的比例校验，放大和复原各自保留 20 秒期限；持续滞后时在原期限内最多重设一次。关闭流式缩放探针的后台节流后整组复跑 0/4 次失败、0 次重设。两项改动同时生效，尚无法单独归因于后台节流或显示比例更新时序。

第八轮新增两种均值。原始均值包含所有成功往返。正常均值剔除任一阶段发生重设的整次往返，避免把额外等待和重设开销混入正常时延。双侧重设计 2 次操作、1 次受影响往返。无正常样本时正常均值为 `null`。实际比例或末条可见性超时仍判失败。隔离注入 4 次往返，其中 2 次触发重设，原始均值 545 ms，正常均值 45 ms。

本轮另跑一次 8 MiB 半空间流式测试，1200 段按序持久化，241 次观察到正文增长，进程组工作集采样峰值 737.7 MiB、增量 144.7 MiB，零崩溃。24 次往返全部为正常样本，重设操作和受影响往返均为 0，两种均值均为 50.42 ms，最慢 121 ms。该次只用于核对新增指标。

## 流式内存串行复测（2026-12-20，第七轮）

Windows、Node 22.20.0、Electron 43.3.0。沿用下节的构建和命令，每轮用独立临时配置冷启动，同一份前端构建依次跑 8 MiB、默认、默认、8 MiB。每轮 120 秒，期间暂停其他工程测试和构建。每组两次，下表给出两次运行的算术平均及最小值至最大值。缩放耗时先按每轮实际次数取平均，再按轮等权计算。

| 观测项 | 8 MiB 半空间 | V8 默认半空间 |
| --- | ---: | ---: |
| 进程组工作集采样峰值（MiB） | 728.15（725.1–731.2） | 755.95（752.4–759.5） |
| 末次相对初始增量（MiB） | 166.25（162.2–170.3） | 188.05（186.2–189.9） |
| 聊天进程工作集峰值（MiB） | 286.40（285.7–287.1） | 318.70（310.1–327.3） |
| 聊天进程私有内存采样峰值（MiB） | 219.85（219.2–220.5） | 251.60（244.1–259.1） |
| 聊天进程 V8 堆采样峰值（MiB） | 31.75（29.8–33.7） | 45.05（42.5–47.6） |
| 首段可见（ms） | 1084（1029–1139） | 1088.5（1032–1145） |
| 完整回复可见（ms） | 121114.5（121066–121163） | 121086（121015–121157） |
| 每轮平均缩放往返（ms） | 65.81（65.46–66.17） | 118.51（66.63–170.40） |

每轮注入 512 条历史消息，最近 80 条显示，实测关闭动效。每轮各 1 次本地模型请求，完整显示并核对落盘文本 1200 段，均收到完成事件，记录 6 次内存采样。按执行顺序分别完成 24、24、20、24 次缩放，零崩溃。四轮均满足 1024 MiB 峰值和 256 MiB 增量限制。

沿用 `--max-semi-space-size=8`。本次聊天堆峰值均值低 29.5%，私有内存峰值均值低 31.75 MiB，两组首段均值相差 4.5 ms。下节单次对照中堆峰值低约 52%，私有内存少约 68 MiB，平均缩放慢约 4 ms。复测中默认组缩放耗时波动较大，两次样本不足以判定稳定的速度差异。

最初四轮中有三轮出现主进程缩放值 1.1、页面像素比仍为 2.0（预期 2.2），按超时失败记录。随后仅在流式缩放探针中关闭后台节流，比例滞后时允许在原 20 秒期限内重设一次并计时，仍要求页面比例和末条可见性通过。上表为改动后整组重跑，四轮都没有触发重设。初次四轮未混入统计，历史故障的触发条件仍需更多现场数据确认。

## 流式长会话与缩放（2026-12-20）

Windows、Node 22.20.0、Electron 43.3.0。用 `npm run build -- --outDir <临时目录>` 构建，执行 `npm run desktop:soak -- 120 <临时目录> --stream`，同一构建再加 `--default-semi-space` 复测。主进程和聊天渲染进程分别使用 8 MiB 或 V8 默认半空间，独立后端固定使用 8 MiB。原浏览基线见下节。

隔离数据库预置 512 条消息，窗口保留最近 80 条。桌面输入框发出请求，回环模型按每秒 10 段返回 SSE。两组各发出一次请求，均观察到多次正文增长、1200 段完整显示、任务完成事件及逐段顺序一致的存储文本。两组均为关闭动画的环境，零崩溃，各获得 6 次滚动日志采样。

| 指标 | 8 MiB 半空间 | V8 默认半空间 |
| --- | ---: | ---: |
| 进程组工作集采样峰值 / 末次相对初始增量（MiB） | 723.9 / 154.2 | 786.1 / 193.9 |
| 聊天进程工作集峰值 / 私有内存采样峰值（MiB） | 284.6 / 217.3 | 352.7 / 285.1 |
| 聊天进程 V8 堆采样峰值 / 堆上限（MiB） | 31.4 / 2072 | 65.6 / 2144 |
| 首次观察到分段 / 观察到完整回复（ms） | 2569 / 122626 | 1058 / 121058 |
| 中途观察到正文增长的次数 | 250 | 241 |
| 放大与复原次数 / 平均耗时 / 最慢耗时（ms） | 23 / 66 / 140 | 24 / 62 / 119 |

修复前同机两组内存增量为 314.3 和 310.1 MiB，均超出 256 MiB。固定窗口对照（`--steady-window`）增量 85.3 MiB。追踪发现关闭动效时，通用样式仍给静态元素设置正过渡时长，缩放引发滚动条颜色和字间距等 CSS 过渡。单独覆盖这条样式的 25 秒快速缩放实验完成 30 次往返，增量 153.2 MiB。修复后正式测试沿用 1024 MiB 峰值和 256 MiB 增量限制，探针也检查关闭动画时聊天视口的过渡属性。

每种配置仅测一次，期间还有工程检查并行运行。回放速率固定，首段与结束时间含宿主启动请求、界面渲染和采样等待。此处用于复核资源占用和流式链路，无法据此推算供应商吞吐率或历史 5 GB 进程的全部来源。

## 桌面长对话与开发版内存基线（2026-12-19）

Windows、Node 22.20.0、Electron 43.3.0。用 `npm run build -- --outDir <临时目录>` 构建后执行 `npm run desktop:soak -- 35 <临时目录> --long-chat --restart`。临时数据库有 512 条消息，窗口实际渲染最近 80 条。每次启动交替调整窗口宽度并放大到 110% 后复原，共 7 次。两次都取得桌面滚动日志、确认末条消息可见，崩溃数为 0。

| 指标 | 冷启动 | 复用数据库重启 |
| --- | ---: | ---: |
| 启动至末条可见（ms） | 8734 | 2164 |
| 测量时长（ms） | 35001 | 35001 |
| 进程组采样工作集峰值 / 末次相对初始增量（MiB） | 766.2 / 115.0 | 750.2 / 111.8 |
| 聊天进程工作集峰值 / 私有内存采样峰值（MiB） | 305.0 / 235.8 | 292.9 / 226.2 |
| 聊天进程 V8 堆采样峰值 / 主进程 V8 堆上限（MiB） | 19.6 / 2072 | 21.7 / 2072 |
| 放大并复原平均 / 最慢（ms） | 276 / 390 | 271 / 404 |

缩放计时包含等待布局、尾部可见性检查与轮询，排除中途内存采样。堆参数为 `--max-old-space-size=2048 --max-semi-space-size=8`。这些数字供同机同配置对比，场景覆盖浏览和缩放，模型流式生成需另测。

开发版另做隔离实验。React 19.2.6 在 Electron 中更新 100 个组件 3000 次，每次传入变化的对象属性，每 10 次更新让出事件循环。修复前累计 303272 条 User Timing 测量，结束工作集 717 MiB，用时 10937 ms。按 [React 上游修复](https://github.com/facebook/react/pull/34803) 清理开发版组件与调度记录后，仅剩预设的 1 条业务测量，结束工作集 194 MiB，用时 11894 ms。两个数字各取单次运行，耗时包含等待。历史进程缺少当时的性能条目快照，单凭工作集无法追溯全部内存来源。

## 对话外观、实时恢复与交互性能（2026-12-09，本地未提交）

- 聊天正文底部不再重复显示待办。右上角「任务清单」继续使用同一会话数据，并保留实时进度、展开和关闭；四个工作台入口、主布局和输入框旁上下文圆环不变。
- 连接提示由当前回合的实时事件确认：重新订阅收到新的有效事件，或有同一回合的瞬态工具输出，即可清除残留重连提示。轮询补录、重复序号和保活不能单独把连接标为恢复；瞬态输出不会推进持久游标或重置重试预算。取消维持独立状态，终态仍按服务端事件判定。
- 「统计」参考 [dsh-context](https://github.com/bowenliang123/dsh-context/tree/2f62bcf6eac0cc9695dddf0564c2d556c82cb0ce) 的信息分组，分别显示最近记录的请求上下文、会话已报告用量、计时、工具与逐轮记录。缺失标为未记录；上下文估算不计入累计用量，缓存缺少可靠分母不显示命中率。保留文件快照 Diff 和确认撤销。
- 工作区文件参考 [Orca 文件浏览器](https://orca.dev/docs/editing/file-explorer) 与 [Diff 查看器](https://orca.dev/docs/review/diff-viewer) 的紧凑行和变更导航，按需加载目录层级，筛选只查询已加载条目；会话 Diff 不扫描整个工作区。文件身份仍取完整路径；预览、下载与目录授权沿用现有入口和检查。
- 长会话中仅当可信文件回执或撤销状态变化才重建引用快照；在同一会话切换「统计／轨迹」时保留聊天视图和阅读位置，切换会话或归属仍卸载旧视图。合成 1,200 条历史消息／100 个可信文件回执的 Node 微基准，单次索引构建中位数约 472 → 43 ms（24 次流式变体）。同一合成数据的隔离 Web 点击到首个可见帧，从「统计」返回「对话」中位数约 163 → 18 ms（各 5 次，前者为本轮标签修复前快照）。在 351 个根文件的合成目录中复验目录展开、文件预览和会话 Diff；首次打开侧栏约 116 ms，为单次观察，不代表真实磁盘、全站或原生桌面端性能。
- 已通过整合定向 23 文件 / 334 项；最后增加标签保留后，相关 6 文件 / 16 项复跑通过。隔离 Web 构建和交互、全仓 ESLint（零警告）、类型、复杂度与中英双语门禁通过；离线评测 76/76。首次冻结全量退出 1，前后 3,602 项源文件哈希一致：重连模块超出前端 600 行门限，且当前工作树缺少供测试按绝对路径读取的依赖目录，导致 PDF 字体、Vite 与 WOFF2 用例失败。拆出连接状态助手并在本工作树联接已安装的依赖后，原失败组 5 文件 / 40 项及重连近邻 4 文件 / 124 项通过；第二轮从头冻结全量 **1,246 个测试文件 PASS，退出 0**（TAP 汇总 10,427 项、10,412 项通过、0 项失败），3,602 项源文件前后 SHA-256 一致。未修改或重启 5175 用户实例，未调用真实模型、打包、提交或推送。

## Loop 与会话/评测集成（2026-12-09）

本地集成保留 `main` 原有提交，同时纳入已提交的 Loop 基线 `719ec9a`、补充的 Loop 恢复与本地追踪 `ead29e5`、独立 UI/删除/评测修复 `89c19d5`。整合保留各阶段真实写入字段；检查点漂移不重放请求，唯一可识别的请求保留 ID；流超时恢复直接核对主请求和摘要请求各自的持久化槽，任一未确认都不安排自动重试。三处冲突分别处理阶段写面、交付证据顺序与监听/取消的行为回归。提交钩子的定向测试子进程隔离仓库绑定，避免临时测试仓库误写当前 Git 工作树。

已验证：Loop 定向 17 文件 / 369 项、会话/UI 定向 17 文件 / 197 项、离线评测 76 项、lint、类型、依赖、双语门禁和隔离 Web 构建。未在集成源码上重跑冻结全量，不以旧回执背书本次合并；未调用真实模型、未跑公开正式评测、未推送部署。

## 聊天与侧栏 UI 小修（源提交 `89c19d5`）

聊天等待态改用「正在生成回复…」，用量诊断改称「首段回复」和「模型进展 → 首段回复」，不改计时口径。助手回复下方标注「本轮已记录」token 与「用时（含等待）」；前者只取 `turnModelUsage`，不保证涵盖所有后台模型调用，后者是回合起止间隔，不是模型推理耗时。缺哪项就省略哪项；显示回合用时时不重复显示旧 latency，不新增缓存命中率。删除失败在弹窗内或通知中只显示一次；明确未删除才提供「重试删除」，结果未知时「核对状态」只查当前用户的指定会话快照，不查分页列表、不自动重发。侧栏只调整时间与分组标题的可读性；上下文圆环、主布局及四个工作台入口不变。最终定向 10 文件 / 185 用例通过（含真实路由与隔离 SQLite 的删除回包丢失用例），离线评测 71/71 通过；lint、类型、复杂度、依赖及双语门禁通过。未做浏览器视觉验收、未调用真实模型、未重跑全量或远端 CI。下节冻结数据对应 UI 小修前的源码。

## A2 删除会话核对与 C0 评测证据（独立修复工作树，未提交）

基于 `4400592` 在 `fix/session-delete-benchmark-evidence` 独立实现；Antigravity 并行的 `719ec9a` 只补充同源快照 v2 回执，原工作树通过校验，不能用于本批。删除要求准确版本回执；丢包、畸形 200 或冲突先查当前状态，区分已删除、仍在、当前列表缺席和不可核对；不自动重复 DELETE，不跨归属，单一 UI 反馈。C0 用上游结果产物对齐所选题单、分离适配器指标与官方结果；缺失、冲突、超时、部分题未评分拒绝出分。未跑官方 TB20 / SWE50，不改内核/预算，不推送发布。详见 [A2/C0 实施说明、操作与限制](SESSION_DELETE_AND_BENCHMARK_EVIDENCE.md)。本批定向 14 文件/199 项及冻结全量 1243 文件/10367 项 PASS，3571 文件哈希一致。16 项组合门禁实际 15 项通过；桌面门禁本轮 73/74，单独同环境复跑 74/74，不等于组合回执或远端 CI 已绿。见 [验证摘要](review-evidence/session-delete-benchmark/verification-summary.json)。

## 最新全仓冻结验证、公开榜单适配层与前沿模型实测（2026-12-06，已分批原子提交）

- **全仓冻证回执**：[hardening-2026-11-27/README.md](review-evidence/hardening-2026-11-27/README.md) · [verification.json](review-evidence/hardening-2026-11-27/verification.json) · [frozen-source.json](review-evidence/hardening-2026-11-27/frozen-source.json)（分支 `feat/loop-light-policy-optimization`，源码提交 `aa18a44`，验证时源码工作树零脏文件）。
- **工具链与 16 项门禁连续双跑实测（已统一至 `.nvmrc = 22`：`Node v22.20.0` / ABI 127，`nvmrcAligned = true`，16 / 16 EXIT 0；Node `v24.22.1` 兼容全量亦已复验）**：
  - 全仓 `node scripts/run-tests.js` **连续两遍同哈希实测**：Run 1 **1,231 / 1,231 文件、10,284 / 10,284 用例 PASS、0 失败、0 原生重试**（1874.7s）；Run 2 **1,231 / 1,231 文件、10,284 / 10,284 用例 PASS、0 失败、0 原生重试**（1844.7s）。
  - 静态/安全/许可/性能/契约门禁：`lint`（0 warnings，含 `benchmarks/`）、`audit:functions`（0 complex violations）、`audit:prod`（**0 high/critical**）、`licenses`（407 生产包）、`deps:check`（**`required=19 declared=19`** + 14 相位 AST 端口校验）、`typecheck`（**20/20** 负向夹具拒绝 + `runtimePhaseSurface.js` strict checkJs）、`debt:check`（**13/13**）、`i18n:keys`、`i18n:check`（**23/23**）、`benchmark:checkpoint`、`benchmark:search`、`eval:docs`（**12/12**）、`eval:offline`（**71/71**，0 blocked）、`build` 全部 exit 0。
  - 冻结源码校验：**3,551 个源码/配置/测试/类型/评测/基准适配/扩展文件（含 `benchmarks/`、`types/` 与 `extensions/gugo-vscode/`）跨越全部 16 门禁与双跑全量前后聚合 SHA-256 零漂移**（`a5bd5eb974dd890352f256a81db5b715214fb49b36438aa8dd8ee1212b881a42`）。
- **2026-12-06 公开榜单入场适配层、编码工具面瘦身与前沿模型实测（`f3f3344`..`aa18a44`）**：
  - **编码工具面再瘦身与 GPT-5/6 兼容（`f3f3344` / `aa18a44`）**：移除编码默认回合冗余 `run_command` 与纯代码非交付物 `set_deliverables` 并精简内建编码 Schema，引导编码回合由 `16 工具 / 13,540 B` 降至 **`14 工具 / 7,881 B`（-41.8%）**，`light` 编码回合 `20 / 15,750 B → 18 / 10,134 B`（-35.7%），纯会话底盘 `1,381 B → 958 B`（-30.6%）；`modelRequestBuilder.js` 为 `o1/o3/o4/gpt-5/gpt-6` 自动省略 `temperature` 并映射 `max_completion_tokens`。
  - **公开榜单适配器与统一遥测（`780e23f`..`dbb1bbc`）**：新增 `benchmarks/shared/`（严格隔离 `third_party_public` / `third_party_pilot` / `adapter_conformance_fixture` provenance，统一上报解决率、假完成率、工具失败率、Wire 漂移、KV 缓存命中、TTFT、Token 与可选费率）、[Terminal-Bench 2.0 (Harbor) & 1.x (Tmux)](../benchmarks/terminal-bench/README.md)（`npm run bench:terminal`）、[SWE-bench Verified & 100 题确定性分层采样器](../benchmarks/swe-bench/README.md)（`npm run bench:swebench`）与 [OfficeBench 多格式独立 OOXML/XLSX/DOCX/PPTX 评估适配器](../benchmarks/office-bench/README.md)（`npm run bench:office`），配套 `tests/publicBenchmarkAdapters.test.js`。
  - **SWE-bench 真实试跑暴露修复（`4afb104`）与分口径实测归档（[benchmark-adapters-2026-12-06/README.md](review-evidence/benchmark-adapters-2026-12-06/README.md)，`magpie / auto/gpt-6.1-sol`）**：修复 `apply_patch *** Delete File:` 及内联 Python/Node 临时脚本删除对账缺陷后，真实未修改 `SWE-bench_Verified` 2 题试跑（`psf__requests-1142`、`psf__requests-1724`）达成 **2/2 干净 `turn.completed` + 2/2 有效 3 字段 `predictions.jsonl` 补丁**（92.6% 缓存命中、0/69 工具失败，`officialHarnessEvaluated=false` 因本机 Docker 未启动）；适配一致性试跑（非官方榜单分）Terminal-Bench **2/2**、OfficeBench **2/3**；内部困难套件 `hard-engineering-suite-v2`（严格独立于公开榜单）达成 **8/8（100%）**、`pass@1 = 1.000`、0/187 工具失败、0 假完成、87.6% 缓存命中。
- **2026-12-06 五项顶尖工程能力收口（`19b956b`..`ed4b70f`，开放债务 `10 → 9`）**：
  - **正式关闭 `DEBT-LINK-001`（跨轮受信任文件索引，`19b956b`）**：新增 `src/lib/trustedSessionFileIndex.js` 并接入 `sessionArtifactReferences.js` / `ChatMessages.jsx` / `MessageRow.jsx`，以 `(backendId, ownerId, sessionId)` + 持久回执身份索引持久化结构化回执，覆盖冷重载、文件替换、删除墓碑、回执/回合/路径/目录根撤销、同名歧义 fail-closed、陈旧乱序响应与跨租户/跨会话隔离（`tests/trustedSessionFileIndex.test.js`、`tests/unit/TrustedSessionFileLinks.test.jsx`）。
  - **默认安全 OS 隔离升级（`7f88bbb`）**：`SHELL_SANDBOX_MODE` 默认由 `host` 切为 **`auto`**（显式 `host` 保留退出通道），补齐原生 macOS Apple Seatbelt（`sandbox-exec` 写根约束 + 默认 `(deny network*)`）与 Linux Bubblewrap（`bwrap --ro-bind / /` + 自动 `:ro`/`:rw` + `--unshare-net`），与 Windows Job Object 与 Docker 协同工作；`DEBT-NET-002` 对非 Docker Windows 诚实保持 Open。
  - **逐需求语义目标级验收（`DEBT-ACCEPT-001` P1 推进，`523aebd`）**：新增 `server/services/semanticGoalAcceptance.js` 并接入 `taskReviewer.js` / `jobTaskAcceptance.js` / `finalAnswerEvidenceReview.js`，拆解结构化目标/验收项、过滤陈旧/跨作用域证据、要求独立 Reviewer 逐项输出 `requirementVerdicts`，并在任一需求缺失、遗漏或与宿主回执矛盾时 fail-closed 覆写橡皮图章 `pass`（`tests/semanticGoalAcceptance.test.js`）。
  - **VS Code 扩展深度升级 v0.2.0（`43f9d14`）**：零外部运行时依赖下新增 `gugo-diff:` 原生 `vscode.diff` 并排预览（`diffProvider.cjs`）、实时工作区诊断修复（`contextBridge.cjs` / `gugo.fixDiagnostics`）、多文件上下文选择器 + 侧栏 chips（`gugo.pickContextFiles`）与侧栏交互审批卡片（直连 `POST /api/approvals/:id/decide`，`tests/vscodeExtension.test.js`）。
  - **循环内核实质净减法（`ed4b70f`）**：再合并 7 个循环小模块并压缩冗余样板，`server/services/loop/` 降至 **`73` 文件 / `19,432` 非空行**（较 `80 文件 / 20,748 非空行` 净减 `-7` 文件 / `-1,316` 非空行；较 `96 文件 / 21,583 非空行` 累计净减 `-23` 文件 / `-2,151` 非空行），保持 `0` 复杂违规与 `0` 循环。
- **`DEBT-COUPLING-001` 正式关闭 + 46/46 思考早停修复后真实模型复测（2026-12-05，`9931578`..`45bf928`）**：
  - **正式关闭 `DEBT-COUPLING-001`（开放债务 `11 → 10`）**：再合并 17 个循环微模块（`server/services/loop/` 累计 105 → **80 文件**，含 `runtimePhaseSurface.js`），再迁出 22 项静态导入使 `s.d` 依赖袋由 `243 → 41 → 19`（`-92.2%`）；新增 `server/services/loop/runtimePhaseSurface.js`（`// @ts-check`，纳入 `tsconfig.protocol-pilot.json` + `types/loop-phase-surface.ts` + 2 项负向 TS 夹具）与 `validatePhaseDependencyPorts` AST 门禁，全部 14 个阶段（含 `finalizeRuntime`）在生产路径均仅获得 0–6 键只读依赖端口与受控可写状态代理，配套独立阶段测试 `tests/loopPhaseSurfaces.test.js`。
  - **思考早停修复 + 相位隔离后双厂商 46/46（100.0%）真实模型全绿复测**（[live-eval-2026-12-05-post-runaway-fix/README.md](review-evidence/live-eval-2026-12-05-post-runaway-fix/README.md) · [summary.json](review-evidence/live-eval-2026-12-05-post-runaway-fix/summary.json)，提交 `95f6b31`）：
    - `evals/hard-engineering-suite.json --repeat 2`（指纹 `d45fbfe0…4ed1b` 零修改）：`magpie/group/deepseek` **8/8（100%，`pass@1 = 1.000`，89.81% 缓存命中，0 次 `REASONING_RUNAWAY`）** + `magpie/auto/minimax-m4` **8/8（100%，`pass@1 = 1.000`，88.89% 缓存命中）** = **16/16（100%）**；
    - 新增 8 任务困难工程套件 `evals/hard-engineering-suite-v2.json`（含 4 项新零提示多文件任务与隐藏对抗校验器）：`magpie/auto/minimax-m4` **8/8（100%，`pass@1 = 1.000`，89.64% 缓存命中）**；
    - 澄清规格后的 `evals/starter-suite-v2.json --repeat 2`：`magpie/group/deepseek` **22/22（11/11 strict = 100%，`desktop-project-path-repair` 2/2 PASS，86.89% 缓存命中）**；
    - 46 轮合计 **0 / 1,006 工具失败、0 / 644 Wire 漂移、0 / 46 假完成、0 相位表面违约**。
- **最新七项收口、校准与真实减法（2026-12-05，`f72dbe0`..`8c68a5d`）**：
  - **测试运行器隔离与可复现全绿（`dc3c4be`）**：Windows 默认批次由 100 减半至 **50 文件**、每批独立临时 `YMA_TEST_DATA_ROOT` 并在批末清理、TAP 失败摘要扩至 10 项并透出 `failedFiles=`；`tests/taskVerificationRepair.test.js` 补齐独立临时 `WORKSPACE_ROOT` 与 `closeDb()`，Batch 10 三连压测 3/3 PASS，全仓连续双跑 20,502 / 20,502 用例零失败。
  - **`REASONING_RUNAWAY` 多文件重构误杀根因修复（`35a4fca`）**：修正 `reasoningLoopDetector.js` 按裸点号切割文件名（`ledger.js`/`./errors.js`）的问题，并要求 `repeated_clause` 伴随真实熵降（`uniqueRatio <= 0.72`）或窗口覆盖率 `>= 22%`；回放 `hard-cross-module-api-refactor` Run 2 全部 14,809 条真实流事件（`59,406` 字）**`0` 误杀**，真退化循环仍 `< 4,500` 字早停，`turnEngineHost.js` 高熵安全上限提至 `96k` 字。
  - **`server/services/loop/` 真实净减千行与依赖袋解耦（`4359b5f` / `435ab0c` / `8c68a5d`）**：合并 9 个循环微文件（**105 → 96 文件**）、移除 2 个真正只写未读的控制 marker（`CONTROL_MARKER_COUNT_BASELINE` **38 → 36**，保留 `compactionService.js` 消费的瞬态护栏前缀）、将 201 项静态导入迁出 `s.d` 共享依赖袋（**243 → 41 项，`-83.1%`**），`server/services/loop/` 由 `21,517` 非空行净降至 **`20,585` 非空行（`-932` 非空行 / `-1,021` 总行）**。
  - **已删除临时草稿目录后验核验假阴性清零（0% 假阴性 / 0% 假完成）**：支持已删目录子路径清理、完整祖先目录 `list_directory` 缺席证明与非必需临时草稿删除对账（`mutationClassification.js`、`mutationVerification.js`、`runtime-createOutcomeRecorder.js`、`lightMutationDiskVerifier.js`，新增 `tests/postMutationDeletedScratch.test.js`），严守显式交付物与 `requestedMutationContract` fail-closed 边界。
  - **重产物轮次 7 工具精简底盘（`-51.5%` PPT Wire 字节）**：`"Create a PowerPoint about Q3"` 由 14 工具 / `20,689 B` 降至 **7 工具 / `13,977 B` canonical / `10,033 B` wire**（Word `5,219 B` / Excel `5,531 B`，`chatToolSelection.js`），保留 `search_tools` 与 `light` 缓存稳定。
  - **v2 评测边界澄清与本地优先 VS Code 扩展**：澄清 `evals/starter-suite-v2.json`、`evals/cross-model-repeat-slice-v2.json` 与 `evals/fixtures/project-path-repair/README.md` 根内绝对路径契约（v1 不动）；新增零依赖本地优先 VS Code 扩展 [extensions/gugo-vscode/](../extensions/gugo-vscode/README.md)（严格 CSP nonce SSE 侧栏、选区/文件命令、工作区透传与 HTTP+SSE E2E 测试 `tests/vscodeExtension.test.js`）。
- **困难工程基准 `repeat = 2` 假阴性修复后复测**（[live-eval-2026-12-05-hard-repeat2/README.md](review-evidence/live-eval-2026-12-05-hard-repeat2/README.md) · [summary.json](review-evidence/live-eval-2026-12-05-hard-repeat2/summary.json)，`deepseek/deepseek-flash`，提交 `2001f7a`）：**`hard-git-regression-bisect` 2/2 PASS（`85.2s` / `82.8s`），`post_mutation_verification_missing` 假阴性 0 / 8（0.0%）**；总体 **6 / 8 通过**（`4 / 4` anyPassed，`pass@2 = 1.000`）、**0 / 229** 工具失败、**0** 假完成、**0 / 136** Wire 漂移、KV 缓存命中 **86.70%**（其余 2 次非通过为外部上游 `REASONING_RUNAWAY` 与 `MODEL_REQUEST_OUTCOME_UNKNOWN`；12-04 历史复测 7/8 见 [live-eval-2026-12-04-hard-repeat2](review-evidence/live-eval-2026-12-04-hard-repeat2/README.md)）。
- **前序三项结构短板收口（2026-12-04，`cac159a` / `610f61d` / `e60503a`）**：
  - **默认工具面瘦身至 3 工具底盘**：纯会话轮次从 9 工具 / `6,201 B` 降至 **3 工具 / `1,381 B`（-77.7%）**，联网查询 4 工具 / `1,655 B`，仓库文档读请求 6 工具 / `3,790 B`（`chatToolSelection.js`），保留 `search_tools` 增量恢复与 `light` 缓存稳定。
  - **6/6 全类型插件运行态激活 + Ed25519 签名远程注册表**：在既有沙箱化 `transformer` 基础上，新增零 JS 执行声明式资源槽位（`runtimePluginResourceActivation.js`），全面支持 `ppt-theme`、`prompt-template`、`asset-pack`、`agent-template`、`skill-bundle` 的 enable / reload / disable / rollback / 启动恢复；新增 HTTPS-only、DNS 钉扎、Ed25519 签名目录校验与 SHA-256/防 zip-slip 事务化远程插件安装（`remotePluginRegistry*.js`）。
  - **默认 OS 级 Shell 隔离配置与 Windows Job Object 内核限流**：`bash_exec` 在 Windows 默认启用内核级 `ActiveProcessLimit`（64）、`JobMemoryLimit`（2 GiB）、`DieOnUnhandledException` 与 `JobObjectBasicUIRestrictions`（真机已实证 `ActiveProcessLimit=3` 阻断第 4 进程）；新增 `SHELL_SANDBOX_MODE=auto|os`、POSIX `ulimit` 包装与 Docker 只读命令自动 `/workspace:ro` 挂载（`shellIsolationProfile.js`、`shellDockerSandbox.js`、`windowsTreeKillNativeSource.js`）。
- **主套件 `starter-suite-v2` `repeat = 2` 基线**（[live-eval-2026-12-04-v2-repeat2/README.md](review-evidence/live-eval-2026-12-04-v2-repeat2/README.md) · [summary.json](review-evidence/live-eval-2026-12-04-v2-repeat2/summary.json)，`deepseek/deepseek-flash`）：**20 / 22 轮通过（10 / 11 任务 2/2，`pass@1 = 0.909` / `pass@2 = 0.909`）**、`0 / 279` 工具失败、`0 / 228` Wire 漂移、KV 缓存命中 **82.0%**；`desktop-project-path-repair` v2 规范边界已于 `f72dbe0` 澄清，2026-12-05 重跑前 4 项正常通过 6/8 后因本机 DeepSeek API Key 返回 HTTP 401 中止，待换 Key 后补跑完整 `repeat=2`。
- **最新 3 厂商 10–14 文件困难工程无提示基准**（[live-eval-2026-12-03-hard/README.md](review-evidence/live-eval-2026-12-03-hard/README.md) · [summary.json](review-evidence/live-eval-2026-12-03-hard/summary.json)，`evals/hard-engineering-suite.json`，固定指纹 `d45fbfe0…4ed1b`，**3 厂商 / 12 轮：12 / 12 = 100%，0 / 333 工具失败，0 假完成，0 Wire 漂移**）：
  - `deepseek/deepseek-flash`：**4 / 4（100%）**，KV 缓存命中 **88.82%**，`0 / 131` 工具失败，均耗时 `126.7s`。
  - `magpie/auto/qwen4-max`：**4 / 4（100%）**，`0 / 96` 工具失败，均耗时 `140.2s`。
  - `magpie/auto/kimi-k3.1-pro`：**4 / 4（100%）**，`0 / 106` 工具失败，均耗时 `385.4s`。
- **6 项顶尖编码 Agent 能力升级与实测修复摘要**：
  - ① 写后 `<5ms` AST/JSON/YAML 即时诊断（`postWriteDiagnostics.js`）、`apply_patch` 4 级模糊定位 / `@@` 锚点 / `*** Move to:` 重命名回滚 / `rewind_files` 快照覆盖（`applyPatchMatching.js`、`applyPatch.js`）与 `edit_file` 缩进回退 / 原子 `edits[]`（`fsEditHelpers.js`）。
  - ② 只读 `bash_exec` 并行执行（保持 `run_command` `exclusive` 审批边界）、`APP_DATA_DIR/tool-logs` & `background-logs` 范围只读、去 ANSI 独立 `stdout`/`stderr` 20%/80% 头尾截断与失败压缩保留双流尾部（`toolSchemaMetadata.js`、`toolCallResults.js`、`localFileAccessAuthorization.js`）。
  - ③ 语义微压缩折叠过期文件读与重复命令（`contextMicroCompaction.js`）、`0.75` 水位无损优先压缩（`contextCompactionExecution.js`）与结构化摘要分离修改/已读文件、保留失败诊断、`manage_todos` 与未闭环验证债（`compactionStateSummary.js`）。
  - ④ `explore`/`plan` 子代理补齐只读 git 工具、`light` 模式只读回合保留只读 `Agent`、同工作区 `general` 写任务自动串行化与 detached Git worktree 隔离及 diff 采集清理（`subagentRuntimePolicy.js`、`subagentBatchRuntime.js`、`subagentWorktreeIsolation.js`）。
  - ⑤ 记忆标题渲染新鲜度警告、中英文停用词过滤与 `project` 记忆按工作区隔离、受信任目录直接加载 `.claude/CLAUDE.md` 与 `.claude/.gugo/rules/*.md` 规则及 Turn-0 `# Project Snapshot`（`memoryPromptRendering.js`、`memoryRelevance.js`、`workspaceInstructions.js`、`projectSnapshotPrompt.js`）。
  - ⑥ 修复困难基准实测暴露的 2 项宿主瓶颈：健康长推理上限由 `24k` 升至 `64k`（`turnEngineHost.js`，保留 `<4k` 重复退化早停），`light` 模式 `taskVerificationRepair` 上限由 `3` 升至 `6`（`guided` 模式维持 `3`）。
- **多厂商 v2 双口径与 `repeat = 2` 真实模型基线**（[live-eval-2026-12-02-v2/README.md](review-evidence/live-eval-2026-12-02-v2/README.md) · [summary.json](review-evidence/live-eval-2026-12-02-v2/summary.json)，Node `v22.20.0`，**6 组 / 43 轮 / 3 厂商：42 / 43 通过 = 97.7%，0 / 482 工具失败，0 / 338 Wire 漂移**；与困难套件合计 **54 / 55** 真实模型实测）：
  - **全量 11 项双口径 `evals/starter-suite-v2.json`**（`deepseek/deepseek-flash`）：**10 / 11（90.9%）严格与行为双通过**，`docWordingOnlyFailures = 0`，KV 缓存命中 **81.6%**，均耗时 **32.1s**（首字 0.79s），`0 / 143` 工具失败，`0` Wire 漂移。
  - **3 厂商 `repeat = 2` 跨模型硬任务切片 `evals/cross-model-repeat-slice-v2.json`**：DeepSeek Flash **4/4（8/8 轮，100%，82.1% 缓存命中）**、Moonshot Kimi K3.1 Pro **4/4（8/8 轮，100%）**、Alibaba Qwen4 Max **4/4（8/8 轮，100%）**，三家 `pass@1 = 1.00`、`pass@2 = 1.00`、`0` 工具失败、`0` Wire 漂移。
  - **2 厂商非 `bypass` 审批套件 `evals/approval-modes-v2.json`**（`plan` / `acceptEdits` / `normal` 拒绝写文件 / `normal` 拒绝 Shell）：DeepSeek Flash **4/4（100%）**、Qwen4 Max **4/4（100%）**。
- **前序硬化与闭环摘要（已并入当前工作树）**：
  - 实测捕获并根因修复两项真实生产缺陷：① DeepSeek 思考模式下无工具续跑消息丢失 `reasoning_content` 导致下一轮 HTTP 400（`modelAssistantHistory.js` + `outboundMessagePipeline.js`）；② `"without claiming any change succeeded"` 等汇报措辞误触发 `explicit_read_only_constraint`（`chatToolSelection.js`）。
  - 正式关闭 **`DEBT-SEARCH-001`**（[DEBT.md](DEBT.md) 开放债务由 12 降至 **11**）：`src/lib/localSessionSearchIndex.js` 提供 WeakMap 分会话 bigram 索引 + 分片可取消异步搜索，10 万消息最坏无命中由 `8.805 ms / 100,000` 扫描降至 `0.229 ms / 0` 扫描（结果 100% 一致）。
  - 修复 Node 24 下 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY` 绕过 DNS 钉扎的安全缺陷（`DEBT-NET-001`：`browserOutboundProxy.js`/`codingAgentDownload.js`/`toolProxy.js` 统一 `agent: false` + 直连 `lockedIp` 的 `createConnection` + `pinnedLookup` + 子进程环境代理回归测试）。
  - Wire 投影保留 `additionalProperties` 与 `pattern`，`toolSchemaIssues.js` 校验失败时透出安全 `format` 标识；`workspaceFsBaseline.js` 非 Git 上限提升至 5,000 文件 / 深度 10 并支持祖先 `.git` 识别与超限修复引导（`DEBT-VERIFY-003` 仍 Open）。
- **收口状态**：全部代码、测试、评测、插件及冻结证据已按模块原子提交并推送至分支 `feat/loop-light-policy-optimization`；[DEBT.md](DEBT.md) 剩余 **9** 项开放债务透明跟踪（`DEBT-COUPLING-001` 与 `DEBT-LINK-001` 已关闭；Windows 代码签名 `DEBT-RELEASE-001/002` 与 `DEBT-NET-002` / `DEBT-ACCEPT-001` 仍诚实保持 Open）。

## 历史实测基线与前序硬化（2026-11-27，已并入上方当前工作树）

- **最新全量 11 项 `eval:live` 复测结果**（模型 `mimo-v2.6-flash`，`evals/starter-suite.json` 全部 11 项，`repeat: 1`，`approvalMode: bypass`，指纹 `c41d2e374b7bbfe1e2e971f0bb467bf00c94763337840d0cdb6e9ffc28db9db2`，归档证据见 [live-eval-2026-11-27](review-evidence/live-eval-2026-11-27/README.md) 与 [summary.json](review-evidence/live-eval-2026-11-27/summary.json)，较 [2026-11-26 首轮基线](review-evidence/live-eval-2026-11-26/summary.json)）：
  - 全量严格通过率：**9 / 11（81.8%）**（较 2026-11-26 基线 **6 / 11 = 54.5%** 提升 **+27.3 个百分点**；`fixes: 3`、`regressions: 0`：`desktop-multi-file-repair`、`spec-template-format-repair`、`spec-dedupe-merge-repair` 全部转绿）。
  - 假完成率：**9.1%（1 / 11）**（较基线 18.2% 减半）；**0 / 113 次工具执行失败（0%）**；**0 / 85 次 Wire Prefix 漂移**；**0 / 85 次 Wire Tool Schema 漂移**；**KV Cache 均值命中率 84.6%**（较基线 +1.4pp）；平均单任务耗时 **155.1s**（-5.0s）；平均首字延迟 **1.40s**；`create_pptx` Schema 体积已进一步瘦身至 **10,090 B**（原 24.5 KB -> 13,114 B -> 10,090 B）。
  - 剩余 2 项未通过原因透明记录：① `desktop-recovery-state-repair` 代码与 `npm test` 全过，仅 README 改写为 ``An `unknown` input stays `unknown` `` 未命中严格字面正则 `/unknown remains unknown/iu`；② `desktop-project-path-repair` 代码与 `npm test` 均已通过，随后 `mimo-v2.6-flash` 触发两次 24k 思考超长中止与 1 次上游未知结果，600s 超时取消。
  - 非 `bypass` 审批模式与跨模型 `repeat=2` 补充实测（[approval-and-cross-model.json](review-evidence/live-eval-2026-11-27/approval-and-cross-model.json)）：`plan` 模式真跑通过（6.8s，源码 SHA-256 零修改）；`acceptEdits` 模式验证了自动放行 `edit_file` 并顺带暴露修复了 `shared/artifactIntentSupport.js` 中 `documented` 误触发 `create_docx` 的词边界 bug；跨模型 `mimo-v2.6-pro-ultraspeed` 在完成 `desktop-multi-file-repair` 两轮重复（87.2% 缓存命中、0 漂移）后因上游账户余额不足（HTTP 402）触发 `MODEL_INSUFFICIENT_BALANCE` 2.2s 快速失败；完整多重复前沿模型评测待充值/可达前沿端点后补跑。
- **核心正确性与架构硬化（全部已在当前代码树生效并经门禁与测试验证）**：
  - 修复 3 项架构/Marker 门禁：拆分超 600 行的 3 个循环核心模块（`toolSearchActivation.js`、`toolCallAuthorization.js`、`steeringConvergence.js`），消除重复字面量并正式登记 `MODEL_STREAM_TIMEOUT_RECOVERY_MARKER`，`loopArchitecture.test.js` / `loopMarkers.test.js` / `controlMarkerRegistry.test.js` 全绿；隔离 `eval:live` 子进程 `GUGO_HOME`。
  - 宿主侧确定性终局断言对账（`finalAnswerEvidenceReview.js#auditFinalAnswerClaims`，零额外 token 拦截测试失败却声称通过、零修改却声称改文件）、`evaluateTaskAcceptance` 拒绝零证据或矛盾失败证据的 `pass`，以及 `taskReviewer.js` 支持 `JOB_REVIEWER_AUTO=1` 自动跨模型独立复核。
  - 语义/目标级停滞检测硬化（`toolLoopGuard.js`）：扩充观察工具集合并新增同目标高频探测熔断（`repeated_target_observation_thrash`），防止微调 `offset`/`glob` 空转。
  - `light` 模式宿主侧写后核验（`server/services/loop/lightMutationDiskVerifier.js`）完整覆盖文件落盘 SHA-256、Office OOXML 完整性，并已**关闭 `project_scope`（`<workspace>` shell 变更）与非默认 `executeTool`（含子代理）两处绕过**：未归因的 shell 变更必须通过写后验证调用（`read_file`/`run_project_check`/`run_test`/只读 `npm test`）、已声明且落盘有效的 `expected_outputs` 或相对 `workspaceGitBaseline` 的本轮 Git 变更校验，否则保持 pending 并 fail-closed。
  - 修复全量重跑首轮诊断暴露的 [deletionTargets.js](../server/services/loop/heuristics/deletionTargets.js) 引号内重定向误判 bug：仅解析引号外 `>`/`>>`，彻底消除 `node -e "... ()=>{const ...}"` / `r=>r.id` 产生的幻影目标文件（曾导致 7/11 任务卡死在不存在文件核验上）。
  - `edit_file` / `write_file` 新增可选 `expected_sha256` 乐观锁（409 `FS_STALE_VERSION`）与会话级硬性「先读后改」守卫（`runtime-executeToolCalls.js` 移除默认执行器条件，子代理与主对话一致执行 `FILE_READ_REQUIRED`）；补齐子代理对 `inspect_visual_artifact` 的真实分发（`subagentRuntime.js`）。
  - 回答类回合新增本地文件内容读证据门禁（`localReadEvidenceGate.js`：剔除 `bash_exec`/`list_directory` 放水、覆盖项目概览问答、未读 fail-closed，豁免纯问答与 `@文件` 预注入）。
  - `evaluateTaskAcceptance` 兜底分支禁止零证据自证通过（无结构化结论且无执行证据时返回 `blocked`）。
  - 新增模型主动发起计划算子 `goal_plan_propose`（草稿强制 `awaiting_approval`，待人工批准）；无 `load_skill` 或 tool-free 回合不再注入技能目录提示词。
  - 离线文档与格式评测 `npm run eval:docs` **12 / 12（100%）**；核心与回归测试、静态门禁（`i18n:keys`/`i18n:check`/`deps:check`/`typecheck`/`audit:functions`/ESLint）与 `npm run build` 全部通过。
- **2026-11-27 续批硬化与源码冻证回执（[hardening-2026-11-27](review-evidence/hardening-2026-11-27/README.md)、[verification.json](review-evidence/hardening-2026-11-27/verification.json)、[frozen-source.json](review-evidence/hardening-2026-11-27/frozen-source.json)）**：
  - 流式退化思考循环早停（`server/adapters/reasoningLoopDetector.js` + `modelStreamingTransport.js`，覆盖原生与 OpenAI-compatible SSE，重复子句或低熵退化在 `< 6,000` 字符中止并抛出 `REASONING_RUNAWAY`）。
  - 评估行为与文档措辞双口径拆分（`scripts/run-live-agent-evals.mjs`、`scripts/liveEvalMetrics.mjs` 新增 `behavior` / `doc_wording` 分类与 `behaviorSuccessRate` / `docWordingOnlyFailures`；新增 `evals/starter-suite-v2.json`，保持 v1 不变）。
  - 真实 SQLite + 真实磁盘端到端交互审批测试（`tests/approvalLifecycleEval.test.js`，覆盖 `normal` 批准/拒绝/拒绝附 steering 恢复/等待中取消与 `acceptEdits` 边界）并修复 `steeringConvergence.js` 在用户拒绝变更转向只读后误报 `execution_evidence_missing` 的 bug。
  - `create_pptx` wire 层单工具预算与按需投影（`server/adapters/wireToolProjection.js` + `modelRequestBuilder.js`）：默认单工具 wire 预算 `4,096 B`（`MODEL_WIRE_TOOL_MAX_BYTES` 可配），保留 `additionalProperties` 与 `pattern` 防止 wire-vs-Ajv 漂移，常规 PPTX 创作回合将 wire schema 由 `10,090 B` 压至 **`6,146 B`**（修复回合 `7,202 B`），遇到 `pptx_preflight` 回执自动展开修复分支且不改写规范 Ajv Schema；默认开启跨模型独立复核（`taskReviewer.js`，`JOB_REVIEWER_AUTO=0` 可关闭）与 `scripts/run-tests.js` `better-sqlite3` ABI 快速失败预检；新增非 Git 工作区有界文件变更盘点核验（`workspaceFsBaseline.js` + `lightMutationDiskVerifier.js`，推进 `DEBT-VERIFY-003`，对截断/零变更/损坏 Office 产物保持 fail-closed）；提取 `fsEditHelpers.js` 将 `fsFileTools.js` 与 `chatToolSelection.js` 压回 600 行内。
  - **全仓冻证核验（11/11 门禁 + 全仓 1,216 文件 10,212/10,212 EXIT 0）**：在 `Node v24.22.1`（ABI 137；`.nvmrc` 保持 `22` 与 CI 主通道一致，兼容矩阵覆盖 `24.x`）下，已修复测试运行器 Node 24 `--test-reporter=tap` 与 Windows 隔离并发 `1`、Node 24 `NODE_USE_ENV_PROXY=1` 绕过 DNS 钉扎的真实安全缺陷（`browserOutboundProxy.js`/`codingAgentDownload.js`/`toolProxy.js` 全部改用 `agent: false` + 直连 `lockedIp` 的 `createConnection` + `pinnedLookup` 并补子进程代理回归测试）、Ajv `format` 错误提示透出安全格式名、`workspaceFsBaseline` 上限提升至 5,000 文件/深度 10 与截断修复引导、思考循环早停单字符填充误伤、未知上游结果默认不重放（`DEFAULT_HOST_AUTO_RECOVER_MAX=0` 与移除 socket-reset 放宽）、上下文压缩保留 `knownReadOrOwnedPaths`、以及冷恢复快照私密推理泄露与 UI 折叠/字号/300 行门禁。**3,430 个源码/配置/测试/评测文件前后聚合 SHA-256 严格一致（`caa6a3a084aaf07d72fe6952fa28a7d624989cc9d1eb4f4d0d022939887f9753`）**；全仓 `node scripts/run-tests.js` **1,216 / 1,216 文件、10,212 / 10,212 用例、0 失败、0 原生重试（1257.3s）**，且 50 文件近邻批次连续双跑 `tests/newConversationWelcome.test.js` 100% 稳定通过；叠加全仓 `npm run lint`、`audit:functions`（0 complex）、`deps:check`、`typecheck`、`debt:check`（13/13）、`i18n:keys`、`i18n:check`（23/23）、`eval:docs`（12/12）、`eval:offline`（71/71，0 blocked）、`build` 全部 exit 0；透明保留未闭合项：① `evals/starter-suite-v2.json` 与多模型 `repeat >= 2` 尚无真实云端基线（外部端点超时 / HTTP 402 余额不足）；② 工作树改动待人工分批提交。

## 外部执行、未知结果与 Windows 桌面 MCP（最新，未提交）

用户确认两批实施前，先将上一轮已验收改动本地提交为 `9c78864`，未推送。已修 SQL“创建视图”误判生图、图片请求前失败误入 unknown、ASAR/worker 物理 cwd、后台启动器 running 冒充应用已打开、强制逐轮思考模板及 MCP enabled/connected 混淆。Windows Desktop MCP 为可选预设（0.8.8，Python 3.14/uvx，安装确认、遥测关闭、无 autoApprove，非 OS 沙箱）；补齐标准 MCP 图片到单次视觉上下文。真实用户数据库只读复验原请求 image=false；本机 PowerShell worker 已绑定并终止自建测试进程。合成 MCP 全分发和中英三主题宽窄屏确认/回执检查通过，最终重新从头串行冻结 1205 文件 PASS / 2678.519 秒，4278 个源码/配置/资源前后哈希一致；定向 23 文件/343 项、离线 71 项与门禁通过。首轮因补账本截图剥离主动停止，保留非终局记录。未安装桌面驱动、未控制真实桌面或更改 MySQL，未打包安装/发布。已放置 0.11.75 **安装程序**快捷方式，不将它冒充已安装应用或包含新源码的包。详见 [本轮报告](EXTERNAL_EXECUTION_AND_DESKTOP_MCP.md)。

## 工具披露复核与暂停／新建对话图标（上一轮，已本地提交）

按用户要求，先将 deepseek-harness 的 12 个源码/测试改动本地提交为 `34433f5`，未推送，临时 PNG 与 `.playwright-mcp/` 未入库。独立复核发现：披露写失败返回貌似成功的集合、只读回合可从历史恢复 writer、提前拒绝绕过 finalize 披露记录。已最小修复：失败返回空并安全限频告警；当前 catalog/只读/plan 约束优先；动态披露在真实模型请求准备公共路径保存，仍不是授权/网络送达/缓存命中的回执。暂停态改浅中性表面，发送态保留；所有核心新建对话入口共享气泡加号 glyph。定向/门禁及三主题宽窄屏、hover、原生 Space 与 44px 触控命中复验通过，最终从头串行冻结 1203 文件 PASS / 2817.170 秒，4274 个源码/配置/资源文件哈希一致。详见 [本轮报告](DISCLOSURE_AND_CHAT_CONTROL_REVIEW.md)。

## Agent 体验硬化：发送、任务同步、终端、上下文与联网搜索（2026-10-17，未提交）

按用户确认的五项反馈实施：①上下文圆环改为**连续圆**，不再是点状虚线，也不显示可见的 `≈` 角标；点击浮层只显示“上下文已用 + 百分比 / 已用与窗口 / 进度条 / 系统提示词·工具·对话消息”，不再渲染“详情”或诊断说明；自定义 Provider 的 UUID 通过模型 id 回退到随包目录（`mimo-v2.6-flash` 测试锁定 1,048,576）；②发送按钮改为深色实心 `ArrowUp`，空输入、目录审批、上传中/失败都有可访问原因，运行中仅附件仍保留独立 Stop 与 toast 反馈；③`manage_todos` 成功回执实时同步到顶部计数、PlanCard 和对话内任务列表，transcript 作为重载兜底；④桌面终端会话与 React 生命周期解耦，关闭面板只 detach，按项目 replay，显示真实起始目录，支持聚焦、复制/粘贴、Ctrl+C SIGINT、两步 End，主进程在 reload/crash/导航时清理 shell；⑤`web_search` 进入初始可发现工具集，普通“查一下今天…”不再需要先猜 `search_tools`，搜索执行仍受“设置 → 联网搜索”的配置/开关约束。会话标题左侧不再显示多余气泡图标；右上角四入口收进 2px 间距的同一组，图标颜色加深、描边略加粗，名称/图标/顺序/位置不变。

上下文来源优先级为显式 model 设置 > models.dev > 官方能力目录 > 随包 `modelCatalogSnapshot.json`；随包窗口标为估算并显示 `≈`，只有完全无法解析窗口才显示未知。任务中心切任务立即清空旧详情并丢弃迟到响应，Job SSE 的 401/403 进入终态不再无限退避。主布局与右上角四入口未改，暖纸风格、Provider 字段保留和本机安全边界未变。门禁、定向测试、真实 `node-pty` 冒烟与隔离 Web 预览均通过；最终串行全量冻结 **1201 文件 PASS / 退出 0 / 约 2827 秒**，4284 个源码/配置/资源文件前后 SHA-256 一致。两个 preview-server 端口测试在并发下曾偶发超时，单独复跑通过，记录未删除。已提交并推送到 `main`，发布 **v0.11.75**（未签名 Windows 安装包；五个资产：Web 包、安装器、blockmap、latest.yml、SHA256SUMS）。发布前的 0.11.73/0.11.74 尝试分别因证据哈希被 Gitleaks 误判、Windows 字体许可证 CRLF 与 coverage 环境校验失败而未产生 Release，修复分别保留在 Git 历史中；未移动或复用失败标签。未调用真实 Provider、未修改 5175 用户实例。详见[本轮证据](review-evidence/agent-ux-hardening-2026-10-17/freeze-result.json)。

## 直接修复：搜索、Provider 草稿与上下文降频（2026-10-17，未提交）

修复搜索在流式生成时被 `sessions` 引用变化反复重置计时器的问题：本地 getter 移入 ref，`settledQuery` 派生 loading，非空查询第一帧即显示加载态；关闭/改 query 继续取消旧请求。按用户要求，自定义 Provider ID 只更新 ID，不再清空 API Key、Base URL、显示名、协议和模型候选；catalog/模式切换仍作为明确目标切换清空，pending/editing 锁保留。上下文 `context_usage` 流式观测从 200ms 降到 1000ms，保留 prepared/completed/retained 锚点和客户端平滑。`useChatSendFlow` 改为从 ref 读取当前 state，移除整份 state 依赖；Provider 先保存、凭据后保存，避免 provider 失败时留下孤儿凭据。

定向红/绿、12 文件近邻、lint/类型/债务/复杂度/i18n/依赖/许可/离线 71 项、隔离 Web 构建和 diff 检查通过；从头全量 **1193 文件 PASS / 退出 0 / 约 1503 秒**，4254 个冻结文件前后 SHA-256 一致。未调用真实 Provider、未做浏览器视觉或 Electron 验收；未提交/推送/打包。详见[本轮证据](review-evidence/direct-fixes/README.md)。此前 `review-boundary-fixes` 的自定义 ID 清空行为已被本轮的后续用户决定取代，旧验证记录保留不改写。

## 会话执行与实时上下文（上一轮，未提交）

按用户确认的四项修复：发送单飞锁按 backend/owner/session/draft 隔离，旧草稿 ACK 不抢新会话，迟到 preflight 不跨 owner 发送；上下文从物理请求准备、公开文本流、响应完成、工具批次与压缩事件更新，而非只靠最终 retained。补齐授权 Git 状态→具体读回验收，并保留真实缺证据/权限时的失败；普通完成失败改为一条红色提示，文件入口不重复，后台诊断保留。21 文件/312 项定向、离线 71 项和门禁通过；独立浏览器证明 A 未结束时 B 能回复、A 的圆环在完成前增长、红色摘要与文件入口、阻止发送时 toast 可见。最终从头冻结全量 1193 文件 PASS / 1290.284 秒，4254 个源码/配置/资源文件哈希一致，未提交推送。见 [本轮报告](CONVERSATION_RUNTIME_HARDENING_2026-10-17.md)。

## 复审边界修复（上一轮，未提交）

按确认计划修复 Provider 目标/凭据/候选隔离、托管相对引用与卡片一致性、普通及快照 URL 来源校验、搜索防抖/IME/中性焦点，以及离线 Host 的 WS/凭据投影旁路。15 文件/166 项定向与门禁通过，独立浏览器合成夹具复验通过；最终从头冻结全量 1191 文件 PASS / 1143.632 秒，4250 个源码/配置/资源文件哈希一致。跨回合可信索引和本地搜索单次全扫成本分别登记 DEBT-LINK-001、DEBT-SEARCH-001。保留原 1188 exit0 但哈希变化的非冻结记录，不调用真实 Provider，不提交/推送。见 [本轮证据](review-evidence/review-boundary-fixes/README.md)。

## 真实实例文件链接与预览焦点（2026-10-17，未提交）

用户报告真实模型输出中的文件路径仍无超链接。已在原有 `http://localhost:5175/#/chat` 实例、使用已配置 `mimo-v2.6-flash` 复现：行内代码里的仓库相对路径 `docs/...` 被当作“已内联引用”而隐藏交付卡片，却因不是绝对路径/裸文件名而没有真正变成链接。修复只对**本轮已验证收据的绝对路径后缀**解析相对路径，覆盖行内代码、普通文本和显式相对 Markdown 链接；同名歧义、`..`、未验证路径仍不链接。另修复关闭聚焦预览后聊天容器残留 `inert`、输入框无法聚焦的覆盖层/焦点陷阱重复恢复问题。

真实 5175 上原会话的 `docs/GPT-6-Astra-Introduction.md` 已可点击并打开真实文件；新建真实小任务生成 `docs/link-check-2026-10-17.md` 后同样可点击，测试文件已删除。用户再次反馈后，又修正了模型直接链接已被本地文件取代的 managed 快照 URL：仅在收据带有明确 `relatedArtifactIds` 关联时解析到已验证本地文件，未关联的受保护 URL 仍阻止；原会话中“打开《Claude Opus 5.5…》”文字现在是可点击链接，重复卡片隐藏。定向 6 文件/89 项通过、修改文件 ESLint 通过；按用户要求不再跑隔离全量。详见[本轮证据](review-evidence/file-link-relative-paths/README.md)。原模型配置、聊天记录、主布局与四入口未改；未提交/推送/打包。

## 模型入口与搜索焦点（2026-10-17，未提交）

正常入口为 `http://localhost:5175/#/chat`（`gugo-dev`），已恢复launch首位但不以顺序保证宿主默认选择。5181的英文probe错误来自刻意只读offline guard，未删guard、未触用户该页面草稿、未读取/迁移原配置和聊天。本轮不自动启动正常5175或请求真实Provider。

已有完整候选/全选/全不选/逐项模型选择无需重写，32候选/重复获取/元数据/失败保留/保存后聊天刷新回归通过。搜索仅添加局部class/CSS取消输入蓝框，整行中性焦点提示、其他控件ring/尺寸和四入口保持。合并定向10文件/54项通过；静态门禁与offline通过。该轮全量实际完成1188文件PASS/1272.565秒，但运行期间源码被后续链接修复改动、前后哈希不一致，不能作为最终一致快照PASS；当前树仍需重新冻结。浏览器静态5179检查及其焦点/原生键盘限制详见[本轮证据](review-evidence/model-search-focus/README.md)。

## 文件超链接与宿主字体（2026-10-17，未提交）

恢复 Agent 生成文件的既有可点击链接：报告fallback按可见正文去重，展开步骤沿用可信引用/打开回调，首行文件引用不再被gist吞掉；managed交付选择、本地receipt和protected URL限制不放宽。链接近邻13文件/141项通过。宿主字体改为自托管 `Noto Sans SC Variable`，mono、暖纸主布局、四入口和作品默认字体边界保持；字体17文件/142项、生产构建/许可通过。浏览器确认本地中文及Latin WOFF2、400–700（含650）真实加载，并检查三主题/字号/密度代表组合与窄屏；未宣称完整矩阵或作品浏览器全验。

真实模型绑定只读解析被权限策略拒绝，真实请求 **0次**；未绕过。验收CLI和直接compose均封闭live，三个真实任务/取消unknown闭环保持Open（DEBT-VERIFY-002）；普通产品模型功能未禁用。首次冻结全量exit1：唯一最终失败是source-order扫描器误判运行时事件比较，3365项哈希前后一致；原FAIL已归档。回调行为断言修复与新冻结见上节，不能改写历史结果。详见[本轮证据](review-evidence/file-links-font-live/README.md)和同目录verification.json，上一轮1182 PASS不用于证明本轮新快照。未提交、推送、打包或发版。

## 首轮改进：隔离 Web 与模板键盘（2026-10-16，未提交）

基于 `648fd1b`，仅实施本次批准的首轮 0＋1：新增可复用隔离 Web build/preview 入口（sanitized child、独立 HOME/数据/工作区/输出，关闭手工及 Vite 自动 dotenv），模板列表改原生按钮并补双语关闭名称。权限页、登录弹窗、MCP、快照、后台 Agent 和 worktree 路线均未实施；布局及右上角四入口不变。

独立审查发现的 internal-worker 直调绕过已修补为父进程 IPC 请求＋导入 Vite 前完整环境/cwd 校验；新增真实 CLI 构建及拒绝回归。定向 7 文件/46 项、独立 Web 构建、lint、类型（18 个负例）、债务/复杂度/双语/依赖及离线 71 项通过。最终从头冻结全量 **1182 个测试文件 PASS，退出 0，1108.623 秒**；3195 个源码/配置文件前后 SHA-256 一致。前两次因验证启动环境误复用 Web 默认值而失败，未改业务代码或放宽断言消红；失败详情和原冻结记录保留在 [失败记录](review-evidence/isolated-web-agent-template/failed-runs.md)。

浏览器原生键盘/视觉验收仍阻塞：三次请求隔离配置均被宿主预览工具替换为其他 `gugo-usage-panel` 配置（第三次在目录及项目设置重载后尝试），均已停止，不作为本轮证明。未调用真实模型；未提交、推送、打包或发版。新增债务保持 Open，详见 [本轮证据](review-evidence/isolated-web-agent-template/verification.json)。上一报告中“没有 i18n/焦点测试”“历史消息无限渲染”“xlsx/设置未懒加载”“jsdom应移dev”“失败退出恒0”均已反证，不据此修改；无测量的 FPS/TTI/WCAG/对齐百分比不作为现状。

## UI 细化分批实施

用户已批准甲＋乙，丙档不动。第一阶段的实现、浏览器测量与明确未完成项见 [UI_REFINEMENT.md](UI_REFINEMENT.md)；来源许可见 [THIRD_PARTY_UI_REFERENCES.md](THIRD_PARTY_UI_REFERENCES.md)。本批冻结后从头 1170 文件 PASS，改动源码哈希一致；54 组 Web 设置组合、四类弹层及滚动/动画行为已验证。未完成项仍按后续批次推进。本批尚未提交或推送，不把此前治理轮次的 1167 PASS 当作新 UI 改动的验收。

阶段二已实查本地 `D:/open-claude-ui` 同版源码，接入真实审批决定回执与归属隔离；示例的 1200ms 模拟成功未照搬。阶段二冻结后从头 1172 文件 PASS、源码哈希一致；定向 14 文件/122 项、离线 71 项及门禁通过。客户端 7 次测试提交中 5 次真实隔离 HTTP/SQLite、2 次故障回应注入，没有执行模型或待批工具。见 [阶段二验收记录](review-evidence/ui-refinement-phase-2/verification.json)，不复用阶段一计数。

阶段三按用户最新边界，仅精简 Changes 内部和将历史入口移入设置；右上角入口、名称、图标、布局以及终端/文件归属不变。同名路径、默认比较目标、搜索/打开历史、菜单/IME/focus 的定向与隔离 Web 复验通过；冻结后从头 1176 文件 PASS、源码哈希一致，定向 17 文件/87 项、离线 71 项和门禁通过。见 [阶段三验收记录](review-evidence/ui-refinement-phase-3/verification.json)。本批仍未提交/推送。

## 模型配置与上下文交互（2026-10-16）

按用户确认计划，接入模型候选全选/全不选/单选、保存后聊天目录更新、模型菜单添加入口，以及窗口元数据到上下文圆圈的完整链路。22 文件/186 项定向、离线 71 项及门禁通过，隔离 Web 验证选择 32→2→1、原草稿返回、真实本机 HTTP/流式 fixture 和 70% 弧长。最终冻结后从头 1180 文件 PASS / 875.231 秒，184 个改动源码哈希一致，未提交/推送。详见 [本批报告](MODEL_CONFIGURATION_AND_CONTEXT_2026-10-16.md)。

## 本轮治理落实

- 原有工作树先外部快照；新增只读 `scripts/review-worktree.mjs` 输出分组与跨批新导入，绝不自动 stage/commit/push。
- 新显式 contract v1 复用 Goal 的生产证据路径，不再以任意成功工具满足严格契约。命令/目录、同一文件的最终摘要、多条件 AND 与人工确认分别约束。
- 自定义包检查允许受限命名空间如 `check:all`、`test:integration`，实际脚本必须存在，仍经过原工具/目录/Shell 授权。不同脚本不合并验证范围。
- 首个验证观测阶段接受只读输入与 4 个窄端口，返回不可变效果；生产 consumer 仅可标进展、重置计数、追加验证提示及保留匹配 HTML。PDF 兼容处理仍在旧包装层，未冒称整个阶段树已迁完。
- 计划关闭逻辑移入生产 Hook；真实 Header/Hook 用例验证独立开关、键盘关闭、相同清单不重开及变化后重开。去掉对应精确 Hook/回调/JSX 形状断言，保留尺寸与依赖方向约束。
- 严格检查新增 schema、命名规范、阶段及生产 consumer；负向编译用例增加只读状态写入与错误端口类型。全仓类型债务仍开放。
- 新任务级发票报告评测检查实际 CSV/JSON/Markdown、源数据不变和业务合计；只有真实文件满足目标才通过，不看模型“完成”措辞。真实 Provider 未运行。

## 当前验收

本轮定向 16 文件/88 项、补充 4 文件/40 项、离线 71 项及 lint/类型/复杂度/debt/i18n/依赖/隔离构建通过。首次全量发现一条残留的精确关闭回调源码断言，已迁移到现有生产行为测试；该轮停止，日志保留。最终冻结后从头全量 **1167 个测试文件 PASS，退出 0，995.738 秒**；运行前后全部改动代码/测试/配置的 SHA-256 清单一致。上一轮 1167 PASS 包含运行期间归一化收尾补丁，未作为冻结终局；重新完整运行建立本次最终基线。原始日志和清单位于系统临时目录 `gugo-contracts-9kILeD/`，持久结果见 [governance 验收记录](review-evidence/governance/verification.json)。此前各日期报告中的 PASS 仅对应其当时工作树，不自动证明新改动。

已验证的隔离拆分：在 `b5698be` 源码副本上只叠加产物策略组 8 个文件，4 个定向文件/10 项通过。其余候选组含共享文件和跨批导入，尚不能声称逐组独立提交均已验证。

## 仍开放，不应误读

- `DEBT-COUPLING-001` 已于 2026-12-05 关闭（`s.d` 依赖袋由 243 项收敛至 19 项声明端口，全部 14 阶段通过 `runtimePhaseSurface.js` + `deps:check` 门禁）；跨层依赖由 `tests/layerBoundaries.test.js` 零依赖 AST 棘轮冻结（`shared` 零反向依赖，`services/adapters/utils/plugins -> routes` 零违规，存量 `adapters -> services <= 51`、`services -> adapters <= 89` 只降不增）。
- 自然语言目标不会自动变成可靠判定器；严格 contract 必须显式声明，不能证明的审美/外部行为需人工或独立验证。
- 旧记录/旧验收数组保持兼容，不等于旧的通用 tool 条件升级成强目标证据。
- OS 网络隔离、签名/原生桌面验收及真实模型成功率不能用离线通过代替。
- 此前治理轮已由用户授权提交和推送为 `71b01e4`，该授权不自动延伸到后续 UI 批次。治理轮按已通过全量的整体快照落地，不将尚未逐批验证的候选组冒充独立原子提交。版本库实际状态以 `git status`、`git log` 和远程分支为准；验收记录中的 Git 标记描述当时尚未提交的状态。未使用会话中已暴露的令牌，不强推、不建 PR、不发版。

## 历史证据导航

- [2026-10-12 深审](GUGO_DEEP_REVIEW_2026-10-12.md)
- [2026-10-13 复审](FOLLOWUP_REVIEW_2026-10-13.md)
- [本机与交互收敛](LOCAL_DESKTOP_HARDENING_2026-10-14.md)
- [账本/Web 可靠性](USAGE_RELIABILITY_WEB_HARDENING_2026-10-14.md)
- [工作台细节](WORKBENCH_DETAILS_2026-10-14.md)
- [上下文圆圈](CONTEXT_METER_2026-10-14.md)

维护规则：改变行为更新对应权威契约；新的验收更新本页状态或链接证据；日期报告不继续维护重复的“当前现状”。
