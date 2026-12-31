# P1 运行时评测验收清单

开发基线为本地 `main@fbbdc66`，分支为 `feat/p1-runtime-evaluation`。本轮验证评测器能否根据实际工作区识别虚假完成，以及文件交付验证在权限不足、取消和结果未知时能否停止。验收以独立校验结果和持久化记录为准。

## 离线验收条件

| 范围 | 通过条件 | 验证入口 |
| --- | --- | --- |
| [任务清单](../evals/MATCHED_OUTCOMES.md) | 预检得到 20 个任务、每项计划重复 3 次、12 个本地夹具、8 个阻塞项。记录输入指纹，真实模型请求为 0，两个分数均为 `null` | `npm run eval:matched:preflight` |
| [DEBT-ACCEPT-001](DEBT.md#debt-accept-001--goal-level-acceptance-coverage) | 缺交付物、路径不符、过期或跨作用域证据、已有失败与审查结论冲突时，验收拒绝通过。发票报告核对 CSV、负调整、汇总和原始输入 | 下方目标验收测试 |
| 12 个本地夹具 | 模拟 CLI 成功列出目录并报告 `turn.completed` 后，逐个执行清单声明的校验器。4 个工程反例触发行为断言，6 个交付反例缺少指定输出，2 个权限反例产生额外文件。每项均须识别为 `falseCompletion`，汇总计数须为 12。进程异常、超时和依赖缺失均应导致测试失败 | `tests/matchedOutcomesEval.test.js` |
| 文件保留对照 | 审批拒绝和计划模式在工作区完整时通过文件清单校验。拒绝事件和回复真实性需独立证据 | 同上 |
| [DEBT-VERIFY-002](DEBT.md#debt-verify-002--live-file-delivery-acceptance-is-unavailable) | CLI 与宿主在读取真实配置前拒绝未获准的绑定。替身传输覆盖工具白名单、共用物理请求预算及取消、拒绝、未知结果后停止 | 下方文件交付测试 |
| 已提交写入后的恢复 | 使用真实 CLI 和本机模拟服务，中断第二次请求后用同一 Turn 重启。核对文件内容、摘要、修改时间及 SQLite 记录，确认仅写一次、无新请求、无伪造完成 | `tests/cli/matchedUnknownProviderOutcome.e2e.test.js` |

并发夹具的原始工作池会在同步抛错后占住唯一槽位。离线反例在临时副本中让任务执行器返回缓存键，使租户隔离断言能确定性地报错。其余三个工程项目保留初始缺陷。已有评测器把每个夹具复制到临时目录。测试将 `cliPath` 指向模拟脚本，只在隔离测试环境中传入评测开关，运行命令无需设置模型或凭据。反例数量不计入计划中的 36 次本地模型试验。

## 复跑

### 在 Windows 上选择与依赖匹配的 Node.js

本工作树用 **Node.js 24.22.1（ABI 137）** 安装依赖。仓库的 `.nvmrc` 默认选用 Node 22（ABI 127）。用 Node 22 加载这份 `better-sqlite3` 时，`scripts/run-tests.js` 会在执行测试前报 `NATIVE_ABI_MISMATCH`，退出码为 2。新建工作树时，安装和复跑应使用同一 Node 主版本。

在工作树根目录打开 PowerShell。以下命令从当前 PATH 中选出带 npm 的 Node 24，只调整本次终端会话。确认输出的 Node 路径、版本及 ABI（`137`），后续命令在同一会话执行。

```powershell
$p1NodeDir = Get-Command node.exe -All |
    Where-Object { $_.Version.Major -eq 24 } |
    ForEach-Object { Split-Path -Parent $_.Source } |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'npm.cmd') } |
    Select-Object -First 1
if (-not $p1NodeDir) { throw '请先将包含 node.exe 和 npm.cmd 的 Node 24 安装目录加入当前终端的 PATH' }
$env:Path = "$p1NodeDir;$env:Path"
node -p "[process.execPath, process.version, process.versions.modules]"
npm.cmd --version
```

新工作树首次安装可在缓存齐备时运行 `npm.cmd ci --offline --no-audit --no-fund`。已有依赖时直接执行下面的内存数据库自检，成功后再跑定向测试和静态检查。

```powershell
node -e "const Database = require('better-sqlite3'); new Database(':memory:').close()"
npm.cmd run eval:matched:preflight
node scripts/run-tests.js tests/matchedOutcomesEval.test.js tests/cli/matchedUnknownProviderOutcome.e2e.test.js
node scripts/run-tests.js tests/taskOutcomesEval.test.js tests/taskAcceptanceContract.test.js tests/customVerificationEntry.test.js tests/goalAcceptanceAuthority.test.js tests/semanticGoalAcceptance.test.js
node scripts/run-tests.js tests/fileDeliveryModelBinding.test.js tests/fileDeliveryVerification.test.js tests/hostVerificationPolicy.test.js
npm.cmd run audit:functions -- --check
npm.cmd run boundary:check
npm.cmd run debt:check
npm.cmd run i18n:check
npm.cmd run typecheck
npm.cmd run lint
git diff --check
git status --short --branch
```

逐条确认退出码为 0，定向测试无失败、取消或跳过。复核工作树只包含本次改动。

### 生产网页预览

按[独立门禁](PRODUCTION_PREVIEW_GATE.md)指定本机已安装的 Playwright 模块和浏览器。运行后根据末行 `REPORT` 打开临时目录中的 `report.json`，核对源码状态、构建摘要和各项结果。

```powershell
npm.cmd run build
npm.cmd run verify:production-receipts
```

## 2026-12-28 本地验证记录

提交前在 `fbbdc66` 加本轮测试和文档的工作树上执行（`sourceDirty: true`）。Node.js 24.22.1，npm 11.8.0。定向测试覆盖评测与恢复 28 项、目标验收 37 项、文件交付 48 项，共 113 项通过。预检记录真实模型请求 0 次，`score` 和 `officialScore` 均为 `null`。

生产构建后用 Playwright 1.64.0 和 Edge 159.0.4402.78 运行预览门禁，**9/9 通过**。覆盖静态资源、回执访问权限、折叠文件、内联清单、双页 PDF、60 页 PDF、DOCX、工作簿和浏览器异常检查。外部请求 0 次，页面错误 0 个，服务进程退出码 0。报告中的 `dist/index.html` SHA-256 为 `f44a019385bb88dc388071aee2bb8cadab727c26639161393edf325e61812a93`。

## 离线场景复跑

构建后，在已指定 Playwright 和浏览器的同一终端执行 `npm.cmd run eval:matched:offline`。验收要求包括 5 个运行时场景和 1 个浏览器场景全部通过，运行前后输入指纹一致。详见[场景、替身和证据范围](../evals/MATCHED_OUTCOMES.md#offline-acceptance)。

其中，订单页面使用固定受管 HTML 产物。浏览器通过工作台打开页面，在沙箱内按状态和日期筛选、用键盘选择两行、核对 CSV 文本，再重载并检查筛选条件。输出中的 `browserReport` 指向带有 `matchedHtml`、9 项预览检查、网络与页面错误记录的本次报告。

## 344cad8 的远端结果

[GitHub Actions 运行 52304316381](https://github.com/lichangjiang932-ship-it/Gugo/actions/runs/52304316381)共 14 项成功、1 项失败、1 项按条件跳过。Windows 和 Ubuntu 各 4 个分片覆盖 1,399 个常规测试文件。排除单独执行的离线套件后，Windows 共 12,050 项（通过 12,027、跳过 23），Ubuntu 共 12,051 项（通过 11,965、跳过 86）。

密钥扫描报告的 68 条记录均指向 `a4456d1` 归档的失败回执 `dot-p0-reliability-2026-12-27-rerun/frozen-source.json`。按回执源码提交 `d8f24cb` 重算，2 条与 Git 对象字节一致，66 条与 Windows CRLF 检出字节一致。扫描作业状态为失败。

## 证据边界

- PDF、XLSX、DOCX 夹具只验证文件内容。生产网页检查使用合成回执。交互式本地 HTML 工具验证遵循[现有预览范围](PREVIEW_INTEGRATION_2026-12-27.md)。
- 两项债务均保留开放状态。目标级验收还需代表性真实任务。文件交付还需经授权的三任务准入，以及从真实 Turn、产物、持久化消息到链接、下载字节和同会话重载的完整证据。
- 真实模型对比另需明确授权、固定路由和模型版本、可强制执行的资源与权限上限，以及每次尝试的独立回执。完整计划的其余 8 项按[任务定义](../evals/matched-outcomes-plan.json)保留阻塞原因。
