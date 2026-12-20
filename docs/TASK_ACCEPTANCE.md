# 目标级验收与自定义验证

此文件维护目标契约的当前语义。产品、安全和数据归属约束见 AGENTS.md；当前实施状态见 CURRENT_STATE.md。

## 四个不同结论

1. 工具执行成功：操作返回了确定成功结果。
2. 检查通过：特定检查产生了通过结果。
3. 检查覆盖：其范围/版本覆盖当前修改。
4. 目标满足：用户显式要求的行为或交付物具有对应证据。

低一级不能自动冒充高一级。退出码、模型文本和审查模型判断都不是通用的目标满足证明。

## 显式 contract v1

Goal step 的 acceptance 数组现在可包含：

```json
[
  {
    "kind": "contract",
    "version": 1,
    "checks": [
      { "kind": "command", "command": "./scripts/verify.sh", "cwd": "/project" },
      { "kind": "file", "path": "/project/report.md", "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
    ]
  }
]
```

摘要示例不是任意文件的真实摘要。实际使用必须从独立、授权的验证获得期望值。

- schema 见 shared/taskAcceptanceContract.js。非空、最多 16 条；未知版本/字段/类型拒绝，不降级为任意工具通过。
- 所有条件 AND；command 必须精确命令、目录和最终成功退出。同一轮按启动顺序使用最新实际尝试；未启动即跳过的调用不替代验收证据。若命令开始后宿主记录到工作目录内的写入，须重新通过检查；这不等于监测跨轮或宿主外的文件变化。
- file 必须同一路径和 SHA-256；后续覆盖或结果未知的写入尝试不能沿用更早摘要。
- artifact 绑定具体 ID；若需要语义/布局还须声明对应独立验证，不把有 ID 等同质量通过。
- verification 绑定 checkKind/cwd，而非随便一个任务验证结果。
- manual 仍需可信人工入口；模型工具不能制造人工确认。

复用 goalPlanEvidence / goalPlanService 的会话、版本、审批和宿主持久事件路径，不创建第二套有权威的模型声明。计划本身是需求声明；真实性来自宿主事件，不来自 contract 字段名称。旧验收数组和旧无条件工具兼容保持，但不因此成为强目标契约。

## 自定义检查入口

### 包脚本

run_project_check 支持已配置的 `test`、`lint`、`build`、`check`、`typecheck` 及其命名空间，如 `check:all` 或 `test:integration`。只读查看受限大小的普通 package.json；未配置则返回 executed=false，不伪装失败测试或执行命令。

- 传输 schema 使用安全字符/长度约束，运行时再限制检查命名空间。
- 禁止 start/deploy 等任意脚本，不接受分号、重定向、变量替换等 shell 文本作名称。
- 不同脚本拥有不同验证 family/scope，`test:smoke` 不能清除 `test:all` 的失败。
- 命名只表达入口类型，不证明脚本内容不会写文件；仍依赖现有工具、目录、Shell 和副作用边界。不是 OS 沙箱。

### 项目自己的验证脚本

通过结构化 `run_test` 执行 `./scripts/verify.sh` 等，并在显式 contract 中绑定 exact command/cwd。已有 targeted fallback 保留；它不要求把所有 shell 命令猜成验证。

普通 bash 的保守识别器仍保留 8 段上限和非判定/有歧义参数排除。没有通过放宽任意链、无测试选项、目录授权或命令权限来“提高识别率”。

## 宿主阶段接口

[`verificationObservationStage.js`](../server/services/loop/verificationObservationStage.js) 同时定义规划器和生产调用方。规划器 `planVerificationObservation` 只接受 `VerificationStageInput` 与 `VerificationStagePorts`，返回只读效果。`runtime-initializeTerminalCompletion.js` 调用 `consumeVerificationObservation`，通过四个宿主操作应用效果。两者均受严格类型检查。PDF 布局验证由独立回执处理。

推理字符窗口按需启用。`MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS=1` 启用自适应窗口，显式设置 `MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS` 优先。默认使用模型输出预算、请求超时和停滞检测，规划提示独立生成。

全部 14 个循环阶段均通过 `server/services/loop/runtimePhaseSurface.js` 窄化端口与 AST 依赖门禁（`deps:check`），`s.d` 已由 243 项收敛至 19 项声明端口，`DEBT-COUPLING-001` 已于 2026-12-05 关闭。

## 检查点持久化契约（单槽覆盖，不做版本时间旅行）

`turn_checkpoints` 以 `PRIMARY KEY (user_id, session_id, turn_id)` 为每轮回合维护**单一最新快照槽**（single-slot latest checkpoint），不保留按版本号递增的多历史版本（无 `checkpoint_seq` 时间旅行回放）。崩溃续跑、暂停恢复与 `failed_retry`（通过 `turnFailedRetryCheckpoint.js` 结转 `priorUsage`）均原地更新该回合的最新检查点；多轮历史与工具回执审计以持久化消息表及 `turn_events` 事件流为准。

## 长任务的进度与恢复

`runIteration` 在准备阶段后检查已保存的工具批次。有待执行的调用时直接恢复工具阶段，其余轮次先请求模型。`createTaskWork` 为每次执行单独维护进度和验证范围。`completionGuards.taskProgress` v1 保存已批准计划的可执行步骤、受阻项、待办、近期读区间和查询摘要。修改目标后，旧读区间和引用分析会失效。编辑时仍需按工具契约取得当前版本。

压缩时保留未完成目标和待验证项。模型请求可附带一份当轮简报，预算取 640 token、有效窗口的 6% 和可用余量三者中的最小值。简报随请求生成，历史中只存工具回执和压缩摘要。`turn.progress` 可报告 `openSteps`、`pendingChecks` 和 `nextAction`。同一范围的失败和超时合计一项，后续有效验证按范围解除待办。

当模型提前收尾时，宿主可以通过已有工具审批、预算和检查点流程读取显式缺失的项目源文件，或读取已修改文件中报错行附近的代码。重复错误会提示更换排查方向，相关代码改动后优先复测。完成判定仍需匹配目标的修改证据和覆盖相应范围的最新验证回执。

在项目根目录运行以下用例可复现跨文件修改、上下文压缩、测试失败、检查点恢复和原命令复测。用例预置模型响应，在隔离目录实际读写文件并执行 `npm test`。

```sh
node scripts/run-tests.js tests/longTaskContinuity.test.js tests/taskWork.test.js tests/cli/goalCoding.e2e.test.js
```

## 查找调用方与相关测试

调用 `find_symbol` 时传入 `{"name":"calculate","path":".","include_references":true}`，可在指定目录内分析 JS、TS、JSX 和 TSX。`impact.callers` 和 `impact.references` 提供绑定到定义的调用与引用位置。`impact.tests` 列出直接引用的测试，`impact.dependentTests` 列出按模块依赖推断的候选测试和经过的模块。测试执行结果以实际检查回执为准。

聊天中明确查询调用方或要求修改多个 JS/TS 文件时，首轮即可使用已授权的 `find_symbol`。跨文件修改还会带上可用的 `manage_todos`。单一定义的查找结果可在本轮保留最多 16 条源码和测试之间的关联。显式执行关联测试时，失败触发诊断，后续相关修改要求复测。测试通过只按原检查范围验收。CLI 回归用例通过本机模拟端点核对模型收到的调用位置、下一步提示、进度事件和独立测试进程的结果。

默认只定位定义。显式开启后，独立 Worker 使用运行时依赖 TypeScript 分析当前源码快照。每次最多分析 160 个文件、总计 3 MiB，单文件上限 256 KiB。大目录优先选取定义和反向导入邻域。检查 `impact.truncated`、`filesAnalyzed`、`filesSkipped` 及可选的 `reason`，结果不完整时可缩小目录重查。动态加载和依赖项目自定义路径映射的引用可能遗漏。

## 测试政策

- 业务交互用真实组件/Hook/协议行为测试，不锁定回调字面写法。
- 尺寸、禁止导入和真实依赖方向属于合法结构约束，可用 AST 检查。
- 保留尚未迁移的源码断言清单，不一次性删除安全网。
- 构造无关通过、错误路径、错误摘要、未知结果、覆盖后旧证据、跨会话与错误契约版本等反例。

## 任务级评测

`evals/task-outcomes-suite.json` 使用独立 live 入口，检查实际报告文件、CSV 转义、负调整金额和不可变输入；判定器在复制 workspace 外。默认测试只验证判定器拒绝缺失/错误结果并接受正确参考产物，不调用 Provider。

真实执行前必须另行指定模型、权限及资源范围。禁止把参考实现/离线通过或一次受控任务通过称为所有真实任务成功率。
